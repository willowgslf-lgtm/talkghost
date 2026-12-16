package com.talkghost.reader.proxy

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.util.Locale
import java.util.concurrent.atomic.AtomicInteger
import org.json.JSONObject

/**
 * 站点转发抽象：可注入 fake 用于 JVM 单测。
 * 返回值与 server.py 的 request_remote / http_get 一一对应。
 */
interface RemoteFetcher {
    /** 转发到站点 REST API，返回 (status, 解析后的 JSON)。无请求体时用 GET，否则 POST（对齐 server.py request_remote）。 */
    fun requestRemote(path: String, data: Map<String, String>?, token: String?): Pair<Int, Any>

    /**
     * 以 POST 转发到站点 b2/v1 接口，返回 (status, 解析后的 JSON)。
     *
     * 站点 b2/v1 端点只接受 POST：GET 会被 WP 兜底路由成 404 HTML 页面，
     * 前端拿到 HTML 必然解析失败（表现为灵异圈/评论/点赞全挂）。
     * 该入口与 [requestRemote] 的 "data == null → GET" 隐式分支解耦，保证 b2/v1 恒为 POST。
     *
     * 请求体编码必须是 application/x-www-form-urlencoded（见 [JsonUtil.toFormBody]）：
     * 站点主题自身所有 b2/v1 调用都是 `$http.post(url, Qs.stringify(data))`，
     * 后端走 PHP `$_POST`；发 JSON 时参数会被整包丢弃（实测同一组 topic_id/index
     * 用 form 与 JSON 分别请求，站点回到完全不同的业务分支），写操作因此永远「没生效」。
     * 默认实现仅为兼容测试用 fake；真实实现 [HttpRemoteClient] 覆盖为 form 编码 POST。
     */
    fun requestRemoteJson(path: String, body: JSONObject, token: String?): Pair<Int, Any> =
        requestRemote(path, JsonUtil.jsonObjectToMap(body), token)

    /** GET 一个页面，返回 (status, text)。 */
    fun httpGet(url: String): Pair<Int, String>

    /**
     * 同 [httpGet]，但允许指定连接 / 读取超时（毫秒）。
     *
     * 用于「用户主动上报诊断」抓公网 IP：抓取必须短超时且失败即降级，
     * 绝不能拖住同源的 /api/diag 上报。默认实现忽略超时参数、复用 [httpGet]，
     * 既有 fake 与调用方因此零改动。
     */
    fun httpGet(url: String, timeoutMs: Int): Pair<Int, String> = httpGet(url)

    /** 转发到站点端点，返回原始字节（用于 /api/tts 音频流等小二进制响应）。无请求体时用 GET，否则 POST。 */
    fun requestBinary(path: String, data: Map<String, String>?, token: String?): Pair<Int, ByteArray>

    /**
     * 流式打开远端二进制响应（大文件如 APK 安装包不整块读进内存）。
     * 返回 (状态码, 流句柄)；非 2xx 时 [RemoteBinaryStream.input] 为 null，路由层据此转 502。
     */
    fun openBinaryStream(path: String, data: Map<String, String>?, token: String?): Pair<Int, RemoteBinaryStream>

    // ---------- 日历签到：带 cookie 的页面抓取 / 表单提交 ----------

    /**
     * GET 页面文本（带可选 Cookie 头），返回 (status, body)。
     * 默认实现复用 [httpGet]，让现有测试 fake 不因新增方法而编译失败。
     */
    fun fetchText(url: String, cookie: String? = null): Pair<Int, String> {
        val page = fetchPage(url, cookie)
        return page.status to page.body
    }

    /** 带 Set-Cookie 捕获的 GET；SiteAuth 铸造 WP cookie 时用。 */
    fun fetchPage(url: String, cookie: String? = null): RemotePage {
        val (status, text) = httpGet(url)
        return RemotePage(status, text, emptyList())
    }

    /**
     * POST 表单（application/x-www-form-urlencoded，带可选 Cookie 头），返回 (status, body)。
     * 默认实现返回 501，测试 fake 需要补签成功时自行覆盖 [postFormPage]。
     */
    fun postForm(url: String, fields: Map<String, String>, cookie: String? = null): Pair<Int, String> {
        val page = postFormPage(url, fields, cookie)
        return page.status to page.body
    }

