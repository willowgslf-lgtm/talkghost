package com.talkghost.reader

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.webkit.CookieManager
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity

/**
 * 网页版 QQ 登录（全流程留在 App 内 WebView，不交给手机 QQ App）。
 *
 * 机制：独立 Activity 内嵌全屏 WebView 加载 talkghost.com 自身页面，
 * 用户点站点自己的「QQ 登录」完成密码 / 扫码授权。站点前端主程序把登录
 * 凭证写在 Cookie `b2_token`（Bearer JWT），授权完成后由本 Activity 从
 * [CookieManager] 读出，通过 [Intent] 回传给 MainActivity，再交给本地代理
 * `/api/loginWithToken` 建立全 App 登录态。
 *
 * 为什么必须挡住「拉起手机 QQ」（真机录屏 + 站点页面源码双重实证）：
 * - 站点 QQ 入口（见 android/app/src/test/resources/fixtures/article_page.html
 *   里 b2_global.oauth.qq.url）是：
 *   https://graph.qq.com/oauth2.0/authorize?client_id=101994952&...&
 *   redirect_uri=https%3A%2F%2Fwww.talkghost.com%2Fopen%3Ftype%3Dqq
 *   redirect_uri 是站点自己的 HTTPS 地址，**不是本 App 的自定义 scheme**；
 * - 真机录屏第 7 秒证实 QQ 移动页会主动弹「打开 QQ 应用」并 intent:// 拉起 QQ；
 *   QQ 授权完只能把上述 HTTPS 回调交给【系统浏览器】落地，b2_token 因而种在
 *   浏览器 CookieJar，与本 App WebView 的 CookieManager 不共享 → 本 Activity
 *   永远读不到，登录必失败；
 * - 所以强制 PC 展示（display=page）+ 桌面 UA，让扫码 / 密码全流程都在本
 *   WebView 内跑完，cookie 才落在可读取的域里；遇到拉起 QQ 的 intent 一律
 *   拦截并提示用户改用页面内扫码 / 密码。
 *
 * 其余约束：
 * - talkghost.com / graph.qq.com / *.qq.com 域内跳转交给 WebView 自己加载；
 * - 异步 Set-Cookie + 302 跳转链导致 cookie 落地时机不定，故轮询读取；
 * - 用户返回 / 超时未拿到 token 一律 RESULT_CANCELED，主界面不弹错。
 */
class QqLoginActivity : AppCompatActivity() {

    companion object {
        /** 回传 b2_token 的 Intent extra key。 */
        const val EXTRA_B2_TOKEN = "b2_token"

        private const val SITE_HOST = "talkghost.com"
        private const val COOKIE_NAME = "b2_token"
        private const val DESKTOP_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
                "(KHTML, like Gecko) Chrome/120.0 Safari/537.36"
        /** 轮询间隔 400ms × 20 次 = 8 秒超时。 */
        private const val POLL_INTERVAL_MS = 400L
        private const val POLL_TIMES = 20
    }

    private lateinit var webView: WebView
    private val handler = Handler(Looper.getMainLooper())
    private var pollRunnable: Runnable? = null
    private var finished = false
    private var pollCount = 0
    /** 当前停在 QQ 授权页时暂停轮询与超时：输密码 / 扫码需要时间。 */
    private var onAuthPage = false
    /** 拉起 QQ 的提示只弹一次，避免页面反复 intent:// 时刷屏。 */
    private var qqLaunchToastShown = false

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        title = "QQ 登录"
        supportActionBar?.hide()

        webView = WebView(this)
        setContentView(webView)

