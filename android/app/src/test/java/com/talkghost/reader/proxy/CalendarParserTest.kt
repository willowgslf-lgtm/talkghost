package com.talkghost.reader.proxy

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * 日历签到解析器 / 铸造器 JVM 单测。
 *
 * 这两类断言是 QA 第 1 轮 P0 的直接回归网：
 * - 用真实 fixture 驱动 CalendarParser，防止「正则组号错 / 卡片截断」再次让全部格子丢失；
 * - 用 fake RemoteFetcher 模拟 wp-login.php 302 + Set-Cookie，防止铸造链路再次吞掉 WP cookie。
 */
class CalendarParserTest {

    /** 从模块目录向上找仓库根的 fixture（Gradle 与独立 kotlinc 两种 cwd 都兼容）。 */
    private fun fixtureText(): String {
        var dir = File(System.getProperty("user.dir") ?: ".")
        repeat(6) {
            val candidate = File(dir, "tests/fixtures/mysign-card-2026-12.html")
            if (candidate.exists()) return candidate.readText(Charsets.UTF_8)
            dir = dir.parentFile ?: return error("fixture not found: tests/fixtures/mysign-card-2026-12.html")
        }
        error("fixture not found: tests/fixtures/mysign-card-2026-12.html")
    }

    @Test
    fun parseCard_realFixture_producesContractVM() {
        val data = CalendarParser.parseCard(fixtureText())
        assertNotNull("parseCard 不应返回 null（真实格子必须被解析出来）", data)
        data!!

        assertEquals("2026-12", data.sm)
        assertEquals("总格子数（月初 2 空占位 + 31 天）", 33, data.days.size)
        assertEquals("已签", 8, data.days.count { it.status == "sign" })
        assertEquals("漏签可补", 6, data.days.count { it.status == "miss" })
        assertEquals("未来", 17, data.days.count { it.status == "future" })
        assertEquals("空占位", 2, data.days.count { it.status == "empty" })
        assertEquals(1, data.cards)
        assertEquals(8, data.streak)
        assertEquals("d904bab445", data.nonce)
        assertEquals("https://www.talkghost.com/wp-admin/admin-ajax.php", data.ajax)
        assertTrue(data.hasRealCells)

        assertEquals(listOf("2026-12-14"), data.days.filter { it.today }.map { it.date })
        assertEquals(
            (1..6).map { "2026-12-${it.toString().padStart(2, '0')}" },
            data.days.filter { it.cardable }.map { it.date },
        )
    }

    @Test
    fun parseCard_noRealCells_returnsNull() {
        val blank = CalendarParser.parseCard(
            """<div id="b2-mysign-card" data-sm="2026-12"><div class="b2mys-cell is-empty"></div></div>""")
        assertNull("没有真实格子必须返回 null（前端走 L3，绝不伪造）", blank)
    }

    private class Wp302Remote(
        private val withLoggedCookie: Boolean,
    ) : RemoteFetcher {
        var lastPostFields: Map<String, String> = emptyMap()
        var lastCookie: String? = null

        override fun requestRemote(path: String, data: Map<String, String>?, token: String?): Pair<Int, Any> =
            500 to "unused"

        override fun httpGet(url: String): Pair<Int, String> = 200 to "<form>"

        override fun requestBinary(path: String, data: Map<String, String>?, token: String?): Pair<Int, ByteArray> =
            404 to ByteArray(0)

        override fun openBinaryStream(
            path: String,
            data: Map<String, String>?,
            token: String?,
        ): Pair<Int, RemoteBinaryStream> = 404 to RemoteBinaryStream(null, null)

        override fun fetchPage(url: String, cookie: String?): RemotePage = RemotePage(
            200,
            "<form>",
            listOf("wordpress_test_cookie=WP Cookie check; path=/"),
        )

        override fun postFormPage(url: String, fields: Map<String, String>, cookie: String?): RemotePage {
            lastPostFields = fields
            lastCookie = cookie
            val cookies = mutableListOf("wordpress_test_cookie=WP Cookie check; path=/")
            if (withLoggedCookie) {
                cookies.add("wordpress_logged_in_abc=xyz123; path=/; HttpOnly")
                cookies.add("wordpress_abc=hash123; path=/; HttpOnly")
            }
            // 模拟 wp-login.php 成功：302 + Set-Cookie（不再是 200 页）。
            return RemotePage(302, "", cookies)
        }
    }

    @Test
    fun mintWpCookies_302WithLoggedCookie_capturesAndFilters() {
        val fake = Wp302Remote(withLoggedCookie = true)
        val result = SiteAuth.mintWpCookies("probe-user", "probe-pass", fake)

        assertTrue("必须拿到 wordpress_logged_in_*", result.contains("wordpress_logged_in_abc=xyz123"))
        assertTrue("必须拿到 wordpress_* 哈希 cookie", result.contains("wordpress_abc=hash123"))
        assertFalse("test cookie 不能带进会话", result.contains("wordpress_test_cookie"))
        assertEquals(setOf("log", "pwd", "wp-submit", "redirect_to", "testcookie"), fake.lastPostFields.keys)
        assertEquals("probe-user", fake.lastPostFields["log"])
        assertEquals("probe-pass", fake.lastPostFields["pwd"])
        assertEquals("第一步的 test cookie 必须作为 jar 带上",
            "wordpress_test_cookie=WP Cookie check", fake.lastCookie)
    }

    @Test
    fun mintWpCookies_withoutLoggedCookie_returnsEmpty() {
        val fake = Wp302Remote(withLoggedCookie = false)
        assertEquals("", SiteAuth.mintWpCookies("probe-user", "wrong-pass", fake))
    }
}