    /** 带 Set-Cookie 捕获的 POST；SiteAuth 铸造 WP cookie 与 wp-login.php 提交用。 */
    fun postFormPage(
        url: String,
        fields: Map<String, String>,
        cookie: String? = null,
    ): RemotePage = RemotePage(501, "form POST not supported by this fetcher", emptyList())
}

/** 文本响应 + 响应头里的 Set-Cookie 列表（Record 式数据类，JVM 单测可直接构造）。 */
data class RemotePage(
    val status: Int,
    val body: String,
    val setCookies: List<String> = emptyList(),
)

/**
 * 远端二进制流句柄：响应体流 + 远端声明的长度。
 * 大文件通过 [input] 流式读取，避免整块驻留内存。
 * [contentLength] 为远端声明的字节数，未知（如远端分块传输）时为 null。
 */
class RemoteBinaryStream(
    val input: InputStream?,
    val contentLength: Long?,
    /** 实际响应码：206 表示 Range 部分内容，200 表示完整响应。 */
    val statusCode: Int = 200,
    /** 是否为 206 部分响应；Router 据此决定残包追加写还是覆盖写。 */
    val partial: Boolean = false,
)

/**
 * GitHub Releases 下载镜像轮换与 URL 改写。
 *
 * 背景：COS 欠费曾让老用户更新链路全断；3.2.0 起内置更新源改为 GitHub Releases，
 * 并内置六个经实测可用的免费镜像做加速/容灾。version.json 等小文件保持直连（实测稳定），
 * 只有发布资产（APK 等大文件）走镜像。
 *
 * cursor 每次请求递增：前端「换线路重试」再次请求时自动落到下一镜像，用户零操作。
 */
object DownloadMirror {
    /** Router 通过 openBinaryStream 的 data 传参；接口签名不变，fake 实现可安全忽略。 */
    const val KEY_MIRRORS = "tg_mirrors"
    const val KEY_RANGE_START = "tg_range_start"

    /**
     * 内置默认镜像（2026-12-16 按「实测速度降序」精选，version.json 下发 mirrors 则以远端为准）。
     *
     * 主理人用真实 v3.4.7 APK 前 3MB 下载测速（代理 7890，全部 HTTP 206 可用）：
     *   xsadwsd.kdns.fr 2.61MB/s（最快）、fastgit.cc 2.20MB/s、
     *   gh-proxy.org 复测 3 次全通、gh-proxy.com 0.98MB/s（最慢）；直连 GitHub 1.73MB/s。
     * 无失效线路，不增删；顺序按速度降序排列，使轮换起点（hashCode / rotate）优先快线。
     * 因后台下载按 version.hashCode() 在此列表轮换（防重下），慢线路即便在列表里也会被轮到，
     * 故候选备用全部淘汰：ghproxy.imciel.com（403）、tvv.tw（连不上）、moeyy（404）、
     *   github.ednovas.xyz（0.45MB/s）、ghfast.top（0.35MB/s）、ghproxy.net（失效）。
     */
    val DEFAULT_MIRRORS: List<String> = listOf(
        "https://xsadwsd.kdns.fr/",
        "https://fastgit.cc/",
        "https://gh-proxy.org/",
        "https://gh-proxy.com/",
    )

    private val cursor = AtomicInteger(0)

    /** 构造下载选项；mirrors 为空时不写该键，HttpRemoteClient 退回默认值。 */
    fun options(mirrors: List<String>?, rangeStart: Long): Map<String, String> {
        val opts = HashMap<String, String>(2)
        if (!mirrors.isNullOrEmpty()) opts[KEY_MIRRORS] = mirrors.joinToString(",")
        if (rangeStart > 0) opts[KEY_RANGE_START] = rangeStart.toString()
        return opts
    }

    /** 返回单调递增的镜像起点（取模由调用方完成）。 */
    fun rotate(): Int = cursor.getAndIncrement() and Int.MAX_VALUE

