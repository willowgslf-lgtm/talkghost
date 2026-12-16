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
import java.io.File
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

    // ---------- /api/myip：诊断主动上报抓公网 IP ----------

    @Test
    fun myIpSuccess() {
        val remote = FakeRemote()
        remote.getHandler = { url ->
            assertEquals("https://api.ipify.org?format=json", url)
            200 to """{"ip":"203.0.113.42"}"""
        }
        val res = router(remote).handle(req("GET", "/api/myip"))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertTrue(out.getBoolean("ok"))
        assertEquals("203.0.113.42", out.getJSONObject("data").getString("ip"))
    }

    @Test
    fun myIpFailureDegrades() {
        val remote = FakeRemote()
        remote.getHandler = { _ -> 502 to "offline" }
        val res = router(remote).handle(req("GET", "/api/myip"))
        // 失败仍 HTTP 200 + ok:false，前端照常上报诊断，只把 IP 标 unavailable。
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertFalse(out.getBoolean("ok"))
        assertEquals("", out.getJSONObject("data").getString("ip"))
    }

    @Test
    fun bgDownloadRoutesUnsupportedWithoutContext() {
        val r = router(FakeRemote())
        val start = r.handle(req("GET", "/api/app/download-bg"))
        assertEquals(200, start.status)
        val startOut = JSONObject(String(start.body, Charsets.UTF_8))
        assertFalse(startOut.getBoolean("ok"))
        assertTrue(startOut.getBoolean("unsupported"))

        val status = r.handle(req("GET", "/api/app/download-status", query = "id=123"))
        assertEquals(200, status.status)
        val statusOut = JSONObject(String(status.body, Charsets.UTF_8))
        assertFalse(statusOut.getBoolean("ok"))
        assertTrue(statusOut.getBoolean("unsupported"))
    }

    @Test
    fun myIpRejectsGarbageEcho() {
        val remote = FakeRemote()
        remote.getHandler = { _ -> 200 to """{"ip":"<script>alert(1)</script>"}""" }
        val res = router(remote).handle(req("GET", "/api/myip"))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertFalse(out.getBoolean("ok"))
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
    fun loginUsesRealSiteJwtFieldNames() {
        // 真机站点 jwt-auth/v1/token 实测字段：id / name / avatar / cover / desc /
        // user_title / verify / b2zy_badges / lv（没有 user_id / user_display_name）。
        // 旧实现把 name 回退成登录输入的邮箱 —— 这是「我的页显示账号而非昵称」真因。
        val remote = FakeRemote()
        remote.postHandler = { path, data, _ ->
            when {
                path.startsWith("jwt-auth/v1/token") -> {
                    200 to JSONObject(
                        """{"token":"JWT_REAL","id":"1371","name":"昵称真源","user_code":"slugx","avatar":"https://cdn.talkghost.com/a.webp","cover":"https://cdn.talkghost.com/c.webp","desc":"简介","user_title":"称号","verify":1,"b2zy_badges":{"personal":{"type":"personal","name":"个人认证"}},"lv":{"vip":{},"lv":{"name":"通灵学徒","lv":"lv1"}}}""",
                    )
                }
                path.startsWith("b2/v1/getUserInfo") -> {
                    // 真机 user_data 在顶层，不在 data.user_data
                    200 to JSONObject("""{"user_data":{"id":"1371","name":"昵称真源","user_code":"slugx"}}""")
                }
                else -> 404 to JSONObject()
            }
        }
        val r = router(remote)
        val res = r.handle(req("POST", "/api/login", body = """{"username":"someone@example.com","password":"pw"}"""))
        assertEquals(200, res.status)
        val user = JSONObject(String(res.body, Charsets.UTF_8)).getJSONObject("user")
        assertEquals("1371", user.optString("id"))
        assertEquals("昵称真源", user.optString("name"))
        assertFalse(user.optString("name") == "someone@example.com")
        assertEquals("slugx", user.optString("user_code"))
        assertEquals("https://cdn.talkghost.com/a.webp", user.optString("avatar"))
        assertEquals("https://cdn.talkghost.com/c.webp", user.optString("cover"))
        assertEquals("称号", user.optString("user_title"))
        assertEquals(1, user.optInt("verify"))
        assertEquals("个人认证", user.getJSONArray("b2zy_badges").optString(0))
        assertEquals("lv1", user.getJSONObject("lv").getJSONObject("lv").optString("lv"))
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

    // ---------- /api/loginWithToken（QQ 网页授权） ----------

    @Test
    fun loginWithTokenCreatesSession() {
        val remote = FakeRemote()
        remote.postHandler = { path, _, token ->
            when {
                path.startsWith("jwt-auth/v1/token/validate") -> 200 to JSONObject()
                path.startsWith("b2/v1/getUserInfo") -> {
                    assertEquals("QQ_TOKEN_123", token)
                    200 to JSONObject("""{"user_data":{"id":"8023","name":"QQ昵称"}}""")
                }
                else -> 404 to JSONObject()
            }
        }
        val r = router(remote)
        val res = r.handle(req("POST", "/api/loginWithToken", body = """{"token":"QQ_TOKEN_123"}"""))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertTrue(out.getBoolean("ok"))
        val user = out.getJSONObject("user")
        assertEquals("8023", user.optString("id"))
        assertEquals("QQ昵称", user.optString("name"))
        assertTrue(out.optString("expiresAt").isNotEmpty())

        val cookie = res.headers.first { it.first == "Set-Cookie" }.second
        assertTrue(cookie.startsWith("tg_session="))
        assertTrue(cookie.contains("HttpOnly"))
        val sid = cookie.removePrefix("tg_session=").substringBefore(';')
        val status = JSONObject(String(r.handle(req("GET", "/api/status", cookie = "tg_session=$sid")).body, Charsets.UTF_8))
        assertTrue(status.getBoolean("ok"))
        assertEquals("QQ昵称", status.getJSONObject("user").optString("name"))

        // 凭证必须以 Bearer 透传给站点 validate（fake 的 requestRemoteJson 委托给 requestRemote）
        assertTrue(remote.postCalls.any {
            it.path.startsWith("jwt-auth/v1/token/validate") && it.token == "QQ_TOKEN_123"
        })
    }

    @Test
    fun loginWithTokenRejectsInvalidToken() {
        val remote = FakeRemote()
        remote.postHandler = { path, _, _ ->
            if (path.startsWith("jwt-auth/v1/token/validate")) {
                403 to JSONObject().put("message", "invalid token")
            } else {
                200 to JSONObject()
            }
        }
        val r = router(remote)
        val res = r.handle(req("POST", "/api/loginWithToken", body = """{"token":"BAD_TOKEN"}"""))
        assertEquals(401, res.status)
        assertTrue(String(res.body, Charsets.UTF_8).contains("QQ 登录凭证无效"))
        assertFalse(res.headers.any { it.first == "Set-Cookie" })
        assertFalse("非法凭证不得继续拉取用户资料", remote.postCalls.any { it.path.startsWith("b2/v1/getUserInfo") })
    }

    @Test
    fun loginWithTokenEmptyBody() {
        val remote = FakeRemote()
        val r = router(remote)
        val res = r.handle(req("POST", "/api/loginWithToken", body = """{"token":""}"""))
        assertEquals(400, res.status)
        assertEquals(0, remote.postCalls.size)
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
    fun callUserMessageKeepsPagesAndUnread() {
        val remote = FakeRemote()
        val r = router(remote)
        val sid = loginFor(r, remote)
        remote.postCalls.clear()
        remote.postHandler = { path, _, token ->
            assertEquals("b2/v1/getUserMessage", path)
            assertEquals("JWT9", token)
            200 to JSONObject()
                .put("pages", 4)
                .put("unread", 3)
                .put("data", JSONArray().put(JSONObject().put("id", "m1")))
        }
        val res = r.handle(
            req("POST", "/api/call", body = """{"endpoint":"getUserMessage"}""", cookie = "tg_session=$sid")
        )
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertTrue(out.getBoolean("ok"))
        val data = out.getJSONObject("data")
        assertEquals(1, data.getJSONArray("rows").length())
        assertEquals("m1", data.getJSONArray("rows").getJSONObject(0).optString("id"))
        assertEquals(4, data.getInt("pages"))
        assertEquals(3, data.getInt("unread"))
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

    /**
     * 回归：getTopicCommentList 必须允许匿名访问。
     * 用户真机现象是「已登录却提示请先登录之后再查看评论」：JWT 只存在内存里，
     * App 进程重建/令牌过期后 sessions 为空，而该接口当时不在 ANON_ENDPOINTS，
     * handleCall 直接回 401 → 前端 commentErrorText 把 401 渲染成「请先登录」。
     * 站点实测匿名 POST 该接口返回 200（当初的 403 是 orderBy='new' 非法导致）。
     */
    @Test
    fun callTopicCommentListAnonymous() {
        val remote = FakeRemote()
        remote.postHandler = { path, _, _ ->
            when (path) {
                "b2/v1/getTopicCommentList" -> 200 to JSONObject()
                    .put("status", 200)
                    .put(
                        "data",
                        JSONObject()
                            .put("list", JSONArray().put(JSONObject().put("comment_ID", "101602")))
                            .put("pages", 1),
                    )
                else -> 200 to JSONObject().put("status", 200).put("data", JSONObject().put("ok", true))
            }
        }
        val r = router(remote)

        // 无 Cookie（sessions 为空）：不再 401，而是转发到上游并拿到真实评论
        val res = r.handle(
            req(
                "POST",
                "/api/call",
                body = """{"endpoint":"getTopicCommentList","topicId":131334,"paged":1,"orderBy":"DESC"}""",
            ),
        )
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertTrue(out.getBoolean("ok"))
        assertEquals(200, out.getInt("status"))
        assertEquals("101602", (out.getJSONObject("data").getJSONArray("list").get(0) as JSONObject).optString("comment_ID"))

        val call = remote.postCalls.last()
        assertEquals("b2/v1/getTopicCommentList", call.path)
        assertEquals("", call.token)
        val params = call.data!!
        assertEquals("131334", params["topicId"])
        assertEquals("DESC", params["orderBy"])
        assertEquals("1", params["paged"])
        assertFalse(params.containsKey("endpoint"))

        // 非数字动态 ID 必须原样透传：前端 num() 清零会让站点返回别的动态的评论（串帖）
        val res2 = r.handle(
            req(
                "POST",
                "/api/call",
                body = """{"endpoint":"getTopicCommentList","topicId":"b2ad129437p1i0","paged":1,"orderBy":"DESC"}""",
            ),
        )
        assertEquals(200, res2.status)
        assertEquals("b2ad129437p1i0", remote.postCalls.last().data!!["topicId"])

        // 写操作仍必须持有会话（本次修复不能顺带放开写接口）
        val res3 = r.handle(req("POST", "/api/call", body = """{"endpoint":"commentSubmit"}"""))
        assertEquals(401, res3.status)
        assertEquals("auth", JSONObject(String(res3.body, Charsets.UTF_8)).getString("reason"))
    }

    /**
     * 回归：匿名请求被站点要求登录时，不得当成「会话过期」。
     * 真机现象是「点个赞就被踢下线」：站点在参数丢失 / 无权访问某条动态时也返回
     * 403「请先登录」，旧逻辑一律归一成 401 auth → 前端 api.js 广播 tg:auth-lost → 静默登出。
     * 现在只有「HTTP 401」或「确实带了 token」才判 auth；匿名请求按业务失败返回。
     */
    @Test
    fun upstream403LoginTextWithoutTokenIsNotAuth() {
        val remote = FakeRemote()
        remote.postHandler = { _, _, _ ->
            403 to JSONObject().put("code", "circle_error").put("message", "请先登录")
        }
        val r = router(remote)
        // 白名单接口 → 匿名也会转发上游，因而能拿到这个 403
        val res = r.handle(
            req("POST", "/api/call", body = """{"endpoint":"getTopicCommentList","topicId":131334}"""),
        )
        // 不再伪装成 HTTP 401（前端 request() 只在 401 上广播登出）
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertFalse(out.getBoolean("ok"))
        assertEquals(403, out.getInt("status"))
        assertFalse("匿名请求不得被判成 auth", out.optString("reason") == "auth")
        assertEquals("forbidden", out.optString("reason"))
        // 「请先登录」不能让已登录用户以为账号掉了，代理要换中性文案
        assertEquals("操作没有成功，请稍后重试", out.optString("message"))
        // 真实上游调用已被发出（token 为空）
        assertEquals("", remote.postCalls.last().token)
    }

    /**
     * 2026-12-11 评论掉登录修复：带 token + 泛泛「请先登录」（未说过期）不再判 auth，
     * 一律 forbidden / HTTP 200，绝不回 401——站点对 commentSubmit 等业务写操作的
     * 业务拒绝若判 auth，前端 noteAuthLost 会静默登出；重登后文案不变 → 死循环。
     * 真过期（「登录已过期，请重新登录」）仍走 auth，见 authDetectionMatrix 场景3。
     */
    @Test
    fun upstream403LoginTextWithTokenIsNotAuth() {
        val remote = FakeRemote()
        val r = router(remote)
        val sid = loginFor(r, remote)
        remote.postHandler = { _, _, _ ->
            403 to JSONObject().put("code", "user_error").put("message", "请先登录")
        }
        val res = r.handle(
            req("POST", "/api/call", body = """{"endpoint":"topicVote","topic_id":131334}""", cookie = "tg_session=$sid"),
        )
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertFalse(out.getBoolean("ok"))
        assertEquals(403, out.getInt("status"))
        assertEquals("forbidden", out.optString("reason"))
        assertFalse("泛泛请先登录不得判成 auth", out.optString("reason") == "auth")
    }

    /**
     * 回归（2026-12-11 用户报告）：发评论被站点业务拒绝「请先登录之后再参与讨论」
     * （403 + comment_error）时，带 token 也不得判 auth / 回 HTTP 401，否则前端
     * noteAuthLost 静默登出 → 重登后文案不变 → 每次发评论必掉登录（死循环）。
     */
    @Test
    fun commentSubmitBusinessLoginTextWithTokenIsNotAuth() {
        val remote = FakeRemote()
        val r = router(remote)
        val sid = loginFor(r, remote)
        remote.postCalls.clear()
        remote.postHandler = { _, _, _ ->
            403 to JSONObject()
                .put("code", "comment_error")
                .put("message", "请先登录之后再参与讨论")
                .put("data", JSONObject().put("status", 403))
        }
        val res = r.handle(
            req(
                "POST", "/api/call",
                body = """{"endpoint":"commentSubmit","comment_post_ID":131334,"comment":"test","comment_parent":0}""",
                cookie = "tg_session=$sid",
            ),
        )
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertFalse(out.getBoolean("ok"))
        val reason = out.optString("reason")
        assertTrue("reason 必须是 param 或 forbidden，实际=$reason", reason == "param" || reason == "forbidden")
        assertFalse("不得判为 auth", reason == "auth")
    }

    /** 对照：403 但文案没提登录（权限/参数问题）时，即使带了 token 也不得判成会话过期。 */
    @Test
    fun upstream403WithoutLoginTextIsNotAuthEvenWithToken() {
        val remote = FakeRemote()
        val r = router(remote)
        val sid = loginFor(r, remote)
        remote.postHandler = { _, _, _ ->
            403 to JSONObject().put("code", "circle_error").put("message", "无权访问该动态")
        }
        val res = r.handle(
            req("POST", "/api/call", body = """{"endpoint":"topicVote","topic_id":131334}""", cookie = "tg_session=$sid"),
        )
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertFalse(out.getBoolean("ok"))
        assertEquals(403, out.getInt("status"))
        assertFalse("403 无登录文案不得判成 auth", out.optString("reason") == "auth")
    }

    /**
     * 登录语义判定矩阵（6 个场景，与 server.py 的 classify_site_error 移植用例一一对应）。
     * 关键补丁：站点 token 过期时回 `comment_error` +「登录已过期，请重新登录」，
     * 这句不含「请先登录/未登录」，必须靠 EXPIRED_PAT 才认得出来，否则真过期会被判成
     * forbidden → 用户拿不到重新登录引导。
     * 统一用白名单接口 getTopicCommentList，保证匿名/登录两条路径都会真的转发上游。
     */
    @Test
    fun authDetectionMatrix() {
        val loginText = JSONObject()
            .put("code", "circle_error").put("message", "请先登录")
            .put("data", JSONObject().put("status", 403))
        val expiredText = JSONObject()
            .put("code", "comment_error").put("message", "登录已过期，请重新登录")
            .put("data", JSONObject().put("status", 403))
        val permText = JSONObject()
            .put("code", "circle_error").put("message", "无权访问该动态")

        // 1) 无 token + 403「请先登录」→ forbidden，HTTP 200，不触发登出
        val anonLogin = callOnce(403, loginText, withSession = false)
        assertEquals(200, anonLogin.first)
        assertFalse(anonLogin.second.getBoolean("ok"))
        assertEquals(403, anonLogin.second.getInt("status"))
        assertEquals("forbidden", anonLogin.second.optString("reason"))
        assertEquals("操作没有成功，请稍后重试", anonLogin.second.optString("message"))

        // 2) 有 token + 403「请先登录」（未说过期）→ forbidden，HTTP 200，不登出
        //    2026-12-11：泛泛「请先登录」不再视为会话过期，避免发评论被业务拒绝时掉登录
        val authedLogin = callOnce(403, loginText, withSession = true)
        assertEquals(200, authedLogin.first)
        assertEquals("forbidden", authedLogin.second.optString("reason"))

        // 3) 有 token + 403「登录已过期，请重新登录」→ auth，HTTP 401（本次补的关键场景）
        val authedExpired = callOnce(403, expiredText, withSession = true)
        assertEquals(401, authedExpired.first)
        assertEquals("auth", authedExpired.second.optString("reason"))
        assertEquals(401, authedExpired.second.getInt("status"))

        // 4) 无 token + 403「登录已过期」→ forbidden，不登出
        val anonExpired = callOnce(403, expiredText, withSession = false)
        assertEquals(200, anonExpired.first)
        assertEquals("forbidden", anonExpired.second.optString("reason"))

        // 5) HTTP 401 → auth（真过期）
        val http401 = callOnce(401, JSONObject().put("message", ""), withSession = true)
        assertEquals(401, http401.first)
        assertEquals("auth", http401.second.optString("reason"))

        // 6) 403 + 文案不含登录语义 → forbidden（带了 token 也不登出）
        val perm = callOnce(403, permText, withSession = true)
        assertEquals(200, perm.first)
        assertEquals(403, perm.second.getInt("status"))
        assertEquals("forbidden", perm.second.optString("reason"))
    }

    /** 读取 2026-12-15 curl 站点得到的真实详情返回体（含 status:"publish"）。 */
    private fun realDetailBody(): JSONObject {
        val candidates = listOf(
            File("tests/fixtures/getDataByTopicId_131687.json"),
            File("../tests/fixtures/getDataByTopicId_131687.json"),
            File("../../tests/fixtures/getDataByTopicId_131687.json"),
            File("../../../tests/fixtures/getDataByTopicId_131687.json"),
        )
        val file = candidates.firstOrNull { it.isFile }
            ?: throw AssertionError("找不到真实详情 fixture：tests/fixtures/getDataByTopicId_131687.json")
        return JSONObject(file.readText(Charsets.UTF_8))
    }

    /** 直接向 /api/call 注入站点响应，返回 (代理 HTTP 状态, 代理 JSON)。 */
    private fun callCall(
        endpoint: String,
        siteBody: Any,
        siteStatus: Int = 200,
        withSession: Boolean = false,
    ): Pair<Int, JSONObject> {
        val remote = FakeRemote()
        val r = router(remote)
        val cookie = if (withSession) "tg_session=" + loginFor(r, remote) else null
        remote.postHandler = { _, _, _ -> siteStatus to siteBody }
        val res = r.handle(
            req("POST", "/api/call", body = JSONObject().put("endpoint", endpoint).toString(), cookie = cookie),
        )
        return res.status to JSONObject(String(res.body, Charsets.UTF_8))
    }

    /**
     * 2026-12-15 回归：getDataByTopicId 的业务体带 `status:"publish"`（帖子发布状态）。
     * 旧判定把非数字 status 当失败 → HTTP 200 的完整详情被归一成 ok:false，
     * 前端 loadTopicDetail 的 pickDetail 拿不到数据（部分评论跳不动 / 回复入口异常）。
     */
    @Test
    fun callDetailBusinessStatusStringIsNotApiFailure() {
        val real = realDetailBody()
        // before：逐字复现修复前的 statusIsSuccess 判定，必须能复现 ok=false。
        val oldOk = run {
            val siteStatus: Any? = real.opt("status")
            siteStatus == null || siteStatus == JSONObject.NULL ||
                (siteStatus is Number && (siteStatus.toDouble() == 0.0 || siteStatus.toDouble() == 200.0))
        }
        assertFalse("旧逻辑必须复现 ok=false", oldOk)

        val (http, out) = callCall("getDataByTopicId", real)
        assertEquals(200, http)
        assertTrue("修复后详情必须 ok=true，实际=$out", out.getBoolean("ok"))
        val wrapper = out.optJSONObject("data")
        assertNotNull(wrapper)
        // 代理对详情做了一次再包 data；前端 api.js 会解开这一层拿到完整话题对象。
        val data = wrapper!!.optJSONObject("data")
        assertNotNull(data)
        assertEquals(131687, data!!.optInt("topic_id"))
        assertEquals("publish", data.optString("status"))
        assertNotNull("完整业务字段必须透传", data.optJSONObject("meta"))
        assertNotNull(data.optJSONObject("author"))
    }

    /** 双向回归：数字错误码 / errors / 错误态字符串 / 403 仍判失败。 */
    @Test
    fun callStatusNormalizationKeepsRealFailuresFailing() {
        val failures = listOf(
            "数字 500" to (200 to JSONObject().put("status", 500).put("message", "站点异常")),
            "字符串 '500'" to (200 to JSONObject().put("status", "500").put("message", "站点异常")),
            "字符串 error" to (200 to JSONObject().put("status", "error").put("message", "站点异常")),
            "字符串 FAIL(大写)" to (200 to JSONObject().put("status", "FAIL").put("message", "站点异常")),
            "errors 字段" to (200 to JSONObject().put("errors", JSONObject().put("topic", "bad"))),
            "HTTP 403 forbidden" to (403 to JSONObject().put("code", "circle_error").put("message", "无权访问该动态")),
        )
        for ((label, case) in failures) {
            val (siteStatus, body) = case
            val (_, out) = callCall("getDataByTopicId", body, siteStatus)
            assertFalse("$label 必须 ok=false，实际=$out", out.getBoolean("ok"))
        }
        // auth 语义照旧：真过期 + 带 token 仍是 401/auth（classifySiteError 未改）。
        val expired = JSONObject()
            .put("code", "comment_error")
            .put("message", "登录已过期，请重新登录")
            .put("data", JSONObject().put("status", 403))
        val (http, authOut) = callCall("getDataByTopicId", expired, siteStatus = 403, withSession = true)
        assertEquals(401, http)
        assertEquals("auth", authOut.optString("reason"))
        assertFalse(authOut.getBoolean("ok"))
    }

    /** 其它 /api/call 接口正常体、业务状态串与空数组不得被误判。 */
    @Test
    fun callStatusNormalizationDoesNotRejectBusinessPayloads() {
        for (value in listOf("publish", "draft", "future", "private", "normal", "0", "200", "  ")) {
            val body = JSONObject().put("status", value).put("topic_id", "131687")
            val (_, out) = callCall("getDataByTopicId", body)
            assertTrue("status=$value 是业务字段，必须 ok=true，实际=$out", out.getBoolean("ok"))
        }
        val (_, noStatus) = callCall("getDataByTopicId", JSONObject().put("topic_id", "131687"))
        assertTrue("无 status 的正常业务体必须 ok=true", noStatus.getBoolean("ok"))
        // 站点对不存在的 id 返回 []；归一仍 ok，由前端 pickDetail 处理空。
        val (_, empty) = callCall("getDataByTopicId", JSONArray())
        assertTrue("空数组必须 ok=true，实际=$empty", empty.getBoolean("ok"))
        assertTrue(empty.optJSONArray("data")?.length() == 0)
    }

    /** 让站点返回 (siteStatus, siteBody)，返回 (代理 HTTP 状态, 代理 JSON)。 */
    private fun callOnce(siteStatus: Int, siteBody: JSONObject, withSession: Boolean): Pair<Int, JSONObject> {
        val remote = FakeRemote()
        val r = router(remote)
        val cookie = if (withSession) "tg_session=" + loginFor(r, remote) else null
        remote.postHandler = { _, _, _ -> siteStatus to siteBody }
        val res = r.handle(
            req(
                "POST",
                "/api/call",
                body = """{"endpoint":"getTopicCommentList","topicId":131334,"paged":1,"orderBy":"DESC"}""",
                cookie = cookie,
            ),
        )
        return res.status to JSONObject(String(res.body, Charsets.UTF_8))
    }

    /**
     * 回归：转生码必须支持强制刷新（?force=1 / ?refresh=1）。
     * 用户手动点「重新获取并复制转生码」走的仍是同一个 GET，旧实现被 24h 缓存挡住，
     * 于是永远显示 24 小时前的旧码 —— 用户体感就是「转生码和网站不一致」。
     */
    @Test
    fun rebirthCodeForceRefreshBypassesCache() {
        val remote = FakeRemote()
        val r = router(remote)
        val sid = loginFor(r, remote)
        var infoCalls = 0
        // 每次 getUserInfo 返回不同的码，模拟站点侧转生码已变
        remote.postHandler = { path, _, _ ->
            if (path.startsWith("b2/v1/getUserInfo")) {
                infoCalls += 1
                200 to JSONObject().put(
                    "data",
                    JSONObject().put("user_data", JSONObject().put("rebirth_code", (100 + infoCalls).toString())),
                )
            } else {
                200 to JSONObject()
            }
        }

        val plain = JSONObject(
            String(r.handle(req("GET", "/api/rebirth-code", cookie = "tg_session=$sid")).body, Charsets.UTF_8),
        )
        assertTrue(plain.getBoolean("ok"))
        assertEquals("101", plain.getString("code"))

        // ?force=1 → 跳过缓存，重新解析出新码
        val forced = JSONObject(
            String(
                r.handle(req("GET", "/api/rebirth-code", query = "force=1", cookie = "tg_session=$sid")).body,
                Charsets.UTF_8,
            ),
        )
        assertTrue(forced.getBoolean("ok"))
        assertEquals("102", forced.getString("code"))
        assertFalse(forced.optBoolean("cached", false))

        // ?refresh=1 是同一语义的别名
        val refreshed = JSONObject(
            String(
                r.handle(req("GET", "/api/rebirth-code", query = "refresh=1", cookie = "tg_session=$sid")).body,
                Charsets.UTF_8,
            ),
        )
        assertEquals("103", refreshed.getString("code"))
        assertEquals(3, infoCalls)

        // 核心逻辑单测：force 必须无条件跳过缓存（JVM 单测没有 Context，缓存层不生效，
        // 所以这里直接锁住「是否可用缓存」这个纯函数）
        val now = 1_700_000_000_000L
        val fresh = "123456" to (now - 60_000L) // 1 分钟前写入
        val tooOld = "123456" to (now - Router.REBIRTH_CACHE_TTL_MS - 1)
        assertTrue("未 force 且缓存新鲜时应命中缓存", Router.shouldUseRebirthCache(false, fresh, now))
        assertFalse("force 必须跳过缓存", Router.shouldUseRebirthCache(true, fresh, now))
        assertFalse("缓存过期不应命中", Router.shouldUseRebirthCache(false, tooOld, now))
        assertFalse("无缓存不应命中", Router.shouldUseRebirthCache(false, null, now))
        assertEquals(30L * 60 * 1000, Router.REBIRTH_CACHE_TTL_MS)
    }

    /**
     * 回归：拿不到最新转生码时，旧值不得冒充当前值。
     * 旧实现返回 {ok:true, code:<旧码>, stale:true}，前端只取 code → 把过期码当当前值展示。
     * 现在统一走 staleRebirthEnvelope：ok:false + stale:true + 旧码，前端据此显示「可能已过期」。
     */
    @Test
    fun staleRebirthEnvelopeDoesNotPretendSuccess() {
        val r = router(FakeRemote())
        val stale = r.staleRebirthEnvelope("8167" to 1_700_000_000_000L, "暂时取不到最新的转生码")
        assertFalse("stale 旧值不得伪装成成功", stale.getBoolean("ok"))
        assertTrue("必须带 stale 标记供前端区分", stale.getBoolean("stale"))
        assertTrue(stale.getBoolean("cached"))
        assertEquals("stale", stale.getString("reason"))
        assertEquals("8167", stale.getString("code"))
        assertTrue(stale.getString("message").isNotEmpty())

        // 没有任何旧值时：只有错误信封，不能带 code
        val none = r.staleRebirthEnvelope(null, "暂时取不到转生码")
        assertFalse(none.getBoolean("ok"))
        assertEquals("error", none.getString("reason"))
        assertFalse(none.has("code"))
        assertFalse(none.has("stale"))
    }

    @Test
    fun callAuthNormalized() {
        val remote = FakeRemote()
        val r = router(remote)
        val sid = loginFor(r, remote)
        remote.postCalls.clear()
        remote.postHandler = { _, _, _ -> 403 to JSONObject().put("message", "请先登录") }
        val res = r.handle(req("POST", "/api/call", body = """{"endpoint":"getUserInfo"}""", cookie = "tg_session=$sid"))
        // 2026-12-11：泛泛「请先登录」（无过期语义、无 code）带 token 也按业务失败 forbidden，
        // 不再回 401 / 不再登出；站点原文被替换成中性文案。
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertFalse(out.getBoolean("ok"))
        assertEquals(403, out.getInt("status"))
        assertEquals("forbidden", out.getString("reason"))
        assertEquals("操作没有成功，请稍后重试", out.getString("message"))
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
        // 3.3.4 BUGFIX：REST 命中作者后必须带 wp_id 并拉到文章列表（"我的发布"文章源）。
        val remote = FakeRemote()
        remote.postHandler = { path, _, _ ->
            when {
                path.startsWith("wp/v2/users/5") -> 200 to JSONObject()
                    .put("id", 5)
                    .put("name", "作者A")
                    .put("nicename", "authora")
                    .put("avatar_urls", JSONObject().put("24", "https://cdn/a24.png"))
                    .put("description", "简介")
                path.startsWith("wp/v2/posts?author=5") -> 200 to JSONArray().put(
                    JSONObject()
                        .put("id", 131699)
                        .put("link", "https://www.talkghost.com/131699.html")
                        .put("date", "2026-12-11T12:04:39")
                        .put("title", JSONObject().put("rendered", "它枕着我，睡到了后半夜"))
                        .put("excerpt", JSONObject().put("rendered", "摘要"))
                )
                path.startsWith("wp/v2/users?per_page=100") -> 200 to JSONArray()
                path.startsWith("wp/v2/categories") -> 200 to JSONArray()
                else -> 404 to JSONObject()
            }
        }
        val r = router(remote)
        val res = r.handle(req("GET", "/api/author/5"))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertTrue(out.getBoolean("ok"))
        assertEquals("作者A", out.getJSONObject("author").optString("author"))
        assertEquals("https://www.talkghost.com/author/authora", out.getJSONObject("author").optString("author_url"))
        // 3.3.4：wp_id 必须是 WP REST 的数字 id；posts 必须非空（修复前恒空）。
        assertEquals("5", out.getJSONObject("author").optString("wp_id"))
        val posts = out.getJSONArray("posts")
        assertEquals(1, posts.length())
        assertEquals("131699", posts.getJSONObject(0).optString("id"))
    }

    @Test
    fun authorSlugHtmlMergeBackfillsWpIdAndFetchesPosts() {
        // 真根因回归：user_code=dBAAxnlrp 不是 WP nicename，REST search 返回 0 条，
        // SiteSync 的 HTML 合并路径给出非 null 但 wp_id="" 的 author（旧代码走 if(author!=null)
        // 分支，posts 恒 0）。新版先统一解析 cfg.authorId=4286 → 回填 → 统一拉 9 篇。
        val page = """
            <html><head><meta property="og:title" content="黎渝的基本信息 _ 中国灵异网"></head>
            <body>
            <div class="post-user-info"><a href="https://www.talkghost.com/users/dBAAxnlrp">黎渝</a></div>
            <p class="user-bio">写故事的人</p>
            <script>{"authorId":"4286","authorBadges":{},"authorTags":[]}</script>
            </body></html>
        """.trimIndent()
        val remote = FakeRemote()
        remote.postHandler = { path, data, _ ->
            when {
                path.startsWith("wp/v2/users?search=dBAAxnlrp") -> 200 to JSONArray()
                path.startsWith("wp/v2/posts?author=4286") -> {
                    val arr = JSONArray()
                    for (i in 0 until 9) {
                        arr.put(
                            JSONObject()
                                .put("id", 131699 + i)
                                .put("link", "https://www.talkghost.com/" + (131699 + i) + ".html")
                                .put("date", "2026-12-11T12:04:39")
                                .put("title", JSONObject().put("rendered", "故事" + i))
                        )
                    }
                    200 to arr
                }
                path.startsWith("wp/v2/users?per_page=100") -> 200 to JSONArray()
                path.startsWith("wp/v2/categories") -> 200 to JSONArray()
                path == "b2/v1/getUserPublicData" -> {
                    assertEquals("4286", data!!["user_id"])
                    200 to JSONObject("""{"name":"黎渝","user_title":"","verify":0,"lv":null}""")
                }
                else -> 404 to JSONObject()
            }
        }
        remote.getHandler = { url ->
            if (url.endsWith("/users/dBAAxnlrp")) 200 to page else 404 to ""
        }
        val res = router(remote).handle(req("GET", "/api/author/dBAAxnlrp"))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertTrue(out.getBoolean("ok"))
        assertEquals("4286", out.getJSONObject("author").optString("wp_id"))
        val posts = out.getJSONArray("posts")
        assertEquals(9, posts.length())
        assertEquals("131699", posts.getJSONObject(0).optString("id"))
        assertEquals(1, remote.postCalls.count { it.path.startsWith("wp/v2/posts?author=4286") })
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
    fun authorIdentityKeepsFullLvObject() {
        // 等级契约必须与 server.py 一致：identity.lv = {vip:{...}, lv:{name,lv:'lvN'}}。
        // 只下发内层会让前端把 'lvN' 字符串当等级对象，徽章渲染成 lvNaN。
        val remote = FakeRemote()
        remote.postHandler = { path, data, _ ->
            if (path == "b2/v1/getUserPublicData") {
                assertEquals("5", data!!["user_id"])
                200 to JSONObject(
                    """{"name":"昵称X","user_title":"称号X","verify":1,"lv":{"vip":{},"lv":{"name":"通灵大师","lv":"lv3"}}}""",
                )
            } else {
                404 to JSONObject()
            }
        }
        remote.getHandler = { url ->
            if (url.endsWith("/users/slugx")) {
                200 to """<html><head><meta property="og:title" content="昵称X的基本信息 _ 中国灵异网"></head>
                    <body><script>{"authorId":"5","authorBadges":{},"authorTags":[]}</script></body></html>""".trimIndent()
            } else {
                404 to ""
            }
        }
        val r = router(remote)
        val res = r.handle(req("GET", "/api/author/slugx"))
        assertEquals(200, res.status)
        val identity = JSONObject(String(res.body, Charsets.UTF_8)).getJSONObject("identity")
        assertEquals("昵称X", identity.optString("name"))
        assertEquals("称号X", identity.optString("user_title"))
        assertEquals(1, identity.optInt("verify"))
        val lv = identity.getJSONObject("lv").getJSONObject("lv")
        assertEquals("lv3", lv.optString("lv"))
        assertEquals("通灵大师", lv.optString("name"))
    }

    @Test
    fun authorIdentityDecodesEscapedUnicodeBadgesAndTags() {
        // 真机根因：站点用户页把中文写成 \uXXXX 转义串（实测 aBwyuCuBm 的
        // "authorBadges"/"authorTags"），原生侧旧实现用正则原样下发，
        // 作者页 tag 显示成字面 `\u7ad9\u957f` 而不是「站长」。
        val remote = FakeRemote()
        remote.postHandler = { path, data, _ ->
            if (path == "b2/v1/getUserPublicData") {
                assertEquals("3", data!!["user_id"])
                200 to JSONObject("""{"name":"中国灵异网","user_title":"中国灵异网官方账号","verify":1,"lv":{"lv":{"name":"通灵学士","lv":"lv2"}}}""")
            } else {
                404 to JSONObject()
            }
        }
        remote.getHandler = { url ->
            if (url.endsWith("/users/aBwyuCuBm")) {
                // 用普通字符串 + 双反斜杠构造字面 `\uXXXX`，避免 Kotlin 编译器把它提前解码。
                200 to (
                    "<html><head><meta property=\"og:title\" content=\"中国灵异网的基本信息 _ 中国灵异网\"></head>" +
                        "<body><span id=\"userDisplayName\">中国灵异网</span><script>" +
                        "{\"authorId\":\"3\",\"authorBadges\":{\"official\":{\"type\":\"official\"," +
                        "\"name\":\"\\u4e2d\\u56fd\\u7075\\u5f02\\u7f51\\u5b98\\u65b9\\u8d26\\u53f7\"," +
                        "\"display\":\"\\u4e2d\\u56fd\\u7075\\u5f02\\u7f51\\u5b98\\u65b9\\u8d26\\u53f7\"," +
                        "\"title\":\"\\u5b98\\u65b9\\u8d26\\u53f7\\u8ba4\\u8bc1\",\"official\":true}}," +
                        "\"authorTags\":[{\"key\":\"owner\",\"source\":\"manual\",\"name\":\"\\u7ad9\\u957f\"," +
                        "\"color\":\"#ef4444\",\"desc\":\"\\u7ad9\\u70b9\\u7ad9\\u957f\"}],\"badgeText\":\"\"}" +
                        "</script></body></html>"
                    )
            } else {
                404 to ""
            }
        }
        val r = router(remote)
        val res = r.handle(req("GET", "/api/author/aBwyuCuBm"))
        assertEquals(200, res.status)
        val identity = JSONObject(String(res.body, Charsets.UTF_8)).getJSONObject("identity")
        assertEquals("中国灵异网官方账号", identity.optString("badgeName"))
        val tags = identity.getJSONArray("tags")
        assertEquals(1, tags.length())
        // identity.tags 必须与 server.py._author_tags 同形：[{name,color,desc}]。
        // 旧实现只回字符串数组（optString(0)=="站长"），丢掉 color/desc；「我的」页
        // .tg-badge--tag 是白字靠 color 做黑底，丢色后真机浅色主题下勋章看不见。
        val tag0 = tags.getJSONObject(0)
        assertEquals("站长", tag0.optString("name"))
        assertEquals("#ef4444", tag0.optString("color"))
        assertEquals("站点站长", tag0.optString("desc"))
        assertEquals("中国灵异网", identity.optString("name"))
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
    fun appVersionKeepsLocalApkSourceAgainstStaleRemote() {
        // 本地锁定 GitHub 主源 + COS 兜底；远端 COS version.json 仍是旧 apkUrl，
        // 合并后不得覆盖本地源策略，否则默认下载会悄悄走回 COS。
        val localMeta = """{"version":"3.4.7","versionCode":30407,"remoteUrl":"https://cdn.example/version.json","apkUrl":"https://github.com/willowgslf-lgtm/talkghost/releases/latest/download/app-release.apk","fallbackApkUrl":"https://cos.example/app-3.4.7.bin","size":137841894}"""
        val static = MapStatic(mapOf("update/version.json" to ("application/json" to localMeta)))
        val remote = FakeRemote()
        remote.getHandler = { 404 to "" }
        remote.postHandler = { _, _, _ ->
            200 to JSONObject("""{"version":"3.4.7","versionCode":30407,"apkUrl":"https://cos.example/app-3.4.6.bin","size":137834018}""")
        }
        val r = Router(remote, Sessions(), static)
        val out = JSONObject(String(r.handle(req("GET", "/api/app/version")).body, Charsets.UTF_8))
        assertEquals(
            "https://github.com/willowgslf-lgtm/talkghost/releases/latest/download/app-release.apk",
            out.optString("apkUrl"),
        )
        assertEquals("https://cos.example/app-3.4.7.bin", out.optString("fallbackApkUrl"))
        // 元数据（size）仍取远端最新值：只锁源，不锁版本信息。
        assertEquals(137834018L, out.optLong("size"))
    }

    @Test
    fun appVersionRemoteMergeKeepsBgDownloadEnabledSwitch() {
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
            200 to JSONObject(
                """{"version":"3.0.2","versionCode":5,"apkUrl":"https://cdn/app.apk","bgDownloadEnabled":false}""",
            )
        }
        val r = Router(remote, Sessions(), static)
        val out = JSONObject(String(r.handle(req("GET", "/api/app/version")).body, Charsets.UTF_8))
        // 云端应急开关必须原样透传到前端 meta，前端才能强制回退 save-apk。
        assertEquals(false, out.optBoolean("bgDownloadEnabled", true))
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

    // ---------- 后台下载适配器注入后的 Router 契约回归 ----------

    @Test
    fun bgAdapterKeepsRouterContract() {
        // 模拟系统 DownloadManager 适配器的九方法行为（Router 一行不改）
        class FakeBgAdapter : BgDownloader {
            val target = File.createTempFile("tg-bg-fake", ".apk").also { it.deleteOnExit() }
            val rows = mutableMapOf<Long, BgStatus>()
            var enqueued = 0
            var activeId: Long? = null
            var activeSource: String? = null

            override fun targetFile(version: String): File = target
            override fun findActive(sourceUrl: String): Long? =
                if (activeSource == sourceUrl) 1000L else null
            override fun enqueue(sourceUrl: String, version: String, title: String, desc: String): Long {
                enqueued += 1
                activeSource = sourceUrl
                activeId = 1000L
                rows[1000L] = BgStatus(BgStates.RUNNING, -1, 0L, 100L, name = "talkghost-3.4.3.apk")
                return 1000L
            }
            override fun status(id: Long, version: String): BgStatus =
                rows[id] ?: BgStatus(BgStates.MISSING)
            override fun statusForVersion(version: String): BgStatus =
                rows[1000L] ?: BgStatus(BgStates.MISSING)
            override fun activeIdForVersion(version: String): Long? = activeId
            override fun cancel(id: Long) { rows.remove(id); activeId = null }
            override fun clearTarget(version: String) { target.delete() }
            override fun remember(version: String, id: Long) { activeId = id }
        }

        val metaJson = """{"version":"3.4.3","versionCode":30403,"apkUrl":"https://example.com/talkghost-3.4.3.apk","size":100,"sha256":""}"""
        val static = MapStatic(mapOf("update/version.json" to ("application/json" to metaJson)))
        val fake = FakeBgAdapter()
        val r = Router(FakeRemote(), Sessions(), static, bgDownloader = fake)

        val start = JSONObject(String(r.handle(req("GET", "/api/app/download-bg")).body, Charsets.UTF_8))
        assertTrue(start.getBoolean("ok"))
        assertFalse(start.getBoolean("cached"))
        assertFalse(start.getBoolean("reused"))
        assertEquals(1000L, start.getLong("downloadId"))
        assertEquals(1, fake.enqueued)

        // 三重去重 ②：activeIdForVersion 命中即复用，不重复 enqueue
        val second = JSONObject(String(r.handle(req("GET", "/api/app/download-bg")).body, Charsets.UTF_8))
        assertTrue(second.getBoolean("reused"))
        assertEquals(1000L, second.getLong("downloadId"))
        assertEquals(1, fake.enqueued)

        // running 进度恒 [0,99]；total 未知为 -1
        fake.rows[1000L] = BgStatus(BgStates.RUNNING, 180, 180L, 100L, name = "talkghost-3.4.3.apk")
        val clamped = JSONObject(String(r.handle(req("GET", "/api/app/download-status", query = "id=1000")).body, Charsets.UTF_8))
        assertEquals(99, clamped.getInt("progress"))
        fake.rows[1000L] = BgStatus(BgStates.RUNNING, -1, 10L, -1L, name = "talkghost-3.4.3.apk")
        val unknown = JSONObject(String(r.handle(req("GET", "/api/app/download-status", query = "id=1000")).body, Charsets.UTF_8))
        assertEquals(-1, unknown.getInt("progress"))
        assertEquals(-1L, unknown.getLong("total"))

        // success 必须经 apkFileValid 才 verified；同一把尺子（size 容差 + sha）
        fake.target.writeBytes(ByteArray(100) { 1 })
        fake.rows[1000L] = BgStatus(
            BgStates.SUCCESS, 100, 100L, 100L, name = "talkghost-3.4.3.apk",
        )
        val success = JSONObject(String(r.handle(req("GET", "/api/app/download-status", query = "id=1000")).body, Charsets.UTF_8))
        assertEquals(100, success.getInt("progress"))
        assertTrue(success.getBoolean("verified"))
    }

    // ---------- TODOS T03：GET /api/app/features 灰度配置（与 server.py 镜像） ----------

    private fun featuresVersionJson(): String =
        """{"version":"3.4.6","versionCode":30406,"remoteUrl":"https://cdn.example.com/talkghost/update/version.json"}"""

    @Test
    fun appFeaturesRemoteSuccess() {
        val remote = FakeRemote()
        remote.postHandler = { url, _, _ ->
            assertEquals("https://cdn.example.com/talkghost/update/features.json", url)
            200 to JSONObject("""{"schema":1,"enabled":true,"globalDefault":false,"features":{}}""")
        }
        val static = MapStatic(mapOf("update/version.json" to ("application/json" to featuresVersionJson())))
        val res = Router(remote, Sessions(), static).handle(req("GET", "/api/app/features"))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertTrue(out.getBoolean("ok"))
        assertEquals("remote", out.getString("source"))
        assertEquals(1, out.getJSONObject("data").getInt("schema"))
        assertEquals(1, remote.postCalls.size)
    }

    @Test
    fun appFeaturesFailureSoftNull() {
        val remote = FakeRemote()
        remote.postHandler = { _, _, _ -> 502 to JSONObject().put("message", "offline") }
        val static = MapStatic(mapOf("update/version.json" to ("application/json" to featuresVersionJson())))
        val res = Router(remote, Sessions(), static).handle(req("GET", "/api/app/features"))
        assertEquals(200, res.status)
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertTrue(out.getBoolean("ok"))
        assertTrue(out.isNull("data"))
        assertEquals("none", out.getString("source"))
        assertEquals(0L, out.getLong("fetchedAt"))
    }

    @Test
    fun appFeaturesBadSchemaFallsBackToBundled() {
        val remote = FakeRemote()
        remote.postHandler = { _, _, _ -> 200 to JSONObject("""{"schema":2,"enabled":true}""") }
        val static = MapStatic(mapOf(
            "update/version.json" to ("application/json" to featuresVersionJson()),
            "update/features.json" to ("application/json" to """{"schema":1,"enabled":false,"features":{}}"""),
        ))
        val res = Router(remote, Sessions(), static).handle(req("GET", "/api/app/features"))
        val out = JSONObject(String(res.body, Charsets.UTF_8))
        assertEquals(200, res.status)
        assertEquals("local", out.getString("source"))
        assertEquals(1, out.getJSONObject("data").getInt("schema"))
    }

    @Test
    fun appFeaturesTtlCache() {
        val remote = FakeRemote()
        remote.postHandler = { _, _, _ -> 200 to JSONObject("""{"schema":1,"enabled":true,"features":{}}""") }
        val static = MapStatic(mapOf("update/version.json" to ("application/json" to featuresVersionJson())))
        val r = Router(remote, Sessions(), static)
        val first = JSONObject(String(r.handle(req("GET", "/api/app/features")).body, Charsets.UTF_8))
        val second = JSONObject(String(r.handle(req("GET", "/api/app/features")).body, Charsets.UTF_8))
        assertEquals("remote", first.getString("source"))
        assertEquals(1, remote.postCalls.size)   // 第二次命中 5min 缓存，不再拉远端
        assertEquals(first.getLong("fetchedAt"), second.getLong("fetchedAt"))
    }
}
