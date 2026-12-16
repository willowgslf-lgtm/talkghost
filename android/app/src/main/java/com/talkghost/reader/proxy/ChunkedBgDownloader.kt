package com.talkghost.reader.proxy

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Environment
import java.io.File

/**
 * BgDownloader 的分块实现：九个方法签名与 AndroidBgDownloader 完全一致，
 * Router / 前端 / 安装 / 通知点击链路一行不改，只在 ProxyServer 换注入点。
 *
 * 本类负责：状态存储、稳定 jobId、三重去重的两个查询方法、启动/恢复前台 Service，
 * 以及把 ChunkJobState 映射为契约 BgStatus（running 进度由 Router 统一夹取 [0,99]）。
 */
class ChunkedBgDownloader(private val ctx: Context) : BgDownloader {
    private val app = ctx.applicationContext
    private val store = PrefsChunkStateStore(app)

    init {
        // 冷启动主动拉起在途 job：保证 statusForVersion() 进程重启后仍能查到进度。
        resumeIfNeeded()
    }

    override fun targetFile(version: String): File = ApkInstaller.targetFile(app, version)

    /** 同 sourceUrl 的在途任务 id（Router 去重第二优先，按 sourceUrl 精确匹配）。 */
    override fun findActive(sourceUrl: String): Long? =
        store.activeJobs().firstOrNull { it.sourceUrl == sourceUrl && !it.isStale() }?.jobId

    /**
     * 新任务：取消旧 id、清残包与分片、写入新 job、拉起前台 Service。
     * enqueue 抛异常时 Router 会返回 {ok:false}/502 → 前端自动回退旧 save-apk 流式。
     */
    override fun enqueue(sourceUrl: String, version: String, title: String, desc: String): Long {
        val oldId = store.load(version)?.jobId ?: 0L
        if (oldId > 0L) cancel(oldId)
        clearTarget(version)

        val jobId = stableJobId(version)
        val job = ChunkJobState(
            version = version,
            sourceUrl = sourceUrl,
            mirrors = DownloadMirror.DEFAULT_MIRRORS,
            total = -1L,
            concurrency = 1,
            jobId = jobId,
            status = ChunkStates.PROBING,
            updatedAt = System.currentTimeMillis(),
        )
        store.save(job)
        remember(version, jobId)
        startService(job)
        return jobId
    }

    override fun status(id: Long, version: String): BgStatus {
        val job = store.load(version) ?: return BgStatus(state = BgStates.MISSING)
        if (id > 0L && job.jobId != id) return BgStatus(state = BgStates.MISSING)
        return ChunkStatusMapper.map(job, targetFile(version).name)
    }

    override fun statusForVersion(version: String): BgStatus {
        val job = store.load(version) ?: return BgStatus(state = BgStates.MISSING)
        return status(job.jobId, version)
    }

    /** 版本记忆的在途 id；完成/失败/被取消都返回 null，与旧实现语义一致。 */
    override fun activeIdForVersion(version: String): Long? =
        store.load(version)?.takeIf { it.isActive() && !it.isStale() }?.jobId

    override fun cancel(id: Long) {
        val job = store.load(idVersion(id)) ?: store.activeJobs().firstOrNull { it.jobId == id }
            ?: return
        store.save(job.copy(
            status = ChunkStates.FAILED,
            reason = "已取消",
            updatedAt = System.currentTimeMillis(),
        ))
        val intent = Intent(app, ChunkDownloadService::class.java)
        runCatching { app.stopService(intent) }
    }

    override fun clearTarget(version: String) {
        runCatching { targetFile(version).delete() }
        val base = app.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: app.cacheDir
        runCatching { File(File(base, "tg_chunks"), version).deleteRecursively() }
        store.clear(version)
    }

    override fun remember(version: String, id: Long) {
        val job = store.load(version) ?: ChunkJobState(
            version = version,
            sourceUrl = "",
            jobId = id,
            status = ChunkStates.PROBING,
            updatedAt = System.currentTimeMillis(),
        )
        store.save(job.copy(jobId = id))
    }