    /** 是否为 GitHub Release 资产直链。 */
    fun isGithubRelease(url: String): Boolean {
        val lower = url.lowercase(Locale.ROOT)
        if (!lower.contains("github.com/")) return false
        return lower.contains("/releases/download/") || lower.contains("/releases/latest/download/")
    }

    /** 是否属于需走镜像的大文件；version.json 等小文件恒直连。 */
    fun isLargeAsset(url: String): Boolean {
        if (!isGithubRelease(url)) return false
        val path = url.substringBefore("?").lowercase(Locale.ROOT)
        return !path.endsWith("version.json")
    }

    /** 前置镜像前缀：https://gh-proxy.com/ + https://github.com/... → 可用加速直链。 */
    fun rewrite(url: String, mirror: String): String {
        if (!isLargeAsset(url)) return url
        val prefix = mirror.trim().trimEnd('/')
        if (prefix.isEmpty()) return url
        return "$prefix/$url"
    }
}

/** form 编码，对齐 urllib.parse.urlencode（application/x-www-form-urlencoded）。 */
fun formEncode(data: Map<String, String>): String =
    data.entries.joinToString("&") { (k, v) ->
        URLEncoder.encode(k, "UTF-8") + "=" + URLEncoder.encode(v, "UTF-8")
    }

fun urlEncodeComponent(s: String): String = URLEncoder.encode(s, "UTF-8")

/** 真实实现：java.net.HttpURLConnection 直连 talkghost.com（不经过任何第三方服务器）。 */
class HttpRemoteClient : RemoteFetcher {

    /**
     * 远端响应体读取上限（8MB）。
     *
     * 开屏同步链路（/api/sync、/api/call 等）会串行转发多个上游 JSON 响应，
     * 旧实现用 readBytes() 整块读入 + parseJson 二次解析 + Response.json 三次序列化，
     * 单次响应峰值可达 5–8× 实际大小。加上 TTS 63MB 模型后台加载的内存压力，
     * 低配设备易触发 OutOfMemoryError（属 Error 非 Exception，旧 catch 拦不住 → 闪退）。
     *
     * 此上限保证单次上游响应的内存占用有上界；超限截断（后续 parseJson 会回退 raw 降级）。
     */
    companion object {
        private const val MAX_REMOTE_BODY = 8 * 1024 * 1024
    }

