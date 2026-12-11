package com.talkghost.reader.tts

import android.content.Context
import android.util.Base64
import android.util.Log
import com.talkghost.reader.proxy.TtsFailKind
import com.talkghost.reader.proxy.TtsOutcome
import com.talkghost.reader.proxy.TtsVoice
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/** SharedPreferences 的最小读接口，供 [CloudTtsClient.resolveConfig] 在 JVM 单测中注入。 */
internal interface CloudConfigStore {
    fun contains(key: String): Boolean
    fun getString(key: String, defaultValue: String): String
    fun getBoolean(key: String, defaultValue: Boolean): Boolean
    fun getInt(key: String, defaultValue: Int): Int
}

/**
 * 云端 TTS 客户端（三层保障的第二层），支持两种 provider：
 *
 * - [PROVIDER_EDGE]（默认）：走海外 edge-tts 网关，需部署；
 * - [PROVIDER_MIMO]：**App 本地 Kotlin 代理直连小米 MiMo**，国内可直连，
 *   无需部署任何网关。目标文本放 role=assistant 的 message，响应
 *   choices[0].message.audio.data 是 base64 MP3，解码后交回现有 /api/tts 通道。
 *
 * 两种 provider 共用同一套状态机（熔断 / 健康缓存 / 音色缓存），
 * CompositeTtsEngine 与 Router 的调用契约完全不变。
 *
 * 配置来源：assets/tts-cloud.json（随包默认），SharedPreferences `tg_tts_cloud`
 * 可运行时覆盖（也可走 POST /api/tts/cloud/config 下发 provider/mimoApiKey）。
 * apiKey / mimoApiKey 绝不出现在日志与 snapshot 中。
 */
class CloudTtsClient(private val context: Context) {