    /** App 冷启动 / WebView 重建时调用：有在途 job 就拉起 Service 恢复。 */
    fun resumeIfNeeded() {
        val version = store.activeVersion() ?: return
        val job = store.load(version) ?: return
        if (job.isStale()) {
            // 上次进程留下的是僵尸 job：显式转失败，避免「复用」后永远 running。
            store.save(job.copy(
                status = ChunkStates.FAILED,
                reason = "上次下载中断，请重新更新",
                updatedAt = System.currentTimeMillis(),
            ))
            return
        }
        startService(job)
    }

    private fun startService(job: ChunkJobState) {
        val (size, sha) = ChunkMeta.bundledExpected(app)
        val intent = Intent(app, ChunkDownloadService::class.java).apply {
            putExtra(ChunkDownloadService.EXTRA_VERSION, job.version)
            putExtra(ChunkDownloadService.EXTRA_SOURCE, job.sourceUrl)
            putExtra(ChunkDownloadService.EXTRA_JOB_ID, job.jobId)
            putExtra(ChunkDownloadService.EXTRA_EXPECTED_SIZE, size)
            putExtra(ChunkDownloadService.EXTRA_EXPECTED_SHA, sha)
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                app.startForegroundService(intent)
            } else {
                app.startService(intent)
            }
        } catch (e: Exception) {
            // Android 12+ 后台启动前台服务被拒时，若只保留 store 里的在途状态，
            // 前端查询会永远拿到 running。必须显式转失败，让用户能重新点更新。
            store.save(job.copy(
                status = ChunkStates.FAILED,
                reason = "后台下载未能启动：${e.message ?: e.javaClass.simpleName}",
                updatedAt = System.currentTimeMillis(),
            ))
        }
    }

    /** 与 Router 的镜像稳定选择无关：jobId 只由 version 派生，永不自行 rotate。 */
    private fun stableJobId(version: String): Long {
        val h = version.hashCode().toLong() and Long.MAX_VALUE
        return if (h <= 0L) h + 1L else h
    }

    private fun idVersion(id: Long): String {
        store.activeJobs().firstOrNull { it.jobId == id }?.let { return it.version }
        // store 未暴露按 id 全量查询时用 activeVersion 再兜一层。
        return store.activeVersion().orEmpty()
    }

}

/**
 * ChunkJobState → BgStatus 的纯映射，单测可直接构造 state 验证契约：
 * running 永不给 100，success 才 100，total 未知给 -1，失败带 reason。
 * verified 由 Router 用 apkFileValid 再算一次，这里恒 false 不影响契约。
 */
internal object ChunkStatusMapper {
    fun map(job: ChunkJobState, name: String): BgStatus {
        val bytes = job.downloadedBytes
        val total = if (job.total > 0L) job.total else -1L
        return when (job.status) {
            ChunkStates.SUCCESS -> BgStatus(
                state = BgStates.SUCCESS,
                progress = 100,
                bytes = bytes,
                total = total,
                name = name,
            )
            ChunkStates.FAILED -> BgStatus(
                state = BgStates.FAILED,
                progress = -1,
                bytes = bytes,
                total = total,
                reason = job.reason.ifBlank { "下载失败" },
                name = name,
            )
            else -> {
                // 在途但超过 STALE_MS 无进度落盘 → 报失败而不是 running，
                // 否则前端轮询永远停在「后台下载中」，用户也不知道该重试。
                val stale = job.isStale()
                BgStatus(
                    state = if (stale) BgStates.FAILED else BgStates.RUNNING,
                    progress = if (stale) -1 else if (total > 0L) {
                        (bytes * 100L / total).coerceIn(0L, 99L).toInt()
                    } else {
                        -1
                    },
                    bytes = bytes,
                    total = total,
                    reason = if (stale) "下载长时间无进展，请重新下载" else "",
                    name = name,
                )
            }
        }
    }
}
