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

    /**
     * 解码 HTML 内联 JSON 里按正则取出的字符串字面量。
     *
     * 站点把中文写成 `\\u4e2d\\u56fd` 这样的转义序列（见用户页 cfg.authorBadges /
     * authorTags），正则取到的是带反斜杠的原文；server.py 用 json.JSONDecoder().raw_decode
     * 会自然解码成中文，原生侧若不解码就会把 `\\u7ad9\\u957f` 当字面文本下发给前端，
     * 作者页 tag / 认证名因此显示成乱码或看起来「没同步」。
     *
     * 借 JSONObject 的 JSON 解析器完成解码：把原文重新包成合法 JSON 字符串再取出，
     * 避免手写 unicode / 转义状态机。无转义时原样返回，解析失败也原样返回（不误伤数据）。
     */
    fun decodeJsonStringLiteral(raw: String): String {
        if (!raw.contains('\\')) return raw
        return try {
            JSONObject("{\"v\":\"$raw\"}").optString("v")
        } catch (_: Exception) {
            raw
        }
    }

    /**
     * 徽章归一化：站点 b2zy_badges 真源是对象（{personal:{name,display,...}}），
     * 旧代码只认数组 → "我的"页徽章永远为空。统一转成前端 normalizeProfile 认识的
     * 字符串数组，取 name → display → title；数组元素照原样兼容。
     */
    fun badgeNames(value: Any?): JSONArray {
        val out = JSONArray()
        when (value) {
            is JSONArray -> {
                for (i in 0 until value.length()) {
                    val v = value.opt(i)
                    val s = when (v) {
                        is JSONObject -> v.optString("name").ifEmpty { v.optString("display") }
                            .ifEmpty { v.optString("title") }
                        else -> v?.toString().orEmpty()
                    }.trim()
                    if (s.isNotEmpty()) out.put(s)
                }
            }
            is JSONObject -> {
                for (k in value.keys()) {
                    val v = value.optJSONObject(k) ?: continue
                    val s = v.optString("name").ifEmpty { v.optString("display") }
                        .ifEmpty { v.optString("title") }.trim()
                    if (s.isNotEmpty()) out.put(s)
                }
            }
        }
        return out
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
     * JSON 对象 → PHP 风格的 form 参数对（顺序稳定，与 Qs.stringify 语义一致）。
     *
     * 站点 b2/v1 写接口读的是 PHP `$_POST`，只认 application/x-www-form-urlencoded，
     * 发 JSON 会把参数整包丢掉（点赞/发帖/加圈因此「点了没反应」）。
     * 展开规则对齐 qs 的 PHP 数组语法：
     *   {"img":{"url":"a","id":1}} → img[url]=a&img[id]=1
     *   {"tags":["a","b"]}         → tags[]=a&tags[]=b
     *   {"ok":true}                → ok=true（保持前端 JSON 语义，不改成 1/0）
     *   {"x":null} / 空容器        → x=（保留键，避免站点报「缺少参数」时看不出差别）
     *
     * @param o 原始 JSON body
     * @returns List<Pair<键, 原始值>>（调用方负责 URL 编码）
     */
    fun toFormPairs(o: JSONObject?): List<Pair<String, String>> {
        val out = mutableListOf<Pair<String, String>>()
        if (o == null) return out

        fun walk(name: String, value: Any?, depth: Int) {
            // 递归深度保护：站点接口最多两层嵌套，超过按字符串处理，避免异常数据栈溢出
            if (depth > 6) {
                out.add(name to jsonValueToString(value))
                return
            }
            when (value) {
                null, JSONObject.NULL -> out.add(name to "")
                is JSONObject -> {
                    val keys = mutableListOf<String>()
                    val it = value.keys()
                    while (it.hasNext()) keys.add(it.next())
                    if (keys.isEmpty()) {
                        out.add(name to "")
                        return
                    }
                    for (k in keys) walk("$name[$k]", value.opt(k), depth + 1)
                }
                is JSONArray -> {
                    if (value.length() == 0) {
                        out.add(name to "")
                        return
                    }
                    for (i in 0 until value.length()) walk("$name[]", value.opt(i), depth + 1)
                }
                is Boolean -> out.add(name to if (value) "true" else "false")
                else -> out.add(name to jsonValueToString(value))
            }
        }

        val keys = mutableListOf<String>()
        val it = o.keys()
        while (it.hasNext()) keys.add(it.next())
        for (k in keys) walk(k, o.opt(k), 0)
        return out
    }

    /**
     * JSON 对象 → 可直接写进请求体的 form 字符串（键值都做 URL 编码）。
     * 空对象返回空串（仍以 POST 发出，不退回 GET）。
     */
    fun toFormBody(o: JSONObject?): String =
        toFormPairs(o).joinToString("&") { (k, v) ->
            urlEncodeComponent(k) + "=" + urlEncodeComponent(v)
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
