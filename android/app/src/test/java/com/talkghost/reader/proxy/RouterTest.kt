package com.talkghost.reader.proxy

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.net.URLDecoder

/**
 * 路由全流程测试：用 FakeRemote 模拟 talkghost.com 响应，逐条验证
 * 与 server.py 的 /api 路由行为等价（登录/会话/call 校验/同步降级/错误码）。
 */
class RouterTest {

    private class FakeRemote : RemoteFetcher {
        data class PostCall(val path: String, val data: Map<String, String>?, val token: String?)
        data class GetCall(val url: String)

        val postCalls = mutableListOf<PostCall>()
        val getCalls = mutableListOf<GetCall>()

        var postHandler: (String, Map<String, String>?, String?) -> Pair<Int, Any> = { _, _, _ ->
            500 to JSONObject().put("message", "not configured")
        }
        var getHandler: (String) -> Pair<Int, String> = { _ -> 500 to "" }
        var binaryHandler: (String, Map<String, String>?, String?) -> Pair<Int, RemoteBinaryStream> = { _, _, _ ->
            404 to RemoteBinaryStream(null, null)
        }

        override fun requestRemote(path: String, data: Map<String, String>?, token: String?): Pair<Int, Any> {
            postCalls.add(PostCall(path, data, token))
            return postHandler(path, data, token)
        }

        override fun httpGet(url: String): Pair<Int, String> {
            getCalls.add(GetCall(url))
            return getHandler(url)
        }

        override fun requestBinary(path: String, data: Map<String, String>?, token: String?): Pair<Int, ByteArray> {
            return 404 to ByteArray(0)
        }

        override fun openBinaryStream(path: String, data: Map<String, String>?, token: String?): Pair<Int, RemoteBinaryStream> {
            return binaryHandler(path, data, token)
        }
    }

    private class MapStatic(private val map: Map<String, Pair<String, String>>) : StaticProvider {
        override fun serve(path: String): StaticFile? {
            val hit = map[path.trimStart('/').ifEmpty { "index.html" }] ?: return null
            return StaticFile(hit.first, hit.second.toByteArray(Charsets.UTF_8))
        }
    }

    private fun req(
        method: String,
        path: String,
        query: String = "",
        body: String = "",
        cookie: String? = null,
        json: Boolean = true,
    ): Request {
        val headers = HashMap<String, String>()
        if (body.isNotEmpty()) headers["content-type"] = if (json) "application/json" else "application/x-www-form-urlencoded"
        if (cookie != null) headers["cookie"] = cookie
        return Request(method, path, query, headers, body.toByteArray(Charsets.UTF_8))
    }

    private fun router(remote: FakeRemote): Router =
        Router(remote, Sessions(), MapStatic(mapOf("index.html" to ("text/html" to "<html>ok</html>"))))

    // ---------- 登录态 ----------

    @Test
    fun statusAnonymous() {
        val r = router(FakeRemote())
        val res = r.handle(req("GET", "/api/status"))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertFalse(out.getBoolean("ok"))
        assertTrue(out.isNull("user"))
    }

