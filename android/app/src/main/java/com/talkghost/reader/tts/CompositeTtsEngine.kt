package com.talkghost.reader.tts

import android.content.Context
import android.util.Log
import com.talkghost.reader.proxy.TtsEngine
import com.talkghost.reader.proxy.TtsFailKind
import com.talkghost.reader.proxy.TtsOutcome
import com.talkghost.reader.proxy.TtsVoice

/**
 * 三层朗读保障编排器（3.0.6），Router 只 Inject 这一个实例，前端契约不变。
 *
 * 层次：
 * 1. [local] = TtsProxyClient → Binder → `:tts` 独立进程的 Sherpa-ONNX。
 *    **所有档位**都先试本地；设备档位只影响诊断信息与云端预热，不再是开关。
 *    真正的内存闸门在 [TtsProxyClient.isReady]（isLowRamDevice / heap / MemAvailable）。
 * 2. [cloud] = CloudTtsClient → 云端合成，App 只收音频字节。本地失败或熔断后兜底。
 * 3. 系统 speechSynthesis：由前端 player.js 在本引擎返回 Failure（HTTP 500/503）
 *    后切换，保证任何机型最终都能出声。
 *
 * 关键安全性质：
 * - 主进程任何路径都不构造 OfflineTts，native OOM 无法杀主进程；
 * - [preload] 本地可用时只向 :tts 投递加载，否则仅做云端 health 探测；主进程不加载模型；
 * - [isReady] 非阻塞：只读内存指标与 :tts 最近一次回报的状态，不发网络、不拉进程。
 */
class CompositeTtsEngine(context: Context) : TtsEngine {

    companion object {
        private const val TAG = "TalkGhostTtsComposite"

        /** 本地连续失败次数达到该值即熔断，之后不再尝试拉起 :tts。 */
        private const val LOCAL_CIRCUIT_THRESHOLD = 2

        /** 健康探测缓存有效期；过期时合成前同步补探一次，最多 3 秒。 */
        private const val HEALTH_MAX_AGE_MS = 60_000L
    }

    private val tier: DeviceTier = DeviceTierDetector.detect(context)
    private val local = TtsProxyClient(context)
    private val cloud = CloudTtsClient(context)

    /**
     * 3.0.6：初值恒为 false —— LOW 档也允许试一次本地（`:tts` 独立进程兜住 native OOM）。
     * 只有真的连续失败才熔断；熔断后可被前端「重新探测音色」重置。
     */
    @Volatile
    private var localCircuitBroken = false

    @Volatile
    private var localFailures = 0

    /** 最近一次成功合成的 MIME，由 Router 决定 audio/wav 或 audio/mpeg 响应头。 */
    @Volatile
    private var lastMime = "audio/wav"

    /**
     * 最近一次失败语义（Router 依据它决定 HTTP status/reason）。
     *
     * 初值必须是 `tts_not_attempted`：新实例还没跑过任何一次合成，
     * 若初值写成 `tts_all_engines_failed`，Router 的「未尝试」分支就会误判成「确证全灭」，
     * 用户被一发踢到系统语音（3.0.5 的静音复现路径之一）。
     */
    @Volatile
    private var lastFailureReason = "tts_not_attempted"

    init {
        Log.i(TAG, "TTS 三层引擎就绪: tier=${tier.name}, cloud=${cloud.isConfigured()}, local=$!localCircuitBroken")
        // LOW 档首选云端：冷启动阶段预热（纯 HTTP，不加载模型、不阻塞登录）。
        if (tier == DeviceTier.LOW) cloud.warmUpAsync()
    }

    /**
     * 能力探测（GET /api/tts/status 调用）：非阻塞。
     *
     * 本地可用性不再只看内存闸门，还要求 :tts 没有报过 FAILED —— 否则 3.0.5 会出现
     * 「status 说 edge 可用、每次朗读都失败两次才切系统」的体验。
     * 云端明确就绪时同样放行；健康未知/过期时放行到合成前补探。
     */
    override fun isReady(): Boolean {
        // 3.0.9：离线引擎已从 APK 移除，只有云端一条合成链路。
        if (cloud.isReadyForUse()) return true
        // 健康未知/过期时允许进入 synthesize 做一次同步补探；明确失败则不再放行。
        return cloud.isConfigured() && !cloud.isDegraded() && cloud.healthAgeMs() > HEALTH_MAX_AGE_MS
    }

    /**
     * 本地链路当前是否值得尝试：内存闸门（[TtsProxyClient.isReady]）+ 未熔断 + 未确认失败。
     *
     * 3.0.6 起与设备档位解耦：LOW 档不再一刀切。:tts 是独立进程，native OOM 只杀子进程，
     * 主进程 WebView 无感——这份安全余量不该在最需要出声的时候把闸门关死。
     * 真正内存吃紧的机器由 [TtsProxyClient.isReady] 的内存闸门自然拦下（等于软限流）。
     */
    private fun localAvailable(): Boolean = false // 3.0.9：纯云端版，离线引擎已移除

    /**
     * 登录后预加载入口（兼容旧前端，虽然 overlays.js 已移除该调用）。
     * 本地可用时只向 :tts 独立进程投递 preload；本地不可用时仅探测云端 /health。
     * 主进程始终不加载 63MB 模型。
     */
    override fun preload() {
        // 显式 preload = 「现在就要用语音」的信号：清掉上一次的熔断/降级，
        // 让曾经失败过的机器（含 LOW 档）重新试一次本地。
        // 3.0.9 纯云端：不绑定 :tts，只做一次轻量健康检查（不计入熔断、不触发付费合成）。
        if (cloud.isConfigured()) cloudHealthAsync()
    }

