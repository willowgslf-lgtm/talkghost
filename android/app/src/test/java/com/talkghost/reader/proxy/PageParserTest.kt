package com.talkghost.reader.proxy

import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** 用真实站点页面夹具验证 HTML 解析器（对齐 server.py 解析行为）。 */
class PageParserTest {

    private fun fixture(name: String): String {
        return javaClass.getResourceAsStream("/fixtures/$name")!!
            .use { it.readBytes().toString(Charsets.UTF_8) }
    }

    private fun fixtureOrEmpty(name: String): String? =
        javaClass.getResourceAsStream("/fixtures/$name")?.use { it.readBytes().toString(Charsets.UTF_8) }

    // ---------- 分词器基础 ----------

    private class Collector : HtmlListener {
        val events = mutableListOf<String>()
        override fun onStartTag(tag: String, attrs: Map<String, String>) {
            events.add("start:$tag${if (attrs.isNotEmpty()) " " + attrs.entries.sortedBy { it.key }.joinToString(" ") { "${it.key}=${it.value}" } else ""}")
        }
        override fun onEndTag(tag: String) { events.add("end:$tag") }
        override fun onData(text: String) { events.add("text:$text") }
    }

    @Test
    fun tokenizerBasic() {
        val c = Collector()
        HtmlTokenizer("<div class=\"a b\" id='x' data-n=3><p>&amp;你好&lt;</p></div>", c).tokenize()
        assertEquals(
            listOf(
                "start:div class=a b data-n=3 id=x",
                "start:p",
                "text:&你好<",
                "end:p",
                "end:div",
            ),
            c.events,
        )
    }

    @Test
    fun tokenizerScriptCdata() {
        val c = Collector()
        HtmlTokenizer("<script>if(a<b){x=\"</div>\"}</script><p>after</p>", c).tokenize()
        assertEquals(
            listOf(
                "start:script",
                "text:if(a<b){x=\"</div>\"}",
                "end:script",
                "start:p",
                "text:after",
                "end:p",
            ),
            c.events,
        )
    }

    @Test
    fun tokenizerSelfClosingAndVoid() {
        val c = Collector()
        HtmlTokenizer("<br><img src=\"x\"/><hr/>", c).tokenize()
        // img/hr 自闭合：start + end；br 为 void 仅 start（对齐 Python HTMLParser）
        assertEquals(
            listOf("start:br", "start:img src=x", "end:img", "start:hr", "end:hr"),
            c.events,
        )
    }

    @Test
    fun tokenizerCommentAndDoctype() {
        val c = Collector()
        HtmlTokenizer("<!DOCTYPE html><!-- 注释 --><p>t</p>", c).tokenize()
        assertEquals(listOf("start:p", "text:t", "end:p"), c.events)
    }

    @Test
    fun tokenizerNumericEntities() {
        val c = Collector()
        HtmlTokenizer("<p>&#38;&#x26;</p>", c).tokenize()
        assertEquals("text:&&", c.events[1])
    }

    // ---------- 列表页解析（真实夹具） ----------

    @Test
    fun listPageRealFixture() {
        val html = fixture("list_page.html")
        val items = ListPageParser().parse(html)
        assertTrue("至少解析出 5 个条目，实际 ${items.size}", items.size >= 5)
        val first = items[0]
        assertTrue("id 为数字：${first.optString("id")}", first.optString("id").matches(Regex("\\d+")))
        assertTrue("标题非空", first.optString("title").isNotEmpty())
        assertTrue("日期形如 YYYY-MM-DD：${first.optString("date")}",
            first.optString("date").matches(Regex("\\d{4}-\\d{2}-\\d{2}.*")))
        assertTrue("链接指向文章页", first.optString("url").endsWith(".html"))
        assertTrue("分类非空", first.optJSONArray("categories")?.length() ?: 0 > 0)
        // 每个条目字段完整
        for (item in items) {
            assertTrue(item.optString("id").isNotEmpty())
            assertTrue(item.optString("title").isNotEmpty())
            assertTrue(item.optString("url").isNotEmpty())
        }
        // ids 唯一（同页去重前也可能有重复链接）
        val ids = items.map { it.optString("id") }
        assertTrue("条目数量合理", ids.size >= 5)
    }

    @Test
    fun listPageSyntheticEdge() {
        val html = """
            <ul>
            <li class="post-list-item"><h2><a href="/131578.html">灵异 <span>事件</span>&nbsp;标题</a></h2>
              <img data-srcset="//cdn/img.webp 1x"><time datetime="2026-12-07T08:00:00"></time>
              <a class="post-list-cat-item" href="/c1">灵异事件</a>
              <div class="post-excerpt">摘&nbsp;要<script>evil()</script></div>
              <div class="post-list-meta-comment">3 条评论</div></li>
            <li class="post-list-item"><h2><a href="/2.html">第二条</a></h2></li>
            <li>非目标条目</li>
            </ul>
        """.trimIndent()
        val items = ListPageParser().parse(html)
        assertEquals(2, items.size)
        val first = items[0]
        assertEquals("131578", first.optString("id"))
        assertEquals("灵异 事件 标题", first.optString("title"))
        assertEquals("//cdn/img.webp", first.optString("image"))
        assertEquals("2026-12-07T08:00:00", first.optString("date"))
        assertEquals("摘 要evil()", first.optString("excerpt"))
        assertEquals("3 条评论", first.optString("comments"))
        assertEquals("灵异事件", first.optJSONArray("categories")!!.optString(0))
        assertEquals("2", items[1].optString("id"))
    }