    companion object {
        private const val TAG = "TalkGhostCloudTts"

        const val PROVIDER_EDGE = "edge"
        const val PROVIDER_MIMO = "mimo"

        /** 小米 MiMo 国内直连端点；目标模型与网关 cloudrun-tts/server.py 保持一致。 */
        private const val MIMO_ENDPOINT_DEFAULT = "https://api.xiaomimimo.com/v1/chat/completions"
        private const val MIMO_MODEL_DEFAULT = "mimo-v2.5-tts"

        /** 单段音频有界读取上限，防止云端异常响应撑爆主进程堆。 */
        private const val MAX_AUDIO_BYTES = 8 * 1024 * 1024
        /** base64 文本比原始 MP3 约大 1/3，响应体上限单独设。 */
        private const val MIMO_MAX_RESPONSE_BYTES = 8 * 1024 * 1024

        private const val CONNECT_TIMEOUT_MS = 5_000
        /**
         * 读超时压到 10s：正常中文短句云端合成应在 3s 内返回，
         * 10s 还没回应基本可判定云端不可用，让用户尽快落到系统语音。
         */
        private const val READ_TIMEOUT_MS = 10_000
        /** 小米官方建议 8s；低于 Android 侧 10s 读超时，失败时先由自己记账再降级。 */
        private const val MIMO_READ_TIMEOUT_MS = 8_000
        private const val WARMUP_TIMEOUT_MS = 3_000
        /** /voices 是能力展示，超时更短；失败绝不拖慢 /api/tts/status。 */
        private const val VOICES_TIMEOUT_MS = 3_000
        private const val VOICES_TTL_MS = 5 * 60_000L
        private const val MAX_VOICES = 64
        /**
         * 不在客户端重试：段落级重试已由 player.js 的 FAIL_LIMIT 负责，
         * 两层重试叠加会让「云端挂了」的等待时间翻倍。
         */
        private const val MAX_RETRIES = 0
        private const val MAX_TEXT_CHARS = 300
        private const val WAV_MIN_BYTES = 64

        /** 连续网络/服务端失败达到阈值后熔断，避免反复等待上游超时。 */
        private const val FAIL_THRESHOLD = 3
        private const val DEGRADE_WINDOW_MS = 5 * 60_000

        private const val PREFS_NAME = "tg_tts_cloud"
        private const val KEY_URL = "url"
        private const val KEY_API_KEY = "apiKey"
        private const val KEY_ENABLED = "enabled"
        private const val KEY_PROVIDER = "provider"
        private const val KEY_MIMO_API_KEY = "mimoApiKey"
        /**
         * 运行时配置版本号。v3.1.4 及更早的 SharedPreferences 没有这个字段，
         * 即使里面写了 provider=edge 也代表旧用户历史数据，绝不能压住随包下发的 mimo 配置。
         * 只有 v3.1.5+ 通过 /api/tts/cloud/config 写入的配置才带这个版本戳。
         */
        private const val KEY_CONFIG_VERSION = "configVersion"
        private const val CONFIG_VERSION = 2

        /**
         * 小米 MiMo 9 个音色，id 与网关 MIMO_VOICES 一致（mimo: 前缀用于路由分流）。
         * 硬编码下发，避免为了列目录再打一次外网；tags 含「小米/MiMo」供 player.js 分组。
         */
        private val MIMO_VOICES: List<TtsVoice> = listOf(
            TtsVoice("mimo:mimo_default", "MiMo · 默认", "女", listOf("小米", "MiMo", "女声", "普通话")),
            TtsVoice("mimo:冰糖", "小米 · 冰糖", "女", listOf("小米", "MiMo", "女声", "普通话")),
            TtsVoice("mimo:茉莉", "小米 · 茉莉", "女", listOf("小米", "MiMo", "女声", "普通话")),
            TtsVoice("mimo:苏打", "小米 · 苏打", "男", listOf("小米", "MiMo", "男声", "普通话")),
            TtsVoice("mimo:白桦", "小米 · 白桦", "男", listOf("小米", "MiMo", "男声", "普通话")),
            TtsVoice("mimo:Mia", "MiMo · Mia", "女", listOf("小米", "MiMo", "女声", "英文")),
            TtsVoice("mimo:Chloe", "MiMo · Chloe", "女", listOf("小米", "MiMo", "女声", "英文")),
            TtsVoice("mimo:Milo", "MiMo · Milo", "男", listOf("小米", "MiMo", "男声", "英文")),
            TtsVoice("mimo:Dean", "MiMo · Dean", "男", listOf("小米", "MiMo", "男声", "英文")),
        )

        /**
         * 纯内存配置解析：真实 Kotlin 业务逻辑，仅把 assets / SharedPreferences 抽象成接口，
         * 便于 JVM 单测直接验证「随包 mimo 配置不被旧版 edge 数据污染」。
         */
        internal fun resolveConfig(assetsJson: String, store: CloudConfigStore?): Config {
            var enabled = false
            var url = ""
            var apiKey = ""
            var provider = PROVIDER_EDGE
            var mimoApiKey = ""
            var mimoEndpoint = MIMO_ENDPOINT_DEFAULT
            var mimoModel = MIMO_MODEL_DEFAULT
            try {
                if (assetsJson.isNotBlank()) {
                    val json = JSONObject(assetsJson)
                    enabled = json.optBoolean("enabled", false)
                    url = json.optString("url", "")
                    apiKey = json.optString("apiKey", "")
                    provider = json.optString("provider", PROVIDER_EDGE).ifEmpty { PROVIDER_EDGE }
                    mimoApiKey = json.optString("mimoApiKey", "")
                    mimoEndpoint = json.optString("mimoEndpoint", MIMO_ENDPOINT_DEFAULT)
                        .ifEmpty { MIMO_ENDPOINT_DEFAULT }
                    mimoModel = json.optString("mimoModel", MIMO_MODEL_DEFAULT)
                        .ifEmpty { MIMO_MODEL_DEFAULT }
                }
            } catch (_: Throwable) {
                // 配置文件缺失/损坏：保持默认关闭，安全降级
            }

            if (store != null) {
                val storedVersion = store.getInt(KEY_CONFIG_VERSION, 0)
                val bundledMimoReady = mimoApiKey.isNotBlank()
                // 关键修复：v3.1.4 旧数据即使带 provider=edge 也不能覆盖 CI 注入的 mimo 配置。
                // 仅当带 v3.1.5+ 版本戳，或随包根本没有可用 mimo Key 时，才允许运行时配置覆盖。
                if (storedVersion >= CONFIG_VERSION || !bundledMimoReady) {
                    if (store.contains(KEY_PROVIDER)) {
                        if (store.contains(KEY_URL)) url = store.getString(KEY_URL, "")
                        if (store.contains(KEY_API_KEY)) apiKey = store.getString(KEY_API_KEY, "")
                        if (store.contains(KEY_ENABLED)) enabled = store.getBoolean(KEY_ENABLED, enabled)
                        provider = store.getString(KEY_PROVIDER, provider)
                        if (store.contains(KEY_MIMO_API_KEY)) {
                            mimoApiKey = store.getString(KEY_MIMO_API_KEY, "")
                        }
                    }
                }
            }
            val mode = if (provider.equals(PROVIDER_MIMO, ignoreCase = true)) PROVIDER_MIMO else PROVIDER_EDGE
            return Config(
                enabled,
                url.trim().trimEnd('/'),
                apiKey.trim(),
                mode,
                mimoApiKey.trim(),
                mimoEndpoint.trim(),
                mimoModel.trim(),
            )
        }
    }