    @Test
    fun loginSuccessFullFlow() {
        val remote = FakeRemote()
        remote.postHandler = { path, data, token ->
            when {
                path.startsWith("jwt-auth/v1/token") -> {
                    assertNotNull(data)
                    assertEquals("user1", data!!["username"])
                    assertEquals("pw1", data["password"])
                    200 to JSONObject()
                        .put("token", "JWT1")
                        .put("user_id", "7")
                        .put("user_display_name", "显示名")
                        .put("user_email", "a@b.c")
                }
                path.startsWith("b2/v1/getUserInfo") -> {
                    assertEquals("JWT1", token)
                    200 to JSONObject(
                        """{"data":{"user_data":{"display_name":"昵称X","user_email":"x@y.z"},"avatar":{"url":"https://cdn.example/av.png"}}}""",
                    )
                }
                else -> 404 to JSONObject()
            }
        }
        val r = router(remote)
        val res = r.handle(req("POST", "/api/login", body = """{"username":"user1","password":"pw1"}"""))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertTrue(out.getBoolean("ok"))
        val user = out.getJSONObject("user")
        assertEquals("7", user.optString("id"))
        // user_data.display_name 优先于 user_display_name
        assertEquals("昵称X", user.optString("name"))
        assertEquals("x@y.z", user.optString("email"))
        assertEquals("https://cdn.example/av.png", user.optString("avatar"))
        // HttpOnly 会话 Cookie
        val cookie = res.headers.first { it.first == "Set-Cookie" }.second
        assertTrue(cookie.startsWith("tg_session="))
        assertTrue(cookie.contains("HttpOnly"))
        val sid = cookie.removePrefix("tg_session=").substringBefore(';')

        // 带 Cookie 查询登录态
        val status = r.handle(req("GET", "/api/status", cookie = "tg_session=$sid"))
        val so = JSONObject(String(status.body, Charsets.UTF_8))
        assertTrue(so.getBoolean("ok"))
        assertEquals("昵称X", so.getJSONObject("user").optString("name"))

        // JWT 只进内存，getUserInfo 携带 Bearer
        assertTrue(remote.postCalls.any { it.path.startsWith("b2/v1/getUserInfo") && it.token == "JWT1" })
    }

    @Test
    fun loginEmptyFields() {
        val r = router(FakeRemote())
        val res = r.handle(req("POST", "/api/login", body = """{"username":"u","password":""}"""))
        assertEquals(400, res.status)
        assertTrue(String(res.body, Charsets.UTF_8).contains("请输入账号和密码"))
    }

    @Test
    fun loginErrorStatusPassthrough() {
        val remote = FakeRemote()
        remote.postHandler = { _, _, _ -> 403 to JSONObject().put("message", "密码错误") }
        val r = router(remote)
        val res = r.handle(req("POST", "/api/login", body = """{"username":"u","password":"p"}"""))
        assertEquals(403, res.status)
        assertTrue(String(res.body, Charsets.UTF_8).contains("密码错误"))
    }

    @Test
    fun loginServerErrorMapsTo401() {
        val remote = FakeRemote()
        remote.postHandler = { _, _, _ -> 500 to JSONObject().put("message", "boom") }
        val r = router(remote)
        val res = r.handle(req("POST", "/api/login", body = """{"username":"u","password":"p"}"""))
        assertEquals(401, res.status)
    }

    @Test
    fun loginFormEncodedBody() {
        val remote = FakeRemote()
        remote.postHandler = { _, _, _ -> 200 to JSONObject().put("token", "T").put("user_id", "1") }
        val r = router(remote)
        val res = r.handle(req("POST", "/api/login", body = "username=u&password=p", json = false))
        assertEquals(200, res.status)
        assertTrue(JSONObject(String(res.body, Charsets.UTF_8)).getBoolean("ok"))
    }

    // ---------- logout / avatar ----------

    private fun loginFor(router: Router, remote: FakeRemote): String {
        remote.postHandler = { path, _, _ ->
            when {
                path.startsWith("jwt-auth/v1/token") -> 200 to JSONObject().put("token", "JWT9").put("user_id", "3")
                else -> 200 to JSONObject("""{"data":{"user_data":{},"avatar_url":"https://cdn/x.png"}}""")
            }
        }
        val res = router.handle(req("POST", "/api/login", body = """{"username":"u","password":"p"}"""))
        return res.headers.first { it.first == "Set-Cookie" }.second
            .removePrefix("tg_session=").substringBefore(';')
    }

    @Test
    fun logoutClearsSession() {
        val remote = FakeRemote()
        val r = router(remote)
        val sid = loginFor(r, remote)
        val res = r.handle(req("POST", "/api/logout", cookie = "tg_session=$sid"))
        assertEquals(200, res.status)
        val clearCookie = res.headers.first { it.first == "Set-Cookie" }.second
        assertTrue(clearCookie.contains("Max-Age=0"))
        val status = r.handle(req("GET", "/api/status", cookie = "tg_session=$sid"))
        assertFalse(JSONObject(String(status.body, Charsets.UTF_8)).getBoolean("ok"))
    }

