package com.talkghost.reader.proxy

import android.app.Service
import android.content.Intent
import android.os.Build
import android.os.Environment
import android.os.IBinder
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Semaphore
import java.util.concurrent.ThreadFactory
import java.util.concurrent.TimeUnit
import java.util.concurrent.ExecutorService
import java.util.concurrent.atomic.AtomicLong

/**
 * 多线程分块下载的前台 Service（默认主进程，与 ProxyServer/Router 共享同一份状态存储）。
 *
 * 生命周期要点：
 * - START_STICKY + 每片 .part 落盘 → 进程被杀后由系统重建并从断点续传；
 * - 固定通知 id 全程一条，完成原地升级为「点击安装」后 stopForeground(DETACH)；
 * - 协调器单线程负责采样、降级、进度上报与组装校验，工作线程只更新自己片的内存态。
 */
class ChunkDownloadService : Service() {

    private lateinit var store: ChunkStateStore
    private lateinit var notifier: DownloadNotifier
    private lateinit var fetcher: ChunkHttpFetcher
    private lateinit var executor: ExecutorService
    private lateinit var coordinator: ScheduledExecutorService

    @Volatile
    private var state: ChunkJobState? = null
    /** 与 worker 共享的片快照：协调器写完 state 必须同步回这里，失败重入队才能领到最新 bytesDone。 */
    private var pieces: MutableList<PieceState> = CopyOnWriteArrayList()
    private var cursor: AtomicLong = AtomicLong(0L)
    private var permits: Semaphore = Semaphore(1)
    private var permitTotal: Int = 1
    private var desiredPermits: Int = 1
    private var guard: SpeedGuard? = null
    private val workers = mutableListOf<ChunkWorker>()

    /** 工作线程上报的窗口流量；协调器 getAndSet(0) 取走。 */
    private val pendingBytes = AtomicLong(0L)
    private var lastSampleAt: Long = 0L
    private var sampleTask: ScheduledFuture<*>? = null
    private var failureRounds: Int = 0
    private var expectedSize: Long = 0L
    private var expectedSha: String = ""

