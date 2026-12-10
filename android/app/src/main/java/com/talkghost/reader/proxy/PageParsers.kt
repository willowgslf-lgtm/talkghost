package com.talkghost.reader.proxy

import org.json.JSONArray
import org.json.JSONObject

/** 空白归一化：覆盖 Python `re.sub(r"\s+", " ", s)` 的 Unicode 行为（Java 的 \s 不含 \u00A0）。 */
internal fun normalizeText(s: String): String =
    Regex("[\\s\\u00A0\\u2007\\u202F]+").replace(s, " ").trim()

internal fun classesOf(attrs: Map<String, String>): Set<String> =
    (attrs["class"] ?: "").split(" ").filter { it.isNotEmpty() }.toSet()

/**
 * B2 主题列表页解析器 —— 等价复刻 server.py 的 `_ListPageParser`。
 * 输出条目字段与 Python 版一致：id/title/url/date/image/comments/excerpt/categories。
 */
class ListPageParser : HtmlListener {

    val items = mutableListOf<JSONObject>()

    private var cur: JSONObject? = null
    private var liDepth = 0
    private var target: String? = null
    private var regionDepth = 0
    private val buf = StringBuilder()
    private var skip = 0
    private var inH2 = false

    fun parse(html: String): List<JSONObject> {
        HtmlTokenizer(html, this).tokenize()
        return items
    }

    private fun newItem(): JSONObject = JSONObject().apply {
        put("id", ""); put("title", ""); put("url", ""); put("date", "")
        put("image", ""); put("comments", ""); put("excerpt", "")
        put("cats", JSONArray())
    }

    private fun appendCat(name: String) {
        val c = cur ?: return
        val arr = c.optJSONArray("cats") ?: JSONArray().also { c.put("cats", it) }
        arr.put(name)
    }

    private fun flush(field: String) {
        val text = normalizeText(buf.toString())
        buf.setLength(0)
        val c = cur
        target = null
        if (c == null) return
        when (field) {
            "title" -> c.put("title", text)
            "excerpt" -> c.put("excerpt", text)
            "comments" -> c.put("comments", text)
            "cat" -> if (text.isNotEmpty()) {
                val arr = c.optJSONArray("cats")
                if (arr == null || indexOf(arr, text) < 0) appendCat(text)
            }
        }
    }

    private fun indexOf(arr: JSONArray, value: String): Int {
        for (i in 0 until arr.length()) if (arr.optString(i) == value) return i
        return -1
    }

    override fun onStartTag(tag: String, attrs: Map<String, String>) {
        if (skip > 0) {
            if (tag == "script" || tag == "style") skip++
            return
        }
        if (target != null && tag !in VOID_TAGS) regionDepth++
        if (tag == "li" && "post-list-item" in classesOf(attrs)) {
            cur = newItem()
            liDepth = 1
            return
        }
        val c = cur ?: return
        if (tag == "li") { liDepth++; return }
        if (tag == "script" || tag == "style") { skip = 1; return }
        if (tag == "img") {
            // 保持原契约：data-srcset / data-src 原样返回（测试期望保留 // 协议相对）。
            var src = (attrs["data-srcset"] ?: "").ifEmpty { attrs["data-src"] ?: "" }
            if (src.isEmpty()) src = attrs["src"] ?: ""
            if (src.isNotEmpty() && c.optString("image").isEmpty()) {
                src = src.split(" ")[0]
                if (!src.contains("default-img") && !src.contains("default-avatar")) c.put("image", src)
            }
            return
        }
        val dt = attrs["datetime"]
        if (tag == "time" && !dt.isNullOrEmpty()) {
            if (c.optString("date").isEmpty()) c.put("date", dt)
            return
        }
        if (tag == "h2") { inH2 = true; return }
        if (tag == "a") {
            val href = attrs["href"] ?: ""
            if (inH2 && href.isNotEmpty() && HREF_ARTICLE_RE.containsMatchIn(href)) {
                c.put("url", href)
                val m = HREF_ID_RE.find(href)
                if (m != null) c.put("id", m.groupValues[1])
                target = "title"; regionDepth = 1; buf.setLength(0)
                return
            }
            if ("post-list-cat-item" in classesOf(attrs)) {
                target = "cat"; regionDepth = 1; buf.setLength(0)
            }
            return
        }
        if ("post-excerpt" in classesOf(attrs)) {
            target = "excerpt"; regionDepth = 1; buf.setLength(0)
            return
        }
        if ("post-list-meta-comment" in classesOf(attrs)) {
            target = "comments"; regionDepth = 1; buf.setLength(0)
        }
    }

    override fun onEndTag(tag: String) {
        if (skip > 0) {
            if (tag == "script" || tag == "style") skip--
            return
        }
        if (target != null) {
            if (tag !in VOID_TAGS) regionDepth--
            if (regionDepth <= 0) flush(target!!)
        }
        if (tag == "li" && cur != null) {
            liDepth--
            if (liDepth <= 0) {
                val c = cur!!
                c.put("categories", c.optJSONArray("cats") ?: JSONArray())
                c.remove("cats")
                if (c.optString("id").isNotEmpty()) items.add(c)
                cur = null
            }
        }
        if (tag == "h2") inH2 = false
    }

    override fun onData(text: String) {
        if (skip > 0) return
        if (target != null) buf.append(text)
    }

    companion object {
        private val VOID_TAGS = setOf("img", "br", "input", "meta", "hr", "source", "link", "wbr")
        private val HREF_ARTICLE_RE = Regex("/\\d+\\.html$")
        private val HREF_ID_RE = Regex("/(\\d+)\\.html")
    }
}

