package com.talkghost.reader

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.getcapacitor.BridgeActivity
import com.getcapacitor.CapConfig
import com.talkghost.reader.proxy.ApkInstaller
import com.talkghost.reader.proxy.TalkGhostProxy
import org.json.JSONObject

/**
 * 主界面：把 WebView 指向内嵌代理（http://127.0.0.1:<随机端口>/）。
 *
 * 机制（基于 Capacitor 9 源码验证）：
 * - Bridge 在 load() 时读取 CapConfig.serverUrl 作为 appUrl 并 webView.loadUrl(appUrl)；
 * - serverUrl 非空时 WebViewLocalServer 不再本地接管该 origin（isMainUrl=false），
 *   请求走真实网络栈直达本进程内的 Socket 代理；
 * - 页面与 /api/… 同源（同一 host:port），无跨域、无混合内容问题。
 *
 * 密码安全：页面 fetch('/api/login') 只经本进程代理直达 talkghost.com，
 * 不经过任何第三方云服务器；JWT 仅存代理进程内存。
 *
 * 状态栏 / 导航栏避让（edge-to-edge）：
 *   targetSdk 36 起系统强制 edge-to-edge，WebView 会画到状态栏 / 导航栏下面；
 *   WebView 旧版本里 env(safe-area-inset-*) 恒为 0，新版本可能拿到真实值，
 *   因此 CSS 侧用 --safe-top / --safe-bottom 统一取两者较大值并夹上限。
 *   旧实现用 webView.setPadding() —— 对 WebView 内容绘制无效（WebView 内容是
 *   独立绘制的，不受 view padding 影响），顶栏因此被通知栏压住。
 *   现改为：读取系统 windowInsets 的 top/bottom，【px 除以 density 转成 dp】后，
 *   通过 evaluateJavascript 注入 --sat / --sab 两个 CSS 变量到 :root；
 *   页面在 :root 统一定义 --safe-top / --safe-bottom（取 env() 与注入值的较大者，
 *   并夹到 48dp 上限），.tg-app / .tg-layer / .tg-tabbar 只引用这两个变量，
 *   避免多处叠加造成留白过大或顶栏被压。注入的 JS 自带 DOMContentLoaded / load
 *   事件兜底，无论 insets 在页面加载前还是后到达都能生效。
 *
 * 退出逻辑（全面屏返回手势 / 物理返回键，二者都走 onBackPressedDispatcher）：
 *   1. 返回键不直接清后台：先让前端逐层关闭覆盖层（阅读页 / 评论 / 面板等），
 *      前端关层后返回 "true" → 本次返回被消费，不退出；
 *   2. 前端已到根（无层可关，返回非 "true"）时不立即退出：2 秒内连续第二次
 *      返回才弹「是否退出 App」确认框；首次或间隔超时只 Toast「再按一次退出」。
 *      这样全面屏左右滑误触只会回退一层 / 轻提示，不会直接清后台。
 */
class MainActivity : BridgeActivity() {

    companion object {
        /** 与页面 --bg 一致的底色，避免状态栏区域露出系统白底。 */
        private const val WINDOW_BG = 0xFF0C0D0F.toInt()

        /**
         * 状态栏 / 导航栏高度的合理上限（dp）。
         * systemBars | displayCutout 在部分机型（挖孔 / 曲面 / 折叠屏）会返回异常大的 inset，
         * 直接注入 CSS 会把顶栏顶下去一大截，故在这里夹到正常系统栏范围。
         */
        private const val MAX_BAR_INSET_DP = 48f

        /**
         * 系统级常驻悬浮胶囊（原子通知 / 灵动岛样式）从状态栏底部继续向下占用的高度（dp）。
         *
         * vivo V2429A / Android 16 实测：该胶囊一直常驻（有封面 + 声波），且【不在】
         * systemBars | displayCutout 的 inset 内，所以 --sat 算不到它，消息页顶栏
         * （返回 / 标题 / 一键已读）被整条盖住。只有消息页需要额外避让：
         * 全局 --safe-top 一旦加大，首页 / 阅读页 / 我的都会出现大片空白（旧版踩过坑）。
         */
        private const val MSG_ISLAND_EXTRA_DP = 40

        /** 消息层顶部安全区上限（dp）：状态栏 48 + 胶囊 40 = 88，96 留给异常 cutout 余量。 */
        private const val MAX_MSG_SAFE_DP = 96

        /**
         * 根页面「连续两次返回」的最大间隔（ms）。小于该值才认为用户确实想退出，
         * 避免全面屏手势误触直接清后台。
         */
        private const val BACK_PRESS_INTERVAL_MS = 2000L

        /** QQ 网页授权登录 Activity 的 requestCode。 */
        private const val REQ_QQ_LOGIN = 3021

        /** 后台下载完成通知的 PendingIntent 标记：带它即直接调起安装器（不经 WebView）。 */
        internal const val EXTRA_OPEN_INSTALL = "tg_open_install"

        /** 通知对应的版本号，用于定位 talkghost-<v>.apk。 */
        internal const val EXTRA_INSTALL_VERSION = "tg_install_version"

        /** Android 13+ POST_NOTIFICATIONS 动态申请 requestCode。 */
        private const val REQ_NOTIFY = 3022
    }

