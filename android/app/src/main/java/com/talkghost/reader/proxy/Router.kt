package com.talkghost.reader.proxy

import org.json.JSONArray
import org.json.JSONObject
import android.content.Context
import com.talkghost.reader.tts.CompositeTtsEngine
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLDecoder
import java.security.MessageDigest
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit

/** 请求模型（已剥离 HTTP 传输细节，便于 JVM 单测）。 */
data class Request(
    val method: String,
    val path: String,
    val query: String,
    val headers: Map<String, String>,
    val body: ByteArray,
)

/** 响应模型；headers 允许重复键（Set-Cookie）。body 为普通字节响应；大文件用 bodyStream 流式返回。 */
class Response(
    val status: Int,
    val headers: MutableList<Pair<String, String>> = mutableListOf(),
    val body: ByteArray = ByteArray(0),
    /** 流式响应体源（大文件下载用，边读边写，不整块驻留内存）；非流式为 null。 */
    val bodyStream: InputStream? = null,
    /** 流式响应体长度（远端声明，未知为 null）；用于决定 Content-Length 或分块编码。 */
    val streamLength: Long? = null,
) {
    companion object {
        /** 对齐 server.py 的 send_json：application/json + no-store + 附加头。 */
        fun json(obj: Any?, status: Int = 200, extraHeaders: List<Pair<String, String>> = emptyList()): Response {
            val hs = mutableListOf<Pair<String, String>>(
                "Content-Type" to "application/json; charset=utf-8",
                "Cache-Control" to "no-store",
            )
            hs.addAll(extraHeaders)
            return Response(status, hs, (obj?.toString() ?: "").toByteArray(Charsets.UTF_8))
        }

        fun errorJson(message: String, status: Int): Response =
            json(JSONObject().put("ok", false).put("message", message), status)

        fun plain(text: String, status: Int, contentType: String = "text/plain; charset=utf-8"): Response =
            Response(status, mutableListOf("Content-Type" to contentType), text.toByteArray(Charsets.UTF_8))

        /**
         * 流式响应：body 由 [bodyStream] 边读边写，不整块驻留内存（用于 APK 安装包等大文件）。
         * [contentLength] 为远端声明的长度，未知时传 null，代理层会改用分块传输编码。
         */
        fun stream(
            status: Int,
            headers: List<Pair<String, String>>,
            source: InputStream,
            contentLength: Long?,
        ): Response = Response(status, headers.toMutableList(), ByteArray(0), source, contentLength)
    }
}

/** 静态资源提供者（安卓侧从 assets/public 提供，单测侧用内存 Map）。 */
interface StaticProvider {
    fun serve(path: String): StaticFile?
}

class StaticFile(val contentType: String, val body: ByteArray)

/** TTS 音色条目（与 server.py TTS_VOICES 结构一致）。 */
data class TtsVoice(val id: String, val name: String, val gender: String, val tags: List<String>)

/** TTS 合成失败类别：超时 / 引擎异常。 */
enum class TtsFailKind { TIMEOUT, ENGINE }

/** 合成结果（引擎内部用 CountDownLatch 把异步合成同步化）。 */
sealed class TtsOutcome {
    class Success(val wav: ByteArray) : TtsOutcome()
    class Failure(val kind: TtsFailKind) : TtsOutcome()
}

/**
 * TTS 合成引擎抽象（纯 Kotlin，JVM 单测可注入 fake；APK 版实现为转发站点 edge-tts）。
 * 路由层只依赖此接口，引擎不可用时统一走 503 降级，由前端回退 system 引擎。
 */
interface TtsEngine {
    /**
     * 引擎能力是否可用（非阻塞查询，绝不等待模型加载）。
     *
     * 3.0.4 起 AndroidTtsEngine 懒加载：只要模型没有「加载失败」即为可用，
     * 真正的加载发生在首次 synthesize() 或显式 preload()。
     * 未就绪时 /api/tts 返回 503、/api/tts/status 返回 ok:false。
     */
    fun isReady(): Boolean

    /**
     * 设备上可用的音色。空列表表示由路由层回退到内置音色表。
     * 原生实现返回系统真实音色（离线优先），前端音色面板据此渲染。
     */
    fun voices(): List<TtsVoice> = emptyList()

    /** 合成语音，返回音频字节（内部阻塞至转发完成或超时）。 */
    fun synthesize(text: String, voice: String, rate: Float): TtsOutcome

    /**
     * 幂等触发后台预加载（默认空操作，兼容单测中的 fake 引擎）。
     * 3.0.5 起主进程实现为「向 :tts 独立进程投递 preload」，本进程不加载任何模型。
     */
    fun preload() {}

    /** 模型是否已就绪（仅用于 /api/tts/preload 回报，默认 false）。 */
    fun isModelLoaded(): Boolean = false

    /** 最近一次成功合成的 MIME；复合引擎可能返回本地 WAV 或云端 MP3。 */
    fun audioContentType(): String = "audio/wav"
}

/**
 * 路由层 —— 完整复刻 server.py 的全部 /api/… 行为：
 *
 * GET  /api/status          登录态
 * GET  /api/sync            增量同步（WP REST 优先，HTML 回退）
 * GET  /api/tts/status      TTS 能力探测
 * GET  /api/myip            诊断上报抓终端公网 IP（仅用户主动上报时调，短超时失败降级）
 * GET  /api/rebirth-code    当前账号转生码（JSON 优先，HTML 回退，30 分钟缓存，?force=1 强制刷新）
 * GET  /api/article/<id>    单篇正文
 * GET  /api/author/<key>    作者资料 + 文章
 * GET  /api/app/download-bg       启动系统后台下载（返回 downloadId，三重去重）
 * GET  /api/app/download-status   回前台查后台下载进度（含完整性校验 verified）
 * POST /api/login           登录（转发 jwt-auth/v1/token，JWT 仅存内存，HttpOnly Cookie 会话）
 * POST /api/loginWithToken   QQ 网页授权：站点 b2_token 核验后换本机会话（HttpOnly Cookie）
 * POST /api/tts             Android 原生 TextToSpeech 合成（WAV 字节流，引擎不可用返回 503 降级）
 * POST /api/avatar          头像刷新（b2/v1/getUserInfo）
 * POST /api/logout          登出
 * POST /api/call            b2/v1/<endpoint> 通用转发；wp/ 端点直连站点 WP REST 透传（需登录态）
 * 其余 GET                  静态文件
 */
