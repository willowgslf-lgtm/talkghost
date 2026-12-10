package com.talkghost.reader.proxy

import org.json.JSONArray
import org.json.JSONObject

/** 站点常量（与 server.py 一致）。 */
object SiteConfig {
    const val SITE = "https://www.talkghost.com"
    const val REST = "$SITE/wp-json/"
    const val UA = "Mozilla/5.0 (compatible; TalkGhostLocalClient/1.0)"
}

/** JSON / 文本工具 —— 等价复刻 server.py 的 parse_json / strip_tags / find_avatar。 */
object JsonUtil {

    /** 头像字段候选（B2 主题 / WordPress 常见命名，按优先级，与 server.py 顺序一致）。 */
    val AVATAR_KEYS = arrayOf(
        "avatar", "avatar_url", "user_avatar", "userAvatar", "avator",
        "headimg", "head_img", "headimgurl", "face", "face_url", "photo",
        "user_img", "thumb", "profile_image", "custom_avatar", "b2_avatar",
        "avatar_small", "avatar_medium", "avatar_full",
    )

    private val WHITESPACE_RE = Regex("[\\s\\u00A0\\u2007\\u202F]+")
    private val TAG_RE = Regex("<[^>]+>")

    /** 对齐 Python `re.sub(r"\s+", " ", s).strip()`（Unicode 空白）。 */
    fun normalizeText(s: String): String = WHITESPACE_RE.replace(s, " ").trim()

    fun stripTags(s: Any?): String {
        val str = s?.toString() ?: ""
        return normalizeText(TAG_RE.replace(str, " "))
    }

    /** 解析远端响应；失败时回退 {"raw": <截断原文>}（对齐 server.py 的 parse_json）。 */
    fun parseJson(raw: String): Any {
        val t = raw.trim()
        if (t.isNotEmpty()) {
            try { return JSONObject(t) } catch (_: Exception) { }
            try { return JSONArray(t) } catch (_: Exception) { }
        }
        return JSONObject().put("raw", if (raw.length > 200000) raw.substring(0, 200000) else raw)
    }

    private fun looksLikeUrl(v: Any?): Boolean {
        if (v !is String) return false
        val s = v.trim()
        return s.startsWith("http://") || s.startsWith("https://") || s.startsWith("//") ||
            s.startsWith("/wp-content/") || s.startsWith("data:image/")
    }

    /** 在 getUserInfo 返回结构中递归探测头像 URL，找不到返回空串（对齐 server.py 的 find_avatar）。 */
    fun findAvatar(node: Any?, depth: Int = 0): String {
        if (depth > 4) return ""
        when (node) {
            is JSONObject -> {
                for (key in AVATAR_KEYS) {
                    if (!node.has(key)) continue
                    val v = node.opt(key)
                    if (looksLikeUrl(v)) return v.toString().trim()
                    // 值可能是嵌套对象 {"url": ...} / {"src": ...}
                    if (v is JSONObject) {
                        for (sub in arrayOf("url", "src", "srcset", "original", "full")) {
                            val sv = v.opt(sub)
                            if (looksLikeUrl(sv)) return sv.toString().trim()
                        }
                    }
                }
                // 再递归一层子结构
                val keys = mutableListOf<String>()
                val it = node.keys()
                while (it.hasNext()) keys.add(it.next())
                for (key in keys) {
                    val found = findAvatar(node.opt(key), depth + 1)
                    if (found.isNotEmpty()) return found
                }
            }
            is JSONArray -> {
                val cap = minOf(node.length(), 10)
                for (i in 0 until cap) {
                    val found = findAvatar(node.opt(i), depth + 1)
                    if (found.isNotEmpty()) return found
                }
            }
        }
        return ""
    }

    /** JSON 标量 → 字符串（用于转发 form 编码，对齐 urlencode(str(v))）。 */
    fun jsonValueToString(v: Any?): String = when (v) {
        null, JSONObject.NULL -> ""
        is String -> v
        is Boolean -> if (v) "true" else "false"
        is Int, is Long -> v.toString()
        is Double -> if (v == Math.floor(v) && !v.isInfinite() && !v.isNaN()) v.toLong().toString() else v.toString()
        else -> v.toString()
    }

    fun jsonObjectToMap(o: JSONObject): Map<String, String> {
        val out = LinkedHashMap<String, String>()
        val keys = mutableListOf<String>()
        val it = o.keys()
        while (it.hasNext()) keys.add(it.next())
        for (k in keys) out[k] = jsonValueToString(o.opt(k))
        return out
    }

    /**
     * URL-safe Base64（无填充），替代 Python secrets.token_urlsafe(24)：
     * 24 随机字节 → 32 字符。手写实现以兼容 minSdk 24（java.util.Base64 需 API 26）。
     */
    fun base64UrlEncode(bytes: ByteArray): String {
        val alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
        val sb = StringBuilder()
        var i = 0
        while (i + 2 < bytes.size) {
            val v = ((bytes[i].toInt() and 0xFF) shl 16) or ((bytes[i + 1].toInt() and 0xFF) shl 8) or
                (bytes[i + 2].toInt() and 0xFF)
            sb.append(alpha[(v shr 18) and 63]).append(alpha[(v shr 12) and 63])
                .append(alpha[(v shr 6) and 63]).append(alpha[v and 63])
            i += 3
        }
        val remaining = bytes.size - i
        if (remaining == 1) {
            val v = (bytes[i].toInt() and 0xFF) shl 16
            sb.append(alpha[(v shr 18) and 63]).append(alpha[(v shr 12) and 63])
        } else if (remaining == 2) {
            val v = ((bytes[i].toInt() and 0xFF) shl 16) or ((bytes[i + 1].toInt() and 0xFF) shl 8)
            sb.append(alpha[(v shr 18) and 63]).append(alpha[(v shr 12) and 63]).append(alpha[(v shr 6) and 63])
        }
        return sb.toString()
    }
}
