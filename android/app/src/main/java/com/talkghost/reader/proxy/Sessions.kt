package com.talkghost.reader.proxy

import android.content.SharedPreferences
import org.json.JSONObject
import java.security.SecureRandom
import java.util.concurrent.ConcurrentHashMap

/**
 * 会话存储：JWT 只存在本机（密码永不落盘），默认保留 30 天。
 *
 * 与 Python 代理（server.py）保持一致：
 * - 有效期 30 天（TTL = 30 * 86400）；
 * - 传入 [prefs] 时把会话表持久化到 SharedPreferences，App 进程结束再打开仍保持登录；
 * - 不传 [prefs] 时退化为纯内存（单元测试用），行为与旧版一致。
 */
class Sessions(
    private val clock: () -> Long = { System.currentTimeMillis() / 1000 },
    private val prefs: SharedPreferences? = null,
) {

    /**
     * @param wpCookies 登录时由 SiteAuth 铸造的 WordPress 登录 cookie（日历 SSR 唯一可用凭证）。
     *   默认值保证现有 `Entry(token, user, ts)` 调用与 JVM 单测零改动；QQ 登录无密码时为空串。
     */
    class Entry(
        val token: String,
        val user: JSONObject,
        val ts: Long,
        val wpCookies: String = "",
    ) {
        val expiresAt: Long get() = ts + TTL
    }

    companion object {
        /** 30 天：登录后 30 天内免登录 */
        const val TTL: Long = 30L * 86400

        /** Cookie 的 Max-Age（秒）；没有它，WebView 进程结束会话就丢了 */
        const val COOKIE_MAX_AGE: Long = TTL

        private const val PREF_KEY = "sessions_json"
    }

    private val map = ConcurrentHashMap<String, Entry>()
    private val random = SecureRandom()

    init {
        restore()
    }

    /** 清理超过 30 天的会话（对齐 server.py 的 cleanup_sessions）。 */
    fun cleanup() {
        val now = clock()
        var changed = false
        val it = map.entries.iterator()
        while (it.hasNext()) {
            val e = it.next()
            if (now - e.value.ts > TTL) {
                it.remove()
                changed = true
            }
        }
        if (changed) persistQuiet()
    }

    fun get(sid: String?): Entry? {
        if (sid == null) return null
        val e = map[sid] ?: return null
        if (clock() - e.ts > TTL) {
            map.remove(sid)
            persistQuiet()
            return null
        }
        return e
    }

    fun put(sid: String, entry: Entry) {
        map[sid] = entry
        persistQuiet()
    }

    fun remove(sid: String?) {
        if (sid != null && map.remove(sid) != null) persistQuiet()
    }

    /** 对齐 secrets.token_urlsafe(24)：24 随机字节 → 32 字符 base64url（无填充）。 */
    fun newSid(): String {
        val bytes = ByteArray(24)
        random.nextBytes(bytes)
        return JsonUtil.base64UrlEncode(bytes)
    }

    /** 从 Cookie 头解析 tg_session。 */
    fun cookieSid(cookieHeader: String?): String? {
        if (cookieHeader.isNullOrEmpty()) return null
        for (part in cookieHeader.split(";")) {
            val idx = part.indexOf('=')
            if (idx <= 0) continue
            if (part.substring(0, idx).trim() == "tg_session") {
                return part.substring(idx + 1).trim()
            }
        }
        return null
    }

    // ---------- 持久化 ----------

    private fun restore() {
        val p = prefs ?: return
        val raw = try {
            p.getString(PREF_KEY, null)
        } catch (_: Exception) {
            null
        } ?: return
        try {
            val root = JSONObject(raw)
            val now = clock()
            var dropped = 0
            for (sid in root.keys()) {
                val o = root.optJSONObject(sid) ?: continue
                val token = o.optString("token")
                val user = o.optJSONObject("user") ?: JSONObject()
                val ts = o.optLong("ts")
                if (token.isEmpty() || ts <= 0 || now - ts > TTL) {
                    dropped++
                    continue
                }
                map[sid] = Entry(token, user, ts, o.optString("wpCookies"))
            }
            if (dropped > 0) persistQuiet()
        } catch (_: Exception) {
            // 存储损坏：当作没有会话，不影响启动
        }
    }

    private fun persistQuiet() {
        val p = prefs ?: return
        try {
            val root = JSONObject()
            for ((sid, e) in map) {
                root.put(sid, JSONObject().apply {
                    put("token", e.token)
                    put("user", e.user)
                    put("ts", e.ts)
                    put("wpCookies", e.wpCookies)
                })
            }
            p.edit().putString(PREF_KEY, root.toString()).apply()
        } catch (_: Exception) {
            // 写失败（只读/配额）不影响请求；后续请求会再次尝试
        }
    }
}
