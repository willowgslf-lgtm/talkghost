package com.talkghost.reader.proxy

import android.app.ActivityManager
import android.content.Context
import android.content.res.AssetManager
import android.util.Log
import com.talkghost.reader.tts.CompositeTtsEngine
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.FileReader
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.Locale
import java.util.concurrent.Executors

/**
 * 进程内本地 HTTP 服务（等价 server.py 的 ThreadingHTTPServer）：
 * - 监听 127.0.0.1 随机端口（仅回环，外部不可达）；
 * - 静态资源取自 assets/public（Capacitor 把 webDir 拷贝到该目录）；
 * - /api/… 逻辑在 Router 中复刻 server.py；
 * - 每连接一个工作线程，支持 HTTP/1.1 keep-alive（Connection: close 时断开）。
 *
 * 安全：日志只记「方法 + 路径 + 状态码」，绝不记录请求体、Cookie、鉴权头 —— 密码不进日志。
 */
class ProxyServer(
    private val staticProvider: StaticProvider,
    private val remote: RemoteFetcher = HttpRemoteClient(),
    sessionPrefs: android.content.SharedPreferences? = null,
    private val context: Context? = null,
) {

    companion object {
        const val TAG = "TalkGhostProxy"
        private const val MAX_HEADER = 65536
        private const val MAX_BODY = 8 * 1024 * 1024
        /** 流式转发缓冲区大小（256KB），控制内存占用与转发吞吐（对齐用户确认的分段下载块大小 256KB–1MB）。 */
        private const val STREAM_BUFFER_SIZE = 256 * 1024
        /** 固定代理端口：保证 WebView origin（含端口）稳定，localStorage 才能跨启动持久化。 */
        private const val FIXED_PORT = 18099
        private val REASONS = mapOf(
            200 to "OK", 201 to "Created", 204 to "No Content",
            301 to "Moved Permanently", 302 to "Found", 304 to "Not Modified",
            400 to "Bad Request", 401 to "Unauthorized", 403 to "Forbidden",
            404 to "Not Found", 405 to "Method Not Allowed",
            500 to "Internal Server Error", 501 to "Not Implemented",
            502 to "Bad Gateway", 503 to "Service Unavailable", 504 to "Gateway Timeout",
        )
        private val HEADER_END = byteArrayOf(13, 10, 13, 10) // \r\n\r\n
    }

    private var serverSocket: ServerSocket? = null
    var port = -1
        private set

    private val exec = Executors.newCachedThreadPool { r ->
        Thread(r).apply { isDaemon = true; name = "tg-proxy-worker" }
    }

    /**
     * 语音引擎：3.0.5 三层保障编排器。
     *
     * 主进程只持有 Binder 代理与云端 HTTP 客户端，Sherpa-ONNX 63MB 模型只存在于
     * :tts 独立进程（MID/HIGH）或云端（LOW）。LOW 档根本不创建 :tts 进程。
     * 构造是廉价操作：App 冷启动 / 开屏探测期间不 bindService、不加载任何模型。
     */
    private val ttsEngine: TtsEngine? = context?.let { CompositeTtsEngine(it) }

    /** 已安装包版本（「检查更新」的兜底真源）。 */
    private val appVersion: Pair<String, Int> = context?.let { readAppVersion(it) } ?: ("" to 0)

    private val router by lazy {
        Router(
            remote,
            Sessions(prefs = sessionPrefs),
            staticProvider,
            ttsEngine = ttsEngine,
            appVersionName = appVersion.first,
            appVersionCode = appVersion.second,
            context = context,
        )
    }

    private fun readAppVersion(context: Context): Pair<String, Int> = try {
        val info = context.packageManager.getPackageInfo(context.packageName, 0)
        val code = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.P) {
            info.longVersionCode.toInt()
        } else {
            @Suppress("DEPRECATION")
            info.versionCode
        }
        (info.versionName ?: "") to code
    } catch (_: Exception) {
        "" to 0
    }

    /**
     * 绑定 127.0.0.1 端口并开始接收。
     *
     * 优先使用固定端口 [FIXED_PORT]：WebView 的 localStorage 按 origin（含端口）隔离，
     * 固定端口才能保证「我的」页的签到 / 积分 / 资料缓存跨启动持久化。
     * 固定端口被占用时回退到随机端口（此时 localStorage 会失效，但代理仍可用）。
     */
    fun start() {
        val ss = ServerSocket()
        var bound = false
        try {
            ss.bind(InetSocketAddress(InetAddress.getByName("127.0.0.1"), FIXED_PORT), 64)
            bound = true
        } catch (_: IOException) {
            // 固定端口被占用，回退随机端口
        }
        if (!bound) {
            ss.bind(InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0), 64)
        }
        port = ss.localPort
        serverSocket = ss
        Thread({ acceptLoop(ss) }, "tg-proxy-accept").apply { isDaemon = true }.start()
        Log.i(TAG, "内嵌代理已启动: http://127.0.0.1:$port")
    }

    fun stop() {
        try { serverSocket?.close() } catch (_: IOException) { }
    }

    private fun acceptLoop(ss: ServerSocket) {
        while (!ss.isClosed) {
            val sock = try { ss.accept() } catch (_: IOException) { break }
            exec.execute { handleConnection(sock) }
        }
    }

    private fun handleConnection(sock: Socket) {
        try {
            sock.tcpNoDelay = true
            sock.soTimeout = 30000
            val input = BufferedInputStream(sock.getInputStream(), 16384)
            val output = BufferedOutputStream(sock.getOutputStream(), 16384)
            while (true) {
                val req = readRequest(input) ?: break
                val resp = try {
                    router.handle(req)
                } catch (e: Exception) {
                    Log.e(TAG, "路由处理异常: ${req.method} ${req.path}", e)
                    Response.errorJson("local proxy error", 500)
                } catch (t: Throwable) {
                    // OutOfMemoryError 等 Error 不属于 Exception：旧实现只 catch Exception，
                    // 开屏同步链路在低配设备上触发 OOM 时未被捕获 → 工作线程未捕获异常 → 进程闪退。
                    // 兜底返回 500，前端降级跳过该同步任务，绝不崩溃整个 App。
                    Log.e(TAG, "路由处理严重错误(Error): ${req.method} ${req.path} ${t.javaClass.simpleName}")
                    Response.errorJson("local proxy error", 500)
                }
                // 只记录方法/路径/状态码，不记录任何请求体与头部
                Log.d(TAG, "${req.method} ${req.path} -> ${resp.status}")
                if (writeResponse(output, req, resp)) break
            }
        } catch (e: Exception) {
            // 连接中断 / 读超时：静默关闭
        } catch (t: Throwable) {
            // OutOfMemoryError 等 Error 兜底：绝不因未捕获的 Error 导致进程闪退
            Log.e(TAG, "连接处理严重错误(Error)", t)
        } finally {
            try { sock.close() } catch (_: IOException) { }
        }
    }

    private fun readRequest(input: InputStream): Request? {
        // 1) 读到 \r\n\r\n
        val head = ByteArrayOutputStream()
        var matched = 0
        while (head.size() < MAX_HEADER) {
            val b = input.read()
            if (b < 0) return null
            head.write(b)
            if (b == HEADER_END[matched].toInt()) {
                matched++
                if (matched == HEADER_END.size) break
            } else {
                matched = if (b == HEADER_END[0].toInt()) 1 else 0
            }
        }
        if (matched < HEADER_END.size) return null

        // 2) 解析请求行与头
        val headStr = String(head.toByteArray(), Charsets.UTF_8).removeSuffix("\r\n\r\n")
        val lines = headStr.split("\r\n")
        if (lines.isEmpty()) return null
        val rl = lines[0].split(" ")
        if (rl.size < 2) return null
        val method = rl[0].uppercase(Locale.US)
        val target = rl[1]
        val headers = HashMap<String, String>()
        for (i in 1 until lines.size) {
            val idx = lines[i].indexOf(':')
            if (idx > 0) {
                headers[lines[i].substring(0, idx).trim().lowercase(Locale.US)] =
                    lines[i].substring(idx + 1).trim()
            }
        }
        var path = target
        var query = ""
        val qi = target.indexOf('?')
        if (qi >= 0) {
            path = target.substring(0, qi)
            query = target.substring(qi + 1)
        }

        // 3) 读取请求体（Content-Length）
        val contentLength = (headers["content-length"]?.toIntOrNull() ?: 0).coerceIn(0, MAX_BODY)
        val body = if (contentLength > 0) {
            val buf = ByteArray(contentLength)
            var read = 0
            while (read < contentLength) {
                val n = input.read(buf, read, contentLength - read)
                if (n < 0) break
                read += n
            }
            buf.copyOf(read)
        } else {
            ByteArray(0)
        }
        return Request(method, path, query, headers, body)
    }

    /**
     * 写响应；返回 true 表示该响应结束后应关闭连接（客户端要求关闭，或流式下载被截断）。
     */
    private fun writeResponse(output: OutputStream, req: Request, resp: Response): Boolean {
        val stream = resp.bodyStream
        if (stream != null) {
            return writeStreamingResponse(output, req, resp, stream)
        }
        val sb = StringBuilder(256)
        sb.append("HTTP/1.1 ").append(resp.status).append(' ')
            .append(REASONS[resp.status] ?: "Status").append("\r\n")
        var hasLength = false
        for ((k, v) in resp.headers) {
            sb.append(k).append(": ").append(v).append("\r\n")
            if (k.equals("Content-Length", ignoreCase = true)) hasLength = true
        }
        if (!hasLength) sb.append("Content-Length: ").append(resp.body.size).append("\r\n")
        val clientClose = req.headers["connection"]?.lowercase()?.contains("close") == true
        sb.append("Connection: ").append(if (clientClose) "close" else "keep-alive").append("\r\n\r\n")
        output.write(sb.toString().toByteArray(Charsets.ISO_8859_1))
        output.write(resp.body)
        output.flush()
        return clientClose
    }

    /**
     * 流式转发：边读远端流边写客户端，内存占用恒定（一个缓冲区），避免大文件（APK）整块驻留内存。
     *
     * - 远端声明长度时带 Content-Length，保持 keep-alive；
     * - 长度未知时用 Transfer-Encoding: chunked，客户端据末尾 0 块判断结束；
     * - 远端提前截断（实际字节数 < 声明长度）时返回 true 关闭连接，避免客户端按长度挂死；
     * - chunked 传输中途异常（远端断流/客户端断开）时终止帧未写出，同样置 truncated=true
     *   关连接，与声明长度模式的截断行为对齐，避免客户端等终止帧挂死。
     */
    private fun writeStreamingResponse(output: OutputStream, req: Request, resp: Response, stream: InputStream): Boolean {
        val sb = StringBuilder(256)
        sb.append("HTTP/1.1 ").append(resp.status).append(' ')
            .append(REASONS[resp.status] ?: "Status").append("\r\n")
        for ((k, v) in resp.headers) {
            sb.append(k).append(": ").append(v).append("\r\n")
        }
        val declaredLength = resp.streamLength
        val chunked = declaredLength == null || declaredLength <= 0
        if (chunked) {
            sb.append("Transfer-Encoding: chunked\r\n")
        } else {
            sb.append("Content-Length: ").append(declaredLength).append("\r\n")
        }
        val clientClose = req.headers["connection"]?.lowercase()?.contains("close") == true
        sb.append("Connection: ").append(if (clientClose) "close" else "keep-alive").append("\r\n\r\n")
        output.write(sb.toString().toByteArray(Charsets.ISO_8859_1))

        val buf = ByteArray(STREAM_BUFFER_SIZE)
        var total = 0L
        var truncated = false
        try {
            stream.use { src ->
                while (true) {
                    val n = src.read(buf)
                    if (n < 0) break
                    if (chunked) {
                        output.write(("%x\r\n".format(n)).toByteArray(Charsets.ISO_8859_1))
                        output.write(buf, 0, n)
                        output.write("\r\n".toByteArray(Charsets.ISO_8859_1))
                    } else {
                        output.write(buf, 0, n)
                    }
                    total += n
                }
                if (chunked) {
                    output.write("0\r\n\r\n".toByteArray(Charsets.ISO_8859_1))
                }
            }
            output.flush()
        } catch (_: Exception) {
            // 下载中断（客户端断开 / 远端断流）：静默停止
            // chunked 模式下终止帧 0\r\n\r\n 未写出，客户端会按 chunked 协议等待终止帧挂死，
            // 必须置 truncated=true 关连接，与声明长度模式的截断行为对齐。
            if (chunked) truncated = true
        }
        if (declaredLength != null && declaredLength > 0 && total < declaredLength) {
            truncated = true
        }
        return clientClose || truncated
    }
}

