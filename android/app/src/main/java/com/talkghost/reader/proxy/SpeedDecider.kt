package com.talkghost.reader.proxy

import kotlin.math.max
import kotlin.math.min

/**
 * 测速决策与聚合速率守卫（纯函数 + 无 Android 依赖的轻量状态机，可 JVM 单测）。
 *
 * 设计灵魂：探测只是「假设」。本地代理那种多线程更慢的环境，探测会得出 <1MB/s → 选 4，
 * 但下载中的守卫会在约两个采样窗口（6s）内把它降回 1，保证绝不会因为多线程反而更慢。
 */
object SpeedDecider {
    const val MAX_CONCURRENCY: Int = 6
    const val PROBE_BYTES: Int = 256 * 1024
    const val PROBE_TIMEOUT_MS: Int = 3000
    const val SAMPLE_MS: Long = 3000L

    const val FAST_SINGLE_BPS: Long = 3L * 1024L * 1024L
    const val SLOW_SINGLE_BPS: Long = 1L * 1024L * 1024L
    const val STALL_MS: Long = 10_000L
    const val PIECE_RETRY: Int = 3

    /** 连续两个窗口低于基准 90% → 降级。 */
    const val SLOW_RATIO_X100: Long = 90L
    /** 严重低于基准 75% → 直接退到 1（满足「本地 0.15→0.10 场景 6s 内回到单线程」）。 */
    const val SEVERE_RATIO_X100: Long = 75L
    /** 连续两个窗口高于基准 140% 且从未降级 → 可升一级。 */
    const val FAST_RATIO_X100: Long = 140L
    const val CONSECUTIVE_WINDOWS: Int = 2

    /**
     * 探测速率 → 并发数。
     * 无结论（bytes<=0 / elapsed<=0）一律返回 1，信息不足时保守。
     */
    fun decide(probeBytes: Long, elapsedMs: Long): Int {
        if (probeBytes <= 0L || elapsedMs <= 0L) return 1
        val bps = probeBytes * 1000L / elapsedMs
        return when {
            bps >= FAST_SINGLE_BPS -> 1
            bps >= SLOW_SINGLE_BPS -> 2
            else -> 4
        }.coerceIn(1, MAX_CONCURRENCY)
    }

    /** 预检返回 200（服务器忽略 Range）时强制单块。 */
    fun decideFromPreflight(code: Int, total: Long): Int =
        if (code != 206 || total <= 0L) 1 else 4

    /**
     * 单次并发调整（纯函数）。连续窗口计数由 [SpeedGuard] 负责。
     *
     * 降级优先于升级：一旦 downgraded=true（或已发生过降级），永不回升。
     * 温和变慢 → 减半；严重变慢（<75%）→ 直接落到 1；降到 1 后不再降。
     */
    fun nextConcurrency(
        current: Int,
        aggregateRate: Long,
        probeRate: Long,
        downgraded: Boolean,
        downs: Int,
    ): Int {
        val now = current.coerceIn(1, MAX_CONCURRENCY)
        if (now == 1) return 1
        if (probeRate <= 0L || aggregateRate <= 0L) return now

        val ratioX100 = aggregateRate * 100L / probeRate
        if (ratioX100 < SLOW_RATIO_X100) {
            return if (ratioX100 < SEVERE_RATIO_X100) 1 else max(1, now / 2)
        }
        // 升级条件严格：未降级过 + 两个窗口都明显快 + 未到上限。
        if (!downgraded && downs == 0 && ratioX100 > FAST_RATIO_X100 && now < MAX_CONCURRENCY) {
            return min(MAX_CONCURRENCY, now + 1)
        }
        return now
    }

    /** 由探测字节与时间算 bps；时间非法返回 0（视为无基准）。 */
    fun probeRate(probeBytes: Long, elapsedMs: Long): Long =
        if (probeBytes > 0L && elapsedMs > 0L) probeBytes * 1000L / elapsedMs else 0L
}

/**
 * 聚合速率守卫状态机：每 SAMPLE_MS 喂入一个窗口速率，内部累计连续慢/快窗口。
 * 真机由 ChunkDownloadService 的协调器线程独占调用，单测可直接构造验证完整状态序列。
 */
class SpeedGuard(
    initialConcurrency: Int,
    val probeRateBps: Long,
) {
    /** 当前决定的并发数（调用方据此调整 Semaphore permits）。 */
    var concurrency: Int = initialConcurrency.coerceIn(1, SpeedDecider.MAX_CONCURRENCY)
        private set

    /** 本 job 是否发生过降级；一旦为 true 不再升级。 */
    var downgraded: Boolean = false
        private set

    /** 降级次数（诊断用）。 */
    var downs: Int = 0
        private set

    /** 最近一次窗口是否判定为慢（供诊断/通知）。 */
    var lastSlow: Boolean = false
        private set

    private var slowWindows: Int = 0
    private var fastWindows: Int = 0

    /** 喂入一个窗口的聚合速率（字节/秒），返回调整后的并发数。 */
    fun observe(aggregateRateBps: Long): Int {
        val baseline = probeRateBps
        if (baseline <= 0L) return concurrency

        val slow = aggregateRateBps > 0L && aggregateRateBps * 100L < baseline * SpeedDecider.SLOW_RATIO_X100
        val fast = aggregateRateBps > 0L && aggregateRateBps * 100L > baseline * SpeedDecider.FAST_RATIO_X100
        lastSlow = slow
        slowWindows = if (slow) slowWindows + 1 else 0
        fastWindows = if (fast) fastWindows + 1 else 0

        if (slowWindows >= SpeedDecider.CONSECUTIVE_WINDOWS) {
            apply(SpeedDecider.nextConcurrency(concurrency, aggregateRateBps, baseline, downgraded, downs))
            slowWindows = 0
            fastWindows = 0
        } else if (fastWindows >= SpeedDecider.CONSECUTIVE_WINDOWS) {
            apply(SpeedDecider.nextConcurrency(concurrency, aggregateRateBps, baseline, downgraded, downs))
            fastWindows = 0
        }
        return concurrency
    }

    /**
     * L2 失败降级：无条件锁死到单线程，忽略后续任何升级信号。
     * 必须与 Service 的 applyConcurrency(1) 成对调用，否则下一个采样窗口
     * 会用 guard 的旧并发数把 L2 降级撤销（QA Round 1 发现的 bug）。
     */
    fun forceDowngradeTo1() {
        val changed = concurrency != 1 || !downgraded
        downgraded = true
        if (changed) downs += 1
        concurrency = 1
        resetWindows()
    }

    /**
     * 从落盘状态校正守卫（进程重启 / state 先于 guard 降级时调用）：
     * 只允许把并发压到不高于已保存值，且降级记忆只增不减，杜绝回升。
     */
    fun syncFromSaved(savedConcurrency: Int, savedDowngraded: Boolean, savedDowns: Int) {
        if (!savedDowngraded) return
        downgraded = true
        downs = maxOf(downs, savedDowns)
        concurrency = minOf(concurrency, savedConcurrency.coerceIn(1, SpeedDecider.MAX_CONCURRENCY))
            .coerceAtLeast(1)
        resetWindows()
    }

    /** 重置窗口计数（网络类型变化 / 重新探测后调用），保留是否降级的记忆。 */
    fun resetWindows() {
        slowWindows = 0
        fastWindows = 0
        lastSlow = false
    }

    private fun apply(next: Int) {
        val target = next.coerceIn(1, SpeedDecider.MAX_CONCURRENCY)
        if (target < concurrency) {
            downgraded = true
            downs += 1
        }
        concurrency = target
    }
}