/**
 * 文章详情页解析器 —— 等价复刻 server.py 的 `_ArticleParser`（当前版本）。
 * 提取 h1 标题 / time 日期 / .entry-content 正文段落与配图 / 作者区域。
 * 作者区域：B2 Pro（.post-user-info / .post-meta-left，作者名在 <b> 内、
 * 链接形如 /users/<key>）与旧主题（.post-author / .b2-author-box / .author-box）都支持，
 * 行为与 server.py 保持一致。
 */
class ArticleParser : HtmlListener {

    var title = ""
    var date = ""
    val paragraphs = mutableListOf<String>()
    val images = mutableListOf<String>()
    val author: JSONObject = JSONObject().apply {
        for (k in AUTHOR_FIELDS) put(k, "")
    }

    private var target: String? = null
    private val buf = StringBuilder()
    private var skip = 0
    private var inEntry = false
    private var entryDepth = 0
    private var inAuthor = false
    private var authorDepth = 0

    fun parse(html: String) {
        HtmlTokenizer(html, this).tokenize()
    }

    override fun onStartTag(tag: String, attrs: Map<String, String>) {
        val cls = classesOf(attrs)
        if (skip > 0) {
            if (tag in SKIP_TAGS) skip++
            return
        }
        if (tag in SKIP_TAGS) { skip = 1; return }
        // 作者区域（B2 Pro 容器 + 旧主题容器；对齐 server.py 的类名交集判断）
        if (tag == "div" && (cls.contains("post-user-info") || cls.contains("post-meta-left") ||
            cls.contains("post-author") || cls.contains("b2-author-box") || cls.contains("author-box"))
        ) {
            inAuthor = true
            authorDepth = 1
            return
        }
        if (inAuthor) {
            if (tag == "div") { authorDepth++; return }
            if (tag == "img") {
                // B2 头像可能把真实地址放在 data-src，src 是 default-img；
                // 取第一个「看起来是真实图片」的地址，避免只取 src 得到占位图。
                val candidates = listOf(attrs["data-src"] ?: "", attrs["src"] ?: "")
                for (raw in candidates) {
                    var src = raw.trim()
                    if (src.isEmpty() || src.startsWith(":")) continue
                    if (src.startsWith("//")) src = "https:" + src
                    if (!src.startsWith("http")) continue
                    if (src.contains("default-img") || src.contains("default-avatar")) continue
                    if (author.optString("author_avatar").isEmpty()) author.put("author_avatar", src)
                    break
                }
                return
            }
            if (tag == "a") {
                val href = attrs["href"] ?: ""
                if (href.isNotEmpty()) {
                    author.put("author_url", href)
                    val m = AUTHOR_LINK_RE.find(href)
                    if (m != null) author.put("author_id", m.groupValues[1])
                }
                if (author.optString("author").isEmpty()) {
                    target = "author_name"
                    buf.setLength(0)
                }
                return
            }
            if (tag == "b" && author.optString("author").isEmpty()) {
                // B2 Pro：作者名在 .post-user-name 内的 <b>
                target = "author_name"
                buf.setLength(0)
                return
            }
            if (tag == "div" && (cls.contains("b2-author-desc") || cls.contains("author-bio") || cls.contains("author-desc"))) {
                target = "author_bio"
                buf.setLength(0)
                return
            }
        }
        if (tag == "h1" && !inEntry) {
            target = "title"
            buf.setLength(0)
            return
        }
        val dt = attrs["datetime"]
        if (tag == "time" && !dt.isNullOrEmpty() && date.isEmpty()) {
            date = dt
            return
        }
        if (tag == "div" && cls.contains("entry-content")) {
            inEntry = true
            entryDepth = 1
            return
        }
        if (inEntry) {
            if (tag == "div") { entryDepth++; return }
            if (tag == "img") {
                val src = (attrs["data-src"] ?: "").ifEmpty { attrs["src"] ?: "" }
                if (src.isNotEmpty() && !src.contains("default-img") && src.startsWith("http") && !images.contains(src)) {
                    images.add(src)
                }
                return
            }
            if (tag == "p" || tag == "h2" || tag == "h3" || tag == "li" || tag == "blockquote") {
                target = tag
                buf.setLength(0)
                return
            }
        }
    }

    override fun onEndTag(tag: String) {
        if (skip > 0) {
            if (tag in SKIP_TAGS) skip--
            return
        }
        if (target != null) {
            val text = normalizeText(buf.toString())
            buf.setLength(0)
            when (target) {
                "author_name" -> if (text.isNotEmpty() && author.optString("author").isEmpty()) author.put("author", text)
                "author_bio" -> if (text.isNotEmpty()) author.put("author_bio", text)
                "title" -> if (text.isNotEmpty()) title = text
                else -> if (text.isNotEmpty()) paragraphs.add(text)
            }
            target = null
        }
        if (tag == "div" && inEntry) {
            entryDepth--
            if (entryDepth <= 0) inEntry = false
        }
        if (tag == "div" && inAuthor) {
            authorDepth--
            if (authorDepth <= 0) inAuthor = false
        }
    }

    override fun onData(text: String) {
        if (skip > 0) return
        if (target != null) buf.append(text)
    }

    companion object {
        val AUTHOR_FIELDS = arrayOf("author", "author_id", "author_avatar", "author_url", "author_bio")
        private val SKIP_TAGS = setOf("script", "style", "audio", "video", "iframe", "noscript")
        private val AUTHOR_LINK_RE = Regex("/(?:users|author)/([^/?#]+)")
    }
}