    /** 云端配置快照。mimo 模式下 url/apiKey 可为空，mimoApiKey 必须非空。 */
    data class Config(
        val enabled: Boolean = false,
        val url: String = "",
        val apiKey: String = "",
        val provider: String = PROVIDER_EDGE,
        val mimoApiKey: String = "",
        val mimoEndpoint: String = MIMO_ENDPOINT_DEFAULT,
        val mimoModel: String = MIMO_MODEL_DEFAULT,
    ) {
        fun isMimo(): Boolean = provider.equals(PROVIDER_MIMO, ignoreCase = true)
    }

    @Volatile
    private var config: Config = loadConfig(context)

    /** 冷启动预热只做一次，避免 LOW 档首段朗读等待 CloudRun 冷启动。 */
    private val warmupStarted = AtomicBoolean(false)

    /** 只统计真实网络/服务端失败；参数错误与未配置不会触发熔断。 */
    private val failureCount = AtomicInteger(0)

    /** 熔断截止时间戳；熔断期内 synthesize() 不再发请求。 */
    @Volatile
    private var degradedUntil: Long = 0L

    /** 最近一次 /health 探测时间与结论；0 表示从未探测。 */
    @Volatile
    private var healthAt: Long = 0L

    @Volatile
    private var healthOk: Boolean = false

    /** 网关动态音色缓存；只作为展示数据，与合成熔断完全解耦。 */
    @Volatile
    private var voicesCache: List<TtsVoice> = emptyList()

    @Volatile
    private var voicesFetchedAt: Long = 0L

    private val voicesLock = Any()

    /** 配置是否可用（纯内存判断，绝不在此做网络请求）。 */
    fun isConfigured(): Boolean {
        val c = config
        if (!c.enabled) return false
        return if (c.isMimo()) {
            c.mimoApiKey.isNotBlank()
        } else {
            c.url.startsWith("https://") || c.url.startsWith("http://")
        }
    }

    /** 云端当前可尝试合成：已配置且不在熔断窗口内。 */
    fun isUsable(): Boolean = isConfigured() && System.currentTimeMillis() >= degradedUntil

    /** 熔断是否仍生效（仅供状态回报，不触发计数）。 */
    fun isDegraded(): Boolean = isConfigured() && System.currentTimeMillis() < degradedUntil

    /** 距离最近一次健康探测的毫秒数；从未探测返回 Long.MAX_VALUE。 */
    fun healthAgeMs(): Long {
        val at = healthAt
        return if (at <= 0L) Long.MAX_VALUE else (System.currentTimeMillis() - at).coerceAtLeast(0L)
    }

    /**
     * 严格就绪判定：edge 模式必须 /health 明确报告 ready；
     * mimo 模式没有 /health 端点，配置有效即视为就绪（可用性由 synthesize 熔断兜底），
     * 这样装包后首次点朗读无需等待探测即可用云端音色。
     */
    fun isReadyForUse(): Boolean {
        if (config.isMimo()) return isConfigured() && !isDegraded()
        return isConfigured() && !isDegraded() && healthOk
    }

    /** 供 /api/status 与 /api/tts/status 回报，不暴露任何 key。 */
    fun snapshot(): Map<String, Any> = mapOf(
        "enabled" to config.enabled,
        "configured" to isConfigured(),
        "provider" to config.provider,
        "url" to config.url,
        "degraded" to isDegraded(),
        "voices" to (if (config.isMimo()) MIMO_VOICES.size else voicesCache.size),
    )

