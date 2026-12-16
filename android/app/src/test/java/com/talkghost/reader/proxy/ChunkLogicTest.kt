package com.talkghost.reader.proxy

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 分块下载纯逻辑单测（无 Android 环境）：
 * 测速阈值、分片边界、聚合速率守卫完整状态序列、断点续传合并、200 覆盖策略、降级链入口。
 */
class ChunkLogicTest {

    /** 内存 Store：模拟进程重启时只换实例、共享同一份 backing map（active 指针从持久化数据推导）。 */
    private class MemoryStore(
        private val backing: MutableMap<String, ChunkJobState> = mutableMapOf(),
    ) : ChunkStateStore {
        override fun load(version: String): ChunkJobState? = backing[version]
        override fun save(state: ChunkJobState) { backing[state.version] = state }
        override fun updatePiece(version: String, piece: PieceState) {
            val job = backing[version] ?: return
            backing[version] = job.copy(pieces = job.pieces + (piece.index to piece))
        }
        override fun clear(version: String) { backing.remove(version) }
        override fun activeVersion(): String? =
            backing.values.firstOrNull { it.isActive() }?.version
        override fun activeJobs(): List<ChunkJobState> = backing.values.filter { it.isActive() }
    }

    // ---------- SpeedDecider.decide：探测速率 → 并发数 ----------

    @Test
    fun decideThresholds() {
        val m = 1024L * 1024L
        assertEquals(1, SpeedDecider.decide(4L * m, 1000L))   // 4MB/s ≥ 3MB/s → 1
        assertEquals(1, SpeedDecider.decide(3L * m, 1000L))   // 边界 3MB/s → 1
        assertEquals(2, SpeedDecider.decide(3L * m - 1L, 1000L)) // 略低于 3MB/s → 2
        assertEquals(2, SpeedDecider.decide(1L * m, 1000L))   // 边界 1MB/s → 2
        assertEquals(2, SpeedDecider.decide(2L * m, 1000L))   // 1–3MB/s → 2
        assertEquals(4, SpeedDecider.decide(1L * m - 1L, 1000L)) // 略低于 1MB/s → 4
        assertEquals(4, SpeedDecider.decide(256L * 1024L, 3000L)) // 0.085MB/s → 4
        // 无结论保守退 1
        assertEquals(1, SpeedDecider.decide(0L, 1000L))
        assertEquals(1, SpeedDecider.decide(256L * 1024L, 0L))
        assertEquals(1, SpeedDecider.decide(-1L, 1000L))
    }

    @Test
    fun preflight200ForcesSingleThread() {
        val total = 137_801_312L
        assertEquals(1, SpeedDecider.decideFromPreflight(200, total))
        assertEquals(1, SpeedDecider.decideFromPreflight(206, -1L))
        assertEquals(4, SpeedDecider.decideFromPreflight(206, total))
    }

    // ---------- ChunkPlanner：137MB / 4 并发 → 约 16 片 ----------

    @Test
    fun plan137MbWithFourThreads() {
        val total = 137_801_312L
        val size = ChunkPlanner.pieceSize(total, 4)
        assertTrue("pieceSize 应在 [4MB,16MB]，实际=$size", size >= 4L * 1024 * 1024 && size <= 16L * 1024 * 1024)
        val pieces = ChunkPlanner.plan(total, 4)
        assertEquals(16, pieces.size)
        assertEquals(0L, pieces.first().start)
        assertEquals(total - 1L, pieces.last().end)
        assertEquals(total, pieces.sumOf { it.length })
        assertTrue(ChunkPlanner.coversTotal(pieces, total))
        for (i in 1 until pieces.size) assertEquals(pieces[i - 1].end + 1L, pieces[i].start)
    }