class Router(
    private val remote: RemoteFetcher,
    private val sessions: Sessions = Sessions(),
    private val staticProvider: StaticProvider,
    private val ttsEngine: TtsEngine? = null,
    /** 当前安装包版本（由 ProxyServer 从 PackageManager 读取，用于「检查更新」兜底）。 */
    private val appVersionName: String = "",
    private val appVersionCode: Int = 0,
    /** 应用上下文，用于 save-apk 落盘路径与 install 调起系统安装器。 */
    private val context: Context? = null,
    /**
     * 后台下载适配器：由 ProxyServer 在有 context 时注入 AndroidBgDownloader；
     * 单测 / PWA 侧为 null，两条新路由据此返回 unsupported 让前端回退旧流式路径。
     */
    private val bgDownloader: BgDownloader? = null,
) {

    fun handle(req: Request): Response {
        return try {
            route(req)
        } catch (e: Exception) {
            // 兜底：任何路由内部异常以 500 返回，不中断连接
            Response.errorJson("local proxy error: ${e.message ?: e.javaClass.simpleName}", 500)
        } catch (t: Throwable) {
            // 兜底：OutOfMemoryError 等 Error 不属于 Exception，旧 catch 拦不住会导致
            // 代理工作线程未捕获异常 → 进程闪退。开屏同步链路在低配设备上可能触发 OOM，
            // 这里兜底返回 500，前端降级跳过，绝不因单个同步任务崩溃整个 App。
            Response.errorJson("local proxy error: ${t.javaClass.simpleName}", 500)
        }
    }

    private fun route(req: Request): Response {
        val sid = sessions.cookieSid(req.headers["cookie"])
        return when (req.method) {
            "GET" -> when {
                req.path == "/api/status" -> handleStatus(sid)
                req.path == "/api/sync" -> handleSync(req.query)
                req.path == "/api/tts/status" -> handleTtsStatus()
                req.path == "/api/rebirth-code" -> handleRebirthCode(sid, parseQuery(req.query))
                req.path == "/api/app/version" -> handleAppVersion()
                req.path == "/api/app/features" -> handleAppFeatures()
                req.path == "/api/app/download" -> handleAppDownload()
                req.path == "/api/app/save-apk" -> handleSaveApk()
                req.path == "/api/app/install" -> handleInstall()
                req.path == "/api/app/download-bg" -> handleStartBgDownload(req.query)
                req.path == "/api/app/download-status" -> handleBgDownloadStatus(req.query)
                req.path == "/api/image" -> handleImage(req.query)
                req.path == "/api/myip" -> handleMyIp()
                ARTICLE_RE.matches(req.path) -> handleArticle(ARTICLE_RE.matchEntire(req.path)!!.groupValues[1])
                AUTHOR_RE.matches(req.path) -> handleAuthor(AUTHOR_RE.matchEntire(req.path)!!.groupValues[1])
                req.path.startsWith("/api/") -> Response.errorJson("不支持的 GET 接口", 404)
                else -> serveStatic(req.path)
            }
            "POST" -> when (req.path) {
                "/api/login" -> handleLogin(req)
                "/api/loginWithToken" -> handleLoginWithToken(req)
                "/api/tts" -> handleTts(req)
                "/api/tts/cloud" -> handleTtsCloud(req)
                "/api/tts/cloud/config" -> handleTtsCloudConfig(req)
                "/api/tts/preload" -> handleTtsPreload()
                "/api/avatar" -> handleAvatar(sid)
                "/api/logout" -> handleLogout(sid)
                "/api/call" -> handleCall(req, sid)
                "/api/wp" -> handleWp(req, sid)
                "/api/calendar" -> handleCalendar(req, sid)
                "/api/calendar-sign" -> handleCalendarSign(req, sid)
                "/api/diag" -> handleDiag(req)
                else -> Response.errorJson("不支持的接口", 404)
            }
            else -> Response.errorJson("不支持的请求方法", 501)
        }
    }

    // ---------- helpers ----------

    private fun serveStatic(path: String): Response {
        val f = staticProvider.serve(path)
            ?: return Response.plain("Not found", 404)
        // 静态资源禁止 WebView 缓存：本地代理 origin 固定为 127.0.0.1:18099，
        // 跨 App 版本不变；若不带 no-store，旧版 JS/CSS 会被 WebView HTTP 缓存
        // 复用，导致装上新版 APK 却仍执行旧前端（灵异圈 / 相关故事修复不生效）。
        // index.html 里的资源 URL 同时带 ?v= 版本号，双重保险破除既有缓存条目。
        return Response(
            200,
            mutableListOf(
                "Content-Type" to f.contentType,
                "Cache-Control" to "no-store, no-cache, must-revalidate, max-age=0",
                "Pragma" to "no-cache",
            ),
            f.body,
        )
    }

    /** 对齐 server.py 的 read_body：JSON 优先，其余按 form 解析（丢弃空值、重复键取首个）。 */
    private fun parseBody(req: Request): JSONObject {
        if (req.body.isEmpty()) return JSONObject()
        val ctype = req.headers["content-type"] ?: ""
        val raw = String(req.body, Charsets.UTF_8)
        if (ctype.contains("application/json")) {
            return try { JSONObject(raw) } catch (_: Exception) { JSONObject() }
        }
        val out = JSONObject()
        for (pair in raw.split("&")) {
            if (pair.isEmpty()) continue
            val idx = pair.indexOf('=')
            val kRaw = if (idx >= 0) pair.substring(0, idx) else pair
            val vRaw = if (idx >= 0) pair.substring(idx + 1) else ""
            val k = try { URLDecoder.decode(kRaw, "UTF-8") } catch (_: Exception) { kRaw }
            val v = try { URLDecoder.decode(vRaw, "UTF-8") } catch (_: Exception) { vRaw }
            if (v.isEmpty()) continue
            if (!out.has(k)) out.put(k, v)
        }
        return out
    }

    private fun parseQuery(query: String): Map<String, List<String>> {
        val out = HashMap<String, MutableList<String>>()
        if (query.isEmpty()) return out
        for (pair in query.split("&")) {
            if (pair.isEmpty()) continue
            val idx = pair.indexOf('=')
            val kRaw = if (idx >= 0) pair.substring(0, idx) else pair
            val vRaw = if (idx >= 0) pair.substring(idx + 1) else ""
            val k = try { URLDecoder.decode(kRaw, "UTF-8") } catch (_: Exception) { kRaw }
            val v = try { URLDecoder.decode(vRaw, "UTF-8") } catch (_: Exception) { vRaw }
            out.getOrPut(k) { mutableListOf() }.add(v)
        }
        return out
    }

    private fun obj(block: JSONObject.() -> Unit): JSONObject = JSONObject().apply(block)

    /**
     * 取 HTML 内联脚本中 `"marker"` 后紧跟的 JSON 值原文（对齐 server.py._json_after）。
     *
     * 站点把 authorBadges / authorTags 写成内联 JSON，中文用 \uXXXX 转义，数组里每个 tag
     * 是 {name,color,desc} 对象。旧实现用 `"name":"..."` 正则只能抠出 name 字符串数组，
     * color/desc 全丢；前端 .tg-badge--tag 是白字，靠站点 color 做背景，丢失后真机浅色
     * 主题下勋章「看起来没显示」。这里改为取完整 JSON 值再交 JSONObject/JSONArray 解析，
     * 由 org.json 统一处理 \uXXXX 转义（等价于 Python JSONDecoder().raw_decode）。
     *
     * 用花括号/方括号深度计数 + 字符串内转义跳过，精确找到值的结束位置；不支持的形态
     * 返回空串，调用方按「无数据」降级，绝不拼造。
     *
     * @param text 作者页 HTML
     * @param marker JSON key，含引号，如 `"authorTags"`
     * @return marker 后 JSON 值原文；找不到 / 形态异常返回 ""
     */
    private fun jsonValueAfter(text: String, marker: String): String {
        val keyAt = text.indexOf(marker)
        if (keyAt < 0) return ""
        val colon = text.indexOf(':', keyAt + marker.length)
        if (colon < 0) return ""
        var i = colon + 1
        while (i < text.length && text[i] <= ' ') i++
        if (i >= text.length) return ""
        val open = text[i]
        val close: Char
        if (open == '{') close = '}'
        else if (open == '[') close = ']'
        else return ""
        val start = i
        var depth = 0
        var inString = false
        var escaped = false
        while (i < text.length) {
            val ch = text[i]
            if (inString) {
                if (escaped) escaped = false
                else if (ch == '\\') escaped = true
                else if (ch == '"') inString = false
            } else {
                when (ch) {
                    '"' -> inString = true
                    '{', '[' -> depth++
                    '}', ']' -> {
                        depth--
                        if (depth == 0 && ch == close) return text.substring(start, i + 1)
                    }
                }
            }
            i++
        }
        return ""
    }

    /** authorTags → [{name,color,desc}]，对齐 server.py._author_tags（只保留真实字段）。 */
    private fun authorTags(raw: String): JSONArray {
        val out = JSONArray()
        if (raw.isEmpty()) return out
        val parsed = JsonUtil.parseJson(raw)
        val list: JSONArray = when (parsed) {
            is JSONArray -> parsed
            is JSONObject -> JSONArray().put(parsed)   // 单对象也兼容
            else -> return out
        }
        for (k in 0 until list.length()) {
            when (val item = list.opt(k)) {
                is JSONObject -> {
                    val name = item.optString("name").ifEmpty { item.optString("title") }
                        .ifEmpty { item.optString("label") }
                    if (name.isNotEmpty()) {
                        out.put(obj {
                            put("name", name)
                            put("color", item.optString("color"))
                            put("desc", item.optString("desc").ifEmpty { item.optString("description") })
                        })
                    }
                }
                is String -> if (item.isNotEmpty()) {
                    out.put(obj { put("name", item); put("color", ""); put("desc", "") })
                }
            }
        }
        return out
    }

    // ---------- GET routes ----------

    private fun handleStatus(sid: String?): Response {
        val entry = sessions.get(sid)
        return Response.json(obj {
            put("ok", entry != null)
            put("user", entry?.user ?: JSONObject.NULL)
            put("expiresAt", entry?.let { isoOf(it.expiresAt) } ?: JSONObject.NULL)
            // 云端 TTS 配置回显（不含 apiKey），便于部署后运行时切换域名
            val engine = ttsEngine
            if (engine is CompositeTtsEngine) {
                put("ttsCloud", JSONObject(engine.cloudSnapshot()))
            }
        })
    }

    /** 秒级时间戳 → 本地时区 ISO8601（给前端显示「有效期至 …」）。 */
    private fun isoOf(epochSeconds: Long): String {
        val fmt = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ssZ", Locale.US)
        return fmt.format(Date(epochSeconds * 1000))
    }

    /**
     * GET /api/rebirth-code：读取当前账号的转生码。
     *
     * 站点把转生码渲染在公开用户页（/users/<slug>），但 getUserInfo 不一定返回 link。
     * 因此链路为：JSON 自定义字段 → getUserInfo 里的主页链接 → 从 user_nicename 等字段
     * 拼主页链接 → 用户主页 HTML 正则 → getUserInvList 兜底。30 分钟本地缓存（?force=1 强制刷新），失败可用过期值。
     */
    private fun handleRebirthCode(sid: String?, qs: Map<String, List<String>> = emptyMap()): Response {
        val entry = sessions.get(sid)
            ?: return Response.errorJson("请先登录", 401)
        // 用户手动点「重新获取并复制转生码」时必须绕过缓存：缓存会把刷新也挡住，
        // 用户看到的就是「过了一天还是旧值」。自动拉取仍可吃缓存。
        val forceFlag = (qs["force"]?.firstOrNull() ?: qs["refresh"]?.firstOrNull() ?: "").trim()
        val force = forceFlag == "1" || forceFlag.equals("true", ignoreCase = true) ||
            forceFlag.equals("yes", ignoreCase = true)
        val cached = readRebirthCache(sid)
        return try {
            val now = System.currentTimeMillis()
            val hit = cached
            if (hit != null && shouldUseRebirthCache(force, hit, now)) {
                val code = hit.first
                return Response.json(obj {
                    put("ok", true)
                    put("code", code)
                    put("cached", true)
                })
            }

            val (_, info) = remote.requestRemoteJson("b2/v1/getUserInfo", JSONObject(), entry.token)
            var code = findRebirthCodeInInfo(info)
            if (code.isEmpty()) {
                // 去重保序：优先站点明确给出的链接，其次按用户标识拼出的主页。
                val links = LinkedHashSet<String>()
                findRebirthProfileLinkInInfo(info).let { if (it.isNotEmpty()) links.add(it) }
                deriveRebirthProfileKeys(info).forEach { key ->
                    links.add(SiteConfig.SITE + "/users/" + urlEncodeComponent(key))
                }
                for (link in links) {
                    val (status, html) = remote.httpGet(link)
                    if (status == 200 && html.isNotEmpty()) {
                        code = parseRebirthCodeFromHtml(html)
                        if (code.isNotEmpty()) break
                    }
                }
            }
            // 最后一跳：站点邀请/转生列表接口（若登录账号有权限）。
            if (code.isEmpty()) {
                val (_, inv) = remote.requestRemoteJson("b2/v1/getUserInvList", JSONObject(), entry.token)
                code = findRebirthCodeInInfo(inv)
            }

            if (code.isNotEmpty()) {
                writeRebirthCache(sid, code, now)
                Response.json(obj {
                    put("ok", true)
                    put("code", code)
                    put("cached", false)
                })
            } else if (cached != null && cached.first.isNotEmpty()) {
                // 本次没取到新码：旧值只能作为「可能已过期」的提示返回，绝不冒充当前值
                Response.json(staleRebirthEnvelope(cached, "暂时取不到最新的转生码，可能已过期，请点击重试"))
            } else {
                Response.json(obj {
                    put("ok", false)
                    put("reason", "not_found")
                    put("message", "暂时取不到转生码，请确认账号已登录或点击重试")
                })
            }
        } catch (_: OutOfMemoryError) {
            staleOrRebirthError(cached, "内存不足，暂时取不到转生码")
        } catch (t: Throwable) {
            staleOrRebirthError(cached, t.message?.takeIf { it.isNotBlank() } ?: "暂时取不到转生码")
        }
    }

    /**
     * 异常 / 降级兜底：一律以 HTTP 200 返回可消费的错误信封。
     * 有旧值时**不冒充成功**（客户原则：站点即真源，绝不拿过期缓存冒充当前值）：
     * 返回 ok:false + stale:true + 旧码，前端据此显示「可能已过期，点此重试」，
     * 而不是把旧码当成当前转生码展示。
     */
    private fun staleOrRebirthError(cached: Pair<String, Long>?, message: String): Response =
        Response.json(staleRebirthEnvelope(cached, message))

    /**
     * 装配「取不到最新转生码」的信封（抽成纯函数便于单测；真机路径依赖 SharedPreferences）。
     * @param cached (旧码, 写入时刻)，无缓存为 null
     * @param message 失败原因文案
     */
    internal fun staleRebirthEnvelope(cached: Pair<String, Long>?, message: String): JSONObject {
        val hit = cached
        return if (hit != null && hit.first.isNotEmpty()) {
            obj {
                put("ok", false)
                put("code", hit.first)
                put("cached", true)
                put("stale", true)
                put("reason", "stale")
                put("message", message.ifBlank { "暂时取不到最新的转生码，可能已过期，请点击重试" })
            }
        } else {
            obj {
                put("ok", false)
                put("reason", "error")
                put("message", message)
            }
        }
    }

    /** 从 getUserInfo / getUserInvList 的白名单字段读取转生码（严禁把 body.code 当转生码）。 */
    private fun findRebirthCodeInInfo(info: Any?): String {
        for (node in rebirthInfoNodes(info)) {
            for (key in REBIRTH_CODE_KEYS) {
                val value = node.opt(key)
                if (value == null || value == JSONObject.NULL) continue
                val text = value.toString().trim()
                if (REBIRTH_CODE_RE.matches(text)) return text
            }
        }
        return ""
    }

    /** 站点用户主页 URL（/users/ 或 /author/，兼容 http/https/协议相对）。 */
    private fun findRebirthProfileLinkInInfo(info: Any?): String {
        for (node in rebirthInfoNodes(info)) {
            // 直接从链接类字段取
            for (key in REBIRTH_LINK_KEYS) {
                val value = node.opt(key) ?: continue
                val match = REBIRTH_PROFILE_URL_RE.find(value.toString().trim()) ?: continue
                return "https://www.talkghost.com/" + match.groupValues[1] + "/" + match.groupValues[2]
            }
        }
        return ""
    }

    /**
     * 从 getUserInfo 的用户标识拼主页 slug。站点 B2 主题真实字段为 user_nicename / nicename；
     * 不用 display_name（可能含中文与空格），数字 id 仅在没有 slug 时兜底。
     */
    private fun deriveRebirthProfileKeys(info: Any?): List<String> {
        val nodes = rebirthInfoNodes(info)
        val slugs = LinkedHashSet<String>()
        val numericIds = LinkedHashSet<String>()
        for (key in REBIRTH_SLUG_KEYS) {
            for (node in nodes) {
                val value = node.opt(key) ?: continue
                val text = value.toString().trim()
                if (REBIRTH_SLUG_RE.matches(text)) slugs.add(text)
            }
        }
        if (slugs.isEmpty()) {
            for (key in arrayOf("user_id", "id", "author_id")) {
                for (node in nodes) {
                    val value = node.opt(key) ?: continue
                    val text = value.toString().trim()
                    if (text.isNotEmpty() && REBIRTH_SLUG_RE.matches(text)) numericIds.add(text)
                }
            }
        }
        return (slugs + numericIds).toList()
    }

    /** 在根/data/user_data/user 等任意嵌套层收集候选容器，最多递归 4 层。 */
    private fun rebirthInfoNodes(info: Any?): List<JSONObject> {
        val out = mutableListOf<JSONObject>()
        fun walk(node: Any?, depth: Int) {
            if (depth > 4) return
            when (node) {
                is JSONObject -> {
                    out.add(node)
                    for (key in node.keys()) walk(node.opt(key), depth + 1)
                }
                is JSONArray -> {
                    for (i in 0 until minOf(node.length(), 12)) walk(node.opt(i), depth + 1)
                }
            }
        }
        walk(info, 0)
        return out
    }

    /** 转生码在站点用户页有两处：.user-handle > b 与 .user-info-code 内的 b。 */
    private fun parseRebirthCodeFromHtml(html: String): String {
        val normalized = html.replace("&nbsp;", " ").replace('\u00A0', ' ')
        for (regex in REBIRTH_HTML_PATTERNS) {
            val match = regex.find(normalized) ?: continue
            val code = match.groupValues.getOrNull(1).orEmpty()
            if (code.isNotEmpty()) return code
        }
        return ""
    }

    /**
     * 读取 (code, 写入时刻毫秒)；无缓存、字段损坏或属于其他会话时返回 null。
     * owner 用 sid 而非 token：token 属敏感凭据，不写入普通偏好存储。
     */
    private fun readRebirthCache(sid: String?): Pair<String, Long>? {
        val ctx = context ?: return null
        val owner = sid.orEmpty()
        if (owner.isEmpty()) return null
        return try {
            val prefs = ctx.getSharedPreferences(REBIRTH_PREFS, Context.MODE_PRIVATE)
            if (prefs.getString(REBIRTH_PREF_OWNER, "").orEmpty() != owner) return null
            val code = prefs.getString(REBIRTH_PREF_CODE, "").orEmpty().trim()
            val at = prefs.getLong(REBIRTH_PREF_AT, 0L)
            if (code.isEmpty() || at <= 0L) null else code to at
        } catch (_: Throwable) {
            null
        }
    }

    /** 写缓存失败不影响本次返回（例如存储已满）。 */
    private fun writeRebirthCache(sid: String?, code: String, at: Long) {
        val ctx = context ?: return
        val owner = sid.orEmpty()
        if (owner.isEmpty()) return
        try {
            ctx.getSharedPreferences(REBIRTH_PREFS, Context.MODE_PRIVATE)
                .edit()
                .putString(REBIRTH_PREF_OWNER, owner)
                .putString(REBIRTH_PREF_CODE, code)
                .putLong(REBIRTH_PREF_AT, at)
                .apply()
        } catch (_: Throwable) {
            // 缓存是加速项，不因持久化失败阻断主流程
        }
    }

    private fun handleSync(query: String): Response {
        val qs = parseQuery(query)
        val after = qs["after"]?.firstOrNull()?.trim() ?: ""
        val limit = (qs["limit"]?.firstOrNull()?.trim()?.toIntOrNull() ?: 20).coerceIn(1, 50)
        val (mode, posts) = SiteSync.doSync(remote, after, limit)
        return Response.json(obj {
            put("ok", true)
            put("mode", mode)
            put("updatedAt", SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(Date()))
            put("count", posts.size)
            put("posts", JSONArray(posts))
        })
    }

    private fun handleArticle(id: String): Response {
        val (status, html) = remote.httpGet(SiteConfig.SITE + "/" + id + ".html")
        if (status != 200 || html.isEmpty()) {
            return Response.errorJson("文章抓取失败，请稍后重试", 502)
        }
        val p = ArticleParser()
        p.parse(html)
        val article = obj {
            put("id", id)
            put("title", p.title)
            put("url", SiteConfig.SITE + "/" + id + ".html")
            put("date", p.date)
            put("paragraphs", JSONArray(p.paragraphs.take(400)))
            put("images", JSONArray(p.images.distinct().take(12)))
            for (k in ArticleParser.AUTHOR_FIELDS) put(k, p.author.optString(k))
        }
        return Response.json(obj {
            put("ok", true)
            put("article", article)
        })
    }

    private fun handleAuthor(key: String): Response {
        var author = SiteSync.fetchAuthorRest(remote, key)
        var pageHtml = ""
        val posts = mutableListOf<JSONObject>()
        if (author == null) {
            // 回退：抓取 B2 用户页的静态部分（og:title 名称、.user-bio 简介）
            val (st, html) = remote.httpGet(SiteConfig.SITE + "/users/" + urlEncodeComponent(key))
            if (st != 200 || html.isEmpty()) {
                return Response.errorJson("未找到该作者", 404)
            }
            pageHtml = html
            var name = ""
            val mTitle = OG_TITLE_RE.find(html)
            if (mTitle != null) {
                name = mTitle.groupValues[1]
                    .replace("的基本信息", "")
                    .replace(" _ 中国灵异网", "")
                    .trim()
            }
            var bio = ""
            val mBio = USER_BIO_RE.find(html)
            if (mBio != null) {
                bio = JsonUtil.stripTags(mBio.groupValues[1])
            }
            author = JSONObject()
            author.put("author", name.ifEmpty { key })
            author.put("author_id", key)
            // 用户页是 Vue SPA，静态 HTML 里没有真实头像；用 App 首页接口的作者索引补齐。
            author.put("author_avatar", SiteSync.findAppAuthorAvatar(remote, key))
            author.put("author_url", SiteConfig.SITE + "/users/" + urlEncodeComponent(key))
            author.put("author_bio", bio)
        }
        val resolvedAuthor = author ?: JSONObject()

        // 单一线性流程（真根因修复）：REST 命中与 HTML 兜底两条路径统一在此确定数字 wp id。
        // B2 user_code（如 dBAAxnlrp）不是 WP nicename，search 查不到作者，但用户页
        // cfg.authorId 才是真实 WP id。旧实现只在 identityWpId 里用它（身份/勋章），
        // 没回填 author.wp_id，导致文章源拿不到 id、恒 0 篇；posts 拉取又在 author!=null
        // 分支内，只改 else 分支的回填同样无效。这里先定 id → 回填 → 再统一拉文章。
        var finalWpId = resolvedAuthor.optString("wp_id")
        if (finalWpId.isEmpty() && key.all { it.isDigit() }) finalWpId = key
        // pageHtml 全程最多抓一次：仅当仍缺 wp id 时补抓；数字 id 路径沿用旧行为（不多发请求）。
        if (finalWpId.isEmpty() && pageHtml.isEmpty()) {
            val (hst, h) = remote.httpGet(SiteConfig.SITE + "/users/" + urlEncodeComponent(key))
            if (hst == 200 && h.isNotEmpty()) pageHtml = h
        }
        if (finalWpId.isEmpty() && pageHtml.isNotEmpty()) {
            finalWpId = AUTHOR_WP_ID_RE.find(pageHtml)?.groupValues?.get(1) ?: ""
        }
        // ★★ 回填：文章源与 identity 复用同一个 id，杜绝「回填了但不拉文章」。
        resolvedAuthor.put("wp_id", finalWpId)

        if (finalWpId.isNotEmpty()) {
            val (status, data) = remote.requestRemote(
                "wp/v2/posts?author=" + urlEncodeComponent(finalWpId) + "&per_page=20&orderby=date&order=desc",
                null, null,
            )
            if (status == 200 && data is JSONArray) {
                val users = SiteSync.fetchWpUsers(remote)
                val cats = SiteSync.fetchWpCategories(remote)
                for (i in 0 until data.length()) {
                    val raw = data.optJSONObject(i) ?: continue
                    if (raw.isNull("id")) continue
                    posts.add(SiteSync.normalizeWpPost(raw, users, cats))
                }
            }
            // WP REST 拿不到 B2 自定义头像：先用 App 首页索引（命中缓存不发请求），
            // 再退回最新文章详情页解析，避免为了一个头像抓整页。
            if (resolvedAuthor.optString("author_avatar").isEmpty()) {
                val indexed = SiteSync.findAppAuthorAvatar(remote, key)
                if (indexed.isNotEmpty()) resolvedAuthor.put("author_avatar", indexed)
            }
            if (resolvedAuthor.optString("author_avatar").isEmpty() && posts.isNotEmpty()) {
                val (st, html) = remote.httpGet(posts[0].optString("url"))
                if (st == 200 && html.isNotEmpty()) {
                    val ap = ArticleParser()
                    ap.parse(html)
                    if (ap.author.optString("author_avatar").isNotEmpty()) {
                        resolvedAuthor.put("author_avatar", ap.author.optString("author_avatar"))
                    }
                    if (resolvedAuthor.optString("author").isEmpty() && ap.author.optString("author").isNotEmpty()) {
                        resolvedAuthor.put("author", ap.author.optString("author"))
                    }
                }
            }
        }

        // 作者身份：B2 slug 不是 WP 数字 id，getUserPublicData 必须传数字 id；
        // identityWpId 复用 finalWpId，不再二次提取 / 重复抓用户页。
        val identity = authorIdentity(remote, finalWpId, pageHtml)
        val capped = if (posts.size > 50) posts.subList(0, 50) else posts
        return Response.json(obj {
            put("ok", true)
            put("author", resolvedAuthor)
            put("posts", JSONArray(capped))
            put("identity", identity)
        })
    }

    /**
     * 作者身份资料，契约与 server.py._author_identity 一致：
     * REST 权威字段优先，HTML 补认证名 / tag / 降级昵称与等级；缺失一律留空。
     */
    private fun authorIdentity(remote: RemoteFetcher, wpId: String, html: String): JSONObject {
        val out = obj {
            put("name", "")
            put("user_title", "")
            put("verify", JSONObject.NULL)
            put("lv", JSONObject.NULL)
            put("badgeName", "")
            put("tags", JSONArray())
            put("desc", "")
        }
        if (wpId.isNotEmpty()) {
            val (status, data) = remote.requestRemote(
                "b2/v1/getUserPublicData",
                linkedMapOf("user_id" to wpId),
                null,
            )
            if (status == 200 && data is JSONObject) {
                val name = data.optString("name")
                if (name.isNotEmpty()) out.put("name", name)
                val title = data.opt("user_title")
                if (title is String && title.isNotEmpty()) out.put("user_title", title)
                val verify = data.opt("verify")
                if (verify != null) out.put("verify", verify)
                // 与 server.py._author_identity 保持同一形状：下发完整 lv 对象
                // {vip:{...}, lv:{name,lv:'lvN'}}；前端 identityProfile 再取内层。
                // 早期版本只下发内层，前端会把字符串 'lvN' 当等级对象，渲染出 lvNaN。
                val lv = data.opt("lv")
                if (lv != null) out.put("lv", lv)
                val desc = data.optString("desc")
                if (desc.isNotEmpty()) out.put("desc", desc)
            }
        }
        if (html.isEmpty()) return out
        val badgeMarker = "\"authorBadges\""
        val bi = html.indexOf(badgeMarker)
        if (bi >= 0) {
            val colon = html.indexOf(':', bi + badgeMarker.length)
            if (colon >= 0) {
                val end = html.indexOf("\"authorTags\"", colon + 1)
                val segment = html.substring(colon + 1, if (end > colon) end else minOf(colon + 2000, html.length))
                // 站点 HTML 内联 JSON 用 \uXXXX 存中文（真机实测 authorBadges /
                // authorTags 都是转义串），必须与 server.py 的 JSONDecoder 一样解码，
                // 否则前端拿到字面 `\u7ad9\u957f` 而非「站长」。
                val name = AUTHOR_JSON_NAME_RE.find(segment)?.groupValues?.get(1)
                    ?.let { JsonUtil.decodeJsonStringLiteral(it) } ?: ""
                if (name.isNotEmpty()) out.put("badgeName", name)
            }
        }
        // authorTags 必须按完整 JSON 解析成 [{name,color,desc}]，与 server.py._author_identity
        // 一致。旧正则只抠 name、丢 color/desc，真机浅色主题下 .tg-badge--tag 白字无底色
        // 因而「看不到勋章」；测试走 Python server.py 却能拿到 color，故测试 PASS 真机失败。
        val tags = authorTags(jsonValueAfter(html, "\"authorTags\""))
        if (tags.length() > 0) out.put("tags", tags)
        if (out.optString("name").isEmpty()) {
            val name = AUTHOR_DISPLAY_RE.find(html)?.groupValues?.get(1)?.trim() ?: ""
            if (name.isNotEmpty()) out.put("name", name)
        }
        if (out.isNull("lv")) {
            val m = AUTHOR_LV_RE.find(html)
            if (m != null) {
                val inner = obj {
                    put("lv", "lv" + m.groupValues[1])
                    put("name", AUTHOR_LV_NAME_RE.find(html)?.groupValues?.get(1)?.trim() ?: "")
                }
                out.put("lv", obj { put("lv", inner) })
            }
        }
        return out
    }

    /**
     * 封面图回源代理：Webview 直连 CDN 失败时的最后兜底。
     *
     * 只允许站点图片域名 + https，避免把本地代理变成开放转发器；返回同一真实 URL
     * 的字节，前端不做任何假图替换。命中后由浏览器缓存一天，后续切 Tab 不再回源。
     */
    private fun handleImage(query: String): Response {
        val raw = parseQuery(query)["url"]?.firstOrNull().orEmpty()
        if (raw.isEmpty()) return Response.errorJson("缺少图片地址", 400)
        val url = try { URL(raw) } catch (_: Exception) { return Response.errorJson("图片地址无效", 400) }
        val host = url.host.lowercase(Locale.US)
        val allowed = url.protocol.equals("https", ignoreCase = true) &&
            (host == "cdn.talkghost.com" || host.endsWith(".talkghost.com") ||
                host == "thirdqq.qlogo.cn" || host == "q.qlogo.cn")
        if (!allowed) return Response.errorJson("图片域名不允许", 403)
        val (status, bytes) = remote.requestBinary(url.toString(), null, null)
        if (status !in 200..299 || bytes.isEmpty()) return Response.errorJson("图片回源失败", 502)
        val path = url.path.lowercase(Locale.US)
        val mime = when {
            path.endsWith(".webp") -> "image/webp"
            path.endsWith(".png") -> "image/png"
            path.endsWith(".gif") -> "image/gif"
            path.endsWith(".avif") -> "image/avif"
            else -> "image/jpeg"
        }
        return Response(200, mutableListOf(
            "Content-Type" to mime,
            "Cache-Control" to "public, max-age=86400",
        ), bytes)
    }

    // ---------- POST routes ----------

    private fun handleLogin(req: Request): Response {
        val body = parseBody(req)
        val username = body.optString("username").trim()
        val password = body.optString("password")
        if (username.isEmpty() || password.isEmpty()) {
            return Response.errorJson("请输入账号和密码", 400)
        }
        // 密码只出现在本次转发请求中，不落盘、不写日志
        val (status, res) = remote.requestRemote(
            "jwt-auth/v1/token",
            linkedMapOf("username" to username, "password" to password),
            null,
        )
        val token = (res as? JSONObject)?.optString("token") ?: ""
        if (status == 200 && token.isNotEmpty()) {
            val jr = res as JSONObject
            val sid = sessions.newSid()
            // 站点 jwt-auth/v1/token 的真实返回（2026-12-11 实测）字段是
            // id / name / avatar / cover / desc / user_title / verify / b2zy_badges / lv，
            // 并没有 user_id / user_display_name / user_nicename。旧代码因此把 id 置空、
            // name 回退成登录输入的邮箱 —— 用户看到的「我的页显示 uid/账号」真因。
            val directName = jr.optString("name").ifEmpty { jr.optString("user_display_name") }
                .ifEmpty { jr.optString("display_name") }.ifEmpty { jr.optString("nickname") }
                .ifEmpty { username }
            val directId = jr.optString("id").ifEmpty { jr.optString("user_id") }
                .ifEmpty { jr.optString("user_nicename") }
            val user = obj {
                put("id", directId)
                put("name", directName)
                put("email", jr.optString("user_email"))
                put("user_code", jr.optString("user_code"))
                put("avatar", jr.optString("avatar").ifEmpty { jr.optString("avatar_webp") })
                // 登录响应本身已带齐资料，直接落进会话，慢网络下也不空白
                put("cover", jr.optString("cover").ifEmpty { jr.optString("cover_webp") })
                put("signature", jr.optString("signature"))
                put("desc", jr.optString("desc"))
                put("user_title", jr.optString("user_title"))
                put("verify", if (jr.has("verify")) jr.opt("verify") else JSONObject.NULL)
                put("b2zy_badges", JsonUtil.badgeNames(jr.opt("b2zy_badges")))
                put("lv", if (jr.has("lv")) jr.opt("lv") else JSONObject.NULL)
            }
            // 登录成功后拉取用户资料以同步头像与资料字段（失败不影响登录）
            enrichUserFromToken(token, user)
            // 日历签到（Q1-L2）：趁手里还有密码，best-effort 铸造 WP 登录 cookie。
            // 站点 SSR 只认 WordPress cookie（b2_token 实测返回 0 格子），这是唯一真实数据源。
            // 任何异常都吞掉：铸造失败时登录照常成功，日历走 L3 诚实降级。
            val wpCookies = try {
                SiteAuth.mintWpCookies(username, password, remote)
            } catch (_: Throwable) {
                ""
            }
            val now = System.currentTimeMillis() / 1000
            sessions.put(sid, Sessions.Entry(token, user, now, wpCookies))
            val expiresAt = isoOf(now + Sessions.TTL)
            return Response.json(
                obj {
                    put("ok", true)
                    put("user", user)
                    put("expiresAt", expiresAt)
                },
                200,
                listOf(
                    "Set-Cookie" to "tg_session=$sid; Path=/; Max-Age=${Sessions.COOKIE_MAX_AGE}; HttpOnly; SameSite=Lax",
                ),
            )
        }
        val msg = if (res is JSONObject && res.has("message")) res.optString("message") else "登录失败"
        val code = if (status in 400..499) status else 401
        return Response.json(obj { put("ok", false); put("message", msg) }, code)
    }

    /**
     * token → getUserInfo → 把用户资料补进 user（失败不影响登录）。
     * 从原 handleLogin 逐行抽出，供密码登录与 QQ 网页授权登录复用，行为零变化：
     * 只覆盖「确实取到」的字段，不让 getUserInfo 的空串 / 空数组 / null 抹掉已有真值。
     */
    private fun enrichUserFromToken(token: String, user: JSONObject) {
        val (_, info) = remote.requestRemoteJson("b2/v1/getUserInfo", JSONObject(), token)
        if (info is JSONObject) {
            val data = info.opt("data")
            val avatar = JsonUtil.findAvatar(info).ifEmpty { JsonUtil.findAvatar(data) }
            if (avatar.isNotEmpty()) user.put("avatar", avatar)
            // 真机 getUserInfo 的 user_data 在顶层（不是 data.user_data），两种都兼容。
            val ud = info.optJSONObject("user_data") ?: (data as? JSONObject)?.optJSONObject("user_data")
            if (ud != null) {
                val name = ud.optString("name")
                    .ifEmpty { ud.optString("display_name") }
                    .ifEmpty { ud.optString("nickname") }
                    .ifEmpty { ud.optString("user_nicename") }
                if (name.isNotEmpty()) user.put("name", name)
                val email = ud.optString("user_email")
                if (email.isNotEmpty()) user.put("email", email)
                if (ud.optString("user_code").isNotEmpty()) {
                    user.put("user_code", ud.optString("user_code"))
                }
                // QQ 登录只有 token、没有 jwt-auth 响应体，id 只能从 getUserInfo 补；
                // 密码登录已有真值则绝不覆盖，旧行为零变化。
                if (user.optString("id").isEmpty()) {
                    val uid = ud.optString("id").ifEmpty { ud.optString("user_id") }
                    if (uid.isNotEmpty()) user.put("id", uid)
                }
            }
            // 同步背景图/简介/头衔/认证状态/徽章/等级（对齐 server.py _pick_profile_fields）
            pickProfileFields(info).forEach { (k, v) ->
                if (v is String && v.isEmpty()) return@forEach
                if (v is JSONArray && v.length() == 0) return@forEach
                if (v === JSONObject.NULL) return@forEach
                user.put(k, v)
            }
        }
    }

    /**
     * QQ 网页授权专用：由站点 b2_token 构造 user。
     * 密码登录的 jwt-auth/v1/token 响应自带资料；QQ 流程只有一个 token，
     * 因此先给最小可用 user，再复用 [enrichUserFromToken] 补齐（拉不到也不阻断）。
     */
    private fun buildUserFromToken(token: String): JSONObject {
        val user = obj {
            put("id", "")
            put("name", "QQ用户")
            put("email", "")
            put("user_code", "")
            put("avatar", "")
            put("cover", "")
            put("signature", "")
            put("desc", "")
            put("user_title", "")
            put("verify", JSONObject.NULL)
            put("b2zy_badges", JSONArray())
            put("lv", JSONObject.NULL)
        }
        enrichUserFromToken(token, user)
        return user
    }

    /**
     * 核验 QQ 登录拿到的 b2_token 确实是站点签发的凭证（不信任前端传入值）。
     * WP jwt-auth 的 validate 端点只收 POST，先走 POST；个别站点变体只挂 GET，
     * 404/405 时再试一次 GET。若 validate 端点根本没部署（仍 404/405），
     * 退化为 getUserInfo 探测：拿到任一用户标识才放行。
     */
    private fun verifyQqToken(token: String): Boolean {
        var status = remote.requestRemoteJson("jwt-auth/v1/token/validate", JSONObject(), token).first
        if (status == 404 || status == 405) {
            status = remote.requestRemote("jwt-auth/v1/token/validate", null, token).first
        }
        if (status == 200) return true
        if (status != 404 && status != 405) return false
        val (infoStatus, info) = remote.requestRemoteJson("b2/v1/getUserInfo", JSONObject(), token)
        return infoStatus == 200 && hasSiteIdentity(info)
    }

    /** 从 getUserInfo 的多种字段分布里判断是否确实返回了某个用户。 */
    private fun hasSiteIdentity(info: Any): Boolean {
        if (info !is JSONObject) return false
        val data = info.opt("data") as? JSONObject
        val candidates = listOf(info, data, info.optJSONObject("user_data"), data?.optJSONObject("user_data"))
        return candidates.any { o ->
            o != null && listOf("id", "user_id", "name", "user_code").any { key ->
                o.optString(key).isNotEmpty()
            }
        }
    }

    /**
     * POST /api/loginWithToken —— QQ 网页授权成功后，用站点 b2_token 建本机会话。
     * 与 handleLogin 同一套会话落盘 + HttpOnly Cookie 下发，全 App 登录态互通。
     */
    private fun handleLoginWithToken(req: Request): Response {
        val token = parseBody(req).optString("token").trim()
        if (token.isEmpty()) return Response.errorJson("QQ 登录凭证不能为空", 400)
        if (!verifyQqToken(token)) {
            return Response.errorJson("QQ 登录凭证无效，请重试", 401)
        }
        val sid = sessions.newSid()
        val user = buildUserFromToken(token)
        val now = System.currentTimeMillis() / 1000
        sessions.put(sid, Sessions.Entry(token, user, now))
        return Response.json(
            obj {
                put("ok", true)
                put("user", user)
                put("expiresAt", isoOf(now + Sessions.TTL))
            },
            200,
            listOf(
                "Set-Cookie" to "tg_session=$sid; Path=/; Max-Age=${Sessions.COOKIE_MAX_AGE}; HttpOnly; SameSite=Lax",
            ),
        )
    }

    /* ---------- 日历签到（Q1/Q2/Q3） ---------- */

    private val calSmRe = Regex("""^\d{4}-\d{2}$""")
    private val calDateRe = Regex("""^\d{4}-\d{2}-\d{2}$""")
    private val calNoCardRe = Regex("""卡|不足|次数|没有|not\s*enough""", RegexOption.IGNORE_CASE)
    private val calExpiredRe = Regex("""过期|有效期|90\s*天|超过|expired""", RegexOption.IGNORE_CASE)

    /** 业务失败：HTTP 200 + ok:false + reason，不触发前端 tg:auth-lost。 */
    private fun calendarFail(reason: String, message: String, httpStatus: Int = 200): Response =
        Response.json(obj {
            put("ok", false)
            put("reason", reason)
            put("message", message)
        }, httpStatus)

    /** 当前时刻 UTC ISO8601（毫秒），对齐前端 U.nowISO()。 */
    private fun calendarNowISO(): String {
        val fmt = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
        fmt.timeZone = java.util.TimeZone.getTimeZone("UTC")
        return fmt.format(Date())
    }

    /**
     * 拿日历：L2 WP cookie 为准；L1（b2_token）已实测返回 0 格子，仅作防御性兜底；
     * 都拿不到真实格子返回 L3 available:false，不伪造任何格子。
     */
    private fun calendarWithCookies(entry: Sessions.Entry, sm: String): JSONObject {
        val pageUrl = SiteConfig.SITE + "/mission/today?sm=" + urlEncodeComponent(sm)
        val candidates = ArrayList<String>()
        if (entry.wpCookies.isNotEmpty()) candidates.add(entry.wpCookies)
        if (entry.token.isNotEmpty()) candidates.add("b2_token=" + entry.token)

        var best: CalendarData? = null
        for (cookie in candidates) {
            val (status, html) = remote.fetchText(pageUrl, cookie)
            if (status !in 200..299 || html.isEmpty()) continue
            val parsed = try {
                CalendarParser.parseCard(html)
            } catch (_: Throwable) {
                null
            }
            if (parsed != null && parsed.hasRealCells) {
                best = parsed
                break
            }
        }

        if (best == null) {
            return obj {
                put("sm", sm)
                put("available", false)
                put("reason", "no_site_cookie")
                put("days", JSONArray())
                put("cards", 0)
                put("streak", 0)
                put("nonce", "")
                put("ajax", "")
                put("fetchedAt", "")
                put("stale", false)
                put("expired", false)
            }
        }

        val data = best!!
        return obj {
            put("sm", sm)
            put("available", true)
            put("reason", "")
            put("days", CalendarParser.daysToJson(data.days))
            put("cards", data.cards)
            put("streak", data.streak)
            put("nonce", data.nonce)
            put("ajax", data.ajax)
            put("fetchedAt", calendarNowISO())
            put("stale", false)
            put("expired", false)
        }
    }

    /** POST /api/calendar {sm} —— 返回 §3.1 calendarVM（失败也 HTTP 200 + available:false）。 */
    private fun handleCalendar(req: Request, sid: String?): Response {
        val entry = sessions.get(sid) ?: return calendarFail("auth", "请先登录", 401)
        val sm = parseBody(req).optString("sm").trim()
        if (!calSmRe.matches(sm)) return calendarFail("param", "月份格式不正确", 400)
        return Response.json(obj {
            put("ok", true)
            put("data", calendarWithCookies(entry, sm))
        })
    }

    /** 站点补签响应取文案：`{success:false, data:{msg}}`。 */
    private fun signMessage(payload: Any?): String {
        val root = payload as? JSONObject ?: return ""
        val inner = root.optJSONObject("data")
        return (inner?.optString("msg")?.takeIf { it.isNotEmpty() }
            ?: root.optString("message").takeIf { it.isNotEmpty() }
            ?: "").trim()
    }

    /**
     * POST /api/calendar-sign {d, sm} —— action=b2mys_card_sign，nonce 现取。
     * 成功以站点最新日历值回包（不本地减卡）；失败分类 no_card / expired / failed / network。
     */
    private fun handleCalendarSign(req: Request, sid: String?): Response {
        val entry = sessions.get(sid) ?: return calendarFail("auth", "请先登录", 401)
        val body = parseBody(req)
        val d = body.optString("d").trim()
        val sm = body.optString("sm").trim().ifEmpty { d.take(7) }
        if (!calDateRe.matches(d) || !calSmRe.matches(sm)) {
            return calendarFail("param", "日期格式不正确", 400)
        }

        val cookie = if (entry.wpCookies.isNotEmpty()) {
            entry.wpCookies
        } else if (entry.token.isNotEmpty()) {
            // L1 已实测拿不到格子，这里仅作为「请求能发出去」的兜底；大概率在补签时被站点拒。
            "b2_token=" + entry.token
        } else {
            ""
        }
        if (cookie.isEmpty()) return calendarFail("auth", "无法连接站点，请重新登录")

        // nonce 每次现取（设计 §5.3）：不用日历接口缓存的旧 nonce。
        val pageUrl = SiteConfig.SITE + "/mission/today?sm=" + urlEncodeComponent(sm)
        val (pageStatus, html) = remote.fetchText(pageUrl, cookie)
        if (pageStatus !in 200..299) return calendarFail("network", "网络异常，请重试")
        val nonce = CalendarParser.findNonce(html)
        val ajax = CalendarParser.findAjax(html)
        if (nonce.isEmpty()) return calendarFail("failed", "补签凭证获取失败，请重试")

        // 卡数以站点为准：页面显示 0 张直接判 no_card，不发无效 POST。
        val current = try {
            CalendarParser.parseCard(html)
        } catch (_: Throwable) {
            null
        }
        if (current != null && current.cards <= 0) {
            return calendarFail("no_card", "补签卡不足，请到网站兑换")
        }

        val fields = linkedMapOf(
            "action" to "b2mys_card_sign",
            "nonce" to nonce,
            "d" to d,
        )
        val (postStatus, raw) = remote.postForm(ajax, fields, cookie)
        if (postStatus !in 200..299) return calendarFail("network", "网络异常，请重试")

        val result = try {
            JsonUtil.parseJson(raw)
        } catch (_: Throwable) {
            JSONObject()
        }
        val root = result as? JSONObject
        val success = root?.optBoolean("success", false) == true || root?.optBoolean("ok", false) == true
        if (!success) {
            val msg = signMessage(result)
            val reason = when {
                calNoCardRe.containsMatchIn(msg) -> "no_card"
                calExpiredRe.containsMatchIn(msg) -> "expired"
                else -> "failed"
            }
            return calendarFail(reason, msg.ifEmpty { "补签失败" })
        }

        // 补签成功：站点为准重新拉日历取最新 cards / 格子，App 不本地增减。
        val fresh = calendarWithCookies(entry, sm)
        val cards = fresh.optInt("cards", 0)
        return Response.json(obj {
            put("ok", true)
            put("message", "补签成功")
            put("cards", cards)
        })
    }

    /**
     * 对齐 server.py _pick_profile_fields：从 getUserInfo 响应中提取登录展示用资料字段。
     * data 与 data.user_data 合并探测（user_data 优先）；字符串类缺失给空串，
     * verify/lv 原样透传（缺失为 JSON null），b2zy_badges 非数组给空数组。
     * 每个字段支持多组候选键名（见 PROFILE_FIELD_CANDIDATES），覆盖 B2 主题常见字段变体。
     */
    private fun pickProfileFields(info: JSONObject): Map<String, Any> {
        val merged = JSONObject()
        val dataObj = info.opt("data") as? JSONObject
        if (dataObj != null) {
            for (k in dataObj.keys()) merged.put(k, dataObj.opt(k))
        }
        // 真机响应是顶层 user_data；旧实现只认 data.user_data，导致资料字段全空。
        val ud = info.optJSONObject("user_data") ?: dataObj?.optJSONObject("user_data")
        if (ud != null) {
            for (k in ud.keys()) merged.put(k, ud.opt(k))
        }
        val out = LinkedHashMap<String, Any>()
        // 字符串类字段：多候选键，取第一个非空字符串
        for ((target, candidates) in PROFILE_FIELD_CANDIDATES) {
            var found = ""
            for (key in candidates) {
                val v = merged.opt(key)
                if (v != null && v != JSONObject.NULL) {
                    val s = v.toString().trim()
                    if (s.isNotEmpty()) { found = s; break }
                }
            }
            out[target] = found
        }
        // 认证状态：多候选键
        var verifyVal: Any = JSONObject.NULL
        for (key in PROFILE_VERIFY_KEYS) {
            val v = merged.opt(key)
            if (v != null && v != JSONObject.NULL) { verifyVal = v; break }
        }
        out["verify"] = verifyVal
        // 徽章：多候选键
        var badgesVal: Any = JSONArray()
        for (key in PROFILE_BADGE_KEYS) {
            val v = merged.opt(key)
            val names = JsonUtil.badgeNames(v)
            if (names.length() > 0) { badgesVal = names; break }
        }
        out["b2zy_badges"] = badgesVal
        // 等级：多候选键
        var lvVal: Any = JSONObject.NULL
        for (key in PROFILE_LV_KEYS) {
            val v = merged.opt(key)
            if (v != null && v != JSONObject.NULL) { lvVal = v; break }
        }
        out["lv"] = lvVal
        return out
    }

    private fun handleAvatar(sid: String?): Response {
        val entry = sessions.get(sid)
            ?: return Response.errorJson("请先登录", 401)
        val (_, info) = remote.requestRemoteJson("b2/v1/getUserInfo", JSONObject(), entry.token)
        var avatar = ""
        if (info is JSONObject) {
            val data = info.opt("data")
            avatar = JsonUtil.findAvatar(info).ifEmpty { JsonUtil.findAvatar(data) }
        }
        if (sid != null && avatar.isNotEmpty()) {
            entry.user.put("avatar", avatar)
        }
        return Response.json(obj {
            put("ok", avatar.isNotEmpty())
            put("avatar", avatar)
        })
    }

    private fun handleLogout(sid: String?): Response {
        sessions.remove(sid)
        return Response.json(
            obj { put("ok", true) },
            200,
            listOf("Set-Cookie" to "tg_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax"),
        )
    }

    private fun handleCall(req: Request, sid: String?): Response {
        val body = parseBody(req)
        val endpoint = body.optString("endpoint").trim()
        body.remove("endpoint")
        // anonymous=true：本次显式不带登录令牌。实测站点 b2/v1 公开只读接口
        // （getAllCircleData / getCurrentUserCircleData）在 token 失效时会回
        // 403 jwt_auth_invalid_token，匿名 POST 却是 200；前端据此兜底重试。
        val forceAnonymous = body.optBoolean("anonymous") == true
        body.remove("anonymous")
        val validChars = endpoint.all { it.isLetterOrDigit() || it == '_' || it == '/' || it == '-' }
        if (endpoint.isEmpty() || !validChars) {
            return Response.json(obj {
                put("ok", false)
                put("status", 400)
                put("message", "接口名不合法")
                put("reason", "param")
            }, 400)
        }
        // 与 server.py 一致：只读接口允许匿名访问，其余接口必须持有会话。
        val entry = sessions.get(sid)
        val token = if (forceAnonymous) "" else entry?.token.orEmpty()
        if (token.isEmpty() && endpoint !in ANON_ENDPOINTS) {
            return Response.json(obj {
                put("ok", false)
                put("status", 401)
                put("message", "请先登录")
                put("reason", "auth")
            }, 401)
        }
        // wp/ 端点直连站点 WP REST（wp/v2/posts 发帖、wp/v2/comments 评论等写操作透传，
        // 鉴权沿用登录态 JWT Bearer，与 server.py /api/wp 的转发方式一致）
        val isWp = endpoint.startsWith("wp/")
        val path = if (isWp) endpoint else "b2/v1/" + endpoint
        // 站点 b2/v1 接口必须 POST：GET 会被兜底成 404 HTML 页面，前端解析必然失败。
        // 匿名接口（getPostVote/getCommentList 等）同样走这条 POST 通道，仅跳过会话校验。
        val (status, res) = if (isWp) {
            remote.requestRemote(path, JsonUtil.jsonObjectToMap(body), token)
        } else {
            remote.requestRemoteJson(path, body, token)
        }
        val out = normalizeCallResult(status, res, token.isNotEmpty(), endpoint)
        // 除登录失效外，HTTP 始终回 200，避免前端 request() 把业务失败误当成传输错误。
        return Response.json(out, if (!out.optBoolean("ok") && out.optString("reason") == "auth") 401 else 200)
    }

    private var diagUploads = 0

    private fun sha1Hex(s: String): String =
        MessageDigest.getInstance("SHA-1").digest(s.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }

    private fun sha256Hex(s: String): String =
        MessageDigest.getInstance("SHA-256").digest(s.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }

    private fun hmacSha1(key: String, data: String): String {
        val mac = Mac.getInstance("HmacSHA1")
        mac.init(SecretKeySpec(key.toByteArray(Charsets.UTF_8), "HmacSHA1"))
        return mac.doFinal(data.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
    }

    /**
     * GET /api/myip：给用户【主动上报诊断】补一个终端公网 IP（内部测试用）。
     *
     * WebView 里直接 fetch 外部 IP 服务会被本地代理拦住 / 无出口，所以由代理用现有
     * RemoteFetcher 出网。短超时（4s），任何失败都降级成 {ok:false} 而不抛异常，
     * 更不阻塞 /api/diag：前端拿到 ok:false 时照常上报，只把 IP 标成 unavailable。
     */
    private fun handleMyIp(): Response {
        val ip = try {
            val (status, text) = remote.httpGet(MY_IP_URL, MY_IP_TIMEOUT_MS)
            if (status in 200..299) {
                val parsed = try { JSONObject(text) } catch (_: Exception) { null }
                val candidate = parsed?.optString("ip", "")?.trim().orEmpty()
                if (IP_TEXT_RE.matches(candidate)) candidate else ""
            } else ""
        } catch (e: Exception) {
            ""
        }
        return if (ip.isEmpty()) {
            Response.json(obj {
                put("ok", false); put("data", obj { put("ip", "") }); put("message", "unavailable")
            })
        } else {
            Response.json(obj {
                put("ok", true); put("data", obj { put("ip", ip) })
            })
        }
    }

    /**
     * POST /api/diag：先原子落 filesDir/diag/<traceId>.json，再 PUT 到 COS 私有目录。
     * 不要求登录（崩溃场景用户往往登不进），靠回环同源 + 512KB 上限 + 20 次/进程防滥用。
     * COS 密钥不进包：从 assets/diag-config.json 读（构建时由 CI 注入），缺配置就明确报错，绝不静默当成功。
     */
    private fun handleDiag(req: Request): Response {
        if (req.body.size > 524288) return Response.errorJson("日志超过 512KB", 413)
        if (diagUploads >= 20) return Response.errorJson("本会话上报次数已达上限", 429)
        diagUploads += 1
        val payload = try {
            JSONObject(String(req.body, Charsets.UTF_8))
        } catch (e: Exception) {
            return Response.errorJson("日志格式错误", 400)
        }
        if (payload.optInt("schema", 0) != 1) return Response.errorJson("未知日志版本", 400)
        val trace = payload.optString("traceId", "")
        if (!Regex("tg31-\\d{14}-\\d{5}-\\w{4,8}").matches(trace)) {
            return Response.errorJson("traceId 不合法", 400)
        }
        val key = "talkghost/diag/$trace.json"
        val receipt = sha256Hex(key).take(10)
        val ctx = context ?: return Response.errorJson("原生上下文不可用", 500)
        val dir = File(ctx.filesDir, "diag")
        dir.mkdirs()
        val tmp = File(dir, "$trace.json.tmp")
        val target = File(dir, "$trace.json")
        try {
            FileOutputStream(tmp).use { it.write(req.body) }
            if (!tmp.renameTo(target)) return Response.errorJson("日志本地落盘失败", 500)
        } catch (e: Exception) {
            return Response.errorJson("日志本地落盘失败", 500)
        }

        val cfg = try {
            JSONObject(String(ctx.assets.open("diag-config.json").readBytes(), Charsets.UTF_8))
        } catch (e: Exception) {
            null
        }
        val sid = cfg?.optString("secretId", "") ?: ""
        val skey = cfg?.optString("secretKey", "") ?: ""
        if (sid.isEmpty() || skey.isEmpty()) {
            return Response.json(obj {
                put("ok", false); put("status", 503)
                put("message", "日志已本地保存，COS 密钥未配置")
                put("localSaved", true); put("traceId", trace)
            }, 503)
        }
        return try {
            val bucket = cfg?.optString("bucket", "willow-1540374946") ?: "willow-1540374946"
            val region = cfg?.optString("region", "ap-nanjing") ?: "ap-nanjing"
            val host = "$bucket.cos.$region.myqcloud.com"
            val path = "/" + key.split("/").joinToString("/") {
                java.net.URLEncoder.encode(it, "UTF-8").replace("+", "%20")
            }
            val start = System.currentTimeMillis() / 1000 - 60
            val end = start + 3600
            val kt = "$start;$end"
            val signKey = hmacSha1(skey, kt)
            val headerList = "host"
            val headerStr = "host=${java.net.URLEncoder.encode(host, "UTF-8").replace("+", "%20")}"
            val httpString = "put\n$path\n\n$headerStr\n"
            val sts = "sha1\n$kt\n${sha1Hex(httpString)}\n"
            val sig = hmacSha1(signKey, sts)
            val auth = "q-sign-algorithm=sha1&q-ak=$sid&q-sign-time=$kt&q-key-time=$kt" +
                "&q-header-list=$headerList&q-url-param-list=&q-signature=$sig"
            val conn = URL("https://$host$path").openConnection() as HttpURLConnection
            conn.requestMethod = "PUT"
            conn.doOutput = true
            conn.connectTimeout = 20000
            conn.readTimeout = 20000
            conn.setRequestProperty("Authorization", auth)
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(req.body) }
            val code = conn.responseCode
            conn.disconnect()
            if (code !in 200..299) throw IOException("COS HTTP $code")
            Response.json(obj {
                put("ok", true); put("status", 200)
                put("receipt", receipt); put("key", key); put("traceId", trace)
            })
        } catch (e: Exception) {
            Response.json(obj {
                put("ok", false); put("status", 502)
                put("message", "日志已本地保存，COS 上传失败：${e.message}".take(160))
                put("localSaved", true); put("traceId", trace)
            }, 502)
        }
    }

    /** POST /api/wp：WP REST 评论通道，GET 仅传查询参数，POST 传表单负载。 */
    private fun handleWp(req: Request, sid: String?): Response {
        val body = parseBody(req)
        val path = body.optString("path").trim()
        val method = body.optString("method", "GET").trim().uppercase(Locale.US)
        val entry = sessions.get(sid)
        // T01：search/users 实测只接受 GET，POST 明确拒绝（与 server.py 镜像）
        if (path in WP_GET_ONLY_PATHS && method != "GET") {
            return Response.json(obj {
                put("ok", false)
                put("status", 400)
                put("message", "该接口仅支持 GET")
                put("reason", "param")
            }, 400)
        }
        // 分类 / 评论 / 搜索 / 用户 / 关于正文页都是公开只读数据，未登录也能读
        val publicGet = method == "GET" &&
            (path in WP_PUBLIC_GET_PATHS || WP_PUBLIC_GET_PAGE_RE.matches(path))
        if (entry == null && !publicGet) {
            return Response.json(obj {
                put("ok", false)
                put("status", 401)
                put("message", "请先登录")
                put("reason", "auth")
            }, 401)
        }
        if (!WP_COMMENT_PATH_RE.matches(path)) {
            return Response.json(obj {
                put("ok", false)
                put("status", 400)
                put("message", "接口路径不合法")
                put("reason", "param")
            }, 400)
        }
        val payload = body.optJSONObject("body")
        val token = entry?.token.orEmpty()
        val (status, res) = if (method == "GET") {
            val query = if (payload == null) "" else formEncode(JsonUtil.jsonObjectToMap(payload))
            // requestRemote 仅以 data == null 判定 GET，空 Map 会被错误地转为 POST。
            val target = if (query.isEmpty()) path else "$path?$query"
            remote.requestRemote(target, null, token)
        } else {
            val data = if (payload == null) emptyMap() else JsonUtil.jsonObjectToMap(payload)
            remote.requestRemote(path, data, token)
        }
        if (status == 502) {
            return Response.json(obj {
                put("ok", false)
                put("status", 502)
                put("message", "转发失败")
            }, 502)
        }
        val reason = classifySiteError(status, res, token.isNotEmpty())
        if (reason == "auth") {
            return Response.json(obj {
                put("ok", false)
                put("status", 401)
                put("message", "请先登录")
                put("reason", "auth")
            }, 401)
        }
        val msg = if (res is JSONObject) {
            firstNonEmptyMessage(res, "message", "error") ?: ""
        } else {
            ""
        }
        return Response.json(obj {
            put("ok", status in 200..299)
            put("status", status)
            put("data", res)
            put("message", msg)
        }, 200)
    }

    /**
     * 判断站点业务体里的 `status` 字段是否表达「接口失败」。
     *
     * 站点 `getDataByTopicId` 把帖子的发布状态放在同名字段（`status:"publish"`），
     * 旧判定把「不是 null、也不是数字 0/200」一律当失败 → HTTP 200 的完整详情被
     * 归一成 ok:false，前端拿不到详情（跳不动 / 回复入口异常）。
     *
     * 规则（与 server.py `_site_status_is_failure` 镜像）：
     *   1. null / JSON NULL / 空白字符串 → 不是状态码，不判失败；
     *   2. 数字或纯数字字符串 → 0 / 200 成功，其余（500、"403" 等）失败，
     *      保留旧逻辑对数字错误码的判定，不放宽；
     *   3. 明确的错误态字符串（error / fail / failed / failure）→ 失败；
     *   4. 其它字符串（publish / draft / future / private / normal …）是业务状态字段，
     *      不参与成败判定；真正的失败仍由 HTTP 状态、`errors` 与 [classifySiteError] 负责。
     */
    private fun siteStatusIsFailure(value: Any?): Boolean = when (value) {
        null, JSONObject.NULL -> false
        is Number -> {
            val code = value.toDouble()
            code != 0.0 && code != 200.0
        }
        is String -> {
            val text = value.trim()
            if (text.isEmpty()) false
            else if (SITE_NUMERIC_STATUS_RE.matches(text)) {
                val code = text.toDoubleOrNull() ?: Double.NaN
                code != 0.0 && code != 200.0
            } else {
                text.lowercase(Locale.ROOT) in SITE_ERROR_STATUS_WORDS
            }
        }
        // 布尔/数组/对象不是站点状态码（如业务体的 status 开关），不参与失败判定。
        else -> false
    }

    /**
     * 对齐 server.py normalize_call_result：解包站点内层 data，保留 HTTP 状态，
     * 仅在失败时补充 message 与非空 reason。auth 响应不包含 data。
     * @param hasToken 本次请求是否真的带了登录令牌（用于收窄 auth 判定，见 [classifySiteError]）
     */
    private fun normalizeCallResult(
        status: Int,
        res: Any?,
        hasToken: Boolean = true,
        endpoint: String = ""
    ): JSONObject {
        val reason = classifySiteError(status, res, hasToken)
        if (reason == "auth") {
            return obj {
                put("ok", false)
                put("status", 401)
                put("message", "请先登录")
                put("reason", "auth")
            }
        }
        var ok = status == 200 && reason != "moderated"
        if (ok && res is JSONObject) {
            // status:"publish" 是帖子的发布状态，不是接口状态码；只认数字错误码与
            // 明确的错误态字符串，业务状态串不得把正常的详情接口判成失败。
            if (siteStatusIsFailure(res.opt("status")) || isPythonTruthy(res.opt("errors"))) ok = false
        }
        var data = if (res is JSONObject && res.has("data")) res.opt("data") else res
        // 站点 getTopicList 实测返回 {"pages":50,"data":[11条]}；统一解包 data 后
        // pages 丢失 → 前端 feed.pages 恒为 1 →「加载更多」消失，帖子数量抓不全。
        // 只对该接口把 pages 包回 data（circle.js 同时兼容数组与 {pages,data}）。
        if (ok && endpoint == "getTopicList" && res is JSONObject && res.has("data")) {
            val rows = res.optJSONArray("data")
            if (rows != null) {
                data = obj {
                    put("pages", res.optInt("pages", 1))
                    put("data", rows)
                }
            }
        }
        // 消息通知：站点 getUserMessage 返回 {pages, unread, data:[...]}。
        // 统一解包 data 会把 pages/unread 丢掉，未读角标与分页都会失效，
        // 故同 getTopicList 做一次特判，把三者一起包进 data 下发给前端。
        if (ok && endpoint == "getUserMessage" && res is JSONObject && res.has("data")) {
            val rows = res.optJSONArray("data")
            if (rows != null) {
                data = obj {
                    put("rows", rows)
                    put("pages", res.optInt("pages", 1))
                    put("unread", res.optInt("unread", 0))
                }
            }
        }
        // 2026-12-15：getDataByTopicId 站点体本身就是完整话题对象（topic_id / title / content），
        // 它内部的 data 只是业务字段 {type:'say',data:[]}，不是接口载荷。通用解包会把完整话题
        // 丢掉，只剩空壳；前端 api.js 再解一层 body.data 后 pickDetail 拿到 [] → 详情仍出不来。
        // 与 getTopicList 同款特判：把完整话题对象再包一层 data，前端两次解包后正好拿到话题对象。
        // 站点查不到 id 时返回裸 []（无 topic_id），不进此分支，仍由前端 pickDetail 处理空。
        if (ok && endpoint == "getDataByTopicId" && res is JSONObject && res.has("topic_id")) {
            data = obj { put("data", res) }
        }
        // 站点 IPvote 接口失败时直接返回裸 false / 0，不能当成业务失败之外的成功。
        // 否则前端点赞会「乐观成功」但站点没记上，用户体感就是点赞失效。
        // 空字符串是合法的空评论 HTML，不能算失败。
        val scalarFailed = (data is Boolean && !data) ||
            (data is Number && data.toDouble() == 0.0)
        if (scalarFailed) ok = false
        return obj {
            put("ok", ok)
            put("status", status)
            put("data", data)
            if (!ok) {
                val siteMsg = firstNonEmptyMessage(res as? JSONObject, "message", "error")
                    ?: if (scalarFailed) "站点未接受本次操作，请重试" else "请求失败"
                // 匿名请求被站点要求登录（reason=forbidden）时，站点原文「请先登录 / 登录已过期」
                // 会让已登录用户以为账号掉了；换成中性文案，status / reason 语义保持不变。
                val authLikeMsg = AUTH_PAT.containsMatchIn(siteMsg) || EXPIRED_PAT.containsMatchIn(siteMsg)
                put("message", if (reason == "forbidden" && authLikeMsg) {
                    "操作没有成功，请稍后重试"
                } else {
                    siteMsg
                })
                if (reason.isNotEmpty()) put("reason", reason)
                else if (scalarFailed) put("reason", "param")
            }
        }
    }

    /**
     * 对齐 server.py classify_site_error：审核文案优先于鉴权，再按 HTTP 状态归类。
     * 仅检查外层 message/error/code 及内层 data.message/data.error。
     *
     * auth（会话过期）判定被**刻意收窄**（2026-12-10「点个赞就被踢下线」，
     * 2026-12-11「发评论就掉登录死循环」两次真机反馈后进一步收窄）：
     *   - **真过期** = code 在 AUTH_CODES 或 message 命中 EXPIRED_PAT
     *     （明确表达「已过期 / 请重新登录 / 登录失效」）。真过期带 token 仍判 auth，
     *     让用户能正常被引导重登，这条绝不能修坏；
     *   - **泛泛「请先登录 / 未登录 / 登录后」**（wantsLogin，只匹配 message）不等于过期：
     *     站点对 commentSubmit 等业务写操作的**业务拒绝**回「请先登录之后再参与讨论」
     *     （403 + comment_error），此前被当成 auth → 代理回 401 → 前端 noteAuthLost
     *     静默登出；重登后文案不变 → 每次发评论必掉登录。现在一律判 forbidden，
     *     匿名 / 带 token 都不回 401，绝不登出；
     *   - code（user_error / circle_error / rest_forbidden）**不单独**作为 auth 依据。
     * @param status HTTP 状态码
     * @param res 解析后的响应体
     * @param hasToken 本次请求是否携带了登录令牌
     */
    private fun classifySiteError(status: Int, res: Any?, hasToken: Boolean = true): String {
        var message = ""
        var code = ""
        if (res is JSONObject) {
            message = firstNonEmptyMessage(res, "message", "error") ?: ""
            code = if (res.opt("code") == null || res.opt("code") == JSONObject.NULL) "" else res.opt("code")?.toString().orEmpty()
            val inner = res.opt("data") as? JSONObject
            if (message.isEmpty() && inner != null) {
                message = firstNonEmptyMessage(inner, "message", "error") ?: ""
            }
        }
        val text = "$message $code"
        // 2026-12-11 修正：把旧的 authish 拆成「真过期」与「泛泛要求登录」两类。
        // 真过期（EXPIRED_PAT / AUTH_CODES）带 token 才判 auth；泛泛「请先登录」
        // 只判 forbidden，绝不回 401——否则已登录用户发评论被站点业务拒绝时会被静默登出。
        val expired = code in AUTH_CODES || EXPIRED_PAT.containsMatchIn(message)
        val wantsLogin = AUTH_PAT.containsMatchIn(message)
        return when {
            MODERATED_PAT.containsMatchIn(text) -> "moderated"
            // comment_error / invitation_error 常带 403，实际是参数/频率问题；
            // 只有「真过期」才不走 param（token 过期就是这个 code，交给下面的 expired 分支）。
            code == "comment_error" && !expired -> "param"
            code == "invitation_error" && !expired && !MODERATED_PAT.containsMatchIn(text) -> "param"
            // 真过期：带 token 照旧 auth（引导重登，不能修坏）；匿名按业务失败处理。
            expired -> if (hasToken) "auth" else "forbidden"
            // 泛泛「请先登录 / 登录后」但没说过期：业务拒绝，绝不回 401、绝不登出。
            wantsLogin -> "forbidden"
            // 裸 401 且无文案：兜底按会话失效处理；匿名请求仍不判 auth。
            status == 401 -> if (hasToken) "auth" else "forbidden"
            // 403 但文案没提登录：权限/参数问题，不是会话过期，同样不得登出
            status == 403 -> "forbidden"
            status == 400 || status == 422 -> "param"
            else -> ""
        }
    }

    /** 按 Python `a or b or ""` 的语义取首个真值消息，不把 JSON null 转成字符串。 */
    private fun firstNonEmptyMessage(body: JSONObject?, vararg keys: String): String? {
        if (body == null) return null
        for (key in keys) {
            val value: Any? = body.opt(key)
            if (isPythonTruthy(value)) return value.toString()
        }
        return null
    }

    /** 与 Python 真值规则一致：null、false、数值 0、空字符串/数组/对象均为假。 */
    private fun isPythonTruthy(value: Any?): Boolean = when (value) {
        null, JSONObject.NULL -> false
        is Boolean -> value
        is Number -> value.toDouble() != 0.0
        is String -> value.isNotEmpty()
        is JSONArray -> value.length() > 0
        is JSONObject -> value.length() > 0
        else -> true
    }

    // ---------- TTS ----------

    /** 对齐 server.py send_tts_error：{ok:false, status, message, reason}。 */
    private fun ttsError(status: Int, reason: String, message: String): Response =
        Response.json(obj {
            put("ok", false)
            put("status", status)
            put("message", message)
            put("reason", reason)
        }, status)

    /** 主 /api/tts：本地和云端都不可用，通知前端立即切系统语音。 */
    private fun ttsAllEnginesFailed(): Response =
        Response.json(obj {
            put("ok", false)
            put("status", 503)
            put("reason", "tts_all_engines_failed")
            put("message", "本地与云端语音均不可用，已切换系统语音")
            put("engine", "none")
        }, 503)

    /** 对齐 server.py send_mp3：音频字节流 + X-TTS-Key / X-TTS-Cache 头。 */
    private fun ttsAudio(
        wav: ByteArray,
        key: String,
        cacheState: String,
        contentType: String = "audio/wav",
    ): Response {
        val headers = mutableListOf<Pair<String, String>>(
            "Content-Type" to contentType,
            "Cache-Control" to "public, max-age=604800, immutable",
            "X-TTS-Key" to key,
            "X-TTS-Cache" to cacheState,
        )
        return Response(200, headers, wav)
    }

    /**
     * tts 参数校验（对齐 server.py tts_validate）：成功给 (text, voice, rate)，
     * 失败给 (reason, message)。text 非空、≤TTS_MAX_CHARS、无控制字符；
     * voice 须在 12 音色白名单；rate 在 0.5–2.0。
     */
    private fun ttsValidate(body: JSONObject): TtsParams {
        val text = body.optString("text").trim()
        val voice = body.optString("voice").trim()
        val rawRate: Any? = if (body.has("rate")) body.opt("rate") else 1
        if (text.isEmpty()) return TtsParams(reason = "text_empty", message = "文本不能为空")
        if (text.length > TTS_MAX_CHARS) {
            return TtsParams(reason = "text_too_long", message = "文本超过 $TTS_MAX_CHARS 字上限")
        }
        if (CTRL_RE.containsMatchIn(text)) return TtsParams(reason = "text_control", message = "文本包含不可见控制字符")
        if (voice.isEmpty()) return TtsParams(reason = "voice_missing", message = "缺少 voice 参数")
        if (voice !in TTS_VOICE_IDS) {
            return TtsParams(reason = "voice_invalid", message = "voice 不在白名单（共 ${TTS_VOICE_IDS.size} 个）")
        }
        val rate = try {
            rawRate?.toString()?.toFloatOrNull()
        } catch (_: Exception) {
            null
        }
        if (rate == null) return TtsParams(reason = "rate_invalid", message = "rate 必须是数字")
        if (rate < TTS_RATE_MIN || rate > TTS_RATE_MAX) {
            return TtsParams(reason = "rate_range", message = "rate 必须在 $TTS_RATE_MIN–$TTS_RATE_MAX 之间")
        }
        return TtsParams(text = text, voice = voice, rate = rate)
    }

    /** 校验结果：ok 时 text/voice/rate 有效，否则 reason/message 有效。 */
    private data class TtsParams(
        val text: String = "",
        val voice: String = "",
        val rate: Float = 0f,
        val reason: String = "",
        val message: String = "",
    ) {
        val ok: Boolean get() = reason.isEmpty()
    }

    /** 缓存键：sha1(voice|rate|text)，与 server.py tts_cache_key / player.js hashKey 一致。 */
    private fun ttsCacheKey(text: String, voice: String, rate: Float): String {
        val raw = "$voice|" + "%.2f".format(Locale.US, rate) + "|$text"
        val digest = MessageDigest.getInstance("SHA-1").digest(raw.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }
    }

    /** 缓存条目保存 MIME：本地 WAV 与云端 MP3 可共用同一个前端缓存键。 */
    private data class CachedAudio(val bytes: ByteArray, val contentType: String)

    /** 内存 LRU 缓存（键 = sha1(voice|rate|text)，上限 40 条，对齐 player.js CACHE_MAX）。 */
    private val ttsCache = LinkedHashMap<String, CachedAudio>(16, 0.75f, true)

    private fun ttsCacheGet(key: String): CachedAudio? = synchronized(ttsCache) {
        val v = ttsCache.remove(key)
        if (v != null) ttsCache[key] = v // accessOrder=true：命中提升
        v
    }

    private fun ttsCachePut(key: String, audio: CachedAudio) = synchronized(ttsCache) {
        ttsCache[key] = audio
        if (ttsCache.size > TTS_CACHE_MAX) {
            val eldest = ttsCache.entries.first().key
            ttsCache.remove(eldest)
        }
    }

    /** 并发合成槽位（对齐 server.py _tts_slots：上限 2，拿槽超时 503 busy）。 */
    private val ttsSlots = Semaphore(TTS_SLOTS)

    /**
     * POST /api/tts/preload：登录成功后由前端 fire-and-forget 触发。
     *
     * 只投递加载指令并立即返回，绝不等待 63MB 模型加载完成；
     * 3.0.5 起引擎在 :tts 独立进程执行，主进程完全不触碰模型。
     * 非 Android 引擎（单测 fake）无预加载能力，默认空操作返回 ok:true。
     */
    private fun handleTtsPreload(): Response {
        val engine = ttsEngine
        if (engine is CompositeTtsEngine) {
            // 本地可用只投递 :tts 预加载；本地不可用则只发一次云端 health 探测。
            engine.preload()
            // 3.1.4：「重新探测音色」必须在响应前同步刷新音色目录，
            // 这样紧接着的 /api/tts/status 就能返回网关最新的 20+ 音色。
            engine.refreshVoicesSync()
        } else if (engine != null && engine.isReady()) {
            engine.preload()
        }
        return Response.json(obj {
            put("ok", true)
            put("loading", engine != null && !engine.isModelLoaded())
            put("engine", if (engine is CompositeTtsEngine) engine.statusFields()["engine"] ?: "none" else "local")
        })
    }

    /** POST /api/tts：校验 → 内存缓存 → 并发槽位 → 合成 → 返回 WAV 字节流。 */
    private fun handleTts(req: Request): Response {
        val engine = ttsEngine
        if (engine == null) return ttsAllEnginesFailed()
        if (engine is CompositeTtsEngine) {
            val fields = engine.statusFields()
            val cloudConfigured = fields["cloudConfigured"] == true
            val localReady = fields["localAvailable"] == true
            // 3.1.4：云端未配置但离线模型已就绪时仍可朗读，不再一发 503。
            if (!cloudConfigured && !localReady) {
                return ttsError(503, "tts_not_configured", "云端 TTS 未配置且离线语音包未就绪")
            }
        }
        if (!engine.isReady()) {
            // 引擎还没就绪（模型在加载 / 健康探测未回）≠ 所有引擎确证不可用：
            // 回可重试的 503 engine，让前端按 FAIL_LIMIT 重试，别一发就把用户踢到系统语音。
            return ttsError(503, "engine", "语音引擎正在准备，请重试")
        }
        val p = ttsValidate(parseBody(req))
        if (!p.ok) return ttsError(400, p.reason, p.message)
        val key = ttsCacheKey(p.text, p.voice, p.rate)
        val cached = ttsCacheGet(key)
        if (cached != null) return ttsAudio(cached.bytes, key, "hit", cached.contentType)
        val acquired = ttsSlots.tryAcquire(TTS_SLOT_TIMEOUT_SECONDS, TimeUnit.SECONDS)
        if (!acquired) return ttsError(503, "busy", "语音合成排队超时，请重试")
        try {
            // 双重检查（对齐 server.py：等槽位期间可能已被同键请求合成并缓存）
            val again = ttsCacheGet(key)
            if (again != null) return ttsAudio(again.bytes, key, "hit", again.contentType)
            val outcome = engine.synthesize(p.text, p.voice, p.rate)
            val audio = when (outcome) {
                is TtsOutcome.Success -> outcome.wav
                is TtsOutcome.Failure -> {
                    // 完全依据引擎自己的记账，不再用 cloudUsable() 做外部推断：
                    // 「确证全灭」才允许前端切系统语音，「没真正试过」只是可重试。
                    val reason = (engine as? CompositeTtsEngine)?.lastFailureReason()
                    if (reason == "tts_all_engines_failed") return ttsAllEnginesFailed()
                    if (reason == "tts_not_attempted") {
                        return ttsError(503, "engine", "语音引擎正在准备，请重试")
                    }
                    // 引擎尝试过但偶发失败（云端超时 / 本地超时）：保留可重试语义，
                    // 避免冷启动 503 被前端永久拉黑。
                    return if (outcome.kind == TtsFailKind.TIMEOUT) {
                        ttsError(504, "timeout", "云端语音合成超时，请重试")
                    } else {
                        ttsError(503, "engine", "云端语音暂时不可用，请重试")
                    }
                }
            }
            if (audio.isEmpty()) return ttsError(500, "engine", "语音合成返回空音频")
            val contentType = engine.audioContentType()
            ttsCachePut(key, CachedAudio(audio, contentType))
            return ttsAudio(audio, key, "miss", contentType)
        } finally {
            ttsSlots.release()
        }
    }

    /**
     * POST /api/tts/cloud：强制走云端合成，绕过本地引擎。
     * 契约与 /api/tts 完全一致（body 相同、返回音频字节流），LOW 档与联调使用。
     */
    private fun handleTtsCloud(req: Request): Response {
        val engine = ttsEngine
        if (engine !is CompositeTtsEngine) {
            return ttsError(501, "not_implemented", "当前引擎不支持云端合成")
        }
        val p = ttsValidate(parseBody(req))
        if (!p.ok) return ttsError(400, p.reason, p.message)
        val key = ttsCacheKey(p.text, p.voice, p.rate)
        val cached = ttsCacheGet(key)
        if (cached != null) return ttsAudio(cached.bytes, key, "hit", cached.contentType)
        val acquired = ttsSlots.tryAcquire(TTS_SLOT_TIMEOUT_SECONDS, TimeUnit.SECONDS)
        if (!acquired) return ttsError(503, "busy", "语音合成排队超时，请重试")
        try {
            val again = ttsCacheGet(key)
            if (again != null) return ttsAudio(again.bytes, key, "hit", again.contentType)
            val outcome = engine.cloudSynthesize(p.text, p.voice, p.rate)
            val bytes = when (outcome) {
                is TtsOutcome.Success -> outcome.wav
                is TtsOutcome.Failure -> {
                    return if (outcome.kind == TtsFailKind.TIMEOUT) {
                        ttsError(504, "timeout", "云端语音合成超时，请重试")
                    } else {
                        ttsError(500, "engine", "云端语音合成失败，请检查网络后重试")
                    }
                }
            }
            if (bytes.isEmpty()) return ttsError(500, "engine", "云端返回空音频")
            ttsCachePut(key, CachedAudio(bytes, "audio/mpeg"))
            return ttsAudio(bytes, key, "miss", "audio/mpeg")
        } finally {
            ttsSlots.release()
        }
    }

    /** POST /api/tts/cloud/config：运行时配置云端域名 / apiKey / provider（仅本机代理可达）。 */
    private fun handleTtsCloudConfig(req: Request): Response {
        val engine = ttsEngine
        if (engine !is CompositeTtsEngine) {
            return ttsError(501, "not_implemented", "当前引擎不支持云端配置")
        }
        val body = parseBody(req)
        val url = body.optString("url").trim()
        // 旧版缓存前端可能 POST 不带 provider；此时必须保留当前 provider（随包 mimo），
        // 绝不能默认成 edge 覆盖 CI 注入的 mimo 直连配置。
        val currentProvider = (engine.cloudSnapshot()["provider"] as? String).orEmpty()
            .ifEmpty { "edge" }
        val provider = body.optString("provider", currentProvider).trim().ifEmpty { currentProvider }
        val mimoMode = provider.equals("mimo", ignoreCase = true)
        // mimo 走 App 本地直连小米，不需要网关 url；edge 模式仍强制 http(s)。
        if (!mimoMode && !url.startsWith("https://") && !url.startsWith("http://")) {
            return ttsError(400, "url_invalid", "url 必须是 http(s) 地址（provider=mimo 时可留空）")
        }
        val mimoApiKey = body.optString("mimoApiKey")
        if (mimoMode && mimoApiKey.isBlank()) {
            return ttsError(400, "api_key_missing", "provider=mimo 时必须提供 mimoApiKey")
        }
        engine.configureCloud(
            url,
            body.optString("apiKey"),
            body.optBoolean("enabled", true),
            provider,
            mimoApiKey,
        )
        return Response.json(obj {
            put("ok", true)
            put("ttsCloud", JSONObject(engine.cloudSnapshot()))
        })
    }

    /** GET /api/tts/status：能力探测（core.js 据此选择音色与是否可用）。 */
    private fun handleTtsStatus(): Response {
        val engine = ttsEngine
        if (engine == null) {
            return Response.json(obj {
                put("ok", false)
                put("engine", "none")
                put("reason", "tts_all_engines_failed")
                put("message", "语音服务不可用")
                put("voices", JSONArray())
            })
        }

        // 3.1.4：云端 /voices 动态音色 + 本地离线音色；两层都不可用才明确报错。
        if (engine is CompositeTtsEngine) {
            val fields = engine.statusFields()
            val cloudConfigured = fields["cloudConfigured"] == true
            val cloudAvailable = fields["cloudAvailable"] == true
            val localAvailable = fields["localAvailable"] == true
            val base = obj {
                put("engine", "none")
                put("tier", fields["tier"] ?: "unknown")
                put("cloudAvailable", cloudAvailable)
                put("cloudConfigured", cloudConfigured)
                put("cloudOnly", false)
                put("localAvailable", localAvailable)
                put("modelState", fields["modelState"] ?: "absent")
                put("localError", fields["localError"] ?: "model_not_ready")
                put("ttsCloud", JSONObject(engine.cloudSnapshot()))
                put("voices", JSONArray())
            }
            if (!cloudConfigured && !localAvailable) {
                base.put("ok", false)
                base.put("reason", "tts_not_configured")
                base.put("message", "云端 TTS 未配置且离线语音包未就绪（联网后会自动下载离线音色）")
                return Response.json(base)
            }
            if ((!cloudAvailable && !localAvailable) || !engine.isReady()) {
                base.put("ok", false)
                base.put("reason", if (fields["lastFailureReason"] == "tts_all_engines_failed")
                    "tts_all_engines_failed" else "tts_unavailable")
                base.put("message", "语音服务暂不可用：云端未就绪且离线模型尚未下载完成")
                return Response.json(base)
            }
            val voices = JSONArray()
            // 云端已就绪才回退到内置音色表；纯离线模式只展示真实的本地音色。
            val list = engine.voices().ifEmpty { if (cloudAvailable) TTS_VOICES + MIMO_TTS_VOICES else emptyList() }
            for (v in list) {
                voices.put(obj {
                    put("id", v.id)
                    put("name", v.name)
                    put("gender", v.gender)
                    put("tags", JSONArray(v.tags))
                })
            }
            base.put("ok", true)
            base.put("version", 1)
            base.put("maxChars", TTS_MAX_CHARS)
            base.put("engine", if (cloudAvailable) "cloud" else "local")
            base.put("cached", synchronized(ttsCache) { ttsCache.size })
            base.put("voices", voices)
            return Response.json(base)
        }

        // 非原生实现（单测 FakeTts）保持原有契约。
        if (!engine.isReady()) {
            return Response.json(obj {
                put("ok", false)
                put("engine", "none")
                put("reason", "engine_loading")
                put("message", "语音引擎正在准备，请稍后重试")
                put("voices", JSONArray())
            })
        }
        val voices = JSONArray()
        for (v in engine.voices().ifEmpty { TTS_VOICES }) {
            voices.put(obj {
                put("id", v.id)
                put("name", v.name)
                put("gender", v.gender)
                put("tags", JSONArray(v.tags))
            })
        }
        return Response.json(obj {
            put("ok", true)
            put("version", 1)
            put("maxChars", TTS_MAX_CHARS)
            put("cached", synchronized(ttsCache) { ttsCache.size })
            put("voices", voices)
            put("engine", "local")
        })
    }
    // ---------- App 版本 / 云更新 ----------

    /** 内置版本文件（assets/public/update/version.json，随 web 层一起打包）。 */
    private fun bundledVersionJson(): JSONObject? {
        val f = staticProvider.serve("/update/version.json") ?: return null
        return try {
            JSONObject(String(f.body, Charsets.UTF_8))
        } catch (_: Exception) {
            null
        }
    }

    private fun installedVersionJson(): JSONObject = JSONObject()
        .put("version", appVersionName.ifEmpty { "0.0.0" })
        .put("versionCode", appVersionCode)
        .put("changelog", JSONArray())
        .put("apkUrl", "")

    /**
     * 解析「当前最新版本」：
     * 1. 以打包时内置的 version.json 为底；
     * 2. 若其中声明了 remoteUrl，则拉云端 version.json 覆盖（真正的云更新：改云端即可推送，无需重装）；
     * 3. 版本号不得低于本机已安装版本（防止内置文件落后于安装包）。
     */
    private fun resolveVersion(): JSONObject {
        val cached = versionCache
        if (cached != null && System.currentTimeMillis() - versionCacheAt < VERSION_TTL_MS) return cached

        val local = bundledVersionJson()
        var meta = local ?: installedVersionJson()
        // 下载源策略由本地 version.json 锁定：GitHub 主源 + COS 一次性兜底。
        // 远端 version.json 只提供版本/changelog/size/sha，不允许覆盖 apkUrl，
        // 否则 COS 上未同步的旧 apkUrl 会把默认源悄悄切回 COS。
        // 本地源为空时仍允许云端注入（兼容老配置 / PWA）。
        val localApkUrl = local?.optString("apkUrl", "").orEmpty()
        val localFallback = local?.optString("fallbackApkUrl", "").orEmpty()
        val remoteUrl = local?.optString("remoteUrl", "") ?: ""
        if (remoteUrl.startsWith("http")) {
            try {
                val (status, body) = remote.requestRemote(remoteUrl, null, null)
                if (status in 200..299 && body is JSONObject) {
                    val merged = JSONObject(meta.toString())
                    val keys = body.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        merged.put(k, body.get(k))
                    }
                    meta = merged
                }
            } catch (_: Exception) {
                // 云端不可达：继续用内置信息，保证「检查更新」不报错
            }
        }
        // 合并后还原本地锁定的源策略（远端只改元数据，不改下载线路）。
        if (localApkUrl.startsWith("http")) meta.put("apkUrl", localApkUrl)
        if (localFallback.startsWith("http")) meta.put("fallbackApkUrl", localFallback)
        if (meta.optInt("versionCode", 0) < appVersionCode) {
            meta.put("version", appVersionName.ifEmpty { meta.optString("version") })
            meta.put("versionCode", appVersionCode)
        }
        // 3.2.0：把 mirrors 规范化回 meta，供下载器做镜像轮换。
        // 老版本云端 version.json 无该字段时退回内置默认镜像，保证用户零操作切换。
        meta.put("mirrors", JSONArray(mirrorsOf(meta)))
        // 远端安装包走本地代理下载：WebView 里跨域 fetch 会被 CORS 拦，
        // 同源的 /api/app/download 由原生直连才下载得下来
        if (meta.optString("apkUrl", "").startsWith("http")) {
            meta.put("downloadUrl", "/api/app/download")
        }
        versionCache = meta
        versionCacheAt = System.currentTimeMillis()
        return meta
    }

    /** GET /api/app/version：检查更新真源（前端 update.js 消费）。 */
    private fun handleAppVersion(): Response = Response.json(resolveVersion())

    /** GET /api/app/features：灰度配置同源转发（软失败，绝不回 4xx/5xx）。 */
    private fun handleAppFeatures(): Response = Response.json(resolveFeatures())

    /** 由 version.json 的 remoteUrl 派生 features.json（同桶同目录，仅末尾文件名不同）。 */
    private fun featuresUrlFromRemote(local: JSONObject?): String {
        val url = local?.optString("remoteUrl", "") ?: ""
        val tail = Regex("version\\.json\\s*$")
        return if (tail.containsMatchIn(url)) url.replace(tail, "features.json") else ""
    }

    /**
     * 解析灰度配置：远端 features.json（公开读）优先 → 内置 assets/public/update/features.json → null。
     * 与 server.py 的 load_features_meta()/app_features_payload() 逐字镜像：
     * schema 严格 ===1；source ∈ {remote, local, none}；5 分钟 TTL；失败软降 data:null。
     */
    private fun resolveFeatures(): JSONObject {
        val cached = featuresCache
        if (cached != null && System.currentTimeMillis() - featuresCacheAt < FEATURE_TTL_MS) return cached

        val now = System.currentTimeMillis()
        var data: JSONObject? = null
        var source = "none"
        val remoteUrl = featuresUrlFromRemote(bundledVersionJson())
        if (remoteUrl.startsWith("http")) {
            try {
                val (status, body) = remote.requestRemote(remoteUrl, null, null)
                val schemaValid = body is JSONObject && body.opt("schema") is Int && body.optInt("schema", 0) == 1
                if (status in 200..299 && schemaValid) {
                    data = body as JSONObject
                    source = "remote"
                }
            } catch (_: Exception) {
                // 远端不可达：回落内置，绝不把异常抛给前端
            }
        }
        if (data == null) {
            val bundled = staticProvider.serve("/update/features.json")
            if (bundled != null) {
                try {
                    val body = JSONObject(String(bundled.body, Charsets.UTF_8))
                    if (body.opt("schema") is Int && body.optInt("schema", 0) == 1) {
                        data = body
                        source = "local"
                    }
                } catch (_: Exception) {
                    // 内置文件不存在 / 损坏：继续 null
                }
            }
        }
        val out = JSONObject()
            .put("ok", true)
            .put("data", data ?: JSONObject.NULL)
            .put("source", source)
            .put("fetchedAt", if (data != null) now else 0L)
        featuresCache = out
        featuresCacheAt = now
        return out
    }

    /**
     * GET /api/app/download：把远端 APK 以流式转发成本源下载流，规避 WebView 跨域，
     * 且不把整个安装包读进内存（旧实现一次性 requestBinary 会因 ~195MB OOM 闪退）。
     */
    private fun handleAppDownload(): Response {
        val meta = resolveVersion()
        val apkUrl = meta.optString("apkUrl", "")
        if (!apkUrl.startsWith("http")) return Response.errorJson("安装包暂未上传", 404)
        // 流式打开远端安装包：走镜像轮换（大文件），只拿响应体流边下边转发，内存恒定
        val opts = DownloadMirror.options(mirrorsOf(meta), 0L)
        val (status, stream) = remote.openBinaryStream(apkUrl, opts, null)
        if (status !in 200..299 || stream.input == null) {
            return Response.errorJson("安装包下载失败（HTTP $status）", 502)
        }
        return Response.stream(
            200,
            mutableListOf(
                "Content-Type" to "application/vnd.android.package-archive",
                "Cache-Control" to "no-store",
            ),
            stream.input!!,
            stream.contentLength,
        )
    }

    /**
     * GET /api/app/save-apk：流式下载远端 APK，边写盘边转发给客户端。
     *
     * - 缓存复用：cacheDir/apk/talkghost-<version>.apk 通过 size + sha256 校验才复用，
     *   返回 JSON {ok:true, name, size, cached:true}，前端无需重新下载。
     * - 新下载：打开远端二进制流（GitHub 发布资产走镜像轮换，支持 Range 续传），
     *   FileWritingInputStream 边读远端边写 .part，ProxyServer 边读边转发（XHR 拿进度），内存恒定。
     * - 读完 .part 后按 size + sha256 校验，通过才落名为可安装 APK；
     *   停滞/断流时保留 .part 供下次从断点续传，坏包校验失败才删除。
     */
    private fun handleSaveApk(): Response {
        val ctx = context ?: return Response.errorJson("原生上下文不可用", 500)
        val meta = resolveVersion()
        val apkUrl = meta.optString("apkUrl", "")
        if (!apkUrl.startsWith("http")) return Response.errorJson("安装包暂未上传", 404)

        val version = meta.optString("version", "unknown")
        val apkDir = File(ctx.cacheDir, "apk")
        if (!apkDir.exists()) apkDir.mkdirs()
        val apkFile = File(apkDir, "talkghost-$version.apk")
        val partFile = File(apkDir, "talkghost-$version.apk.part")
        val expectedSize = meta.optLong("size", 0L)
        val expectedSha256 = meta.optString("sha256", "")

        // 缓存复用：size + sha256 双重校验通过才复用（sha256 缺省时退化为 size 校验）
        if (apkFileValid(apkFile, expectedSize, expectedSha256)) {
            return Response.json(obj {
                put("ok", true)
                put("name", apkFile.name)
                put("size", apkFile.length())
                put("cached", true)
            })
        }

        // 上次已下满但未落地的 .part：校验通过直接落名，不重复下载
        if (apkFileValid(partFile, expectedSize, expectedSha256) && promoteApk(partFile, apkFile)) {
            return Response.json(obj {
                put("ok", true)
                put("name", apkFile.name)
                put("size", apkFile.length())
                put("cached", true)
            })
        }

        // 残包续传：保留上次中断的 .part，从已下载字节处请求 Range
        val resumeFrom = if (partFile.exists() && (expectedSize <= 0 || partFile.length() < expectedSize)) {
            partFile.length()
        } else {
            0L
        }
        val opts = DownloadMirror.options(mirrorsOf(meta), resumeFrom)
        val (status, stream) = remote.openBinaryStream(apkUrl, opts, null)
        if (status !in 200..299 || stream.input == null) {
            return Response.errorJson("安装包下载失败（HTTP $status），可换线路重试", 502)
        }

        // 服务器忽略 Range（返回 200）必须从头覆盖，否则残包与新响应拼接会损坏 APK
        val append = resumeFrom > 0 && stream.partial
        val fileOut = try {
            FileOutputStream(partFile, append)
        } catch (e: Exception) {
            stream.input?.close()
            return Response.errorJson("无法创建本地缓存文件", 500)
        }

        val teeStream = FileWritingInputStream(
            stream.input!!, fileOut, partFile, apkFile, expectedSize, expectedSha256
        )
        return Response.stream(
            200,
            mutableListOf(
                "Content-Type" to "application/vnd.android.package-archive",
                "Cache-Control" to "no-store",
            ),
            teeStream,
            if (append) null else stream.contentLength,
        )
    }

    /**
     * GET /api/app/download-bg：把下载驱动权交给系统 DownloadManager（Android 主路径）。
     *
     * 三重去重：① 目标文件已过 apkFileValid → cached；② 按版本记住的 downloadId 仍活动，
     * 或 DownloadManager 里同 URI 的活动任务 → reused；③ 都没有才 enqueue。
     *
     * 关键：普通请求固定用首选镜像（不 rotate），否则 source 每次换前缀，findActive 按
     * COLUMN_URI 精确匹配永远落空；只有显式换线路（?retry=1）才 rotate 到下一镜像。
     * 无 bgDownloader（PWA / 单测 / 无 context）时返回 unsupported，前端回退旧流式下载。
     */
    private fun handleStartBgDownload(query: String): Response {
        val bg = bgDownloader ?: return bgUnsupported()
        val meta = resolveVersion()
        val apkUrl = meta.optString("apkUrl", "")
        // 非 http(s)（demo 的 /update/app.apk 等）不走系统下载器，交由旧流式路径兜底。
        if (!apkUrl.startsWith("http")) return bgUnsupported("安装包暂未上传")

        // retry=1：用户点「换线路重试」，前进到下一镜像；
        // retry=2：GitHub 失败后的一次性 COS 兜底，直接走 fallbackApkUrl（不经镜像重写）。
        // 其它值（含缺省）：固定用 GitHub 主源，按版本稳定选镜像。
        val retryMode = parseQuery(query)["retry"]?.firstOrNull()?.toIntOrNull() ?: 0
        val retry = retryMode == 1
        val useFallback = retryMode == 2
        val version = meta.optString("version", "unknown")
        val expectedSize = meta.optLong("size", 0L)
        val expectedSha = meta.optString("sha256", "")
        val name = "talkghost-$version.apk"
        val fallbackUrl = meta.optString("fallbackApkUrl", "")
        val fallbackAvailable = fallbackUrl.startsWith("http") && fallbackUrl != apkUrl
        val source = if (useFallback && fallbackAvailable) {
            fallbackUrl
        } else {
            resolveApkSourceUrl(meta, version, rotate = retry)
        }

        // ① 已存在且校验通过的文件（含旧流式下载留下的包）：直接告诉前端可安装。
        val target = bg.targetFile(version)
        if (apkFileValid(target, expectedSize, expectedSha)) {
            return Response.json(obj {
                put("ok", true); put("downloadId", 0L); put("name", target.name)
                put("size", target.length()); put("cached", true); put("reused", false)
                put("source", apkUrl)
            })
        }
        if (!retry) {
            // ②a 先按版本找回在途任务：即便镜像列表升级导致 URI 前缀变化也不会重下。
            val activeForVersion = bg.activeIdForVersion(version)
            if (activeForVersion != null) {
                return bgReused(activeForVersion, name, expectedSize, source)
            }
            // ②b 再按同 URI 的活动行复用（其它入口发起的任务）。
            val active = bg.findActive(source)
            if (active != null) return bgReused(active, name, expectedSize, source)
        }
        // ③ 新任务（或显式换线路）：enqueue 内部会取消旧 id 并清残包。
        val id = try {
            bg.enqueue(source, version, "TalkGhost 更新 v$version", name)
        } catch (e: Exception) {
            // GitHub 主源启动失败 → 自动切 COS 兜底一次（仅当前还没用兜底源时）。
            // 只重试一次：兜底再次抛异常就直接 502，前端据此回退旧流式，绝不循环。
            if (!useFallback && fallbackAvailable) {
                try {
                    val fid = bg.enqueue(fallbackUrl, version, "TalkGhost 更新 v$version", name)
                    return Response.json(obj {
                        put("ok", true); put("downloadId", fid); put("name", name)
                        put("size", expectedSize); put("cached", false); put("reused", false)
                        put("source", fallbackUrl); put("fallback", true)
                    })
                } catch (_: Exception) { /* 兜底也失败 → 落到下面的 502 */ }
            }
            return Response.errorJson("后台下载启动失败：${e.message ?: e.javaClass.simpleName}", 502)
        }
        return Response.json(obj {
            put("ok", true); put("downloadId", id); put("name", name)
            put("size", expectedSize); put("cached", false); put("reused", false)
            put("source", source); put("fallback", useFallback)
        })
    }

    /** 复用既有下载任务：downloadId 与首次入队一致，前端不会重新计时/重下。 */
    private fun bgReused(id: Long, name: String, expectedSize: Long, source: String): Response =
        Response.json(obj {
            put("ok", true); put("downloadId", id); put("name", name)
            put("size", expectedSize); put("cached", false); put("reused", true)
            put("source", source)
        })

    /**
     * GET /api/app/download-status?id=<long>：回前台查进度（前端不后台轮询）。
     *
     * id 省略时用 SharedPreferences 按版本记住的 id。running 的进度夹到 [0,99]，
     * 总数未知时 -1；success 不等于可安装，必须再过 apkFileValid 才有 verified=true。
     */
    private fun handleBgDownloadStatus(query: String): Response {
        val bg = bgDownloader ?: return bgUnsupported()
        val qs = parseQuery(query)
        val meta = resolveVersion()
        val version = meta.optString("version", "unknown")
        val id = qs["id"]?.firstOrNull()?.toLongOrNull() ?: 0L
        val st = if (id > 0L) bg.status(id, version) else bg.statusForVersion(version)
        if (st.state == BgStates.MISSING) {
            return Response.json(obj {
                put("ok", false); put("state", BgStates.MISSING)
                put("message", "后台下载记录已丢失，请重新下载")
            })
        }
        // 唯一完整性标准：与 install / save-apk 共用 apkFileValid。
        val verified = st.state == BgStates.SUCCESS &&
            apkFileValid(bg.targetFile(version), meta.optLong("size", 0L), meta.optString("sha256", ""))
        // 契约在路由边界统一收口：running 恒 [0,99]，总数未知 -1，success 才 100。
        val progress = if (st.state == BgStates.SUCCESS) 100
        else if (st.progress < 0) -1
        else st.progress.coerceIn(0, 99)
        return Response.json(obj {
            put("ok", true); put("state", st.state); put("progress", progress)
            put("bytes", st.bytes); put("total", st.total); put("reason", st.reason)
            put("name", st.name.ifEmpty { "talkghost-$version.apk" }); put("verified", verified)
            // GitHub 主源失败且存在 COS 兜底源时提示前端自动切一次；
            // 「只切一次」由前端按版本去重 + Router 的 retry=2 一次性语义共同保证。
            put("canFallback", st.state == BgStates.FAILED &&
                meta.optString("fallbackApkUrl", "").startsWith("http"))
        })
    }

    /** 无原生下载适配器时的能力声明：HTTP 200 + {ok:false, unsupported:true}，前端据此回退。 */
    private fun bgUnsupported(message: String = "当前环境不支持后台下载"): Response = Response.json(obj {
        put("ok", false); put("unsupported", true); put("message", message)
    })

    /**
     * COS 直链原样交给 DownloadManager；GitHub Release 大资产拼镜像直链。
     *
     * 同一版本必须用同一镜像：按 version.hashCode() 稳定选线路，绝不用全局游标，
     * 否则每次请求 source 都换前缀，findActive 按 COLUMN_URI 精确匹配必然落空、
     * 重复 enqueue 会把在途下载 cancel 掉并从 0 重下。只有显式换线路（retry）
     * 才前进到下一镜像。
     */
    private fun resolveApkSourceUrl(meta: JSONObject, version: String, rotate: Boolean = false): String {
        val url = meta.optString("apkUrl", "")
        if (!DownloadMirror.isLargeAsset(url)) return url
        val mirrors = mirrorsOf(meta)
        if (mirrors.isEmpty()) return url
        val index = if (rotate) {
            ((DownloadMirror.rotate() + 1) and Int.MAX_VALUE) % mirrors.size
        } else {
            (version.hashCode() and Int.MAX_VALUE) % mirrors.size
        }
        return DownloadMirror.rewrite(url, mirrors[index])
    }

    /**
     * GET /api/app/install：调起系统安装器安装已下载的 APK。
     *
     * 响应契约不变；文件查找改为 ApkInstaller.targetFile()（新目录优先、legacy 兜底），
     * 校验与 FileProvider 授权统一委托 ApkInstaller，避免两套标准。
     */
    private fun handleInstall(): Response {
        val ctx = context ?: return Response.errorJson("原生上下文不可用", 500)
        val meta = resolveVersion()
        val version = meta.optString("version", "unknown")
        val expectedSize = meta.optLong("size", 0L)
        val expectedSha = meta.optString("sha256", "")

        val apkFile = ApkInstaller.targetFile(ctx, version)
        if (!apkFile.exists()) {
            return Response.errorJson("安装包尚未下载，请先下载", 404)
        }
        if (!ApkInstaller.valid(apkFile, expectedSize, expectedSha)) {
            return Response.errorJson("安装包校验失败，请换线路重新下载", 500)
        }

        // size/sha 已在上方校验过，这里只做 FileProvider 授权 + 调起（避免 195MB 文件重复算 SHA）。
        return try {
            if (ApkInstaller.install(ctx, apkFile, 0L, "")) {
                Response.json(obj { put("ok", true) })
            } else {
                Response.errorJson("无法调起系统安装器", 500)
            }
        } catch (e: Exception) {
            Response.errorJson("无法调起系统安装器：${e.message ?: e.javaClass.simpleName}", 500)
        }
    }

    /** 远端版本信息缓存（5 分钟内不重复请求云端）。 */
    @Volatile
    private var versionCache: JSONObject? = null

    @Volatile
    private var versionCacheAt = 0L

    /** 灰度配置缓存（与版本缓存同 TTL；与 server.py 的 _features_cache 镜像）。 */
    @Volatile
    private var featuresCache: JSONObject? = null

    @Volatile
    private var featuresCacheAt = 0L

    companion object {
        /** 公网 IP 回显服务（只对 /api/myip 用；代理出网，WebView 自身无外部出口）。 */
        private const val MY_IP_URL = "https://api.ipify.org?format=json"
        /** IP 抓取超时（ms）：抓不到就降级为空，绝不拖住诊断上报。 */
        private const val MY_IP_TIMEOUT_MS = 4000
        /** IP 文本白名单：IPv4 / IPv6 的字符集合，长度 ≤45，杜绝回显任意文本。 */
        private val IP_TEXT_RE = Regex("[0-9A-Fa-f:.]{1,45}")

        private val ARTICLE_RE = Regex("/api/article/(\\d+)")
        // \w 为 ASCII 语义（与未编码路径下 Python \w 的实际匹配面一致：字母/数字/下划线）
        private val AUTHOR_RE = Regex("/api/author/([\\w-]+)")
        // B2 用户页静态信息（对齐 server.py 回退解析）
        private val OG_TITLE_RE = Regex("""<meta property="og:title" content="([^"]+)"""")
        private val USER_BIO_RE = Regex("""<p class="user-bio"[^>]*>([\s\S]{0,2000}?)</p>""")
        // 作者身份：数字 WP id（getUserPublicData 只认它）、昵称、等级、认证名与 tag
        private val AUTHOR_WP_ID_RE = Regex("\"authorId\"\\s*:\\s*\"(\\d+)\"")
        private val AUTHOR_DISPLAY_RE = Regex("id=\"userDisplayName\"[^>]*>([^<]+)</span>")
        private val AUTHOR_LV_RE = Regex("class=\"lv-icon user-lv b2-lv(\\d+)\"")
        private val AUTHOR_LV_NAME_RE = Regex("class=\"tg-lv-title-chip\"[^>]*>([^<]+)</span>")
        private val AUTHOR_JSON_NAME_RE = Regex("\"name\"\\s*:\\s*\"([^\"]+)\"")

        /**
         * 未登录也可读取的站点接口（对齐 server.py ANON_ENDPOINTS 与 js/api.js READ_ONLY_ENDPOINTS）。
         * 全部经 curl 实测匿名 POST（https://www.talkghost.com/wp-json/b2/v1/<endpoint>）：
         *   getTopicList / getAllCircleData / getCircleTopCats / getDataByTopicId / getTopicCommentList
         *     → 200 JSON
         *   getPostVote / getCommentList / getNewComments / getStreamList → 200（既有白名单）
         * getTopicList 是灵异圈动态流：若不在白名单，未登录会话点击「灵异圈」会被
         * handleCall 直接回 401 → 前端 noteAuthLost 广播 → 误登出 + 动态流为空。
         * getTopicCommentList 是动态详情的评论列表（实测 2026-12-10）：
         *   body topicId=131334&paged=1&orderBy=DESC → 200，返回 3 条真实评论；
         *   body topicId=b2ad129437p1i0&paged=1&orderBy=DESC → 200，同样返回真实评论。
         * 即该接口匿名可读。之前把它排除在白名单外时观察到的 403「circle_error 参数错误」，
         * 真实原因是前端当时传了站点不认的 orderBy='new'（现已在 circle.js 的
         * safeOrderBy 里收敛成 ASC/DESC），**与匿名无关，勿再据此把它排除**。
         * 不加入白名单的读取接口（实测匿名仍需登录，故不加入）：
         *   getCircleDataByCircleIds、getUserPublicData（user_error）。
         */
        private val ANON_ENDPOINTS = setOf(
            "getPostVote", "getCommentList", "getNewComments", "getStreamList",
            "getAllCircleData", "getCircleTopCats", "getDataByTopicId",
            // 匿名 POST 实测 200（circles:[]）：发帖页读「已加入圈子」不该被本地代理拦成 401，
            // 否则 compose.js 会把它当会话过期并让用户误登出。
            "getCurrentUserCircleData",
            "getTopicList", "getTopicCommentList",
            // 快讯 tab：匿名 POST 实测 200（{data:[],pages:0}），不拦 401、不触发误登出。
            "getNewsflashesList",
            // T01 鬼市只读内容：与 server.py ANON_ENDPOINTS 镜像。只"看"，不碰发布/交易。
            "app/getInfomationIndex", "app/getInfomationCats",
            "getInfomationList", "getInfomationSingle",
            // FEATURES2 T01 第二梯队只读内容：文档中心 / 问答频道匿名可读（架构师实测 POST 200）。
            // getTaskData 需登录，刻意不加入本白名单；写操作（提问/回答/采纳）一律不加入。
            // 与 server.py ANON_ENDPOINTS 镜像。
            "app/documentIndex", "app/documentSingle",
            "getAskData", "getAnswerData",
            // VOTE R1/R2 只读查询：评论已赞态 / 链接投票态（架构师实测匿名 POST 200）。
            // 与 server.py ANON_ENDPOINTS / api.js READ_ONLY_ENDPOINTS 镜像一致。
            // 写端点 commentVote / linkVote 刻意不加入，401 仍按会话过期处理。
            "commentVoteData", "getLinkVote",
        )
        private val MODERATED_PAT = Regex("审核|待审|敏感|禁止|频率|太快|间隔|重复|请勿")
        private val AUTH_PAT = Regex("请先登录|未登录|user_error|rest_forbidden|需要登录|登录后")
        /** 纯数字状态码（含 "500" / "-1" / "200.0"）；"publish" 不匹配。 */
        private val SITE_NUMERIC_STATUS_RE = Regex("""[+-]?\d+(?:\.\d+)?""")
        /** 明确的错误态字符串；post.js 的业务状态 publish/draft/future 等不在其中。 */
        private val SITE_ERROR_STATUS_WORDS = setOf("error", "fail", "failed", "failure")
        /**
         * 「会话已过期」类文案（实测：站点在 token 过期时回
         * `{"code":"comment_error","message":"登录已过期，请重新登录","data":{"status":403}}`）。
         * 这句话既不含「请先登录」也不含「未登录」，旧 AUTH_PAT 匹配不到，
         * 真过期会被误判成 forbidden —— 用户拿不到重新登录引导，比修复前更糟。
         * 与 AUTH_PAT 同等参与 auth 文案判定，但**仍然只在本次带了 token 时才判 auth**
         * （匿名请求拿到这句话只是站点的通用提示，绝不能触发登出）。
         */
        private val EXPIRED_PAT = Regex(
            "登录已过期|登录过期|会话已过期|请重新登录|重新登录|登录失效|登录状态.{0,4}失效|" +
                "token.{0,6}(?:失效|过期|无效)",
            RegexOption.IGNORE_CASE,
        )
        /**
         * 「明确表示会话失效」的站点 code 白名单：只有这些 code 可单独判 auth。
         * 刻意不含 user_error / circle_error / rest_forbidden —— 站点在参数丢失、
         * 无权访问某条动态时也会返回它们，据此登出会把已登录用户踢下线。
         */
        private val AUTH_CODES = setOf("need_login", "not_logged_in", "login_required", "session_expired")
        private val WP_COMMENT_PATH_RE =
            Regex("^wp/v2/(comments(/[\\w-]+)?|categories|search|users|pages(/\\d+)?|links)$")
        /**
         * 公开只读 WP GET：分类供发帖页「发故事」选择；评论是站点公开数据
         * （匿名 curl 实测 200，post=130907 返回 18 条），也是 getCommentList HTML
         * 解析失败时 social.js 的唯一兜底通道，匿名必须放行，否则评论区整块空白。
         * T01：搜索升级 search / users 匿名 GET 实测 200；关于正文 pages/<id> 同为公开只读。
         */
        private val WP_PUBLIC_GET_PATHS = setOf(
            "wp/v2/categories", "wp/v2/comments", "wp/v2/search", "wp/v2/users",
            // FEATURES2 T01 友情链接：匿名 GET wp/v2/links?per_page=100&_embed 实测 200。
            "wp/v2/links",
        )
        private val WP_PUBLIC_GET_PAGE_RE = Regex("^wp/v2/pages/\\d+$")
        /** 实测 POST wp/v2/search→404、POST wp/v2/users→400：这两条只放行 GET。 */
        private val WP_GET_ONLY_PATHS = setOf("wp/v2/search", "wp/v2/users")

        /** 转生码本地缓存字段名（与前端无耦合）。 */
        private const val REBIRTH_PREFS = "tg_rebirth"
        private const val REBIRTH_PREF_CODE = "code"
        private const val REBIRTH_PREF_AT = "at"
        /** 额外记录缓存所属会话，避免切换账号后显示上一个账号的转生码。 */
        private const val REBIRTH_PREF_OWNER = "owner"
        /**
         * 缓存有效期 30 分钟（原 24 小时）。
         * 转生码会随站点变动（复活/转生一次就变），24h 缓存会让用户看到「和网站不一致」。
         * 自动拉取用缓存省流量，用户手动点击走 ?force=1 直接绕过。
         */
        internal const val REBIRTH_CACHE_TTL_MS = 30L * 60 * 1000

        /**
         * 是否可以直接用本地缓存的转生码。
         * 单独抽成纯函数：force 必须无条件跳过缓存（这是「刷新也拿旧码」的根因所在），
         * 也便于单测锁定该行为（真机路径依赖 SharedPreferences，JVM 单测里没有 Context）。
         * @param force 前端是否要求强制刷新
         * @param cached (code, 写入时刻毫秒)，无缓存为 null
         * @param now 当前时刻毫秒
         */
        internal fun shouldUseRebirthCache(force: Boolean, cached: Pair<String, Long>?, now: Long): Boolean =
            !force && cached != null && now - cached.second <= REBIRTH_CACHE_TTL_MS

        /**
         * 转生码候选字段（客户已核对：App 显示的 8167 与网站主页一致，故解析逻辑保持原样，
         * 不再做「转生码 / 邀请码」分层，避免改动已验证正确的取值行为）。
         * 严禁把裸 "code" 列为候选：站点 body.code 是状态码，不是转生码。
         */
        private val REBIRTH_CODE_KEYS = arrayOf(
            "rebirth_code", "reincarnation_code", "zhuan_sheng_code", "zhuan_sheng",
            "zs_code", "rebirthCode", "reincarnationCode", "rebirthNo",
            "invitation_code", "invite_code", "invitationCode", "inviteCode",
            "invite_num", "invitation_num",
        )
        private val REBIRTH_LINK_KEYS = arrayOf(
            "link", "user_link", "user_url", "url", "home", "homepage", "profile_url", "author_url",
        )
        /** 从 user_nicename / nicename 等字段拼站点用户主页 slug。 */
        private val REBIRTH_SLUG_KEYS = arrayOf(
            "user_nicename", "nicename", "user_login", "slug", "nickname", "display_name", "name",
        )
        private val REBIRTH_CODE_RE = Regex("^\\d{3,8}$")
        private val REBIRTH_SLUG_RE = Regex("^[A-Za-z0-9_-]{2,64}$")
        private val REBIRTH_PROFILE_URL_RE =
            Regex("""(?:https?:)?//(?:www\.)?talkghost\.com/(users|author)/([^/?#\s]+)""")
        /** 站点真实结构优先，后面几层兼容主题改版后的包裹标签（客户已核对 8167，保持原样）。 */
        private val REBIRTH_HTML_PATTERNS = listOf(
            Regex("""转生码\s*[：:]\s*<b>\s*(\d{1,8})\s*</b>"""),
            Regex("""转生码[\s\S]{0,240}?<b>\s*(\d{3,8})\s*</b>"""),
            Regex("""user-info-title[^>]*>\s*转生码[\s\S]{0,240}?<b>\s*(\d{3,8})\s*</b>"""),
            Regex("""邀请码\s*[：:]\s*<b>\s*(\d{1,8})\s*</b>"""),
            Regex("""转生码\s*[：:][\s\S]{0,200}?(\d{3,8})"""),
        )

        // ---------- TTS 常量（对齐 server.py） ----------

        /** 单次合成文本上限（对齐 TTS_MAX_CHARS）。 */
        private const val TTS_MAX_CHARS = 600

        /**
         * 安装包大小比对容差（字节）。
         *
         * 原先用「磁盘长度 != version.json 的 size 就判不完整」，只要远端 size 与实际包有几十 KB
         * 偏差（改一行 changelog、重新签名都会变），用户就会在下载完 195MB 之后永远装不上，
         * 而且提示是「文件不完整，请重新下载」——重下多少次都一样，等于把更新通道焊死。
         * 这里只用来识别「明显被截断」，256KB 的容差对 195MB 的包足够，也不会放过真实的截断。
         */
        // APK_SIZE_TOLERANCE 已提升为文件顶层常量，供 apkFileValid / handleInstall 共用

        private const val TTS_RATE_MIN = 0.5f
        private const val TTS_RATE_MAX = 2.0f

        /**
         * 并发合成槽位上限：3.0.5 由 2 降为 1。
         * 两个并发 generate() 会在 :tts 进程里同时占用两套 native 推理缓冲，
         * 是低配机 native OOM 的重要放大因素；串行合成可把 native 峰值压到最低。
         */
        private const val TTS_SLOTS = 1
        private const val TTS_SLOT_TIMEOUT_SECONDS = 5L

        /** 内存缓存上限（对齐 player.js CACHE_MAX）。 */
        private const val TTS_CACHE_MAX = 40

        /** 远端版本信息缓存时长。 */
        private const val VERSION_TTL_MS = 5 * 60 * 1000L

        /** 灰度配置缓存时长（与 VERSION_TTL_MS 同值，server.py FEATURE_TTL_MS 镜像）。 */
        private const val FEATURE_TTL_MS = 5 * 60 * 1000L

        /** 控制字符（对齐 server.py _TTS_CTRL_RE：\x00-\x08\x0b\x0c\x0e-\x1f）。 */
        private val CTRL_RE = Regex("[\u0000-\u0008\u000B\u000C\u000E-\u001F]")

        /** 12 个中文音色（与 server.py TTS_VOICES 对齐）。 */
        private val TTS_VOICES: List<TtsVoice> = listOf(
            TtsVoice("zh-CN-XiaoxiaoNeural", "晓晓", "女", listOf("女声")),
            TtsVoice("zh-CN-XiaoyiNeural", "晓伊", "女", listOf("女声")),
            TtsVoice("zh-CN-YunxiNeural", "云希", "男", listOf("男声")),
            TtsVoice("zh-CN-YunjianNeural", "云间", "男", listOf("男声")),
            TtsVoice("zh-CN-YunxiaNeural", "云夏", "男", listOf("男声")),
            TtsVoice("zh-CN-YunyangNeural", "云扬", "男", listOf("男声")),
            TtsVoice("zh-CN-liaoning-XiaobeiNeural", "小北", "女", listOf("女声", "方言")),
            TtsVoice("zh-CN-shaanxi-XiaoniNeural", "小妮", "女", listOf("女声", "方言")),
            TtsVoice("zh-HK-HiuMaanNeural", "晓曼", "女", listOf("女声", "粤语")),
            TtsVoice("zh-HK-WanLungNeural", "云龙", "男", listOf("男声", "粤语")),
            TtsVoice("zh-TW-HsiaoChenNeural", "晓臻", "女", listOf("女声", "台湾")),
            TtsVoice("zh-TW-YunJheNeural", "云哲", "男", listOf("男声", "台湾")),
        )
        /** 小米 MiMo 9 音色（App 本地直连，id 与 CloudTtsClient.MIMO_VOICES 一致）。 */
        private val MIMO_TTS_VOICES: List<TtsVoice> = listOf(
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
        private val TTS_VOICE_IDS = (TTS_VOICES + MIMO_TTS_VOICES).map { it.id }.toSet()

        /**
         * 登录资料字段候选键（对齐 server.py _PROFILE_FIELD_CANDIDATES）。
         * 每个目标字段支持多组候选键名，覆盖 B2 主题不同版本的字段命名差异。
         */
        private val PROFILE_FIELD_CANDIDATES = mapOf(
            "cover" to listOf("cover", "cover_image", "user_cover", "background", "bg_image", "user_bg"),
            "signature" to listOf("signature", "user_signature", "sign_text"),
            "desc" to listOf("desc", "description", "bio", "intro", "user_desc", "user_description",
                "user_bio", "user_intro"),
            "user_title" to listOf("user_title", "title", "rank_title", "user_rank_title", "group_title"),
        )
        private val PROFILE_VERIFY_KEYS = listOf("verify", "verified", "is_verify", "is_verified", "auth_status")
        private val PROFILE_BADGE_KEYS = listOf("b2zy_badges", "badges", "user_badges", "user_b2zy_badges")
        private val PROFILE_LV_KEYS = listOf("lv", "level", "user_level", "user_lv")
    }
}

/** APK 大小容差，供 Router 与 ApkInstaller 共用同一份校验标准。 */
internal const val APK_SIZE_TOLERANCE = 256L * 1024L

/**
 * APK 完整性校验：size 必须在容差内，且 sha256（若提供）逐字节匹配。
 * 只有校验通过的文件才允许落地为可安装 APK。
 */
internal fun apkFileValid(file: File, expectedSize: Long, expectedSha256: String): Boolean {
    if (!file.exists() || !file.isFile || file.length() <= 0L) return false
    if (expectedSize > 0L && Math.abs(file.length() - expectedSize) > APK_SIZE_TOLERANCE) return false
    if (expectedSha256.isBlank()) return true
    return try {
        val digest = MessageDigest.getInstance("SHA-256")
        FileInputStream(file).use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                digest.update(buf, 0, n)
            }
        }
        val actual = digest.digest().joinToString("") { "%02x".format(Locale.ROOT, it) }
        actual.equals(expectedSha256.trim(), ignoreCase = true)
    } catch (_: Exception) {
        false
    }
}