    @Test
    fun avatarRequiresLogin() {
        val r = router(FakeRemote())
        val res = r.handle(req("POST", "/api/avatar"))
        assertEquals(401, res.status)
        assertTrue(String(res.body, Charsets.UTF_8).contains("请先登录"))
    }

    @Test
    fun avatarUpdatesUser() {
        val remote = FakeRemote()
        val r = router(remote)
        val sid = loginFor(r, remote)
        val res = r.handle(req("POST", "/api/avatar", cookie = "tg_session=$sid"))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertTrue(out.getBoolean("ok"))
        assertEquals("https://cdn/x.png", out.optString("avatar"))
    }

    // ---------- /api/call ----------

    @Test
    fun callRequiresLogin() {
        val r = router(FakeRemote())
        assertEquals(401, r.handle(req("POST", "/api/call", body = """{"endpoint":"getUserInfo"}""")).status)
    }

    @Test
    fun callValidatesEndpoint() {
        val remote = FakeRemote()
        val r = router(remote)
        val sid = loginFor(r, remote)
        for (bad in listOf("""{"endpoint":"a b"}""", """{"endpoint":"../x"}""", """{"endpoint":""}""")) {
            val res = r.handle(req("POST", "/api/call", body = bad, cookie = "tg_session=$sid"))
            assertEquals("应拒绝: $bad", 400, res.status)
            assertTrue(String(res.body, Charsets.UTF_8).contains("接口名不合法"))
        }
        assertEquals(0, remote.postCalls.count { it.path.startsWith("b2/v1/") && !it.path.contains("getUserInfo") })
    }

    @Test
    fun callForwardsToB2() {
        val remote = FakeRemote()
        val r = router(remote)
        val sid = loginFor(r, remote)
        remote.postCalls.clear()
        remote.postHandler = { path, data, token ->
            assertEquals("b2/v1/getComments", path)
            assertEquals("JWT9", token)
            assertEquals("123", data!!["post_id"])
            200 to JSONObject().put("data", JSONArray().put("c1"))
        }
        val res = r.handle(req("POST", "/api/call", body = """{"endpoint":"getComments","post_id":123}""", cookie = "tg_session=$sid"))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertTrue(out.getBoolean("ok"))
        assertEquals(200, out.getInt("status"))
        assertEquals("c1", (out.get("data") as JSONArray).optString(0))
    }

    @Test
    fun callUpstreamErrorPassthrough() {
        val remote = FakeRemote()
        val r = router(remote)
        val sid = loginFor(r, remote)
        remote.postCalls.clear()
        remote.postHandler = { _, _, _ -> 404 to JSONObject().put("message", "no") }
        val res = r.handle(req("POST", "/api/call", body = """{"endpoint":"noop"}""", cookie = "tg_session=$sid"))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertFalse(out.getBoolean("ok"))
        assertEquals(404, out.getInt("status"))
        assertEquals("no", out.getString("message"))
    }

    @Test
    fun callAnonWhitelist() {
        val remote = FakeRemote()
        remote.postHandler = { _, _, _ -> 200 to JSONObject().put("data", JSONObject().put("ok", true)) }
        val r = router(remote)
        for (endpoint in listOf("getPostVote", "getCommentList", "getNewComments", "getStreamList")) {
            val res = r.handle(req("POST", "/api/call", body = """{"endpoint":"$endpoint"}"""))
            assertEquals(endpoint, 200, res.status)
            assertTrue(JSONObject(String(res.body, Charsets.UTF_8)).getBoolean("ok"))
            val call = remote.postCalls.last()
            assertEquals("b2/v1/$endpoint", call.path)
            assertEquals("", call.token)
        }
        for (endpoint in listOf("postVote", "commentSubmit")) {
            val res = r.handle(req("POST", "/api/call", body = """{"endpoint":"$endpoint"}"""))
            assertEquals(endpoint, 401, res.status)
            val out = JSONObject(String(res.body, Charsets.UTF_8))
            assertFalse(out.getBoolean("ok"))
            assertEquals("auth", out.getString("reason"))
        }
        assertEquals(4, remote.postCalls.size)
    }