/** 静态资源取自 APK assets/public（Capacitor webDir 拷贝目标），路径穿越防护等价 server.py。 */
class AssetStaticProvider(private val assets: AssetManager) : StaticProvider {

    override fun serve(path: String): StaticFile? {
        var rel = path.trimStart('/')
        if (rel.isEmpty()) rel = "index.html"
        if (rel.contains("..") || rel.contains('\u0000')) return null
        return try {
            val bytes = assets.open("public/$rel").use { it.readBytes() }
            StaticFile(mimeType(rel), bytes)
        } catch (_: IOException) {
            null
        }
    }

    private fun mimeType(rel: String): String {
        val ext = rel.substringAfterLast('.', "").lowercase(Locale.US)
        val base = when (ext) {
            "html", "htm" -> "text/html"
            "css" -> "text/css"
            "js", "mjs" -> "application/javascript"
            "json", "webmanifest" -> "application/json"
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "gif" -> "image/gif"
            "svg" -> "image/svg+xml"
            "ico" -> "image/x-icon"
            "webp" -> "image/webp"
            "avif" -> "image/avif"
            "woff" -> "font/woff"
            "woff2" -> "font/woff2"
            "ttf" -> "font/ttf"
            "otf" -> "font/otf"
            "txt" -> "text/plain"
            "xml" -> "application/xml"
            "pdf" -> "application/pdf"
            "mp3" -> "audio/mpeg"
            "mp4" -> "video/mp4"
            else -> "application/octet-stream"
        }
        return if (base.startsWith("text/") ||
            base == "application/javascript" || base == "application/json" || base == "application/xml"
        ) {
            "$base; charset=utf-8"
        } else {
            base
        }
    }
}

