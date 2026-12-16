package com.talkghost.reader.proxy

import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale
import java.util.regex.Pattern

/**
 * 分块下载的 HTTP 层：只使用 java.net.HttpURLConnection（项目无 OkHttp，零新增依赖）。
 *
 * 与 RemoteFetcher.openBinaryStream 保持同一判断法：206 = 可分片，200 = 服务器忽略 Range。
 * 走本地代理时首行 "HTTP/1.1 200 Connection established" 是 CONNECT 响应，
 * HttpURLConnection.getResponseCode() 返回的是最终状态码，不会误判。
 */
class ChunkHttpFetcher {
    /** 探测结果：状态码、远端总长、实际读到的字节、耗时，以及零浪费的字节回调已写出。 */
    data class ProbeResult(
        val code: Int = 0,
        val total: Long = -1L,
        val bytes: Long = 0L,
        val elapsedMs: Long = 0L,
    )

    /**
     * 阶段 0 预检：Range: bytes=0-0，1 字节判定 206 / 200。
     * 依次尝试 source（Router 已稳定选好的镜像）→ mirrors 轮换 → GitHub 直连兜底。
     * 200 场景绝不读响应体（可能是 137MB），读完头就断开。
     */
    fun preflight(source: String, mirrors: List<String>): Pair<Int, Long> {
        for (url in candidates(source, mirrors)) {
            var conn: HttpURLConnection? = null
            try {
                conn = open(url, 0L, 0L, CONNECT_TIMEOUT_MS, PREFLIGHT_READ_TIMEOUT_MS)
                val code = conn.responseCode
                if (code !in 200..299) {
                    drainError(conn)
                    continue
                }
                val total = when (code) {
                    206 -> parseTotal(conn.getHeaderField("Content-Range")) ?: conn.contentLength.toLong()
                    200 -> conn.contentLength.toLong()
                    else -> conn.contentLength.toLong()
                }
                // 关键：只取 1 字节然后立刻断开，避免把 200 的全文件拉下来。
                try { conn.inputStream?.read() } catch (_: IOException) { }
                return code to total
            } catch (_: IOException) {
                // 网络抖动 / 超时：换下一镜像
                continue
            } finally {
                conn?.disconnect()
            }
        }
        return 502 to -1L
    }

    /**
     * 阶段 1 探测：读第 0 片前 [maxBytes] 字节，边读边回调写进 0.part（净额外流量 0）。
     * 上限双保险：读满 maxBytes 或达到 timeoutMs 即停。
     */
    fun probe(
        url: String,
        mirror: String,
        maxBytes: Int,
        timeoutMs: Int,
        onBytes: (ByteArray, Int) -> Unit,
    ): ProbeResult {
        val target = resolveUrl(url, mirror)
        var conn: HttpURLConnection? = null
        val started = System.nanoTime()
        var bytes = 0L
        var code = 0
        var total = -1L
        try {
            conn = open(target, 0L, (maxBytes - 1L).coerceAtLeast(0L), CONNECT_TIMEOUT_MS, timeoutMs)
            code = conn.responseCode
            if (code !in 200..299) {
                drainError(conn)
                return ProbeResult(code = code, elapsedMs = elapsed(System.nanoTime() - started))
            }
            total = if (code == 206) {
                parseTotal(conn.getHeaderField("Content-Range")) ?: conn.contentLength.toLong()
            } else {
                conn.contentLength.toLong()
            }
            val stream = conn.inputStream ?: return ProbeResult(
                code = code, total = total, elapsedMs = elapsed(System.nanoTime() - started),
            )
            val buf = ByteArray(BUFFER_SIZE)
            stream.use {
                while (bytes < maxBytes) {
                    val want = minOf(buf.size, (maxBytes - bytes).toInt())
                    val n = it.read(buf, 0, want)
                    if (n < 0) break
                    onBytes(buf, n)
                    bytes += n.toLong()
                }
            }
        } catch (_: IOException) {
            // 探测失败按「无结论」处理，Service 会保守退回并发 1。
        } finally {
            conn?.disconnect()
        }
        return ProbeResult(
            code = code, total = total, bytes = bytes,
            elapsedMs = elapsed(System.nanoTime() - started).coerceAtLeast(1L),
        )
    }

