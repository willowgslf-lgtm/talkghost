package com.talkghost.reader.tts

import android.content.Context
import android.util.Log
import com.talkghost.reader.proxy.AndroidTtsEngine
import com.talkghost.reader.proxy.TtsEngine
import com.talkghost.reader.proxy.TtsFailKind
import com.talkghost.reader.proxy.TtsOutcome
import com.talkghost.reader.proxy.TtsVoice

/**
 * 三层朗读保障编排器（3.1.4），Router 只 Inject 这一个实例，前端契约不变。
 *
 * 层次与顺序：
 * 1. [cloud] 海外 edge-tts / 小米 MiMo 网关 —— 20+ 在线音色，音质最好；
 * 2. [local] sherpa-onnx chaowen-int8（13.4MB，模型按需下载到 filesDir）——
 *    无网 / 海外网关不通时兜底，单音色「晓文（离线）」；
 * 3. 系统 speechSynthesis —— 前两层都失败时由 player.js 切换。
 *
 * 采用「云端优先、本地兜底」而不是「本地优先」：用户明确要的是多音色，有网时
 * 应优先听到选中的在线音色；本地音色只有在选择「晓文（离线）」或云端失败时才用。
 * native 引擎仍跑在 `:tts` 独立进程，主进程任何路径都不加载 native 库。
 */
class CompositeTtsEngine(context: Context) : TtsEngine {

    companion object {
        private const val TAG = "TalkGhostTtsComposite"

        /** 本地连续失败次数达到该值即熔断，之后不再尝试拉起 :tts。 */
        private const val LOCAL_CIRCUIT_THRESHOLD = 2

        /** 健康探测缓存有效期；过期时合成前同步补探一次，最多 3 秒。 */
        private const val HEALTH_MAX_AGE_MS = 60_000L
    }

    private val appContext = context.applicationContext
    private val tier: DeviceTier = DeviceTierDetector.detect(context)
    private val local = TtsProxyClient(context)
    private val cloud = CloudTtsClient(context)

    @Volatile
    private var localCircuitBroken = false

    @Volatile
    private var localFailures = 0

    /** 最近一次成功合成的 MIME，由 Router 决定 audio/wav 或 audio/mpeg 响应头。 */
    @Volatile
    private var lastMime = "audio/wav"

    @Volatile
    private var lastFailureReason = "tts_not_attempted"

    init {
        Log.i(
            TAG,
            "TTS 三层引擎就绪: tier=${tier.name}, cloud=${cloud.isConfigured()}, " +
                "localModel=${TtsModelDownloader.isReady(appContext)}",
        )
        if (tier == DeviceTier.LOW) cloud.warmUpAsync()
        // 首次启动即尝试拉取 13.4MB 离线语音包（内部只在 Wi-Fi 下真正下载，已就绪/无 Wi-Fi 直接跳过）。
        // 之前只有「重新探测音色」按钮才会触发，而离线音色在模型落地前不出现在列表里，
        // 用户永远找不到入口，形成「离线音色不可用」的死循环。
        ensureLocalModelAsync(allowCellular = false)
    }

    /** 本地链路是否值得尝试：模型已下载 + 内存闸门通过 + 未熔断。 */
    private fun localAvailable(): Boolean =
        !localCircuitBroken && local.isReady() && TtsModelDownloader.isReady(appContext)

    /**
     * 能力探测（GET /api/tts/status）：非阻塞。云端或本地任一明确就绪即放行。
     */
    override fun isReady(): Boolean {
        if (cloud.isReadyForUse()) return true
        if (localAvailable()) return true
        return cloud.isConfigured() && !cloud.isDegraded() && cloud.healthAgeMs() > HEALTH_MAX_AGE_MS
    }

    /**
     * 登录后预加载：云端做轻量健康探测；本地模型缺失时后台下载（默认仅 Wi-Fi）。
     */
    override fun preload() {
        if (cloud.isConfigured()) cloudHealthAsync()
        ensureLocalModelAsync(allowCellular = false)
    }

    /** 后台下载离线模型；已就绪或非 Wi-Fi 时自动跳过。 */
    fun ensureLocalModelAsync(allowCellular: Boolean) {
        if (TtsModelDownloader.isReady(appContext)) return
        Thread({
            val ok = TtsModelDownloader.ensureDownloaded(appContext, allowCellular = allowCellular)
            Log.i(TAG, "离线语音包检查结果: $ok")
        }, "tg-tts-model").apply { isDaemon = true }.start()
    }

    /** 供 /api/tts/preload 异步预热云端并返回后立即响应前端。 */
    fun cloudHealthAsync() {
        Thread({
            val healthy = cloud.health()
            Log.i(TAG, "云端 TTS 健康探测: $healthy")
            cloud.fetchVoices(force = true)
        }, "tg-tts-cloud-health").apply { isDaemon = true }.start()
    }

    /**
     * 「重新探测音色」同步刷新云端音色目录；顺带重试一次离线模型下载。
     * 该入口只由用户主动点击触发，视为同意为离线音色消耗一次移动流量（13.4MB）。
     */
    fun refreshVoicesSync() {
        cloud.fetchVoices(force = true)
        ensureLocalModelAsync(allowCellular = true)
    }

    /** 主进程从不加载模型；仅 :tts 进程持有 native 引擎。 */
    override fun isModelLoaded(): Boolean = local.isModelLoaded()

    /** 云端动态音色 + 本地「晓文（离线）」，供 Router /api/tts/status 透传。 */
    override fun voices(): List<TtsVoice> = cloud.voices() + local.voices()