    @Test
    fun plannerClampAndBoundary() {
        val mb = 1024L * 1024L
        // 小于 4MB 保底：只建一片，end 不超过 total-1
        val small = ChunkPlanner.plan(1L * mb, 4)
        assertEquals(1, small.size)
        assertEquals(4L * mb, ChunkPlanner.pieceSize(1L * mb, 4))
        assertEquals(1L * mb - 1L, small[0].end)

        // 12MB / 1 并发 → 3 片（每片 4MB 保底）
        val three = ChunkPlanner.plan(12L * mb, 1)
        assertEquals(3, three.size)
        assertEquals(12L * mb, three.sumOf { it.length })

        // 上限 clamp：1GB / 1 并发 → 16MB/片
        assertEquals(16L * mb, ChunkPlanner.pieceSize(1024L * mb, 1))

        // 非整除末片边界：5MB+123 / 4MB 保底 → 4MB + (1MB+123)
        val odd = ChunkPlanner.plan(5L * mb + 123L, 1)
        assertEquals(2, odd.size)
        assertEquals(1L * mb + 123L, odd.last().length)
        assertEquals(5L * mb + 123L, odd.sumOf { it.length })

        // total 未知 / 0 → 空规划（走单块流式）
        assertTrue(ChunkPlanner.plan(0L, 4).isEmpty())
        assertTrue(ChunkPlanner.plan(-1L, 4).isEmpty())
        assertFalse(ChunkPlanner.coversTotal(emptyList(), total = 1L))
    }

    // ---------- ★ 核心：聚合速率守卫完整状态序列 ----------

    @Test
    fun guardLocalProxySlowSequence_fourToOneWithinTwoWindows() {
        val m = 1024L * 1024L
        // 探测 0.15MB/s → 按决策表选 4（本地代理实测场景）
        val probeBytes = (0.15 * m).toLong()
        val probeRate = SpeedDecider.probeRate(probeBytes, 1000L)
        val initial = SpeedDecider.decide(probeBytes, 1000L)
        assertEquals(4, initial)
        assertTrue(probeRate in 157_000L..157_300L)

        val guard = SpeedGuard(initial, probeRate)
        val aggregate = SpeedDecider.probeRate((0.10 * m).toLong(), 1000L) // 0.10MB/s，约 66% 基准

        // 窗口 1（3s）：连续窗口不足 2，仍保持 4
        assertEquals(4, guard.observe(aggregate))
        assertFalse(guard.downgraded)
        // 窗口 2（6s）：严重低于 75% 基准 → 直接退回 1
        assertEquals(1, guard.observe(aggregate))
        assertTrue(guard.downgraded)
        assertEquals(1, guard.downs)

        // 即便后续聚合速率恢复到基准 3 倍，降级后绝不回升
        val fast = probeRate * 3L
        assertEquals(1, guard.observe(fast))
        assertEquals(1, guard.observe(fast))
        assertEquals(1, guard.observe(fast))
        assertEquals(1, guard.concurrency)
        assertEquals(1, guard.downs)
    }

    @Test
    fun guardMildSlowDowngradesStepwiseAndNeverRebounds() {
        val m = 1024L * 1024L
        val probeRate = (0.9 * m).toLong()          // 0.9MB/s
        val mildSlow = (0.8 * m).toLong()           // 约 88.8%：慢但不严重 → 逐级减半
        val guard = SpeedGuard(4, probeRate)

        assertEquals(4, guard.observe(mildSlow))   // 窗口 1
        assertEquals(2, guard.observe(mildSlow))   // 窗口 2 → 4/2
        assertEquals(2, guard.observe(mildSlow))   // 窗口 3
        assertEquals(1, guard.observe(mildSlow))   // 窗口 4 → 2/2
        assertTrue(guard.downgraded)
        assertEquals(1, guard.observe(probeRate * 4L))
        assertEquals(1, guard.observe(probeRate * 4L))
        assertEquals(1, guard.concurrency)
    }

    @Test
    fun guardUpgradeOnlyBeforeAnyDowngradeAndCapsAtMax() {
        val m = 1024L * 1024L
        val probeRate = (1.5 * m).toLong()
        val guard = SpeedGuard(2, probeRate)
        val fast = probeRate * 3L
        assertEquals(2, guard.observe(fast))
        assertEquals(3, guard.observe(fast))       // 两窗口 >140% → +1
        repeat(10) { guard.observe(fast) }
        assertEquals(SpeedDecider.MAX_CONCURRENCY, guard.concurrency)
        assertFalse(guard.downgraded)
    }