/** 校验通过的 .part 落名为目标 APK；目标已存在时先移除（Windows renameTo 不覆盖）。 */
internal fun promoteApk(part: File, target: File): Boolean {
    if (!part.exists()) return false
    if (target.exists() && !target.delete()) return false
    if (part.renameTo(target)) return true
    return try {
        FileOutputStream(target).use { out -> FileInputStream(part).use { it.copyTo(out) } }
        part.delete()
        target.exists()
    } catch (_: Exception) {
        false
    }
}

/** 从 version.json 读取 mirrors；缺失或非法时退回内置默认镜像。 */
private fun mirrorsOf(meta: JSONObject): List<String> {
    val arr = meta.optJSONArray("mirrors") ?: return DownloadMirror.DEFAULT_MIRRORS
    val out = ArrayList<String>()
    for (i in 0 until arr.length()) {
        val m = arr.optString(i, "")
        if (m.startsWith("http") && !out.contains(m)) out.add(m)
    }
    return if (out.isEmpty()) DownloadMirror.DEFAULT_MIRRORS else out
}

/**
 * Tee 输入流：读取远端流的同时将数据写入 .part 文件，实现「边下载边落盘」。
 *
 * ProxyServer 的 writeStreamingResponse 从本流读取数据写 socket（转发给客户端拿进度），
 * 本类在每次 read() 时同时将字节写入文件输出流。内存占用恒定（单个缓冲区）。
 *
 * 读到流末尾（read 返回 -1）时：按 size + sha256 校验 .part，通过才落名为目标 APK，
 * 校验失败删除坏包；停滞/断流（远端超时 / 客户端断开 / 写盘失败）时保留 .part 残包，
 * 下次请求以 Range 从断点续传，不再删了重来。
 */