    /**
     * 清空本地熔断计数与 :tts 降级标记；只由显式 preload（前端「重新探测音色」）触发。
     * :tts 停在 FAILED 时 TtsProxyClient 会结束该进程，下一次合成立即拉起干净进程。
     */
    private fun resetLocalState() {
        if (localCircuitBroken || localFailures > 0) {
            Log.i(TAG, "重置本地 TTS 状态（circuit=$localCircuitBroken, failures=$localFailures）")
        }
        localFailures = 0
        localCircuitBroken = false
        local.resetDegradation()
    }

    /** 供 /api/tts/preload 异步预热云端；返回后立即响应前端。 */
    fun cloudHealthAsync() {
        Thread({
            val healthy = cloud.health()
            Log.i(TAG, "云端 TTS 健康探测: $healthy")
        }, "tg-tts-cloud-health").apply { isDaemon = true }.start()
    }

    /** 主进程从不加载模型，恒为 false。 */
    override fun isModelLoaded(): Boolean = false

    /** 音色白名单由 Router 回退到内置表，三层共用同一份音色 id。 */
    override fun voices(): List<TtsVoice> = emptyList()

    /**
     * 统一合成入口（POST /api/tts 调用）：
     * 本地优先 → 云端兜底 → 都失败则返回 Failure，前端切系统语音。
     */
    override fun synthesize(text: String, voice: String, rate: Float): TtsOutcome {
        // 3.0.9：纯云端。不再构造/绑定本地引擎，也不会因 native OOM 杀 :tts 进程。
        if (!cloud.isConfigured()) {
            lastFailureReason = "tts_not_configured"
            return TtsOutcome.Failure(TtsFailKind.ENGINE)
        }
        refreshCloudHealthIfStale()
        val outcome = try {
            cloud.synthesize(text, voice, rate)
        } catch (t: Throwable) {
            Log.e(TAG, "云端引擎异常(${t.javaClass.simpleName})")
            TtsOutcome.Failure(TtsFailKind.ENGINE)
        }
        if (outcome is TtsOutcome.Success) {
            lastMime = "audio/mpeg"
            lastFailureReason = ""
            return outcome
        }
        lastFailureReason = if (cloud.isReadyForUse()) "engine" else "tts_all_engines_failed"
        return outcome
    }

    /** 健康结果过期时同步补探一次；熔断或未配置时绝不发探测请求。 */
    private fun refreshCloudHealthIfStale() {
        if (cloud.isConfigured() && !cloud.isDegraded() && cloud.healthAgeMs() > HEALTH_MAX_AGE_MS) {
            cloud.health()
        }
    }

    /** Router 读取：云端是否明确就绪；裸 {"ok":true} 的坏服务必须返回 false。 */
    fun cloudUsable(): Boolean = cloud.isReadyForUse()

    /** Router 读取：本次失败是否已确认两层链路都不可用。 */
    fun lastFailureReason(): String = lastFailureReason

    /** Router 读取：最近成功音频的 Content-Type。 */
    override fun audioContentType(): String = lastMime


    /** POST /api/tts/cloud：绕过本地，强制云端合成（LOW 档与联调使用）。 */
    fun cloudSynthesize(text: String, voice: String, rate: Float): TtsOutcome =
        cloud.synthesize(text, voice, rate)

    /** POST /api/tts/cloud/config：运行时配置云端域名 / key。 */
    fun configureCloud(url: String, apiKey: String, enabled: Boolean) {
        cloud.configure(url, apiKey, enabled)
    }

    /** 供 /api/tts/status 回报能力详情（不暴露 apiKey）。 */
    fun statusFields(): Map<String, Any> = mapOf(
        "engine" to activeEngineName(),
        "tier" to tier.name.lowercase(),
        "cloudAvailable" to cloud.isReadyForUse(),
        "cloudConfigured" to cloud.isConfigured(),
        "cloudOnly" to true,
        "modelState" to modelState(),
        "localAvailable" to false,
        "localError" to "offline_engine_removed",
        "lastFailureReason" to lastFailureReason,
    )

    /** 供 /api/status 回报云端配置（不暴露 apiKey）。 */
    fun cloudSnapshot(): Map<String, Any> = cloud.snapshot()

    private fun activeEngineName(): String = when {
        cloud.isReadyForUse() -> "cloud"
        else -> "none"
    }

    /** 0=idle 1=loading 2=ready 3=failed，与 :tts 的 statusCode 对齐。 */
    /** 离线模型已彻底移除；诊断字段保持枚举语义之外的明确值。 */
    private fun modelState(): String = "removed"

    /** 本地失败计数：达到阈值后熔断，避免反复拉起 native OOM 进程。 */
    private fun noteLocalFailure() {
        localFailures += 1
        if (localFailures >= LOCAL_CIRCUIT_THRESHOLD) {
            if (!localCircuitBroken) {
                localCircuitBroken = true
                Log.w(TAG, "本地引擎连续失败 $localFailures 次，熔断，后续只用云端")
            }
            return
        }
        Log.w(TAG, "本地引擎失败 $localFailures 次，本次转云端")
    }
}