    @Test
    fun guardIgnoresSingleWindowAndZeroRate() {
        val m = 1024L * 1024L
        val probeRate = (0.15 * m).toLong()
        val guard = SpeedGuard(4, probeRate)
        val slow = (0.10 * m).toLong()
        assertEquals(4, guard.observe(slow))       // 只有一个慢窗口
        assertEquals(4, guard.observe(0L))         // 无字节窗口不计入
        assertEquals(4, guard.observe(slow))       // 中间被 0 打断，重新计数
        assertEquals(4, guard.concurrency)

        // 无探测基准时守卫完全不动作
        val noBaseline = SpeedGuard(4, 0L)
        assertEquals(4, noBaseline.observe(1L))
        assertEquals(4, noBaseline.observe(1L))
    }

    @Test
    fun guardL2ForcedDowngradeIsPermanent() {
        // QA Round 1 复现：onPieceFailed 触发 L2 后，下一窗口 80% 基准不得把并发拉回 4。
        val baseline = 150_000L
        val guard = SpeedGuard(4, baseline)
        guard.forceDowngradeTo1()
        assertEquals(1, guard.concurrency)
        assertTrue(guard.downgraded)
        assertEquals(1, guard.downs)

        assertEquals(1, guard.observe(120_000L)) // 80% 基准，普通速率
        assertEquals(1, guard.observe(120_000L))
        assertEquals(1, guard.observe(baseline * 3L)) // 即便 3 倍速也不回升
        assertEquals(1, guard.observe(baseline * 3L))
        assertEquals(1, guard.concurrency)
        assertTrue(guard.downgraded)
        assertEquals(1, guard.downs)
    }

    @Test
    fun guardSyncFromSavedStateNeverRebounds() {
        // 进程重启 / state 先于 guard 降级：以 state 为准校正，downs 只增不减。
        val baseline = 150_000L
        val guard = SpeedGuard(4, baseline)
        guard.syncFromSaved(1, savedDowngraded = true, savedDowns = 2)
        assertEquals(1, guard.concurrency)
        assertTrue(guard.downgraded)
        assertEquals(2, guard.downs)
        repeat(4) { assertEquals(1, guard.observe(baseline * 4L)) }
        assertEquals(1, guard.concurrency)
        assertEquals(2, guard.downs)

        // 非降级 state 不得反向清掉 guard 的降级记忆（但也不允许回升）。
        guard.syncFromSaved(4, savedDowngraded = false, savedDowns = 0)
        assertEquals(1, guard.concurrency)
        assertTrue(guard.downgraded)
        assertEquals(2, guard.downs)
    }

    // ---------- 断点续传 ----------

    @Test
    fun resumeOnlyIncompletePiecesAreRequeued() {
        val m = 1024L * 1024L
        val total = 12L * m
        val planned = ChunkPlanner.plan(total, 1)
        assertEquals(3, planned.size)
        val saved = mapOf(
            0 to planned[0].copy(bytesDone = 4L * m, status = PieceStates.DONE),
            1 to planned[1].copy(bytesDone = 100L, status = PieceStates.DOWNLOADING),
            2 to planned[2].copy(bytesDone = 0L, status = PieceStates.PENDING),
        )
        val merged = ChunkPlanner.mergeWithSaved(planned, saved)

        assertEquals(PieceStates.DONE, merged[0].status)
        assertEquals(4L * m, merged[0].bytesDone)
        assertEquals(PieceStates.PENDING, merged[1].status) // downloading → 重新入队
        assertEquals(100L, merged[1].bytesDone)            // 但保留已写字节
        assertEquals(PieceStates.PENDING, merged[2].status)
        assertEquals(1, ChunkPlanner.completedCount(merged))

        // 模拟进程重启：新 Store 实例共享 backing，activeVersion / jobId 都还在
        val backing = mutableMapOf<String, ChunkJobState>()
        val store1 = MemoryStore(backing)
        val job = ChunkJobState(
            version = "3.4.3", sourceUrl = "https://gh-proxy.com/x.apk",
            total = total, concurrency = 1, jobId = 98765L,
            status = ChunkStates.DOWNLOADING,
            pieces = merged.associateBy { it.index },
        )
        store1.save(job)
        val store2 = MemoryStore(backing) // 重启后新建
        assertEquals("3.4.3", store2.activeVersion())
        assertEquals(98765L, store2.load("3.4.3")?.jobId)
        assertEquals(3, store2.load("3.4.3")?.pieces?.size)
        assertEquals(PieceStates.DONE, store2.load("3.4.3")?.pieces?.get(0)?.status)
        assertEquals(100L, store2.load("3.4.3")?.pieces?.get(1)?.bytesDone)
    }