    /**
     * 打开一个分片 Range 流。返回 [RangeInputStream]，其 partial 字段告诉 Worker：
     * true=206 从 bytesDone 续写；false=200 服务器忽略 Range，需从头覆盖（Worker 自行跳过本片前缀）。
     */
    fun openRange(url: String, start: Long, end: Long, mirror: String): InputStream? {
        val target = resolveUrl(url, mirror)
        val conn = try {
            open(target, start, end, CONNECT_TIMEOUT_MS, READ_TIMEOUT_MS)
        } catch (_: IOException) {
            return null
        }
        val code = try {
            conn.responseCode
        } catch (_: IOException) {
            conn.disconnect()
            return null
        }
        if (code !in 200..299) {
            drainError(conn)
            conn.disconnect()
            return null
        }
        val stream = try {
            conn.inputStream
        } catch (_: IOException) {
            conn.disconnect()
            return null
        }
        return RangeInputStream(stream, conn, code == 206)
    }

    /** 带 partial 标记的流包装：close 时同时断开底层连接，避免连接/线程泄漏。 */
    class RangeInputStream(
        private val delegate: InputStream,
        private val conn: HttpURLConnection,
        val partial: Boolean,
    ) : InputStream() {
        override fun read(): Int = delegate.read()
        override fun read(b: ByteArray, off: Int, len: Int): Int = delegate.read(b, off, len)
        override fun available(): Int = delegate.available()
        override fun close() {
            try { delegate.close() } catch (_: IOException) { }
            try { conn.disconnect() } catch (_: Exception) { }
        }
    }

    private fun open(
        url: String,
        start: Long,
        end: Long,
        connectTimeoutMs: Int,
        readTimeoutMs: Int,
    ): HttpURLConnection {
        val conn = URL(url).openConnection() as HttpURLConnection
        conn.requestMethod = "GET"
        conn.connectTimeout = connectTimeoutMs
        conn.readTimeout = readTimeoutMs
        conn.setRequestProperty("User-Agent", SiteConfig.UA)
        conn.setRequestProperty("Accept", "*/*")
        conn.setRequestProperty("Accept-Encoding", "identity")
        // 总长未知的单块流式下载（end=Long.MAX_VALUE-1）不能发出天文数字的 Range：
        // 部分镜像会直接 416/500，退回无 Range 全流，由 Worker 读到 EOF 结束。
        if (start >= 0L && end >= start && end < Long.MAX_VALUE - 1L) {
            conn.setRequestProperty("Range", "bytes=$start-$end")
        }
        return conn
    }

    /** source → [source, 各镜像前缀重写, GitHub 直连]，去重且保持顺序。 */
    private fun candidates(source: String, mirrors: List<String>): List<String> {
        val original = originalUrl(source)
        val out = LinkedHashSet<String>()
        out.add(source)
        mirrors.filter { it.startsWith("http") }.forEach { out.add(DownloadMirror.rewrite(original, it)) }
        out.add(original)
        return out.toList()
    }

    /**
     * 从可能已被镜像前缀包裹的 source 中还原 GitHub 原始直链。
     * 例：https://gh-proxy.com/https://github.com/a/b/releases/... → https://github.com/a/b/releases/...
     */
    private fun originalUrl(source: String): String {
        val marker = source.indexOf("github.com/", ignoreCase = true)
        if (marker <= 0) return source
        val scheme = source.lastIndexOf("http", marker)
        return if (scheme >= 0) source.substring(scheme) else source
    }

    /** mirror 为空直接用 source；否则把 source 还原成原始直链再套新前缀。 */
    private fun resolveUrl(url: String, mirror: String): String {
        if (mirror.isBlank()) return url
        return DownloadMirror.rewrite(originalUrl(url), mirror)
    }

    private fun parseTotal(contentRange: String?): Long? {
        val header = contentRange ?: return null
        if (header.isBlank()) return null
        val m = CONTENT_RANGE.matcher(header.lowercase(Locale.ROOT))
        return if (m.find()) m.group(1).toLongOrNull() else null
    }

    private fun drainError(conn: HttpURLConnection) {
        try { conn.errorStream?.use { it.read() } } catch (_: IOException) { }
    }

    private fun elapsed(nanos: Long): Long = nanos / 1_000_000L

    companion object {
        const val CONNECT_TIMEOUT_MS: Int = 15_000
        const val READ_TIMEOUT_MS: Int = 25_000
        const val PREFLIGHT_READ_TIMEOUT_MS: Int = 8_000
        const val BUFFER_SIZE: Int = 8 * 1024
        private val CONTENT_RANGE = Pattern.compile("bytes\\s+\\d+-\\d+/(\\d+)")
    }
}
