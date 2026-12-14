package com.talkghost.reader.proxy

/**
 * 站点 WP 登录 cookie 铸造（Q1-L2，唯一可用的真实日历数据源）。
 *
 * 背景（已实测）：站点 `/mission/today?sm=YYYY-MM` 的 SSR 只认 WordPress 登录 cookie，
 * JWT Bearer 与 `b2_token` cookie 都拿不到格子（主理人 curl 实测 b2_token 返回 0 格）。
 * 因此密码登录成功后，趁手里还有 username/password，best-effort 走一次 wp-login.php，
 * 把 `wordpress_logged_in_*` 存进 [Sessions.Entry.wpCookies]，供 /api/calendar 携带。
 *
 * 硬约束：
 * - 密码只在本次 POST 请求体中出现，不落盘、不写日志、不写测试 fixture；
 * - 全程 try/catch 吞异常，铸造失败返回空串，绝不影响正常登录；
 * - QQ 登录无密码，走不了这里，日历如实走 L3 `available:false`。
 */
object SiteAuth {

    private const val LOGIN_PATH = "/wp-login.php"
    private const val TEST_COOKIE = "wordpress_test_cookie=WP Cookie check"

    /**
     * 铸造 WP 登录 cookie 串（可直接作为 `Cookie:` 头）。
     * @return 形如 `wordpress_logged_in_xxx=...; wordpress_xxx=...`；失败返回空串。
     */
    fun mintWpCookies(username: String, password: String, remote: RemoteFetcher): String {
        if (username.isEmpty() || password.isEmpty()) return ""
        return try {
            val loginUrl = SiteConfig.SITE + LOGIN_PATH

            // 1) 先匿名 GET wp-login.php 取 wordpress_test_cookie（站点要求 testcookie=1 时带上）。
            val first = remote.fetchPage(loginUrl, null)
            val jar = ArrayList<String>()
            collectCookies(first.setCookies, jar)
            val jarHeader = if (jar.isEmpty()) TEST_COOKIE else cookieHeader(jar)

            // 2) 带 jar POST 账号密码；表单编码与站点 wp-login.php 原生提交一致。
            val fields = linkedMapOf(
                "log" to username,
                "pwd" to password,
                "wp-submit" to "Log In",
                "redirect_to" to SiteConfig.SITE + "/wp-admin/",
                "testcookie" to "1",
            )
            val second = remote.postFormPage(loginUrl, fields, jarHeader)

            // 3) 只保留真正代表登录态的 wordpress_* cookie，剔除 test cookie。
            //    成功判据按 cookie 名（必须拿到 wordpress_logged_in_*），不按 HTTP 状态码：
            //    wp-login.php 成功是 302，postFormPage 已关闭自动跟随以保留 Set-Cookie（QA BUG-3）。
            val out = ArrayList<String>()
            collectCookies(second.setCookies, out)
            val loggedIn = out.filter { it.substringBefore("=").trim().startsWith("wordpress_logged_in_", true) }
            if (loggedIn.isEmpty()) return ""
            val logged = out.filter { pair ->
                val name = pair.substringBefore("=").trim()
                (name.startsWith("wordpress_logged_in_", true) || name.startsWith("wordpress_", true)) &&
                    !name.equals("wordpress_test_cookie", true)
            }
            logged.joinToString("; ")
        } catch (_: Throwable) {
            // best-effort：任何异常都不影响登录主链路
            ""
        }
    }

    /** 从 Set-Cookie 头里抽出 `name=value` 部分（头里还可能带 Path/HttpOnly/Expires）。 */
    private fun collectCookies(headers: List<String>, out: MutableList<String>) {
        for (header in headers) {
            val pair = header.substringBefore(";").trim()
            if (pair.isEmpty() || '=' !in pair) continue
            val name = pair.substringBefore("=").trim()
            if (name.isEmpty()) continue
            // 去重：同名 cookie 保留最后一次（站点登录成功会覆盖 test cookie）。
            out.removeAll { it.substringBefore("=").trim().equals(name, true) }
            out.add(pair)
        }
    }

    private fun cookieHeader(cookies: List<String>): String = cookies.joinToString("; ")
}
