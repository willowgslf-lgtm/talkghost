package com.talkghost.reader.proxy

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * 后台下载契约测试：用 FakeBgDownloader 替代无法在 JVM 实例化的 DownloadManager，
 * 验证 Router 两条新路由的启动去重、进度映射、success 必须 verified、失败降级与回退。
 */
class BgDownloadTest {

    /** 内存状态机：targetFile 指向临时文件，让 apkFileValid 能真实跑一遍。 */
    private class FakeBgDownloader : BgDownloader {
        var targetFileValue: File = File.createTempFile("tg-fake-apk", ".apk").also { it.deleteOnExit() }
        val rows = mutableMapOf<Long, BgStatus>()
        val enqueued = mutableListOf<Pair<String, String>>()
        var activeSource: String? = null
        var versionActiveId: Long? = null
        var nextId = 1000L

        override fun targetFile(version: String): File = targetFileValue

        override fun findActive(sourceUrl: String): Long? =
            if (activeSource == sourceUrl) nextId - 1 else null

        override fun enqueue(sourceUrl: String, version: String, title: String, desc: String): Long {
            enqueued.add(sourceUrl to version)
            val id = nextId++
            rows[id] = BgStatus(state = BgStates.RUNNING, progress = -1, name = "talkghost-$version.apk")
            return id
        }

        override fun status(id: Long, version: String): BgStatus =
            rows[id] ?: BgStatus(state = BgStates.MISSING)

        override fun statusForVersion(version: String): BgStatus =
            rows[nextId - 1] ?: BgStatus(state = BgStates.MISSING)

        override fun activeIdForVersion(version: String): Long? = versionActiveId

        override fun cancel(id: Long) { rows.remove(id) }

        override fun clearTarget(version: String) {
            if (targetFileValue.exists()) targetFileValue.delete()
        }

        override fun remember(version: String, id: Long) { /* 内存状态机不需要持久化 */ }
    }

    private class NoopRemote : RemoteFetcher {
        override fun requestRemote(path: String, data: Map<String, String>?, token: String?): Pair<Int, Any> =
            502 to JSONObject()
        override fun httpGet(url: String): Pair<Int, String> = 502 to ""
        override fun requestBinary(path: String, data: Map<String, String>?, token: String?): Pair<Int, ByteArray> =
            502 to ByteArray(0)
        override fun openBinaryStream(path: String, data: Map<String, String>?, token: String?): Pair<Int, RemoteBinaryStream> =
            502 to RemoteBinaryStream(null, null)
    }

    private fun meta(apkVrl: String = "https://example.com/app.apk"): JSONObject = JSONObject()
        .put("version", "3.3.9")
        .put("versionCode", 30309)
        .put("apkUrl", apkVrl)
        .put("size", 0)
        .put("mirrors", JSONArray())

    private fun router(fake: BgDownloader? = null, meta: JSONObject = meta()): Router {
        val versionFile = meta.toString().toByteArray(Charsets.UTF_8)
        val static = object : StaticProvider {
            override fun serve(path: String): StaticFile? =
                if (path == "/update/version.json") StaticFile("application/json", versionFile) else null
        }
        return Router(NoopRemote(), Sessions(), static, bgDownloader = fake)
    }

    private fun req(pathAndQuery: String): Request {
        val i = pathAndQuery.indexOf('?')
        val path = if (i >= 0) pathAndQuery.substring(0, i) else pathAndQuery
        val query = if (i >= 0) pathAndQuery.substring(i + 1) else ""
        return Request("GET", path, query, emptyMap(), ByteArray(0))
    }

    private fun getBody(res: Response): JSONObject = JSONObject(String(res.body, Charsets.UTF_8))