        webView.settings.apply {
            javaScriptEnabled = true
            // B2 主题用 localStorage/sessionStorage 保存主题与授权中间态，缺了会白屏。
            domStorageEnabled = true
            loadsImagesAutomatically = true
            userAgentString = DESKTOP_UA
            setSupportMultipleWindows(false)
        }
        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(webView, true)
        // 每次进入都清掉上次的 b2_token：避免失效旧凭证被轮询立刻读回、挡住重新授权。
        // 只删这一个 cookie，不影响站点其它会话 cookie。
        cookieManager.setCookie(
            "https://www.$SITE_HOST/",
            "$COOKIE_NAME=; Path=/; Max-Age=0; Domain=$SITE_HOST",
        )

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, url: String?): Boolean {
                val target = url ?: return true
                val uri = runCatching { Uri.parse(target) }.getOrNull() ?: return true
                when (uri.scheme?.lowercase()) {
                    "http", "https" -> {
                        val host = uri.host.orEmpty().lowercase()
                        if (host == "graph.qq.com" &&
                            (uri.path ?: "").startsWith("/oauth2.0/authorize")
                        ) {
                            // 站点入口没带 display 参数，QQ 会按设备判定展示样式；
                            // 移动样式正是录屏里「打开 QQ 应用」的源头。强制 page 展示，
                            // 让扫码 / 密码流程留在本 WebView（只动 display，不动 state/redirect_uri）。
                            if (view == null) return true
                            val forced = forcePcDisplay(target)
                            if (forced != target) {
                                view.loadUrl(forced)
                                return true
                            }
                        }
                        // 白名单域内跳转：WebView 自己加载，返回 false。
                        return !isAllowedHost(host)
                    }
                    else -> {
                        // 录屏第 7 秒的「打开 QQ 应用」就是 intent:// 拉起 com.tencent.mobileqq。
                        // 技术上 startActivity 能唤起，但 redirect_uri 是站点 HTTPS 回调，
                        // QQ 完成后在系统浏览器落地，b2_token 不进本 WebView → 登录必失败。
                        // 因此明确拦截，并一次性地引导用户在页面内扫码 / 输密码。
                        if (isQqLaunchIntent(target) && !qqLaunchToastShown) {
                            qqLaunchToastShown = true
                            Toast.makeText(
                                this@QqLoginActivity,
                                "请在页面内扫码或输入密码完成 QQ 登录",
                                Toast.LENGTH_LONG,
                            ).show()
                        }
                        // market:// / 其它无关应用同样拦截，绝不跳出授权链路。
                        return true
                    }
                }
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                val host = url?.let { runCatching { Uri.parse(it).host }.getOrNull() }.orEmpty().lowercase()
                if (isSiteHost(host)) {
                    // 回到站点页（通常是授权完成后的 302 链）：重启 8s 窗口并立刻轮询。
                    onAuthPage = false
                    pollCount = 0
                    startPolling()
                } else {
                    // QQ 授权页：暂停轮询与超时，等用户完成密码 / 扫码。
                    onAuthPage = true
                    cancelPolling()
                }
            }
        }

        webView.loadUrl("https://www.$SITE_HOST/")
        // 立即启动：覆盖「落地页已是登录态」以及 cookie 在首帧前就写入的情况。
        startPolling()
    }

    private fun isSiteHost(host: String): Boolean =
        host == SITE_HOST || host.endsWith(".$SITE_HOST")

    private fun isAllowedHost(host: String): Boolean =
        isSiteHost(host) || host == "graph.qq.com" || host == "qq.com" || host.endsWith(".qq.com")

    /**
     * QQ 授权入口强制 PC 展示（page = 官方 PC 页，含二维码 / 密码登录）。
     * 只增改 display 参数，绝不改动 client_id / state / redirect_uri：
     * 移动展示页会主动 intent:// 拉起手机 QQ，回调落系统浏览器后本 WebView 读不到 cookie。
     */
    private fun forcePcDisplay(url: String): String {
        val displayPattern = Regex("([?&])display=[^&]*", RegexOption.IGNORE_CASE)
        if (displayPattern.containsMatchIn(url)) {
            return url.replace(displayPattern) { match -> match.groupValues[1] + "display=page" }
        }
        val separator = if (url.contains("?")) "&" else "?"
        return url + separator + "display=page"
    }

    /** 是否为「拉起手机 QQ」的 intent（真机录屏第 7 秒那条），仅用于一次性引导提示。 */
    private fun isQqLaunchIntent(url: String): Boolean {
        val lower = url.lowercase()
        return lower.contains("com.tencent.mobileqq") ||
            lower.contains("com.tencent.qqlite") ||
            lower.startsWith("tencent://") ||
            (lower.startsWith("intent:") && (lower.contains("qq") || lower.contains("tencent")))
    }

    /**
     * 从 WebView CookieManager 读 b2_token。
     * 按 `;` 分段精确匹配键名，避免把同名的子串（如 `x_b2_token`）误当凭证。
     * 只做内存传递，不打印、不落盘。
     */
    private fun readB2Token(): String? {
        val cookie = try {
            CookieManager.getInstance().getCookie("https://www.$SITE_HOST/")
        } catch (_: Exception) {
            null
        } ?: return null
        for (part in cookie.split(";")) {
            val idx = part.indexOf('=')
            if (idx <= 0) continue
            if (part.substring(0, idx).trim() == COOKIE_NAME) {
                return part.substring(idx + 1).trim().ifEmpty { null }
            }
        }
        return null
    }

    /** 站点页上 400ms 一次轮询，命中 token 即回传；8 秒未命中提示并取消。QQ 授权页暂停。 */
    private fun startPolling() {
        if (finished || onAuthPage) return
        if (pollRunnable != null) {
            // 已在轮询：只重置超时窗口，不再重复投递 Runnable。
            pollCount = 0
            return
        }
        pollCount = 0
        val task = object : Runnable {
            override fun run() {
                if (finished) return
                pollCount += 1
                val token = readB2Token()
                if (!token.isNullOrEmpty()) {
                    deliver(token)
                    return
                }
                if (pollCount >= POLL_TIMES) {
                    Toast.makeText(this@QqLoginActivity, "未检测到登录，请重试", Toast.LENGTH_SHORT).show()
                    finishCanceled()
                    return
                }
                pollRunnable = this
                handler.postDelayed(this, POLL_INTERVAL_MS)
            }
        }
        pollRunnable = task
        handler.postDelayed(task, POLL_INTERVAL_MS)
    }

    /** 命中凭证：RESULT_OK + token，主界面负责建会话。 */
    private fun deliver(token: String) {
        finished = true
        cancelPolling()
        setResult(Activity.RESULT_OK, Intent().putExtra(EXTRA_B2_TOKEN, token))
        finish()
    }

    /** 超时 / 用户取消：不回传 token，主界面不弹错、不广播 auth-lost。 */
    private fun finishCanceled() {
        finished = true
        cancelPolling()
        setResult(Activity.RESULT_CANCELED)
        finish()
    }

    private fun cancelPolling() {
        pollRunnable?.let { handler.removeCallbacks(it) }
        pollRunnable = null
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        finishCanceled()
        super.onBackPressed()
    }

    override fun onDestroy() {
        // 未走到 deliver 就销毁（系统回收 / 上滑关闭）时也要置为取消，绝不回传半成品 token。
        if (!finished) setResult(Activity.RESULT_CANCELED)
        finished = true
        cancelPolling()
        super.onDestroy()
    }
}
