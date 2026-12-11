package com.talkghost.reader.tts

import android.content.Context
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

/**
 * 云端 TTS 客户端（三层保障的第二层）。
 *
 * App 只发文本 + 音色 + 语速，合成在海外 edge-tts 网关完成；本类只读有界音频字节，
 * 不加载任何 63MB 模型，LOW 档设备上也可安全使用。
 *
 * 合成契约（无需随网关音色数量变化）：
 * - GET  /health -> 200 且 ready/model_loaded=true
 * - POST /tts    <- {"text","voice","rate","format":"mp3"} -> MP3 字节流
 *
 * 多音色扩展（3.1.4）：GET /voices -> {"voices":[{"id","name","gender","tags"}]}，
 * 结果缓存 5 分钟，失败只沿用缓存、绝不影响合成链路；由 Router 的
 * /api/tts/status 透传给前端音色面板。
 *
 * 配置来源：assets/tts-cloud.json（随包默认），SharedPreferences `tg_tts_cloud`
 * 可运行时覆盖，便于云端域名变更后无需重编包（也可走 /api/tts/cloud/config）。
 */
class CloudTtsClient(private val context: Context) {

    companion object {
        private const val TAG = "TalkGhostCloudTts"

        /** 单段音频有界读取上限，防止云端异常响应撑爆主进程堆。 */
        private const val MAX_AUDIO_BYTES = 8 * 1024 * 1024

        private const val CONNECT_TIMEOUT_MS = 5_000
        /**
         * 读超时压到 10s：正常中文短句云端合成应在 3s 内返回，
         * 10s 还没回应基本可判定云端不可用，让用户尽快落到系统语音，
         * 而不是干等 45s（3.0.5 云端实测 504/502 时的真实教训）。
         */
        private const val READ_TIMEOUT_MS = 10_000
        private const val WARMUP_TIMEOUT_MS = 3_000
        /** /voices 是能力展示，超时更短；失败绝不拖慢 /api/tts/status。 */
        private const val VOICES_TIMEOUT_MS = 3_000
        private const val VOICES_TTL_MS = 5 * 60_000L
        private const val MAX_VOICES = 64
        /**
         * 不在客户端重试：段落级重试已由 player.js 的 FAIL_LIMIT 负责，
         * 两层重试叠加会让「云端挂了」的等待时间翻倍（10s → 20s）。
         */
        private const val MAX_RETRIES = 0
        private const val MAX_TEXT_CHARS = 300
        private const val WAV_MIN_BYTES = 64

        /** 连续网络/服务端失败达到阈值后熔断，避免反复等待 CloudRun 超时。 */
        private const val FAIL_THRESHOLD = 3
        private const val DEGRADE_WINDOW_MS = 5 * 60_000

        private const val PREFS_NAME = "tg_tts_cloud"
        private const val KEY_URL = "url"
        private const val KEY_API_KEY = "apiKey"
        private const val KEY_ENABLED = "enabled"
    }

    /** 云端配置快照。url 为空或 disabled 时 isConfigured()=false。 */
    data class Config(
        val enabled: Boolean = false,
        val url: String = "",
        val apiKey: String = "",
    )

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

    /** 网关动态音色缓存（3.1.4）；只作为展示数据，与合成熔断完全解耦。 */
    @Volatile
    private var voicesCache: List<TtsVoice> = emptyList()

    @Volatile
    private var voicesFetchedAt: Long = 0L

    private val voicesLock = Any()