    /**
     * 运行时覆盖云端配置（写入 SharedPreferences，重启后仍生效）。
     * provider 省略时保持 edge，兼容旧调用方。
     */
    fun configure(
        url: String,
        apiKey: String,
        enabled: Boolean,
        provider: String = PROVIDER_EDGE,
        mimoApiKey: String = "",
    ) {
        val normalized = url.trim().trimEnd('/')
        val mode = if (provider.equals(PROVIDER_MIMO, ignoreCase = true)) PROVIDER_MIMO else PROVIDER_EDGE
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
            .putString(KEY_URL, normalized)
            .putString(KEY_API_KEY, apiKey.trim())
            .putBoolean(KEY_ENABLED, enabled)
            .putString(KEY_PROVIDER, mode)
            .putString(KEY_MIMO_API_KEY, mimoApiKey.trim())
            .putInt(KEY_CONFIG_VERSION, CONFIG_VERSION)
            .apply()
        config = Config(enabled, normalized, apiKey.trim(), mode, mimoApiKey.trim())
        resetFailures()
        healthAt = 0L
        healthOk = false
        synchronized(voicesLock) {
            voicesCache = emptyList()
            voicesFetchedAt = 0L
        }
        warmupStarted.set(false)
        Log.i(TAG, "云端 TTS 配置已更新: provider=$mode, enabled=$enabled, url=$normalized")
        fetchVoicesAsync(force = true)
    }

    /**
     * GET /health：3 秒轻量探测。只有 200 且响应体明确给出 ready/model_loaded=true
     * 才判可用；裸 {"ok":true} 不算就绪。mimo 模式无此端点，配置有效即健康。
     */
    fun health(): Boolean {
        var conn: HttpURLConnection? = null
        var ok = false
        try {
            if (isConfigured() && config.isMimo()) {
                ok = true
            } else if (isConfigured()) {
                conn = URL(config.url.trimEnd('/') + "/health").openConnection() as HttpURLConnection
                conn.requestMethod = "GET"
                conn.connectTimeout = WARMUP_TIMEOUT_MS
                conn.readTimeout = WARMUP_TIMEOUT_MS
                if (conn.responseCode == 200) {
                    val bytes = conn.inputStream.use { readCappedBytes(it, 4096) }
                    if (bytes != null) {
                        val body = JSONObject(String(bytes, Charsets.UTF_8))
                        ok = body.optBoolean("ready", false) || body.optBoolean("model_loaded", false)
                    }
                }
            }
        } catch (_: Throwable) {
            ok = false
        } finally {
            healthAt = System.currentTimeMillis()
            healthOk = ok
            try { conn?.disconnect() } catch (_: Throwable) { }
        }
        if (ok) fetchVoicesAsync()
        return ok
    }

    /** 后台预热（fire-and-forget）：edge 模式唤醒 CloudRun；mimo 模式仅刷新就绪标记。 */
    fun warmUpAsync() {
        if (!isConfigured() || !warmupStarted.compareAndSet(false, true)) return
        Thread({
            if (health()) Log.i(TAG, "云端 TTS 预热完成: provider=${config.provider}")
        }, "tg-tts-cloud-warmup").apply { isDaemon = true }.start()
    }

    // ---------------------------------------------------------------------- //
    // 多音色：edge 模式网关 /voices 探测；mimo 模式本地常量目录
    // ---------------------------------------------------------------------- //

    /** 当前已知音色（非阻塞）。mimo 模式直接返回 9 个内置音色。 */
    fun voices(): List<TtsVoice> {
        if (config.isMimo()) return MIMO_VOICES
        val cached = voicesCache
        if (cached.isNotEmpty() && System.currentTimeMillis() - voicesFetchedAt < VOICES_TTL_MS) {
            return cached
        }
        fetchVoicesAsync()
        return cached
    }

    /** 后台刷新音色目录；重复调用自动合并。mimo 模式常量目录无需刷新。 */
    fun fetchVoicesAsync(force: Boolean = false) {
        if (!isConfigured() || config.isMimo()) return
        val stale = System.currentTimeMillis() - voicesFetchedAt >= VOICES_TTL_MS
        if (!force && voicesCache.isNotEmpty() && !stale) return
        Thread({ fetchVoices(force = force) }, "tg-tts-voices").apply { isDaemon = true }.start()
    }