    @Test
    fun startEnqueuesAndReusesActiveDownload() {
        // 真实 GitHub Release 路径（会走镜像 rewrite），覆盖 QA 发现的 rotate 抖动盲区。
        val apkUrl = "https://github.com/talkghost/talkghost/releases/download/v3.3.9/talkghost-3.3.9.apk"
        val fake = FakeBgDownloader()
        val r = router(fake, meta(apkUrl))
        val firstRes = r.handle(req("/api/app/download-bg"))
        assertEquals(200, firstRes.status)
        val first = getBody(firstRes)
        assertTrue(first.getBoolean("ok"))
        assertFalse(first.getBoolean("cached"))
        assertFalse(first.getBoolean("reused"))
        assertEquals(1000L, first.getLong("downloadId"))
        assertEquals("talkghost-3.3.9.apk", first.getString("name"))
        assertEquals(1, fake.enqueued.size)

        // DownloadManager 里已有同 URI 活动任务：必须复用，不重复入队。
        fake.activeSource = first.getString("source")
        val secondRes = r.handle(req("/api/app/download-bg"))
        val second = getBody(secondRes)
        assertTrue(second.getBoolean("ok"))
        assertTrue(second.getBoolean("reused"))
        assertEquals(1000L, second.getLong("downloadId"))
        assertEquals(1, fake.enqueued.size) // 关键：没有第二次 enqueue
        // 同一版本多次调用必须锁定同一镜像，source 不抖动。
        assertEquals(first.getString("source"), second.getString("source"))
    }

    @Test
    fun retryOnlyRotatesMirrorAndReenqueues() {
        val apkUrl = "https://github.com/talkghost/talkghost/releases/download/v3.3.9/talkghost-3.3.9.apk"
        val fake = FakeBgDownloader()
        val r = router(fake, meta(apkUrl))
        val first = getBody(r.handle(req("/api/app/download-bg")))
        fake.activeSource = first.getString("source") // 模拟 DownloadManager 里已入队的活动行
        val second = getBody(r.handle(req("/api/app/download-bg")))
        assertEquals(first.getString("source"), second.getString("source"))
        assertTrue(second.getBoolean("reused"))

        // 显式换线路：才前进到下一镜像、取消旧任务、重新入队。
        val retried = getBody(r.handle(req("/api/app/download-bg?retry=1")))
        assertTrue(retried.getBoolean("ok"))
        assertFalse(retried.getBoolean("reused"))
        assertEquals(1001L, retried.getLong("downloadId"))
        assertEquals(2, fake.enqueued.size)
        assertNotEquals(first.getString("source"), retried.getString("source"))
    }

    @Test
    fun versionRememberedActiveIdIsReusedEvenWhenUriChanges() {
        val apkUrl = "https://github.com/talkghost/talkghost/releases/download/v3.3.9/talkghost-3.3.9.apk"
        val fake = FakeBgDownloader()
        fake.versionActiveId = 777L // 模拟镜像列表升级后 URI 前缀变了，但旧任务仍在途
        val r = router(fake, meta(apkUrl))
        val out = getBody(r.handle(req("/api/app/download-bg")))
        assertTrue(out.getBoolean("reused"))
        assertEquals(777L, out.getLong("downloadId"))
        assertTrue(fake.enqueued.isEmpty())
    }

    @Test
    fun startReturnsCachedWhenTargetFileValid() {
        val fake = FakeBgDownloader()
        fake.targetFileValue.writeBytes("fake apk bytes".toByteArray())
        val out = getBody(router(fake).handle(req("/api/app/download-bg")))
        assertTrue(out.getBoolean("ok"))
        assertTrue(out.getBoolean("cached"))
        assertEquals(0L, out.getLong("downloadId"))
        assertTrue(fake.enqueued.isEmpty())
    }

    @Test
    fun runningProgressIsClampedAndUnknownTotalIsMinusOne() {
        val fake = FakeBgDownloader()
        val r = router(fake)
        val id = 1000L
        fake.rows[id] = BgStatus(state = BgStates.RUNNING, progress = 50, bytes = 50L, total = 100L)
        val half = getBody(r.handle(req("/api/app/download-status?id=$id")))
        assertEquals(BgStates.RUNNING, half.getString("state"))
        assertEquals(50, half.getInt("progress"))

        fake.rows[id] = BgStatus(state = BgStates.RUNNING, progress = 180, bytes = 180L, total = 100L)
        val clamped = getBody(r.handle(req("/api/app/download-status?id=$id")))
        assertEquals(99, clamped.getInt("progress")) // running 恒 <100

        fake.rows[id] = BgStatus(state = BgStates.RUNNING, progress = -1, bytes = 10L, total = 0L)
        val unknown = getBody(r.handle(req("/api/app/download-status?id=$id")))
        assertEquals(-1, unknown.getInt("progress"))
    }