    /** 上一次「在根页面收到返回」的时间戳（单调时钟，毫秒）；0 表示尚未记录。 */
    private var lastBackPressTime: Long = 0L

    /** 返回键回调：先让前端逐层回退，到根后再走「两次短间隔」退出确认。 */
    private val exitCallback = object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
            val webView = bridge?.webView
            if (webView == null) {
                // WebView 尚未就绪，无法询问前端层栈，按「已在根」处理。
                handleRootBackPress()
                return
            }
            // 先请求前端关闭最上层覆盖层：已关层返回 "true"，无层可关返回非 "true"。
            webView.evaluateJavascript(
                "(window.TG && typeof TG.onBackRequest === 'function') ? String(TG.onBackRequest()) : 'false'",
                object : ValueCallback<String?> {
                    override fun onReceiveValue(value: String?) {
                        if (value == "true") {
                            // 前端已处理（关闭了某层）：不更新退出计时、不弹框。
                            return
                        }
                        // 前端无可返回的层（已在根）：进入「两次短间隔」退出确认。
                        handleRootBackPress()
                    }
                }
            )
        }
    }

    /**
     * 已在根页面时处理返回键。
     *
     * 用单调时钟 [SystemClock.elapsedRealtime] 计时，不受系统时间 / NTP 调整影响。
     * 距上次根返回不足 [BACK_PRESS_INTERVAL_MS] 视为用户确实想退出，弹框让用户最终确认；
     * 首次或间隔已超时只记录时间并轻提示，绝不直接清后台。
     */
    private fun handleRootBackPress() {
        val now = SystemClock.elapsedRealtime()
        if (lastBackPressTime > 0L && now - lastBackPressTime < BACK_PRESS_INTERVAL_MS) {
            // 命中双击窗口：重置计时，避免弹框后短时间内再次返回重复弹框。
            lastBackPressTime = 0L
            showExitDialog()
        } else {
            lastBackPressTime = now
            Toast.makeText(this, "再按一次退出", Toast.LENGTH_SHORT).show()
        }
    }

    /** 缓存的 inset 值，供页面加载完成后注入。 */
    private var cachedTop: Int = 0
    private var cachedBottom: Int = 0
    private var insetsApplied: Boolean = false

    override fun load() {
        val port = TalkGhostProxy.ensureStarted(applicationContext)
        config = CapConfig.Builder(applicationContext)
            .setServerUrl("http://127.0.0.1:$port/")
            .create()
        super.load()
        // 页面开始加载后，延迟注入 inset（覆盖 onCreate 阶段页面未就绪的情况）
        val wv = bridge?.webView
        if (wv != null) {
            // QQ 网页授权桥：前端 auth 层「使用 QQ 登录」→ 拉起独立 WebView Activity，
            // 站点自己在授权页完成 QQ 登录；拿到的 b2_token 走 onActivityResult 回前端。
            wv.addJavascriptInterface(object : Any() {
                @JavascriptInterface
                fun startQqLogin() {
                    // @JavascriptInterface 在 WebView 的 JS 线程回调，切回主线程再起 Activity。
                    runOnUiThread {
                        startActivityForResult(
                            Intent(this@MainActivity, QqLoginActivity::class.java),
                            REQ_QQ_LOGIN,
                        )
                    }
                }

                /**
                 * 首次点「立即更新」时申请通知权限（Android 13+）。
                 * 拒绝也照常下载，只是没有通知栏进度；回本页看即可，绝不因此中断下载。
                 */
                @JavascriptInterface
                fun requestNotifyPermission() {
                    runOnUiThread { askNotifyPermission() }
                }
            }, "TGNative")
            wv.postDelayed({ injectInsets(wv, cachedTop, cachedBottom) }, 600)
        }
    }

    /**
     * QQ 网页授权结果回传。
     * 只有 RESULT_OK 且带 token 才调用前端；取消 / 超时静默返回，
     * 不弹错、不广播 tg:auth-lost（避免把已有会话误登出）。
     */
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQ_QQ_LOGIN || resultCode != Activity.RESULT_OK) return
        val token = data?.getStringExtra(QqLoginActivity.EXTRA_B2_TOKEN).orEmpty()
        if (token.isEmpty()) return
        val webView = bridge?.webView ?: return
        // JSONObject.quote 负责 JS 字符串转义，杜绝 token 里的引号/反斜杠破坏注入脚本。
        val js = "window.TG && typeof TG.onQqLoginToken === 'function' && " +
            "TG.onQqLoginToken(${JSONObject.quote(token)})"
        webView.evaluateJavascript(js, null)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // 注册返回键回调：拦截默认清后台行为，改为关层 / 退出确认
        onBackPressedDispatcher.addCallback(this, exitCallback)
        applySystemBarInsets()
        // 冷启动时点「下载完成」通知：Activity 由 PendingIntent 新建，入口在 onCreate。
        handleApkInstallIntent(intent)
    }

    /** singleTask 已在栈中时，点通知走 onNewIntent（不会重新 onCreate）。 */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleApkInstallIntent(intent)
    }

    /** 通知栏点击 → 校验已下载 APK → 直接调起系统安装器，无需回 WebView 点按钮。 */
    private fun handleApkInstallIntent(intent: Intent) {
        if (!intent.getBooleanExtra(EXTRA_OPEN_INSTALL, false)) return
        val version = intent.getStringExtra(EXTRA_INSTALL_VERSION).orEmpty()
        if (version.isEmpty()) return
        val file = ApkInstaller.targetFile(applicationContext, version)
        if (!file.exists()) {
            Toast.makeText(this, "安装包尚未下载完成，请回应用查看进度", Toast.LENGTH_SHORT).show()
            return
        }
        // ApkInstaller 内部按内置 version.json 再过一次 apkFileValid + FileProvider 授权。
        if (!ApkInstaller.install(applicationContext, file)) {
            Toast.makeText(this, "安装包校验失败，请重新下载", Toast.LENGTH_SHORT).show()
        }
    }

    /** Android 13+ 通知权限；低于 33 不需动态申请，拒绝也不影响 DownloadManager 工作。 */
    private fun askNotifyPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
        ) return
        requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_NOTIFY)
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQ_NOTIFY) return
        // 授权与否都不弹二次说明：DownloadManager 不依赖通知权限，UI 已有「回本页查看进度」文案。
    }

    /**
     * 把状态栏 / 导航栏 / 刘海的高度注入为 CSS 变量 --sat / --sab。
     *
     * 关键：WindowInsets.getInsets() 返回的是【物理像素 px】，而 CSS 的 px 是
     * 【密度无关像素 dp】。旧实现直接把 bars.top 当 CSS px 注入，在 density=2/3 的
     * 机型上会把 28dp 状态栏放大成 56/84 CSS px，顶栏上方因此出现大片留白，
     * 用户看到的正是「状态栏与『我的』标题栏之间一大片空白」。
     * Capacitor 自身的 SystemBars.injectSafeAreaCSS() 也是先除以 density 再注入，
     * 这里与它保持同样的单位换算，并夹到合理区间避免异常 cutout inset。
     */
    private fun applySystemBarInsets() {
        val webView = bridge?.webView ?: return
        webView.setBackgroundColor(WINDOW_BG)
        val density = resources.displayMetrics.density.coerceAtLeast(0.1f)
        ViewCompat.setOnApplyWindowInsetsListener(webView) { _, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            // px -> dp(css px)，并夹到 [0, 48]dp：正常状态栏 24~32dp，48dp 已是上限。
            val topDp = (bars.top / density).coerceIn(0f, MAX_BAR_INSET_DP).toInt()
            val bottomDp = (bars.bottom / density).coerceIn(0f, MAX_BAR_INSET_DP).toInt()
            cachedTop = topDp
            cachedBottom = bottomDp
            injectInsets(webView, topDp, bottomDp)
            // 不消费 insets：Capacitor SystemBars 插件与其它子 View 仍需要接收原始值。
            insets
        }
        ViewCompat.requestApplyInsets(webView)
    }

    /**
     * 注入 --sat / --sab / --msg-safe-top 到 :root（单位必须是 css px / dp，调用方已换算）。
     *
     * --msg-safe-top 只给消息层用（CSS 里仅 .tg-layer--message 引用）：= --sat + 胶囊避让量，
     * 夹到 96dp。系统常驻胶囊不计入 systemBars inset，靠全局 --safe-top 避让会波及其它页面。
     * 注入的 JS 自带 DOMContentLoaded / load 兜底：
     * 即使 insets 在页面加载前到达，也会在页面就绪后自动生效。
     */
    private fun injectInsets(webView: WebView, top: Int, bottom: Int) {
        cachedTop = top
        cachedBottom = bottom
        insetsApplied = true
        // 消息层专属顶部安全区：sat + 40dp 胶囊高度，上限 96dp；仅变量注入，不改 --sat 本身。
        val msgSafeTop = (top + MSG_ISLAND_EXTRA_DP).coerceAtMost(MAX_MSG_SAFE_DP)
        val js = "(function(){" +
            "var t='$top',b='$bottom',m='$msgSafeTop';" +
            "function a(){" +
            "document.documentElement.style.setProperty('--sat', t+'px');" +
            "document.documentElement.style.setProperty('--sab', b+'px');" +
            "document.documentElement.style.setProperty('--msg-safe-top', m+'px');" +
            "}" +
            "if(document.readyState==='complete'||document.readyState==='interactive'){a();}" +
            "else{window.addEventListener('DOMContentLoaded',a);window.addEventListener('load',a);}" +
            "})()"
        webView.post { webView.evaluateJavascript(js, null) }
    }

    /** 弹出「是否退出 App」确认对话框。 */
    private fun showExitDialog() {
        AlertDialog.Builder(this)
            .setTitle("退出应用")
            .setMessage("确定要退出中国灵异网吗？")
            .setNegativeButton("取消", null)
            .setPositiveButton("退出") { _, _ ->
                finishAffinity()
            }
            .show()
    }
}