private class FileWritingInputStream(
    private val remote: InputStream,
    private val fileOut: FileOutputStream,
    private val partFile: File,
    private val targetFile: File,
    private val expectedSize: Long,
    private val expectedSha256: String,
) : InputStream() {

    /** 是否已完整读取到流末尾（read 返回 -1）。 */
    @Volatile
    private var completed = false

    override fun read(): Int {
        val b = remote.read()
        if (b >= 0) {
            fileOut.write(b)
        } else {
            completed = true
        }
        return b
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
        val n = remote.read(b, off, len)
        if (n > 0) {
            fileOut.write(b, off, n)
        } else if (n < 0) {
            completed = true
        }
        return n
    }

    override fun available(): Int = remote.available()

    override fun close() {
        try {
            if (completed) {
                // 读到流末尾：先落 .part，再按 size + sha256 校验，通过后才落名为可安装 APK
                fileOut.flush()
                fileOut.close()
                if (apkFileValid(partFile, expectedSize, expectedSha256)) {
                    promoteApk(partFile, targetFile)
                } else {
                    // 校验失败：坏包绝不落地，删除 .part
                    try { partFile.delete() } catch (_: Exception) { }
                }
            } else {
                // 停滞/断流：保留 .part 残包，下次请求用 Range 续传，不再删了重来
                fileOut.close()
            }
        } catch (_: IOException) {
            try { fileOut.close() } catch (_: Exception) { }
        } finally {
            try { remote.close() } catch (_: IOException) { }
        }
    }
}