    @Test
    fun successOnlyVerifiedWhenApkFileValid() {
        val fake = FakeBgDownloader()
        val r = router(fake)
        val id = 1000L
        fake.targetFileValue.writeBytes("fake apk bytes".toByteArray())
        fake.rows[id] = BgStatus(state = BgStates.SUCCESS, progress = 100, name = "talkghost-3.3.9.apk")
        val good = getBody(r.handle(req("/api/app/download-status?id=$id")))
        assertEquals(BgStates.SUCCESS, good.getString("state"))
        assertTrue(good.getBoolean("verified")) // STATUS_SUCCESSFUL + apkFileValid 才 verified

        fake.clearTarget("3.3.9")
        val bad = getBody(r.handle(req("/api/app/download-status?id=$id")))
        assertEquals(BgStates.SUCCESS, bad.getString("state"))
        assertFalse(bad.getBoolean("verified")) // 文件没了：系统成功也不等于可安装
    }

    @Test
    fun failedAndMissingStates() {
        val fake = FakeBgDownloader()
        val r = router(fake)
        fake.rows[1000L] = BgStatus(state = BgStates.FAILED, reason = "HTTP 404", progress = -1)
        val failed = getBody(r.handle(req("/api/app/download-status?id=1000")))
        assertEquals(BgStates.FAILED, failed.getString("state"))
        assertEquals("HTTP 404", failed.getString("reason"))

        val missing = getBody(r.handle(req("/api/app/download-status?id=999")))
        assertFalse(missing.getBoolean("ok"))
        assertEquals(BgStates.MISSING, missing.getString("state"))
    }

    @Test
    fun defaultMirrorsContainNoDeadLines() {
        val mirrors = DownloadMirror.DEFAULT_MIRRORS
        // 2026-12-15 按下载速度精选：只留快且稳的线路；慢/失效线路不得参与后台下载轮换
        // （后台按 version.hashCode() 轮换，慢线路即便在列表里也会被轮到）。
        assertEquals(4, mirrors.size)
        assertTrue(mirrors.contains("https://gh-proxy.com/"))
        assertTrue(mirrors.contains("https://gh-proxy.org/"))
        assertTrue(mirrors.contains("https://xsadwsd.kdns.fr/"))
        assertTrue(mirrors.contains("https://fastgit.cc/"))
        assertFalse(mirrors.any {
            it.contains("ghfast.top") || it.contains("ghproxy.net") ||
                it.contains("ghproxy.imciel.com") || it.contains("ednovas") || it.contains("tvv.tw")
        })
        // rotate / rewrite 逻辑仍按镜像列表长度取模，增删线路无需改算法。
        assertTrue(mirrors.all { it.startsWith("https://") && it.endsWith("/") })
    }

    @Test
    fun unsupportedWhenNoAdapterOrNonHttpApkUrl() {
        val noAdapter = getBody(router(null).handle(req("/api/app/download-bg")))
        assertFalse(noAdapter.getBoolean("ok"))
        assertTrue(noAdapter.getBoolean("unsupported"))

        val noStatus = getBody(router(null).handle(req("/api/app/download-status")))
        assertFalse(noStatus.getBoolean("ok"))
        assertTrue(noStatus.getBoolean("unsupported"))

        // demo / 本地相对路径：不进系统下载器，前端据此回退旧流式。
        val demo = getBody(router(FakeBgDownloader(), meta("/update/app.apk")).handle(req("/api/app/download-bg")))
        assertFalse(demo.getBoolean("ok"))
        assertTrue(demo.getBoolean("unsupported"))
    }

    // ---------- 分块实现的状态映射 / 重启记忆 / 异常降级（T05 扩展） ----------