    /** 同步拉取 GET /voices（有界超时）。mimo 模式直接返回常量目录。 */
    fun fetchVoices(force: Boolean = true): List<TtsVoice> {
        if (config.isMimo()) return MIMO_VOICES
        if (!isConfigured()) return voicesCache
        if (!force && voicesCache.isNotEmpty() &&
            System.currentTimeMillis() - voicesFetchedAt < VOICES_TTL_MS
        ) {
            return voicesCache
        }
        var conn: HttpURLConnection? = null
        try {
            conn = URL(config.url.trimEnd('/') + "/voices").openConnection() as HttpURLConnection
            conn.requestMethod = "GET"
            conn.connectTimeout = VOICES_TIMEOUT_MS
            conn.readTimeout = VOICES_TIMEOUT_MS
            if (config.apiKey.isNotBlank()) {
                conn.setRequestProperty("X-API-Key", config.apiKey)
            }
            if (conn.responseCode == 200) {
                val bytes = readCappedBytes(conn.inputStream, 512 * 1024)
                    ?: return voicesCache
                val root = JSONObject(String(bytes, Charsets.UTF_8))
                val arr: JSONArray = root.optJSONArray("voices") ?: return voicesCache
                val parsed = mutableListOf<TtsVoice>()
                for (i in 0 until arr.length()) {
                    val item = arr.optJSONObject(i) ?: continue
                    val id = item.optString("id", "").trim()
                    if (id.isEmpty()) continue
                    val name = item.optString("name", "").ifEmpty { id }
                    val gender = item.optString("gender", "").ifEmpty { "中" }
                    val tags = mutableListOf<String>()
                    item.optJSONArray("tags")?.let { tagArr ->
                        for (j in 0 until tagArr.length()) {
                            val tag = tagArr.optString(j).trim()
                            if (tag.isNotEmpty()) tags.add(tag)
                        }
                    }
                    parsed.add(TtsVoice(id, name, gender, tags))
                    if (parsed.size >= MAX_VOICES) break
                }
                if (parsed.isNotEmpty()) {
                    synchronized(voicesLock) {
                        voicesCache = parsed.toList()
                        voicesFetchedAt = System.currentTimeMillis()
                    }
                    Log.i(TAG, "云端音色已更新: ${parsed.size} 个")
                }
            } else {
                Log.w(TAG, "云端 /voices 返回 HTTP ${conn.responseCode}")
            }
        } catch (t: Throwable) {
            Log.w(TAG, "拉取云端音色失败(${t.javaClass.simpleName})，沿用缓存 ${voicesCache.size} 个")
        } finally {
            try { conn?.disconnect() } catch (_: Throwable) { }
        }
        return voicesCache
    }