    override fun requestRemote(path: String, data: Map<String, String>?, token: String?): Pair<Int, Any> {
        val url = if (path.startsWith("http")) path else SiteConfig.REST + path.trimStart('/')
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            // 对齐 server.py：无请求体 → GET；有请求体 → POST
            conn.requestMethod = if (data != null) "POST" else "GET"
            conn.connectTimeout = 25000
            conn.readTimeout = 25000
            conn.setRequestProperty("User-Agent", SiteConfig.UA)
            conn.setRequestProperty("Accept", "application/json")
            // 与 requestRemoteJson 同理：Authorization 必须在写请求体之前设置，
            // 否则登录态带参数请求会抛 IllegalStateException("Already connected")。
            if (!token.isNullOrEmpty()) conn.setRequestProperty("Authorization", "Bearer $token")
            if (data != null) {
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded; charset=UTF-8")
                if (data.isNotEmpty()) {
                    conn.outputStream.use { it.write(formEncode(data).toByteArray(Charsets.UTF_8)) }
                }
            }
            val code = conn.responseCode
            val raw = readBody(conn, code)
            return code to JsonUtil.parseJson(raw)
        } catch (e: IOException) {
            return 502 to JSONObject().put("code", "local_proxy_error").put("message", e.message ?: e.toString())
        } finally {
            conn.disconnect()
        }
    }

    /**
     * b2/v1 专用：强制 POST + application/x-www-form-urlencoded 请求体，保留 JWT Bearer 透传。
     *
     * 为什么必须是 form 而不是 JSON（2026-12-10 实测）：
     *   topicVote form  `topic_id=131334&index=0` → 403 circle_error「请先登录」
     *   topicVote JSON  `{"topic_id":131334,"index":0}` → 403 user_error「操作频次过高」
     * 同一参数两种编码走到完全不同的业务分支，说明站点写接口读的是 PHP `$_POST`，
     * JSON body 不被解析 → 参数整包丢失 → 点赞/发帖/加圈一直「没生效」。
     * 站点主题自己的调用都是 `Qs.stringify`，这里与之一致（嵌套对象用 `a[b]=` 语法）。
     * 空参数也发空 body 的 POST（与 curl -X POST 一致），不退化成 GET。
     */
    override fun requestRemoteJson(path: String, body: JSONObject, token: String?): Pair<Int, Any> {
        val url = if (path.startsWith("http")) path else SiteConfig.REST + path.trimStart('/')
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "POST"
            conn.connectTimeout = 25000
            conn.readTimeout = 25000
            conn.setRequestProperty("User-Agent", SiteConfig.UA)
            conn.setRequestProperty("Accept", "application/json")
            conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded; charset=UTF-8")
            // 必须在 getOutputStream() 之前设置 Authorization：一旦写出请求体连接即建立，
            // 之后再 setRequestProperty 会抛 IllegalStateException("Already connected")，
            // 导致登录态下所有带参数的 b2/v1 调用（postVote/commentSubmit/getCommentList）直接失败。
            if (!token.isNullOrEmpty()) conn.setRequestProperty("Authorization", "Bearer $token")
            conn.doOutput = true
            val payload = JsonUtil.toFormBody(body)
            conn.outputStream.use { it.write(payload.toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            val raw = readBody(conn, code)
            return code to JsonUtil.parseJson(raw)
        } catch (e: IOException) {
            return 502 to JSONObject().put("code", "local_proxy_error").put("message", e.message ?: e.toString())
        } finally {
            conn.disconnect()
        }
    }

    /** 保留原行为：站点抓取仍是 25s；只有显式传 timeoutMs 的调用（IP 抓取）才缩短。 */
    override fun httpGet(url: String): Pair<Int, String> = httpGet(url, 25000)

    override fun httpGet(url: String, timeoutMs: Int): Pair<Int, String> {
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "GET"
            conn.connectTimeout = timeoutMs
            conn.readTimeout = timeoutMs
            conn.setRequestProperty("User-Agent", SiteConfig.UA)
            conn.setRequestProperty("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
            conn.setRequestProperty("Accept-Language", "zh-CN,zh;q=0.9")
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = try { stream?.use { readCapped(it, MAX_REMOTE_BODY) } ?: "" } catch (_: IOException) { "" }
            return code to text
        } catch (e: IOException) {
            return 502 to (e.message ?: e.toString())
        } finally {
            conn.disconnect()
        }
    }

    /** 收集所有 Set-Cookie 头（HttpURLConnection 的 headerFields 键大小写已规范化）。 */
    private fun setCookiesOf(conn: HttpURLConnection): List<String> {
        val out = ArrayList<String>()
        for ((key, values) in conn.headerFields) {
            if (key == null || !key.equals("Set-Cookie", true)) continue
            values.forEach { out.add(it) }
        }
        return out
    }

    /**
     * 带 Cookie 的页面 GET（日历页 / wp-login.php 首步）。
     * 8MB 上限与 [httpGet] 一致；页面约 273KB，安全。
     */
    override fun fetchPage(url: String, cookie: String?): RemotePage {
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "GET"
            conn.connectTimeout = 25000
            conn.readTimeout = 25000
            conn.setRequestProperty("User-Agent", SiteConfig.UA)
            conn.setRequestProperty("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
            conn.setRequestProperty("Accept-Language", "zh-CN,zh;q=0.9")
            if (!cookie.isNullOrEmpty()) conn.setRequestProperty("Cookie", cookie)
            val code = conn.responseCode
            val raw = readBody(conn, code)
            return RemotePage(code, raw, setCookiesOf(conn))
        } catch (e: IOException) {
            return RemotePage(502, e.message ?: e.toString(), emptyList())
        } finally {
            conn.disconnect()
        }
    }

    /**
     * 表单 POST（wp-login.php 铸造 cookie / admin-ajax.php 补签）。
     * Cookie 头必须在写请求体之前设置，否则连接建立后再设置会抛 IllegalStateException。
     */
    override fun postFormPage(
        url: String,
        fields: Map<String, String>,
        cookie: String?,
    ): RemotePage {
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "POST"
            conn.connectTimeout = 25000
            conn.readTimeout = 25000
            // wp-login.php 成功是 302 + Set-Cookie + Location。默认跟随重定向会让
            // headerFields 只剩最终 200 页的响应头，WP 登录 cookie 全部丢失（QA BUG-3）。
            // admin-ajax.php 直接回 200，不受影响；SiteAuth 按 cookie 名判成功，不按 2xx。
            conn.instanceFollowRedirects = false
            conn.setRequestProperty("User-Agent", SiteConfig.UA)
            conn.setRequestProperty("Accept", "application/json, text/html;q=0.9, */*;q=0.8")
            conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded; charset=UTF-8")
            if (!cookie.isNullOrEmpty()) conn.setRequestProperty("Cookie", cookie)
            conn.doOutput = true
            if (fields.isNotEmpty()) {
                conn.outputStream.use { it.write(formEncode(fields).toByteArray(Charsets.UTF_8)) }
            }
            val code = conn.responseCode
            val raw = readBody(conn, code)
            return RemotePage(code, raw, setCookiesOf(conn))
        } catch (e: IOException) {
            return RemotePage(502, e.message ?: e.toString(), emptyList())
        } finally {
            conn.disconnect()
        }
    }

    override fun requestBinary(path: String, data: Map<String, String>?, token: String?): Pair<Int, ByteArray> {
        val url = if (path.startsWith("http")) path else SiteConfig.REST + path.trimStart('/')
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = if (data != null) "POST" else "GET"
            conn.connectTimeout = 25000
            conn.readTimeout = 25000
            conn.setRequestProperty("User-Agent", SiteConfig.UA)
            conn.setRequestProperty("Accept", "*/*")
            if (!token.isNullOrEmpty()) conn.setRequestProperty("Authorization", "Bearer $token")
            if (data != null) {
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded; charset=UTF-8")
                if (data.isNotEmpty()) {
                    conn.outputStream.use { it.write(formEncode(data).toByteArray(Charsets.UTF_8)) }
                }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            // 同样受 8MB 上限约束：虽然当前路由已改用 openBinaryStream，
            // 保留无界 readBytes() 会成为未来调用方的 OOM 隐患。
            val bytes = try { stream?.use { readCappedBytes(it, MAX_REMOTE_BODY) } ?: ByteArray(0) } catch (_: IOException) { ByteArray(0) }
            return code to bytes
        } catch (e: IOException) {
            return 502 to ByteArray(0)
        } finally {
            conn.disconnect()
        }
    }

    /**
     * 流式打开远端二进制响应：只建立连接并返回响应体流，不把整个文件读进内存。
     * 大文件（APK 安装包）由路由层边读边转发给客户端，内存占用恒定。
     * 非 2xx 时丢弃错误体（小）并返回 null 流，路由层按状态码转 502。
     */
    /**
     * 流式打开远端二进制响应（不把整个文件读进内存）。
     *
     * 3.2.0 起：
     * - [data] 作为下载选项（[DownloadMirror.KEY_MIRRORS] / [DownloadMirror.KEY_RANGE_START]）：
     *   大文件按镜像列表轮换，连接失败/读取停滞自动切下一镜像，末尾直连兜底；
     * - 支持 Range: bytes=N-，206（部分）/200（服务器忽略 Range）通过
     *   [RemoteBinaryStream.partial] 告知路由层追加写还是覆盖写；
     * - version.json 等小文件与普通站点请求保持原直连行为。
     */
    override fun openBinaryStream(path: String, data: Map<String, String>?, token: String?): Pair<Int, RemoteBinaryStream> {
        val original = if (path.startsWith("http")) path else SiteConfig.REST + path.trimStart('/')
        val rangeStart = data?.get(DownloadMirror.KEY_RANGE_START)?.toLongOrNull() ?: 0L
        val mirrors = data?.get(DownloadMirror.KEY_MIRRORS)
            ?.split(',')
            ?.map { it.trim() }
            ?.filter { it.startsWith("http") }
            ?: DownloadMirror.DEFAULT_MIRRORS

        // 只有 GitHub Release 的大文件资产走镜像；version.json 小文件恒直连
        val candidates: List<String> = if (DownloadMirror.isLargeAsset(original)) {
            val ordered = ArrayList<String>(mirrors.size + 1)
            if (mirrors.isNotEmpty()) {
                val start = DownloadMirror.rotate() % mirrors.size
                for (i in mirrors.indices) ordered.add(mirrors[(start + i) % mirrors.size])
            }
            ordered.add("") // 空串 = GitHub 直连兜底
            ordered
        } else {
            listOf("")
        }

        var lastCode = 502
        for (mirror in candidates) {
            val url = if (mirror.isEmpty()) original else DownloadMirror.rewrite(original, mirror)
            val conn = try {
                URL(url).openConnection() as HttpURLConnection
            } catch (_: Exception) {
                continue
            }
            try {
                conn.requestMethod = "GET"
                conn.connectTimeout = 15000
                // 停滞看门狗：25s 内无任何数据到达即判停滞，交给上层轮换下一镜像
                conn.readTimeout = 25000
                conn.setRequestProperty("User-Agent", SiteConfig.UA)
                conn.setRequestProperty("Accept", "*/*")
                if (rangeStart > 0) conn.setRequestProperty("Range", "bytes=$rangeStart-")
                if (!token.isNullOrEmpty()) conn.setRequestProperty("Authorization", "Bearer $token")

                val code = conn.responseCode
                lastCode = code
                if (code !in 200..299) {
                    conn.errorStream?.use { }
                    continue
                }
                val length = conn.contentLength.takeIf { it > 0 }?.toLong()
                val raw = conn.inputStream ?: continue
                return code to RemoteBinaryStream(DisconnectingStream(raw, conn), length, code, code == 206)
            } catch (e: IOException) {
                try { conn.disconnect() } catch (_: Exception) { }
                continue
            }
        }
        return lastCode to RemoteBinaryStream(null, null)
    }

    private fun readBody(conn: HttpURLConnection, code: Int): String {
        return try {
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            stream?.use { readCapped(it, MAX_REMOTE_BODY) } ?: ""
        } catch (_: IOException) {
            ""
        }
    }

    /**
     * 带上限地读取流为字符串（最多 [maxBytes] 字节）。
     *
     * 替代 readBytes() 的整块无界读取：开屏同步链路中上游 JSON 响应可能较大，
     * 无界读取在低配设备 + TTS 模型加载的内存压力下易触发 OOM 闪退。
     * 超限截断后由 parseJson 回退到 {"raw": ...} 降级，保证不崩。
     */
    private fun readCapped(stream: InputStream, maxBytes: Int): String =
        String(readCappedBytes(stream, maxBytes), Charsets.UTF_8)

    /**
     * 带上限读取字节。用 ByteArrayOutputStream 累积后一次性解码：
     * 既限制峰值内存，又避免中文 UTF-8 字符被 8KB 分块截断产生乱码。
     */
    private fun readCappedBytes(stream: InputStream, maxBytes: Int): ByteArray {
        val buf = ByteArray(8192)
        val out = ByteArrayOutputStream(minOf(maxBytes, 8192))
        var total = 0
        while (total < maxBytes) {
            val n = stream.read(buf, 0, minOf(buf.size, maxBytes - total))
            if (n < 0) break
            out.write(buf, 0, n)
            total += n
        }
        return out.toByteArray()
    }
}

/** 包装远端响应流：关闭时断开底层 HttpURLConnection，避免连接与线程泄漏。 */
private class DisconnectingStream(
    private val delegate: InputStream,
    private val conn: HttpURLConnection,
) : InputStream() {
    override fun read(): Int = delegate.read()

    override fun read(b: ByteArray, off: Int, len: Int): Int = delegate.read(b, off, len)

    override fun available(): Int = delegate.available()

    override fun close() {
        try { delegate.close() } catch (_: IOException) { }
        try { conn.disconnect() } catch (_: Exception) { }
    }
}