    @Test
    fun chunkStatusMapperKeepsBgContract() {
        val name = "talkghost-3.4.3.apk"
        val running = ChunkJobState(
            version = "3.4.3", sourceUrl = "https://gh-proxy.com/x.apk",
            total = 1000L, jobId = 77L, status = ChunkStates.DOWNLOADING,
            pieces = mapOf(0 to PieceState(0, 0L, 999L, bytesDone = 120L)),
        )
        val st = ChunkStatusMapper.map(running, name)
        assertEquals(BgStates.RUNNING, st.state)
        assertEquals(12, st.progress)
        assertTrue(st.progress in 0..99)
        assertEquals(120L, st.bytes)
        assertEquals(1000L, st.total)
        assertEquals(name, st.name)
        assertFalse(st.verified) // verified 一律由 Router 用 apkFileValid 再算

        val unknown = ChunkStatusMapper.map(running.copy(total = -1L), name)
        assertEquals(-1, unknown.progress)
        assertEquals(-1L, unknown.total)

        val success = ChunkStatusMapper.map(running.copy(status = ChunkStates.SUCCESS), name)
        assertEquals(BgStates.SUCCESS, success.state)
        assertEquals(100, success.progress)

        val failed = ChunkStatusMapper.map(
            running.copy(status = ChunkStates.FAILED, reason = "HTTP 502"), name,
        )
        assertEquals(BgStates.FAILED, failed.state)
        assertEquals("HTTP 502", failed.reason)
    }

    @Test
    fun chunkStatusMapperFailsZombieJobInsteadOfEndlessRunning() {
        val name = "talkghost-3.4.5.apk"
        // 僵尸 job：状态仍在 downloading，但超过 10 分钟没有任何进度落盘。
        val zombie = ChunkJobState(
            version = "3.4.5", sourceUrl = "https://cos/x.apk",
            total = 137835750L, jobId = 88L, status = ChunkStates.DOWNLOADING,
            updatedAt = System.currentTimeMillis() - ChunkJobState.STALE_MS - 1000L,
            pieces = mapOf(0 to PieceState(0, 0L, 999L, bytesDone = 120L)),
        )
        val st = ChunkStatusMapper.map(zombie, name)
        assertEquals(BgStates.FAILED, st.state)
        assertEquals(-1, st.progress)
        assertTrue(st.reason.contains("长时间"))

        // 刚落过进度的新 job 不能被误判为卡死。
        val live = zombie.copy(updatedAt = System.currentTimeMillis())
        assertEquals(BgStates.RUNNING, ChunkStatusMapper.map(live, name).state)
    }

    @Test
    fun chunkStoreRestartKeepsActiveIdForVersion() {
        // 两个 Store 实例共享 backing → 模拟 WebView 重建 / 进程重启后的记忆恢复。
        class MemoryStore(private val backing: MutableMap<String, ChunkJobState>) : ChunkStateStore {
            override fun load(version: String): ChunkJobState? = backing[version]
            override fun save(state: ChunkJobState) { backing[state.version] = state }
            override fun updatePiece(version: String, piece: PieceState) {
                val job = backing[version] ?: return
                backing[version] = job.copy(pieces = job.pieces + (piece.index to piece))
            }
            override fun clear(version: String) { backing.remove(version) }
            override fun activeVersion(): String? =
                backing.values.firstOrNull { it.isActive() }?.version
        }

        val backing = mutableMapOf<String, ChunkJobState>()
        val before = MemoryStore(backing)
        before.save(ChunkJobState(
            version = "3.4.3", sourceUrl = "https://gh-proxy.com/x.apk",
            jobId = 424242L, status = ChunkStates.DOWNLOADING,
        ))
        val after = MemoryStore(backing)
        assertEquals("3.4.3", after.activeVersion())
        assertEquals(424242L, after.load("3.4.3")?.jobId)
        assertTrue(after.load("3.4.3")!!.isActive())

        // 完成后 activeIdForVersion 语义必须回到 null（Router 不再误判 reused）
        after.save(after.load("3.4.3")!!.copy(status = ChunkStates.SUCCESS))
        assertEquals(null, after.activeVersion())
    }

    @Test
    fun enqueueExceptionReturns502SoFrontendFallsBackToStream() {
        val fake = FakeBgDownloader()
        val throwing = object : BgDownloader by fake {
            override fun enqueue(sourceUrl: String, version: String, title: String, desc: String): Long =
                throw IllegalStateException("Service 启动失败")
        }
        val res = router(throwing).handle(req("/api/app/download-bg"))
        assertEquals(502, res.status)
        val out = getBody(res)
        assertFalse(out.getBoolean("ok"))
        assertTrue(out.getString("message").contains("启动失败"))
    }
}