    /**
     * 合成一段语音。网络异常 / 非 2xx / 空音频都转成 Failure，
     * 由 CompositeTtsEngine 决定下一步（本地晓文 → 系统语音），绝不抛到代理线程。
     */
    fun synthesize(text: String, voice: String, rate: Float): TtsOutcome {
        if (!isUsable()) return TtsOutcome.Failure(TtsFailKind.ENGINE)
        clearExpiredCircuit()
        // 参数错误不是云端故障，直接失败但不计入熔断。
        if (text.isBlank() || text.length > MAX_TEXT_CHARS) {
            return TtsOutcome.Failure(TtsFailKind.ENGINE)
        }
        if (config.isMimo()) return synthesizeMimo(text, voice)

        var lastFailure: TtsFailKind = TtsFailKind.ENGINE
        var networkFailed = false
        for (attempt in 0..MAX_RETRIES) {
            var conn: HttpURLConnection? = null
            try {
                val body = JSONObject()
                    .put("text", text)
                    .put("voice", voice)
                    .put("rate", rate.toDouble())
                    .put("format", "mp3")
                    .toString()
                conn = URL(config.url.trimEnd('/') + "/tts").openConnection() as HttpURLConnection
                conn.requestMethod = "POST"
                conn.connectTimeout = CONNECT_TIMEOUT_MS
                conn.readTimeout = READ_TIMEOUT_MS
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                conn.setRequestProperty("Accept", "audio/mpeg, audio/wav, */*")
                if (config.apiKey.isNotBlank()) {
                    conn.setRequestProperty("X-API-Key", config.apiKey)
                }
                BufferedOutputStream(conn.outputStream).use { out ->
                    out.write(body.toByteArray(StandardCharsets.UTF_8))
                    out.flush()
                }

                val code = conn.responseCode
                if (code !in 200..299) {
                    networkFailed = true
                    lastFailure = TtsFailKind.ENGINE
                    // 503 且报 model_loading / model_failed：云端自己在说「模型还没好」。
                    if (code == 503 || code == 500) {
                        val detail = try {
                            conn.errorStream?.let { es ->
                                readCappedBytes(es, 8 * 1024)?.toString(Charsets.UTF_8)
                            }.orEmpty()
                        } catch (_: Throwable) {
                            ""
                        }
                        if (detail.contains("model_loading") || detail.contains("model_failed")) {
                            healthOk = false
                            healthAt = System.currentTimeMillis()
                            Log.w(TAG, "云端模型未就绪（HTTP $code），标记为不可用")
                        }
                    }
                    Log.w(TAG, "云端 TTS 返回 HTTP $code（第 ${attempt + 1} 次）")
                    continue
                }
                val bytes = conn.inputStream.use { input -> readCappedBytes(input, MAX_AUDIO_BYTES) }
                if (bytes == null || bytes.size <= WAV_MIN_BYTES) {
                    networkFailed = true
                    lastFailure = TtsFailKind.ENGINE
                    Log.w(TAG, "云端音频异常（第 ${attempt + 1} 次）")
                    continue
                }
                Log.i(TAG, "云端 TTS 合成成功: ${bytes.size}B")
                resetFailures()
                return TtsOutcome.Success(bytes)
            } catch (t: Throwable) {
                networkFailed = true
                lastFailure = if (t is SocketTimeoutException) TtsFailKind.TIMEOUT else TtsFailKind.ENGINE
                Log.w(TAG, "云端 TTS 第 ${attempt + 1} 次失败: ${t.javaClass.simpleName}")
            } finally {
                conn?.disconnect()
            }
        }
        if (networkFailed) noteNetworkFailure()
        return TtsOutcome.Failure(lastFailure)
    }

    /**
     * 小米 MiMo 直连合成（provider=mimo）。
     *
     * 与网关 _mimo_synthesize 同构：目标文本放 role=assistant 的 message（官方要求），
     * user message 留空承载风格指令；文本里的 [laugh] 等情绪标签原样透传由小米解析。
     * 响应 choices[0].message.audio.data 为 base64 MP3，解码后返回给现有 /api/tts 通道。
     * 小米接口不支持 rate 调速，该参数在此忽略（音色自带天然语速）。
     */
    private fun synthesizeMimo(text: String, voice: String): TtsOutcome {
        // 前端音色尚未切换完成时可能带来 edge 音色 id，回落到小米默认音色，保证「装包即用」。
        val requested = voice.removePrefix("mimo:")
        val voiceName = if (MIMO_VOICES.any { it.id == "mimo:$requested" }) requested else "mimo_default"
        var conn: HttpURLConnection? = null
        try {
            val body = JSONObject()
                .put("model", config.mimoModel)
                .put("messages", JSONArray()
                    .put(JSONObject().put("role", "user").put("content", ""))
                    .put(JSONObject().put("role", "assistant").put("content", text)))
                .put("audio", JSONObject().put("format", "mp3").put("voice", voiceName))
                .put("stream", false)
                .toString()
            conn = URL(config.mimoEndpoint).openConnection() as HttpURLConnection
            conn.requestMethod = "POST"
            conn.connectTimeout = CONNECT_TIMEOUT_MS
            conn.readTimeout = MIMO_READ_TIMEOUT_MS
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
            conn.setRequestProperty("Accept", "application/json")
            // 小米鉴权头就叫 api-key（不是 Authorization / X-API-Key）。
            conn.setRequestProperty("api-key", config.mimoApiKey)
            BufferedOutputStream(conn.outputStream).use { out ->
                out.write(body.toByteArray(StandardCharsets.UTF_8))
                out.flush()
            }

            val code = conn.responseCode
            if (code !in 200..299) {
                // 只记状态码，绝不打印错误体或 api-key。
                Log.w(TAG, "小米 MiMo 返回 HTTP $code")
                noteNetworkFailure()
                return TtsOutcome.Failure(TtsFailKind.ENGINE)
            }
            val raw = readCappedBytes(conn.inputStream, MIMO_MAX_RESPONSE_BYTES)
                ?: run {
                    Log.w(TAG, "小米 MiMo 响应体读取失败或超限")
                    noteNetworkFailure()
                    return TtsOutcome.Failure(TtsFailKind.ENGINE)
                }
            val root = JSONObject(String(raw, Charsets.UTF_8))
            val choices = root.optJSONArray("choices")
            if (choices == null || choices.length() == 0) {
                Log.w(TAG, "小米 MiMo 响应无 choices")
                noteNetworkFailure()
                return TtsOutcome.Failure(TtsFailKind.ENGINE)
            }
            val audio = choices.optJSONObject(0)
                ?.optJSONObject("message")
                ?.optJSONObject("audio")
            val data = audio?.optString("data", "").orEmpty()
            if (data.isEmpty()) {
                Log.w(TAG, "小米 MiMo 响应无 audio.data")
                noteNetworkFailure()
                return TtsOutcome.Failure(TtsFailKind.ENGINE)
            }
            val mp3 = try {
                Base64.decode(data, Base64.DEFAULT)
            } catch (t: Throwable) {
                Log.w(TAG, "小米 MiMo base64 解码失败: ${t.javaClass.simpleName}")
                noteNetworkFailure()
                return TtsOutcome.Failure(TtsFailKind.ENGINE)
            }
            if (mp3.size <= WAV_MIN_BYTES) {
                Log.w(TAG, "小米 MiMo 返回音频过小: ${mp3.size}B")
                noteNetworkFailure()
                return TtsOutcome.Failure(TtsFailKind.ENGINE)
            }
            Log.i(TAG, "小米 MiMo 合成成功: ${mp3.size}B, voice=$voiceName")
            resetFailures()
            return TtsOutcome.Success(mp3)
        } catch (t: Throwable) {
            Log.w(TAG, "小米 MiMo 合成失败: ${t.javaClass.simpleName}")
            noteNetworkFailure()
            return TtsOutcome.Failure(
                if (t is SocketTimeoutException) TtsFailKind.TIMEOUT else TtsFailKind.ENGINE
            )
        } finally {
            try { conn?.disconnect() } catch (_: Throwable) { }
        }
    }