    override fun onCreate() {
        super.onCreate()
        store = PrefsChunkStateStore(applicationContext)
        notifier = DownloadNotifier(applicationContext)
        fetcher = ChunkHttpFetcher()
        val factory = ThreadFactory { r -> Thread(r, "tg-chunk-worker").apply { isDaemon = false } }
        executor = Executors.newFixedThreadPool(SpeedDecider.MAX_CONCURRENCY, factory)
        coordinator = Executors.newSingleThreadScheduledExecutor { r ->
            Thread(r, "tg-chunk-coordinator").apply { isDaemon = true }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val version = intent?.getStringExtra(EXTRA_VERSION)
            ?.takeIf { it.isNotBlank() }
            ?: store.activeVersion()
        if (version.isNullOrBlank()) {
            stopSelf()
            return START_STICKY
        }
        expectedSize = intent?.getLongExtra(EXTRA_EXPECTED_SIZE, 0L) ?: 0L
        expectedSha = intent?.getStringExtra(EXTRA_EXPECTED_SHA).orEmpty()
        // START_STICKY 重建时 intent 为 null：从内置 version.json 重新取校验参数，
        // 保证重组后仍走同一把 apkFileValid 尺子（size 缺失时退回探测到的 total）。
        if (expectedSize <= 0L || expectedSha.isBlank()) {
            val (bundledSize, bundledSha) = ChunkMeta.bundledExpected(applicationContext)
            if (expectedSize <= 0L) expectedSize = bundledSize
            if (expectedSha.isBlank()) expectedSha = bundledSha
        }

        val current = state
        if (current != null && current.version == version && current.isActive()) {
            // 僵尸 job（worker 已退出 / 前台服务被拒）必须转成失败态，
            // 否则 statusForVersion 永远回报 running，前端无限显示「下载中」。
            // 用落盘状态的 updatedAt 判定（内存副本不会随 save 刷新时间戳）。
            if (!(store.load(version)?.isStale() ?: current.isStale())) return START_STICKY
            failJob("下载长时间无进展，请重新下载")
            return START_STICKY
        }

        startForeground(
            DownloadNotifier.NOTIFICATION_ID,
            notifier.initial(version, pct = 0, bytes = 0L),
        )
        try {
            restoreOrStart(version, intent?.getStringExtra(EXTRA_SOURCE).orEmpty())
        } catch (e: Exception) {
            failJob("下载启动失败：${e.message ?: e.javaClass.simpleName}")
        }
        return START_STICKY
    }

    override fun onBind(intent: Intent): IBinder? = null

    override fun onDestroy() {
        workers.forEach { it.cancel() }
        workers.clear()
        sampleTask?.cancel(false)
        sampleTask = null
        executor.shutdownNow()
        coordinator.shutdownNow()
        stopForegroundCompat()
        super.onDestroy()
    }

    /**
     * 恢复或新建任务：
     * 1) 已有 job 且探测/总长有效 → 直接按落盘的并发数重建线程池，跳过探测；
     * 2) 新 job → 预检 1 字节 → 探测 256KB → SpeedDecider 决策并发 → 规划分片；
     * 3) 预检 200 / 无结论 → 强制单块单线程（仍在 Service 内，保活/通知统一）。
     */
    private fun restoreOrStart(version: String, sourceFromIntent: String) {
        val saved = store.load(version)
        var job = saved ?: run {
            val source = sourceFromIntent.takeIf { it.isNotBlank() } ?: run {
                failJob("下载记录已丢失，请重新下载")
                return
            }
            ChunkJobState(
                version = version,
                sourceUrl = source,
                mirrors = DownloadMirror.DEFAULT_MIRRORS,
                jobId = version.hashCode().toLong() and Long.MAX_VALUE,
                status = ChunkStates.PROBING,
                updatedAt = System.currentTimeMillis(),
            )
        }

        var parts = ChunkPlanner.mergeWithSaved(
            ChunkPlanner.plan(job.total, job.concurrency),
            job.pieces,
        )
        val needProbe = job.total <= 0L || job.probeRateBps <= 0L || parts.isEmpty()

        if (needProbe) {
            val (code, total) = fetcher.preflight(job.sourceUrl, job.mirrors)
            if (code !in 200..299) {
                failJob("镜像不可达（HTTP $code）")
                return
            }
            val preflightConcurrency = SpeedDecider.decideFromPreflight(code, total)
            if (preflightConcurrency == 1 || total <= 0L) {
                // 200 / 长度未知：单块流式，覆盖整段（end 为 Long.MAX_VALUE-1 时读到 EOF 即停）。
                val single = PieceState(index = 0, start = 0L, end = if (total > 0L) total - 1L else Long.MAX_VALUE - 1L)
                job = job.copy(
                    total = if (total > 0L) total else -1L,
                    pieceSize = if (total > 0L) total else Long.MAX_VALUE,
                    concurrency = 1,
                    probeRateBps = 0L,
                    probeReliable = false,
                    status = ChunkStates.DOWNLOADING,
                )
                parts = ChunkPlanner.mergeWithSaved(listOf(single), job.pieces)
            } else {
                val dir = partDir(version)
                if (!dir.exists() && !dir.mkdirs()) {
                    failJob("无法创建下载缓存目录")
                    return
                }
                val part0 = File(dir, "0000.part")
                var raf: RandomAccessFile? = null
                val probe = try {
                    raf = RandomAccessFile(part0, "rw")
                    raf.seek(0L)
                    fetcher.probe(
                        job.sourceUrl, "", SpeedDecider.PROBE_BYTES, SpeedDecider.PROBE_TIMEOUT_MS,
                    ) { buf, n -> raf.write(buf, 0, n) }
                } finally {
                    try { raf?.close() } catch (_: IOException) { }
                }
                val rate = SpeedDecider.probeRate(probe.bytes, probe.elapsedMs)
                val decided = if (rate > 0L) {
                    SpeedDecider.decide(probe.bytes, probe.elapsedMs)
                } else {
                    // 探测无结论：保守退到 1，与契约表一致。
                    1
                }
                job = job.copy(
                    total = if (probe.total > 0L) probe.total else total,
                    concurrency = decided,
                    probeRateBps = rate,
                    probeReliable = rate > 0L,
                    pieceSize = ChunkPlanner.pieceSize(if (probe.total > 0L) probe.total else total, decided),
                    status = ChunkStates.DOWNLOADING,
                )
                parts = ChunkPlanner.mergeWithSaved(
                    ChunkPlanner.plan(job.total, decided),
                    job.pieces,
                ).map { p ->
                    // 探测读到的 256KB 就是 0 片真实字节，直接记入进度，净额外流量为 0。
                    if (p.index == 0 && p.bytesDone == 0L && probe.bytes > 0L) {
                        p.copy(bytesDone = probe.bytes, status = PieceStates.PENDING)
                    } else {
                        p
                    }
                }
            }
        } else {
            job = job.copy(status = ChunkStates.DOWNLOADING)
        }

        if (parts.isEmpty()) {
            failJob("分片规划失败")
            return
        }
        job = job.copy(pieces = parts.associateBy { it.index }, updatedAt = System.currentTimeMillis())
        store.save(job)
        state = job
        this.pieces = CopyOnWriteArrayList(parts)
        startWorkers(job)
        scheduleSampling()
        notifierProgress(job)
    }

    private fun startWorkers(job: ChunkJobState) {
        cursor = AtomicLong(0L)
        permits = Semaphore(job.concurrency.coerceIn(1, SpeedDecider.MAX_CONCURRENCY))
        permitTotal = job.concurrency.coerceIn(1, SpeedDecider.MAX_CONCURRENCY)
        desiredPermits = permitTotal
        guard = SpeedGuard(job.concurrency, job.probeRateBps)
        lastSampleAt = System.currentTimeMillis()
        pendingBytes.set(0L)
        failureRounds = 0

        val dir = partDir(job.version)
        repeat(SpeedDecider.MAX_CONCURRENCY) {
            val worker = ChunkWorker(
                fetcher = fetcher,
                store = store,
                version = job.version,
                sourceUrl = job.sourceUrl,
                mirrors = job.mirrors,
                pieces = pieces,
                cursor = cursor,
                permits = permits,
                partDir = dir,
                onProgress = { piece, delta -> onWorkerProgress(piece, delta) },
                onPieceDone = { done -> onPieceCompleted(done) },
                onPieceFailed = { failed, reason -> onPieceFailed(failed, reason) },
            )
            workers.add(worker)
            executor.execute(worker)
        }
    }

    private fun scheduleSampling() {
        sampleTask?.cancel(false)
        sampleTask = coordinator.scheduleAtFixedRate(
            { sampleAndAdjust() },
            SpeedDecider.SAMPLE_MS,
            SpeedDecider.SAMPLE_MS,
            TimeUnit.MILLISECONDS,
        )
    }

    /** 协调器回调：合并工作线程的片进度快照，累计窗口流量（串行，无锁竞争）。 */
    private fun onWorkerProgress(piece: PieceState, delta: Long) {
        coordinator.execute {
            val cur = state ?: return@execute
            val merged = cur.pieces.toMutableMap()
            merged[piece.index] = piece
            state = cur.copy(pieces = merged)
            syncSnapshot(piece)
            if (delta > 0L) pendingBytes.addAndGet(delta)
        }
    }

    private fun onPieceCompleted(done: PieceState) {
        coordinator.execute {
            val cur = state ?: return@execute
            val merged = cur.pieces.toMutableMap()
            merged[done.index] = done
            state = cur.copy(pieces = merged)
            syncSnapshot(done)
            store.updatePiece(cur.version, done)
            if (allPiecesDone(state ?: return@execute)) assembleAndVerify()
        }
    }

    /** 单片三次重试仍失败：先降级为单线程续跑（复用已完成片），再失败则整单失败走 L3。 */
    private fun onPieceFailed(failed: PieceState, reason: String) {
        coordinator.execute {
            val cur = state ?: return@execute
            failureRounds += 1
            val merged = cur.pieces.toMutableMap()
            // 只改状态/镜像，保留协调器里最新的 bytesDone（失败前可能刚刚上报过进度）。
            val existing = merged[failed.index] ?: failed
            merged[failed.index] = existing.copy(
                status = PieceStates.PENDING,
                mirrorHost = failed.mirrorHost,
            )
            state = cur.copy(pieces = merged)
            syncSnapshot(merged[failed.index]!!)
            store.updatePiece(cur.version, merged[failed.index]!!)

            if (!cur.downgraded) {
                applyConcurrency(1)
                // 关键：L2 降级必须同步进 guard，否则下一个采样窗口会用 guard 旧值（4）回升。
                guard?.forceDowngradeTo1()
                state = state!!.copy(
                    concurrency = 1,
                    downgraded = true,
                    downs = guard?.downs ?: (cur.downs + 1),
                    reason = "L2 单线程续传：$reason",
                )
                store.save(state!!)
            } else if (failureRounds >= MAX_FAILURE_ROUNDS) {
                // 原阈值 pieces.size*2（16 片=32 轮）配合 3 次重试 × 25s 超时可达 40 分钟，
                // 期间状态一直是 running。收敛到固定上限，尽快给出可重试的失败态。
                failJob("全部分片重试失败：$reason")
                return@execute
            }
            // 让失败片重新入队；done 片会被 worker 直接跳过。
            cursor.set(0L)
        }
    }

    /** 每 SAMPLE_MS 汇总聚合速率，与探测基准比较：连续两窗口慢 → 降级，且降级后不回升。 */
    private fun sampleAndAdjust() {
        val cur = state ?: return
        if (!cur.isActive()) return
        val now = System.currentTimeMillis()
        val delta = pendingBytes.getAndSet(0L)
        if (lastSampleAt > 0L) {
            val elapsedMs = (now - lastSampleAt).coerceAtLeast(1L)
            val aggregateRate = delta * 1000L / elapsedMs
            val g = guard
            if (g != null && g.probeRateBps > 0L) {
                // state 是降级的权威来源： restart / L2 若只落在 state 上，先校正 guard 再采样。
                if (cur.downgraded) g.syncFromSaved(cur.concurrency, true, cur.downs)
                val next = g.observe(aggregateRate)
                if (next != desiredPermits || g.downgraded != cur.downgraded) {
                    applyConcurrency(next)
                    state = cur.copy(
                        concurrency = next,
                        downgraded = g.downgraded,
                        downs = g.downs,
                    )
                    store.save(state!!)
                }
            }
            // 单块/无基准路径也要持续刷新通知进度，不能只在有基准时更新。
            notifierProgress(state ?: cur)
        }
        lastSampleAt = now
        val latest = state ?: return
        if (pieces.isNotEmpty() && allPiecesDone(latest)) assembleAndVerify()
    }

    /** 调整 Semaphore 总许可数；正在跑的片不中断，只影响后续领片。 */
    private fun applyConcurrency(target: Int) {
        desiredPermits = target.coerceIn(1, SpeedDecider.MAX_CONCURRENCY)
        while (permitTotal < desiredPermits) {
            permits.release()
            permitTotal += 1
        }
        while (permitTotal > desiredPermits && permits.tryAcquire()) {
            permitTotal -= 1
        }
        // 拿不到的 permit 由持有人在片结束时归还，下一次采样继续收敛。
    }

    /** 协调器状态 → worker 共享快照；失败重入队时才能拿到最新 bytesDone / 状态。 */
    private fun syncSnapshot(piece: PieceState) {
        val i = pieces.indexOfFirst { it.index == piece.index }
        if (i >= 0) pieces[i] = piece
    }

    private fun allPiecesDone(job: ChunkJobState): Boolean =
        job.pieces.isNotEmpty() && job.pieces.values.all { it.status == PieceStates.DONE }

    /** 按序号拼接 NNNN.part → assembling.tmp → promoteApk → apkFileValid（唯一校验标准）。 */
    private fun assembleAndVerify() {
        val cur = state ?: return
        if (cur.status != ChunkStates.DOWNLOADING && cur.status != ChunkStates.ASSEMBLING) return
        state = cur.copy(status = ChunkStates.ASSEMBLING)
        sampleTask?.cancel(false)

        val dir = partDir(cur.version)
        val tmp = File(dir, "assembling.tmp")
        val target = ApkInstaller.targetFile(applicationContext, cur.version)
        val size = expectedSize.takeIf { it > 0L } ?: cur.total
        try {
            if (target.parentFile?.exists() == false) target.parentFile?.mkdirs()
            FileOutputStream(tmp).use { out ->
                pieces.sortedBy { it.index }.forEach { p ->
                    val part = File(dir, String.format(java.util.Locale.ROOT, "%04d.part", p.index))
                    if (!part.exists()) throw IOException("分片 ${p.index} 丢失")
                    val buf = ByteArray(CHUNK_BUFFER)
                    java.io.FileInputStream(part).use { input ->
                        while (true) {
                            val n = input.read(buf)
                            if (n < 0) break
                            out.write(buf, 0, n)
                        }
                    }
                }
            }
            if (!promoteApk(tmp, target)) throw IOException("安装包落盘失败")
            if (!ApkInstaller.valid(target, size, expectedSha)) {
                cleanChunks(dir)
                failJob("安装包校验失败")
                return
            }
            workers.forEach { it.cancel() }
            executor.shutdownNow()
            state = state!!.copy(status = ChunkStates.SUCCESS, updatedAt = System.currentTimeMillis())
            store.save(state!!)
            notifier.complete(cur.version, target)
            stopForegroundCompat()
            stopSelf()
        } catch (e: Exception) {
            cleanChunks(dir)
            failJob("组装失败：${e.message ?: e.javaClass.simpleName}")
        }
    }

    private fun failJob(reason: String) {
        sampleTask?.cancel(false)
        workers.forEach { it.cancel() }
        executor.shutdownNow()
        val cur = state
        if (cur != null) {
            state = cur.copy(status = ChunkStates.FAILED, reason = reason, updatedAt = System.currentTimeMillis())
            store.save(state!!)
            notifier.failed(cur.version, reason)
        }
        stopForegroundCompat()
        stopSelf()
    }

    private fun notifierProgress(job: ChunkJobState) {
        val bytes = job.downloadedBytes
        val pct = if (job.total > 0L) {
            (bytes * 100L / job.total).coerceIn(0L, 99L).toInt()
        } else {
            -1
        }
        notifier.progress(job.version, pct, bytes)
    }

    private fun partDir(version: String): File {
        val base = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: cacheDir
        return File(File(base, "tg_chunks"), version)
    }

    private fun cleanChunks(dir: File) {
        dir.listFiles()?.forEach { runCatching { it.delete() } }
        runCatching { dir.delete() }
    }

    private fun stopForegroundCompat() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(Service.STOP_FOREGROUND_DETACH)
            } else {
                @Suppress("DEPRECATION")
                stopForeground(false)
            }
        } catch (_: Exception) { /* 未处于前台时忽略 */ }
    }

    companion object {
        const val EXTRA_VERSION = "tg_chunk_version"
        const val EXTRA_SOURCE = "tg_chunk_source"
        const val EXTRA_JOB_ID = "tg_chunk_job_id"
        const val EXTRA_EXPECTED_SIZE = "tg_chunk_expected_size"
        const val EXTRA_EXPECTED_SHA = "tg_chunk_expected_sha"
        private const val CHUNK_BUFFER: Int = 64 * 1024
        /** 单片三次重试算一轮；最多 6 轮后明确失败，不让用户无限等待。 */
        private const val MAX_FAILURE_ROUNDS: Int = 6
    }
}