    /** 配置是否可用（纯内存判断，绝不在此做网络请求）。 */
    fun isConfigured(): Boolean {
        val c = config
        return c.enabled && (c.url.startsWith("https://") || c.url.startsWith("http://"))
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

    /** 严格就绪判定：配置完成、未熔断，且 /health 明确报告 ready/model_loaded。 */
    fun isReadyForUse(): Boolean = isConfigured() && !isDegraded() && healthOk

    /** 供 /api/status 与 /api/tts/status 回报，不暴露 apiKey。 */
    fun snapshot(): Map<String, Any> = mapOf(
        "enabled" to config.enabled,
        "configured" to isConfigured(),
        "url" to config.url,
        "degraded" to isDegraded(),
        "voices" to voicesCache.size,
    )

    /** 运行时覆盖云端配置（写入 SharedPreferences，重启后仍生效）。 */
    fun configure(url: String, apiKey: String, enabled: Boolean) {
        val normalized = url.trim().trimEnd('/')
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
            .putString(KEY_URL, normalized)
            .putString(KEY_API_KEY, apiKey.trim())
            .putBoolean(KEY_ENABLED, enabled)
            .apply()
        config = Config(enabled, normalized, apiKey.trim())
        resetFailures()
        healthAt = 0L
        healthOk = false
        synchronized(voicesLock) {
            voicesCache = emptyList()
            voicesFetchedAt = 0L
        }
        warmupStarted.set(false)
        Log.i(TAG, "云端 TTS 配置已更新: enabled=$enabled, url=$normalized")
        fetchVoicesAsync(force = true)
    }

    /**
     * GET /health：3 秒轻量探测。只有 200 且响应体明确给出 ready/model_loaded=true
     * 才判可用；裸 {"ok":true} 不算就绪。探测结果不计入熔断，绝不抛到调用方。
     */
    fun health(): Boolean {
        var conn: HttpURLConnection? = null
        var ok = false
        try {
            if (isConfigured()) {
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
        // 云端已就绪时顺带刷新音色目录（异步、有界，失败不影响健康结论）。
        if (ok) fetchVoicesAsync()
        return ok
    }

    /** 后台预热（fire-and-forget）：只发轻量 GET，目标是把 CloudRun 实例唤醒。 */
    fun warmUpAsync() {
        if (!isConfigured() || !warmupStarted.compareAndSet(false, true)) return
        Thread({
            if (health()) Log.i(TAG, "云端 TTS 预热完成")
        }, "tg-tts-cloud-warmup").apply { isDaemon = true }.start()
    }

    // ---------------------------------------------------------------------- //
    // 多音色：网关 /voices 探测与缓存
    // ---------------------------------------------------------------------- //

    /**
     * 当前已知音色（非阻塞）。缓存过期时在后台刷新，本调用立即返回旧值。
     * 空列表表示尚未拉到，Router 会回退到内置 12 音色表。
     */
    fun voices(): List<TtsVoice> {
        val cached = voicesCache
        if (cached.isNotEmpty() && System.currentTimeMillis() - voicesFetchedAt < VOICES_TTL_MS) {
            return cached
        }
        fetchVoicesAsync()
        return cached
    }

    /** 后台刷新音色目录；重复调用自动合并。 */
    fun fetchVoicesAsync(force: Boolean = false) {
        if (!isConfigured()) return
        val stale = System.currentTimeMillis() - voicesFetchedAt >= VOICES_TTL_MS
        if (!force && voicesCache.isNotEmpty() && !stale) return
        Thread({ fetchVoices(force = force) }, "tg-tts-voices").apply { isDaemon = true }.start()
    }

    /**
     * 同步拉取 GET /voices（有界超时）。成功则整体替换缓存；失败只保留旧缓存，
     * 且不计入合成熔断——音色列表拉不到不影响继续朗读。
     */
    fun fetchVoices(force: Boolean = true): List<TtsVoice> {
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
     * 由 CompositeTtsEngine 决定下一步（系统语音兜底），绝不抛到代理线程。
     */
    fun synthesize(text: String, voice: String, rate: Float): TtsOutcome {
        if (!isUsable()) return TtsOutcome.Failure(TtsFailKind.ENGINE)
        clearExpiredCircuit()
        // 参数错误不是云端故障，直接失败但不计入熔断。
        if (text.isBlank() || text.length > MAX_TEXT_CHARS) {
            return TtsOutcome.Failure(TtsFailKind.ENGINE)
        }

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
                    // 这不是偶发网络抖动，重试没有意义；把健康缓存置为不可用，
                    // 让 CompositeTtsEngine 立刻判 cloudUsable=false → Router 回
                    // tts_all_engines_failed → 前端立即切系统语音，而不是重试两次再报错。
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
                            Log.w(TAG, "云端模型未就绪（HTTP $code），标记为不可用，转系统语音")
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

    /** 读取 assets 默认值，再用 SharedPreferences 覆盖（运行时配置优先）。 */
    private fun loadConfig(context: Context): Config {
        var enabled = false
        var url = ""
        var apiKey = ""
        try {
            val json = JSONObject(context.assets.open("tts-cloud.json").bufferedReader(Charsets.UTF_8).readText())
            enabled = json.optBoolean("enabled", false)
            url = json.optString("url", "")
            apiKey = json.optString("apiKey", "")
        } catch (_: Throwable) {
            // 配置文件缺失：云端通道默认关闭，安全降级
        }
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        if (prefs.contains(KEY_URL)) url = prefs.getString(KEY_URL, "") ?: ""
        if (prefs.contains(KEY_API_KEY)) apiKey = prefs.getString(KEY_API_KEY, "") ?: ""
        if (prefs.contains(KEY_ENABLED)) enabled = prefs.getBoolean(KEY_ENABLED, enabled)
        return Config(enabled, url.trim().trimEnd('/'), apiKey.trim())
    }
}