    /** 有界读取：超过 [maxBytes] 或发生 IO 异常时返回 null，绝不无上限读。 */
    private fun readCappedBytes(input: InputStream, maxBytes: Int): ByteArray? {
        val buffer = BufferedInputStream(input, 16 * 1024)
        val out = ByteArrayOutputStream(32 * 1024)
        val chunk = ByteArray(16 * 1024)
        var total = 0
        while (true) {
            val n = try {
                buffer.read(chunk)
            } catch (_: IOException) {
                return null
            }
            if (n < 0) break
            total += n
            if (total > maxBytes) return null
            out.write(chunk, 0, n)
        }
        return out.toByteArray()
    }

    /** 熔断窗口过期后重新计数；isUsable() 本身保持纯内存判断。 */
    private fun clearExpiredCircuit() {
        val until = degradedUntil
        if (until != 0L && System.currentTimeMillis() >= until) resetFailures()
    }

    /** 连续网络/服务端失败达到阈值后熔断 5 分钟。 */
    private fun noteNetworkFailure() {
        if (failureCount.incrementAndGet() >= FAIL_THRESHOLD) {
            degradedUntil = System.currentTimeMillis() + DEGRADE_WINDOW_MS
            Log.w(TAG, "云端连续失败 $FAIL_THRESHOLD 次，熔断 5 分钟")
        }
    }

    private fun resetFailures() {
        failureCount.set(0)
        degradedUntil = 0L
    }

    /** 读取 assets 默认值，再用「带版本戳的运行时配置」覆盖。 */
    private fun loadConfig(context: Context): Config {
        val assetsJson = try {
            context.assets.open("tts-cloud.json").bufferedReader(Charsets.UTF_8).readText()
        } catch (_: Throwable) {
            ""
        }
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        return resolveConfig(assetsJson, object : CloudConfigStore {
            override fun contains(key: String): Boolean = prefs.contains(key)
            override fun getString(key: String, defaultValue: String): String =
                prefs.getString(key, defaultValue) ?: defaultValue
            override fun getBoolean(key: String, defaultValue: Boolean): Boolean =
                prefs.getBoolean(key, defaultValue)
            override fun getInt(key: String, defaultValue: Int): Int = prefs.getInt(key, defaultValue)
        })
    }
}