    @Test
    fun storeClearsActiveVersionOnTerminalState() {
        val backing = mutableMapOf<String, ChunkJobState>()
        val store = MemoryStore(backing)
        val job = ChunkJobState(version = "3.4.3", sourceUrl = "u", jobId = 1L, status = ChunkStates.DOWNLOADING)
        store.save(job)
        assertEquals("3.4.3", store.activeVersion())
        store.save(job.copy(status = ChunkStates.SUCCESS))
        assertEquals(null, store.activeVersion())
        assertFalse(store.activeJobs().isNotEmpty())
    }

    @Test
    fun staleJobRequiresFreshProgressAndPositiveTimestamp() {
        val now = System.currentTimeMillis()
        val job = ChunkJobState(
            version = "3.4.5", sourceUrl = "https://cos/x.apk",
            status = ChunkStates.DOWNLOADING, updatedAt = now - 1000L,
        )
        assertFalse(job.isStale(now))
        assertTrue(job.isStale(now + ChunkJobState.STALE_MS + 1L))
        // updatedAt=0 表示尚未落盘（测试 fake / 刚构造），不能当成僵尸。
        assertFalse(job.copy(updatedAt = 0L).isStale(now))
    }

    // ---------- 服务器回 200（忽略 Range）：单片从头覆盖 ----------

    @Test
    fun server200ResetsPieceAndSkipsPrefix() {
        // 206：从 start+bytesDone 续写，不跳流
        assertEquals(1100L, ChunkResumePolicy.partOffset(true, 1000L, 100L))
        assertEquals(0L, ChunkResumePolicy.streamSkip(true, 1000L))
        assertEquals(100L, ChunkResumePolicy.effectiveBytesDone(true, 100L))

        // 200：响应体从文件 0 开始 → 本片从 start 覆盖，跳过前缀，bytesDone 归零
        assertEquals(1000L, ChunkResumePolicy.partOffset(false, 1000L, 100L))
        assertEquals(1000L, ChunkResumePolicy.streamSkip(false, 1000L))
        assertEquals(0L, ChunkResumePolicy.effectiveBytesDone(false, 100L))

        // 单片（start=0）回 200：原地从头覆盖，无需跳字节
        assertEquals(0L, ChunkResumePolicy.partOffset(false, 0L, 4096L))
        assertEquals(0L, ChunkResumePolicy.streamSkip(false, 0L))
    }

    // ---------- 降级链入口 ----------

    @Test
    fun degradeChainEntryPoints() {
        // L1 Range 可用但探测无结论 → 1；预检 200 → 1；探测慢 → 4（随后守卫接管）
        assertEquals(1, SpeedDecider.decide(0L, 0L))
        assertEquals(1, SpeedDecider.decideFromPreflight(200, 137_801_312L))
        assertEquals(4, SpeedDecider.decide(256L * 1024L, 3000L))

        // L2：失败后强制 1，且守卫不再回升（已在 guard 用例覆盖）
        val guard = SpeedGuard(4, 150_000L)
        guard.observe(100_000L)
        assertEquals(1, guard.observe(100_000L))
        assertEquals(1, guard.observe(500_000L))

        // L3/L4 由 Router {ok:false}/502 + 前端 downloadStream 兜底，
        // 契约层验证见 BgDownloadTest / RouterTest / bg_download_contract_check.js。
    }
}