/**
 * 离线 TTS 兼容壳（3.0.9 起只剩空实现）。
 *
 * 产品决策改为纯云端音色：APK 不再打包 sherpa-onnx.aar 与 63MB 模型，
 * 因此本类不再引用任何 native 类，只保留 :tts 进程与 AIDL 的二进制契约。
 * 朗读统一由 CompositeTtsEngine → CloudTtsClient 完成；本壳永远报告不可用。
 */
class AndroidTtsEngine(context: Context) : TtsEngine {

    /** 固定失败状态，供 TtsService.statusCode() 回报（3 = STATUS_FAILED）。 */
    fun statusCode(): Int = 3

    override fun isReady(): Boolean = false

    override fun isModelLoaded(): Boolean = false

    override fun preload() = Unit

    override fun voices(): List<TtsVoice> = emptyList()

    override fun synthesize(text: String, voice: String, rate: Float): TtsOutcome =
        TtsOutcome.Failure(TtsFailKind.ENGINE)
}

/** 进程级单例：代理随 App 启动（Application.onCreate 拉起），提供实际端口给 WebView 加载。 */
object TalkGhostProxy {

    private var server: ProxyServer? = null

    @Volatile
    var port = -1
        private set

    fun ensureStarted(context: Context): Int {
        server?.let { return port }
        synchronized(this) {
            server?.let { return port }
            val ctx = context.applicationContext
            val s = ProxyServer(
                AssetStaticProvider(ctx.assets),
                HttpRemoteClient(),
                ctx.getSharedPreferences("tg_sessions", android.content.Context.MODE_PRIVATE),
                ctx,
            )
            s.start()
            port = s.port
            server = s
            return port
        }
    }
}