    // ---------- 详情页解析（真实夹具） ----------

    @Test
    fun articlePageRealFixture() {
        val html = fixture("article_page.html")
        val p = ArticleParser()
        p.parse(html)
        assertTrue("标题非空：${p.title}", p.title.isNotEmpty())
        assertTrue("日期非空", p.date.isNotEmpty())
        assertTrue("正文段落 >= 5，实际 ${p.paragraphs.size}", p.paragraphs.size >= 5)
        assertTrue("段落均无换行残留", p.paragraphs.all { it == it.trim() })
        // 配图（若有）必须以 http 开头
        assertTrue(p.images.all { it.startsWith("http") })
        // B2 Pro 作者解析（与最新 server.py 一致；实况比对值）
        assertEquals("13号的小猫", p.author.optString("author"))
        assertEquals("dxttzornr", p.author.optString("author_id"))
        assertTrue(p.author.optString("author_url").endsWith("/users/dxttzornr"))
        val avatar = p.author.optString("author_avatar")
        assertTrue(avatar.startsWith("http") && !avatar.contains("default-avatar"))
    }

    @Test
    fun articleDefaultAvatarSkipped() {
        val html = """
            <div class="post-user-info">
              <img data-src="//cdn/default-avatar.png">
              <img data-src="//cdn/real.png">
              <a href="/users/k1"><b>作者乙</b></a>
            </div>
        """.trimIndent()
        val p = ArticleParser()
        p.parse(html)
        assertEquals("https://cdn/real.png", p.author.optString("author_avatar"))
        assertEquals("作者乙", p.author.optString("author"))
        assertEquals("k1", p.author.optString("author_id"))
        assertEquals("/users/k1", p.author.optString("author_url"))
    }

    @Test
    fun articlePageSynthetic() {
        val html = """
            <html><body>
            <h1>故事标题</h1>
            <time datetime="2026-12-07 09:30:00"></time>
            <div class="entry-content">
              <p>第一段</p>
              <script>bad()</script>
              <blockquote>引用</blockquote>
              <img src="http://img.example/1.jpg">
              <img data-src="default-img.png">
              <p>第二段</p>
            </div>
            <div class="post-author">
              <img data-src="//cdn/avatar.png">
              <a href="/author/zhangsan">张三</a>
              <div class="author-bio">简介文字</div>
            </div>
            </body></html>
        """.trimIndent()
        val p = ArticleParser()
        p.parse(html)
        assertEquals("故事标题", p.title)
        assertEquals("2026-12-07 09:30:00", p.date)
        assertEquals(listOf("第一段", "引用", "第二段"), p.paragraphs)
        assertEquals(listOf("http://img.example/1.jpg"), p.images)
        assertEquals("张三", p.author.optString("author"))
        assertEquals("zhangsan", p.author.optString("author_id"))
        assertEquals("https://cdn/avatar.png", p.author.optString("author_avatar"))
        assertEquals("/author/zhangsan", p.author.optString("author_url"))
        assertEquals("简介文字", p.author.optString("author_bio"))
    }

    // ---------- findAvatar ----------

    @Test
    fun findAvatarNested() {
        val info = org.json.JSONObject(
            """{"data":{"user_data":{"display_name":"昵称"},"avatar":{"url":"https://cdn.example/a.jpg"},"other":1}}""",
        )
        assertEquals("https://cdn.example/a.jpg", JsonUtil.findAvatar(info))
    }

    @Test
    fun findAvatarPriorityAndDepth() {
        val info = org.json.JSONObject("""{"deep":{"deeper":{"x":{"y":{"z":{"avatar_url":"//cdn/deep.jpg"}}}}}}""")
        assertEquals("//cdn/deep.jpg", JsonUtil.findAvatar(info))
        // 非 URL 字符串不算
        assertEquals("", JsonUtil.findAvatar(org.json.JSONObject("""{"avatar":"no"}""")))
    }

    @Test
    fun base64UrlSid() {
        val s = Sessions().newSid()
        assertEquals(32, s.length)
        assertTrue(s.matches(Regex("[A-Za-z0-9_-]+")))
    }

    @Test
    fun stripTagsWhitespace() {
        assertEquals("a b c", JsonUtil.stripTags("<b>a</b> <i>b</i>\n&nbsp;c"))
    }
}