    /**
     * 统一合成入口：云端优先 → 本地兜底 → Failure（前端切系统语音）。
     * 用户显式选择离线音色时反转为「本地优先 → 云端兜底」。
     */
    override fun synthesize(text: String, voice: String, rate: Float): TtsOutcome {
        val wantsLocal = voice == AndroidTtsEngine.LOCAL_VOICE_ID || voice.startsWith("offline:")
        if (wantsLocal) {
            if (localAvailable()) {
                val outcome = safeLocal(text, voice, rate)
                if (outcome is TtsOutcome.Success) return outcome
            } else {
                // 用户明确点离线音色 = 允许用移动网络下载一次 13.4MB 模型。
                ensureLocalModelAsync(allowCellular = true)
            }
        }

        if (cloud.isConfigured()) {
            refreshCloudHealthIfStale()
            try {
                val outcome = cloud.synthesize(text, voice, rate)
                if (outcome is TtsOutcome.Success) {
                    lastMime = "audio/mpeg"
                    lastFailureReason = ""
                    return outcome
                }
            } catch (t: Throwable) {
                Log.e(TAG, "云端引擎异常(${t.javaClass.simpleName})")
            }
        }

        if (!wantsLocal && localAvailable()) {
            val outcome = safeLocal(text, AndroidTtsEngine.LOCAL_VOICE_ID, rate)
            if (outcome is TtsOutcome.Success) return outcome
        }

        lastFailureReason = if (!cloud.isConfigured() && !localAvailable()) {
            "tts_not_configured"
        } else {
            "tts_all_engines_failed"
        }
        return TtsOutcome.Failure(TtsFailKind.ENGINE)
    }

    /** 本地合成永远不把异常抛回 Router。 */
    private fun safeLocal(text: String, voice: String, rate: Float): TtsOutcome = try {
        val outcome = local.synthesize(text, voice, rate)
        if (outcome is TtsOutcome.Success) {
            lastMime = "audio/wav"
            lastFailureReason = ""
            localFailures = 0
            outcome
        } else {
            noteLocalFailure()
            outcome
        }
    } catch (t: Throwable) {
        Log.e(TAG, "本地引擎异常(${t.javaClass.simpleName})")
        noteLocalFailure()
        TtsOutcome.Failure(TtsFailKind.ENGINE)
    }

    /** 健康结果过期时同步补探一次；熔断或未配置时绝不发探测请求。 */
    private fun refreshCloudHealthIfStale() {
        if (cloud.isConfigured() && !cloud.isDegraded() && cloud.healthAgeMs() > HEALTH_MAX_AGE_MS) {
            cloud.health()
        }
    }

    /** Router 读取：云端是否明确就绪。 */
    fun cloudUsable(): Boolean = cloud.isReadyForUse()

    /** Router 读取：本地是否明确可用（用于 /api/tts/status 的本地兜底分支）。 */
    fun localUsable(): Boolean = localAvailable()

    /** Router 读取：本次失败是否已确认两层链路都不可用。 */
    fun lastFailureReason(): String = lastFailureReason

    /** Router 读取：最近成功音频的 Content-Type。 */
    override fun audioContentType(): String = lastMime

    /** POST /api/tts/cloud：绕过本地，强制云端合成（LOW 档与联调使用）。 */
    fun cloudSynthesize(text: String, voice: String, rate: Float): TtsOutcome =
        cloud.synthesize(text, voice, rate)

    /** POST /api/tts/cloud/config：运行时配置云端域名 / key / provider（mimo 直连可留空 url）。 */
    fun configureCloud(
        url: String,
        apiKey: String,
        enabled: Boolean,
        provider: String = CloudTtsClient.PROVIDER_EDGE,
        mimoApiKey: String = "",
    ) {
        cloud.configure(url, apiKey, enabled, provider, mimoApiKey)
    }

    /** 供 /api/tts/status 回报能力详情（不暴露 apiKey）。 */
    fun statusFields(): Map<String, Any> = mapOf(
        "engine" to activeEngineName(),
        "tier" to tier.name.lowercase(),
        "cloudAvailable" to cloud.isReadyForUse(),
        "cloudConfigured" to cloud.isConfigured(),
        "cloudOnly" to false,
        "modelState" to modelState(),
        "localAvailable" to localAvailable(),
        "localError" to if (localAvailable()) "" else "model_not_ready",
        "lastFailureReason" to lastFailureReason,
        "voicesCount" to voices().size,
    )

    /** 供 /api/status 回报云端配置（不暴露 apiKey）。 */
    fun cloudSnapshot(): Map<String, Any> = cloud.snapshot()

    private fun activeEngineName(): String = when {
        cloud.isReadyForUse() -> "cloud"
        localAvailable() -> "local"
        else -> "none"
    }

    /** 0=idle 1=loading 2=ready 3=failed（与 :tts statusCode 对齐）。 */
    private fun modelState(): String = when {
        local.isModelLoaded() -> "ready"
        TtsModelDownloader.isReady(appContext) -> "idle"
        else -> "absent"
    }

    /** 本地失败计数：达到阈值后熔断，避免反复拉起 native OOM 进程。 */
    private fun noteLocalFailure() {
        localFailures += 1
        if (localFailures >= LOCAL_CIRCUIT_THRESHOLD && !localCircuitBroken) {
            localCircuitBroken = true
            Log.w(TAG, "本地引擎连续失败 $localFailures 次，熔断，后续只用云端")
        }
    }
}
