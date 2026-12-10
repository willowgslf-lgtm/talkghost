package com.talkghost.reader.proxy

import java.net.URLDecoder
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * b2/v1 请求体编码测试。
 *
 * 背景（2026-12-10 实测）：站点写接口（topicVote / commentSubmit / insertCircleTopic /
 * joinCircle）读的是 PHP `$_POST`，只解析 application/x-www-form-urlencoded。
 * 同一组参数用 form 与 JSON 分别请求，站点回到完全不同的业务分支
 * （form → circle_error「请先登录」/ 正常；JSON → user_error「操作频次过高」，即参数全丢），
 * 所以点赞/发帖一直「点了没反应」。这里锁定 form 编码的展开语义。
 */
class JsonUtilTest {

    /** 键值对 → Map，避免依赖 JSONObject 的键顺序。 */
    private fun pairsMap(o: JSONObject): Map<String, String> = JsonUtil.toFormPairs(o).toMap()

    /** 把 form 字符串拆回 Map（键值都做过 URL 编码，这里解码还原）。 */
    private fun parseForm(form: String): Map<String, String> {
        val out = LinkedHashMap<String, String>()
        if (form.isEmpty()) return out
        for (part in form.split("&")) {
            if (part.isEmpty()) continue
            val idx = part.indexOf('=')
            val k = if (idx >= 0) part.substring(0, idx) else part
            val v = if (idx >= 0) part.substring(idx + 1) else ""
            out[URLDecoder.decode(k, "UTF-8")] = URLDecoder.decode(v, "UTF-8")
        }
        return out
    }

    @Test
    fun flatScalarsUseFormEncoding() {
        val body = JSONObject()
            .put("topic_id", 131334)
            .put("index", 0)
            .put("orderBy", "DESC")
            .put("comment_post_ID", "131334")
        val form = JsonUtil.toFormBody(body)
        val parsed = parseForm(form)
        // 点赞接口的真实参数形态：topic_id=131334&index=0
        assertEquals("131334", parsed["topic_id"])
        assertEquals("0", parsed["index"])
        assertEquals("DESC", parsed["orderBy"])
        assertEquals("131334", parsed["comment_post_ID"])
        // 必须是 form 编码，不能残留 JSON 的花括号/引号
        assertFalse("form body 不应包含 JSON 语法：" + form, form.contains("{"))
        assertFalse("form body 不应包含 JSON 语法：" + form, form.contains("\""))
        assertEquals(3, form.count { it == '&' })
    }

    @Test
    fun nestedObjectUsesPhpArraySyntax() {
        // 站点发帖的图片参数就这样嵌套：img[imgUrl]=...&img[imgId]=...
        val img = JSONObject()
            .put("imgUrl", "https://cdn.example.com/a.webp")
            .put("imgId", 42)
        val body = JSONObject().put("img", img)
        val parsed = pairsMap(body)
        assertEquals("https://cdn.example.com/a.webp", parsed["img[imgUrl]"])
        assertEquals("42", parsed["img[imgId]"])
        assertFalse("不应把嵌套对象 toString 成 JSON 塞进一个字段", parsed.containsKey("img"))

        val form = parseForm(JsonUtil.toFormBody(body))
        assertEquals("https://cdn.example.com/a.webp", form["img[imgUrl]"])
        assertEquals("42", form["img[imgId]"])
    }

    @Test
    fun arrayUsesBracketSyntax() {
        val body = JSONObject().put("tags", JSONArray().put("a").put("b"))
        // 同名键 Map 会互相覆盖，这里用原始列表断言「两条都在且都是 tags[] 语法」
        val pairs = JsonUtil.toFormPairs(body).filter { it.first == "tags[]" }.map { it.second }
        assertEquals(listOf("a", "b"), pairs)
        assertFalse("数组不应被 toString 成 JSON 塞进一个字段", pairsMap(body).containsKey("tags"))
    }

    @Test
    fun booleansKeptAsJsonSemantics() {
        val body = JSONObject().put("ok", true).put("off", false).put("nothing", JSONObject.NULL)
        val parsed = pairsMap(body)
        assertEquals("true", parsed["ok"])
        assertEquals("false", parsed["off"])
        assertEquals("", parsed["nothing"])
    }

    @Test
    fun emptyBodyProducesEmptyForm() {
        assertEquals("", JsonUtil.toFormBody(JSONObject()))
        assertTrue(JsonUtil.toFormPairs(JSONObject()).isEmpty())
        assertEquals("", JsonUtil.toFormBody(null))
    }

    @Test
    fun chineseAndSpaceAreUrlEncoded() {
        val body = JSONObject().put("comment", "夜里 有人喊我")
        val form = JsonUtil.toFormBody(body)
        // 编码后不得出现原始中文/空格（值可能用 %20 或 +，两种都是合法 form 编码）
        assertFalse(form, form.contains(" "))
        assertFalse(form, form.contains("夜里"))
        assertEquals("夜里 有人喊我", parseForm(form)["comment"])
    }

    @Test
    fun doubleIntegerKeepsIntegerForm() {
        // 站点 id 有时是 131334.0（JS 数字被序列化成浮点），必须发 131334 而不是 131334.0
        val body = JSONObject().put("index", 3.0)
        assertEquals("3", pairsMap(body)["index"])
    }
}