    @Test
    fun callAuthNormalized() {
        val remote = FakeRemote()
        val r = router(remote)
        val sid = loginFor(r, remote)
        remote.postCalls.clear()
        remote.postHandler = { _, _, _ -> 403 to JSONObject().put("message", "请先登录") }
        val res = r.handle(req("POST", "/api/call", body = """{"endpoint":"getUserInfo"}""", cookie = "tg_session=$sid"))
        assertEquals(401, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertFalse(out.getBoolean("ok"))
        assertEquals(401, out.getInt("status"))
        assertEquals("auth", out.getString("reason"))
        assertEquals("请先登录", out.getString("message"))
        assertFalse(out.has("data"))
    }

    @Test
    fun wpCommentPathGuard() {
        val remote = FakeRemote()
        val r = router(remote)
        val sid = loginFor(r, remote)
        remote.postCalls.clear()
        remote.postHandler = { _, _, _ -> 200 to JSONObject().put("id", 9) }

        val invalid = r.handle(req("POST", "/api/wp", body = """{"path":"wp/v2/posts","method":"GET"}""", cookie = "tg_session=$sid"))
        assertEquals(400, invalid.status)
        assertTrue(String(invalid.body, Charsets.UTF_8).contains("接口路径不合法"))
        assertEquals(0, remote.postCalls.size)

        val valid = r.handle(req("POST", "/api/wp", body = """{"path":"wp/v2/comments","method":"GET","body":{"post":9,"per_page":10}}""", cookie = "tg_session=$sid"))
        assertEquals(200, valid.status)
        val call = remote.postCalls.single()
        assertTrue(call.path.startsWith("wp/v2/comments?"))
        val query = call.path.substringAfter('?').split('&').associate { part ->
            val pair = part.split('=', limit = 2)
            URLDecoder.decode(pair[0], "UTF-8") to URLDecoder.decode(pair[1], "UTF-8")
        }
        assertEquals(mapOf("post" to "9", "per_page" to "10"), query)
        assertEquals(null, call.data)
        assertEquals("JWT9", call.token)
    }

    // ---------- /api/rebirth-code ----------

    @Test
    fun rebirthCodeFromProfileHtml() {
        val remote = FakeRemote()
        val r = router(remote)
        val sid = loginFor(r, remote)
        remote.postCalls.clear()
        remote.postHandler = { path, _, token ->
            assertEquals("b2/v1/getUserInfo", path)
            assertEquals("JWT9", token)
            200 to JSONObject().put(
                "data",
                JSONObject().put("link", "https://www.talkghost.com/users/abc"),
            )
        }
        remote.getHandler = { url ->
            assertEquals("https://www.talkghost.com/users/abc", url)
            200 to "<html><p class=\"user-handle\">转生码：<b>2030</b></p></html>"
        }
        val res = r.handle(req("GET", "/api/rebirth-code", cookie = "tg_session=$sid"))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertTrue(out.getBoolean("ok"))
        assertEquals("2030", out.getString("code"))
        assertEquals(1, remote.postCalls.size)
        assertEquals(1, remote.getCalls.size)
    }

    @Test
    fun rebirthCodeUnauthorized() {
        val remote = FakeRemote()
        val r = router(remote)
        val res = r.handle(req("GET", "/api/rebirth-code"))
        assertEquals(401, res.status)
        assertEquals(0, remote.postCalls.size)
        assertEquals(0, remote.getCalls.size)
        assertTrue(String(res.body, Charsets.UTF_8).contains("请先登录"))
    }

    // ---------- /api/sync ----------

    @Test
    fun syncRestMode() {
        val remote = FakeRemote()
        remote.postHandler = { path, _, _ ->
            when {
                path.startsWith("wp/v2/posts?") -> 200 to JSONArray().put(
                    JSONObject()
                        .put("id", 101)
                        .put("title", JSONObject().put("rendered", "<b>标题&amp;一</b>"))
                        .put("excerpt", JSONObject().put("rendered", "<i>摘要</i>"))
                        .put("link", "https://www.talkghost.com/101.html")
                        .put("date", "2026-12-07T10:00:00")
                        .put("categories", JSONArray().put(3))
                        .put("author", 5),
                )
                // 用户表分页（最多 3 页）：page=1 有数据，page=2 空 → 停止
                path.contains("wp/v2/users?per_page=100") && path.contains("page=1") -> 200 to JSONArray().put(
                    JSONObject()
                        .put("id", 5)
                        .put("name", "作者A")
                        .put("slug", "authora")
                        .put("link", "https://www.talkghost.com/users/authora")
                        .put("avatar_urls", JSONObject().put("24", "https://cdn/a24.png"))
                        .put("description", "简介"),
                )
                path.contains("wp/v2/users?per_page=100") -> 200 to JSONArray()
                path.startsWith("wp/v2/categories?per_page=100") -> 200 to JSONArray().put(
                    JSONObject().put("id", 3).put("name", "灵异事件"),
                )
                else -> 404 to JSONObject()
            }
        }
        val r = router(remote)
        val res = r.handle(req("GET", "/api/sync", query = "after=2026-01-01+00%3A00%3A00&limit=5"))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertTrue(out.getBoolean("ok"))
        assertEquals("rest", out.optString("mode"))
        assertEquals(1, out.getInt("count"))
        val post = out.getJSONArray("posts").getJSONObject(0)
        assertEquals("101", post.optString("id"))
        assertEquals("标题&一", post.optString("title"))
        assertEquals("摘要", post.optString("excerpt"))
        assertEquals("作者A", post.optString("author"))
        assertEquals("5", post.optString("author_id"))
        assertEquals("https://cdn/a24.png", post.optString("author_avatar"))
        // 最新 server.py：author_url 取 u.get("link")（B2 用户页 /users/<key>）
        assertEquals("https://www.talkghost.com/users/authora", post.optString("author_url"))
        assertEquals("简介", post.optString("author_bio"))
        assertEquals("灵异事件", post.getJSONArray("categories").optString(0))
        // after 参数正确转发（空格 → T）
        val postsCall = remote.postCalls.first { it.path.startsWith("wp/v2/posts?") }
        assertTrue(postsCall.path.contains("after=2026-01-01T00%3A00%3A00"))
    }

    @Test
    fun syncHtmlFallback() {
        val remote = FakeRemote()
        val listHtml = javaClass.getResourceAsStream("/fixtures/list_page.html")!!
            .use { it.readBytes().toString(Charsets.UTF_8) }
        remote.postHandler = { _, _, _ -> 500 to JSONObject() }
        remote.getHandler = { url ->
            if (SiteSync.SYNC_CATEGORIES.any { url.endsWith("/$it") }) 200 to listHtml else 404 to ""
        }
        val r = router(remote)
        val res = r.handle(req("GET", "/api/sync", query = "limit=10"))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertTrue(out.getBoolean("ok"))
        assertEquals("html", out.optString("mode"))
        val posts = out.getJSONArray("posts")
        assertTrue("HTML 回退应解析出条目", posts.length() >= 5)
        val first = posts.getJSONObject(0)
        assertTrue(first.optString("id").matches(Regex("\\d+")))
        assertTrue(first.optString("title").isNotEmpty())
        // HTML 回退路径字段契约：作者字段留空（App 显示占位）
        assertEquals("", first.optString("author"))
        assertEquals("", first.optString("author_id"))
        assertEquals("", first.optString("author_url"))
    }

    @Test
    fun syncLimitClamped() {
        val remote = FakeRemote()
        remote.postHandler = { path, _, _ ->
            assertTrue(path.contains("per_page=50"))
            404 to JSONObject()
        }
        remote.getHandler = { 404 to "" }
        val r = router(remote)
        val res = r.handle(req("GET", "/api/sync", query = "limit=999"))
        assertEquals(200, res.status)
        assertEquals("html", JSONObject(String(res.body, Charsets.UTF_8)).optString("mode"))
    }

    // ---------- /api/article ----------

    @Test
    fun articleFromFixture() {
        val remote = FakeRemote()
        val html = javaClass.getResourceAsStream("/fixtures/article_page.html")!!
            .use { it.readBytes().toString(Charsets.UTF_8) }
        remote.getHandler = { url ->
            assertEquals("https://www.talkghost.com/131578.html", url)
            200 to html
        }
        val r = router(remote)
        val res = r.handle(req("GET", "/api/article/131578"))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertTrue(out.getBoolean("ok"))
        val article = out.getJSONObject("article")
        assertEquals("131578", article.optString("id"))
        assertTrue(article.optString("title").isNotEmpty())
        assertTrue(article.getJSONArray("paragraphs").length() >= 5)
        assertEquals("https://www.talkghost.com/131578.html", article.optString("url"))
        // B2 Pro 作者解析（与最新 server.py 一致，实况比对过）
        assertEquals("13号的小猫", article.optString("author"))
        assertEquals("dxttzornr", article.optString("author_id"))
        assertTrue(article.optString("author_url").endsWith("/users/dxttzornr"))
        assertTrue(article.optString("author_avatar").startsWith("http"))
        assertTrue(!article.optString("author_avatar").contains("default-avatar"))
    }

    @Test
    fun articleFetchFailure() {
        val remote = FakeRemote()
        remote.getHandler = { 404 to "" }
        val r = router(remote)
        val res = r.handle(req("GET", "/api/article/999999"))
        assertEquals(502, res.status)
        assertTrue(String(res.body, Charsets.UTF_8).contains("文章抓取失败"))
    }

    // ---------- /api/author ----------

    @Test
    fun authorRestFound() {
        val remote = FakeRemote()
        remote.postHandler = { path, _, _ ->
            if (path.startsWith("wp/v2/users/5")) {
                200 to JSONObject()
                    .put("id", 5)
                    .put("name", "作者A")
                    .put("nicename", "authora")
                    .put("avatar_urls", JSONObject().put("24", "https://cdn/a24.png"))
                    .put("description", "简介")
            } else {
                404 to JSONObject()
            }
        }
        val r = router(remote)
        val res = r.handle(req("GET", "/api/author/5"))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertTrue(out.getBoolean("ok"))
        assertEquals("作者A", out.getJSONObject("author").optString("author"))
        assertEquals("https://www.talkghost.com/author/authora", out.getJSONObject("author").optString("author_url"))
        // 当前 server.py 生效版（548 行 fetch_author_rest 覆盖 447 行定义）不带 wp_id、不拉文章列表
        assertEquals(0, out.getJSONArray("posts").length())
    }

    @Test
    fun authorFallbackUsersPage() {
        val remote = FakeRemote()
        remote.postHandler = { _, _, _ -> 404 to JSONObject() }
        remote.getHandler = { url ->
            if (url.endsWith("/users/ghostkey")) {
                200 to """
                    <html><head><meta property="og:title" content="幽灵作者的基本信息 _ 中国灵异网"></head>
                    <body><p class="user-bio">胆小的人写的怪谈</p></body></html>
                """.trimIndent()
            } else {
                404 to ""
            }
        }
        val r = router(remote)
        val res = r.handle(req("GET", "/api/author/ghostkey"))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertTrue(out.getBoolean("ok"))
        val author = out.getJSONObject("author")
        assertEquals("幽灵作者", author.optString("author"))
        assertEquals("ghostkey", author.optString("author_id"))
        assertEquals("胆小的人写的怪谈", author.optString("author_bio"))
        assertTrue(author.optString("author_url").endsWith("/users/ghostkey"))
        assertEquals(0, out.getJSONArray("posts").length())
    }

    @Test
    fun authorNotFound() {
        val remote = FakeRemote()
        remote.postHandler = { _, _, _ -> 404 to JSONObject() }
        remote.getHandler = { 404 to "" }
        val r = router(remote)
        val res = r.handle(req("GET", "/api/author/ghost"))
        assertEquals(404, res.status)
        assertTrue(String(res.body, Charsets.UTF_8).contains("未找到该作者"))
    }

    // ---------- 静态资源与未知路由 ----------

    @Test
    fun staticRoot() {
        val r = router(FakeRemote())
        val res = r.handle(req("GET", "/"))
        assertEquals(200, res.status)
        assertTrue(String(res.body, Charsets.UTF_8).contains("ok"))
    }

    @Test
    fun staticMissing() {
        val r = router(FakeRemote())
        assertEquals(404, r.handle(req("GET", "/nope.js")).status)
    }

    @Test
    fun unknownApiGet() {
        val r = router(FakeRemote())
        val res = r.handle(req("GET", "/api/other"))
        assertEquals(404, res.status)
        assertTrue(String(res.body, Charsets.UTF_8).contains("不支持的 GET 接口"))
    }

    @Test
    fun unknownApiPost() {
        val r = router(FakeRemote())
        val res = r.handle(req("POST", "/api/other", body = "{}"))
        assertEquals(404, res.status)
        assertTrue(String(res.body, Charsets.UTF_8).contains("不支持的接口"))
    }

    @Test
    fun jsonResponsesHaveNoStore() {
        val r = router(FakeRemote())
        val res = r.handle(req("GET", "/api/status"))
        assertEquals("application/json; charset=utf-8", res.headers.first { it.first == "Content-Type" }.second)
        assertEquals("no-store", res.headers.first { it.first == "Cache-Control" }.second)
    }

    // ---------- 会话过期 ----------

    @Test
    fun sessionsExpireAfter30Days() {
        var now = 1_000_000L
        val sessions = Sessions(clock = { now })
        val sid = sessions.newSid()
        sessions.put(sid, Sessions.Entry("T", JSONObject(), now))
        now += 30L * 86400 + 1
        assertEquals(null, sessions.get(sid))
    }

    @Test
    fun sessionsSurviveWithin30Days() {
        var now = 1_000_000L
        val sessions = Sessions(clock = { now })
        val sid = sessions.newSid()
        sessions.put(sid, Sessions.Entry("T", JSONObject(), now))
        now += 30L * 86400 - 1
        assertNotNull(sessions.get(sid))
    }

    // ---------- /api/app/version + /api/app/download ----------

    private class FakeTts(
        private val ready: Boolean = true,
        private val voices: List<TtsVoice> = emptyList(),
    ) : TtsEngine {
        override fun isReady(): Boolean = ready
        override fun voices(): List<TtsVoice> = voices
        override fun synthesize(text: String, voice: String, rate: Float): TtsOutcome =
            TtsOutcome.Failure(TtsFailKind.ENGINE)
    }

    @Test
    fun appVersionReturnsBundledJson() {
        val static = MapStatic(
            mapOf(
                "update/version.json" to Pair(
                    "application/json",
                    """{"version":"3.0.1","versionCode":4,"changelog":["a"],"apkUrl":""}""",
                ),
            ),
        )
        val r = Router(FakeRemote(), Sessions(), static)
        val res = r.handle(req("GET", "/api/app/version"))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertEquals("3.0.1", out.optString("version"))
        assertEquals(4, out.optInt("versionCode"))
    }

    @Test
    fun appVersionWithoutBundledFileFallsBackToInstalled() {
        val r = Router(FakeRemote(), Sessions(), MapStatic(emptyMap()), appVersionName = "3.0.1", appVersionCode = 4)
        val res = r.handle(req("GET", "/api/app/version"))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertEquals("3.0.1", out.optString("version"))
        assertEquals(4, out.optInt("versionCode"))
    }

    @Test
    fun appVersionRemoteMerge() {
        val static = MapStatic(
            mapOf(
                "update/version.json" to Pair(
                    "application/json",
                    """{"version":"3.0.1","versionCode":4,"remoteUrl":"https://cdn.example/version.json","apkUrl":""}""",
                ),
            ),
        )
        val remote = FakeRemote()
        remote.getHandler = { 404 to "" }
        remote.postHandler = { _, _, _ ->
            200 to JSONObject("""{"version":"3.0.2","versionCode":5,"changelog":["新包"],"apkUrl":"https://cdn/app.apk"}""")
        }
        val r = Router(remote, Sessions(), static)
        val res = r.handle(req("GET", "/api/app/version"))
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertEquals("3.0.2", out.optString("version"))
        assertEquals(5, out.optInt("versionCode"))
        // 远端 apkUrl 为 http → 自动补 downloadUrl 指向本地代理
        assertEquals("/api/app/download", out.optString("downloadUrl"))
    }

    @Test
    fun appDownloadWithoutHttpApkUrl() {
        val static = MapStatic(
            mapOf("update/version.json" to ("application/json" to """{"version":"3.0.1","versionCode":4,"apkUrl":""}""")),
        )
        val r = Router(FakeRemote(), Sessions(), static)
        assertEquals(404, r.handle(req("GET", "/api/app/download")).status)
    }

    @Test
    fun appDownloadStreamsWithoutBuffering() {
        val static = MapStatic(
            mapOf("update/version.json" to ("application/json" to """{"version":"3.0.1","versionCode":4,"apkUrl":"https://cdn/app.apk"}""")),
        )
        val remote = FakeRemote()
        val payload = "fake-apk-bytes".toByteArray()
        remote.binaryHandler = { _, _, _ ->
            200 to RemoteBinaryStream(ByteArrayInputStream(payload), payload.size.toLong())
        }
        val r = Router(remote, Sessions(), static)
        val res = r.handle(req("GET", "/api/app/download"))
        assertEquals(200, res.status)
        // 流式：body 为空，数据走 bodyStream，不整块驻留内存
        assertEquals(0, res.body.size)
        assertNotNull(res.bodyStream)
        assertEquals(payload.size.toLong(), res.streamLength)
        // 流可正常读取
        val read = res.bodyStream!!.use { it.readBytes() }
        assertArrayEquals(payload, read)
    }

    @Test
    fun appDownloadUpstreamFailureReturns502() {
        val static = MapStatic(
            mapOf("update/version.json" to ("application/json" to """{"version":"3.0.1","versionCode":4,"apkUrl":"https://cdn/app.apk"}""")),
        )
        val remote = FakeRemote()
        remote.binaryHandler = { _, _, _ -> 503 to RemoteBinaryStream(null, null) }
        val r = Router(remote, Sessions(), static)
        assertEquals(502, r.handle(req("GET", "/api/app/download")).status)
    }

    // ---------- /api/tts/status ----------

    @Test
    fun ttsStatusEngineReady() {
        val voices = listOf(
            TtsVoice("zh-01", "晓晓", "female", listOf("中文", "通用")),
            TtsVoice("zh-02", "云扬", "male", listOf("中文", "男声")),
        )
        val r = Router(FakeRemote(), Sessions(), MapStatic(emptyMap()), ttsEngine = FakeTts(true, voices))
        val res = r.handle(req("GET", "/api/tts/status"))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertTrue(out.getBoolean("ok"))
        assertEquals("local", out.optString("engine"))
        assertEquals(2, out.getJSONArray("voices").length())
    }

    @Test
    fun ttsStatusEngineNotReady() {
        val r = Router(FakeRemote(), Sessions(), MapStatic(emptyMap()), ttsEngine = FakeTts(false))
        val res = r.handle(req("GET", "/api/tts/status"))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertFalse(out.getBoolean("ok"))
    }

    @Test
    fun ttsStatusNoEngine() {
        val r = Router(FakeRemote(), Sessions(), MapStatic(emptyMap()), ttsEngine = null)
        val res = r.handle(req("GET", "/api/tts/status"))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertFalse(out.getBoolean("ok"))
    }
}
