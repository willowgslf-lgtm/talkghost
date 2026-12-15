package com.talkghost.reader.proxy

import java.io.File

/**
 * 后台下载状态字符串：Kotlin BgStatus.state = HTTP JSON state = 前端 JS 分支，
 * 全链路只用这四个值，不另起别名（契约见 BACKGROUND-DOWNLOAD-DESIGN §10.5）。
 */
object BgStates {
    const val RUNNING = "running"
    const val SUCCESS = "success"
    const val FAILED = "failed"
    const val MISSING = "missing"
}

/**
 * 后台下载状态快照。
 *
 * @param state 四态之一；注意 DownloadManager 的 STATUS_SUCCESSFUL 只表示"字节下完"，
 *              不等于文件可安装，经 apkFileValid 校验后才有 verified=true。
 * @param progress 百分比；总数未知时为 -1，running 时前端夹到 [0,99]，success 为 100。
 * @param bytes 已下载字节；total 为远端声明总长（未知为 0）。
 * @param reason 失败原因（DownloadManager COLUMN_REASON），成功 / 运行时为空。
 * @param name 目标文件名；空值由 Router 按版本补 talkghost-<v>.apk。
 * @param verified 仅 success 且完整性校验通过才为 true。
 */
data class BgStatus(
    val state: String = BgStates.MISSING,
    val progress: Int = -1,
    val bytes: Long = 0L,
    val total: Long = 0L,
    val reason: String = "",
    val name: String = "",
    val verified: Boolean = false,
)

/**
 * 后台下载适配器：把 DownloadManager 藏在接口后面。
 *
 * 引入接口的两个理由：
 *   ① JVM 单测无法实例化 Android DownloadManager（RouterTest 不传 context）；
 *   ② 无 context 的 PWA / 单测环境天然返回 unsupported，前端据此回退旧流式下载。
 */
interface BgDownloader {
    /** 目标 APK（新目录优先，legacy cacheDir 兜底），供校验与清理共用。 */
    fun targetFile(version: String): File

    /** DownloadManager 里同 sourceUrl 的活动任务 id（pending/running/paused），无则 null。 */
    fun findActive(sourceUrl: String): Long?

    /** 入队一个新下载；内部负责取消同版本旧任务、清理残包、记住 id。 */
    fun enqueue(sourceUrl: String, version: String, title: String, desc: String): Long

    /** 按 id 查询快照；id 无对应行返回 state=missing。 */
    fun status(id: Long, version: String): BgStatus

    /** 按版本查 SharedPreferences 记住的 id（id 省略时用），无记录返回 missing。 */
    fun statusForVersion(version: String): BgStatus

    /**
     * 按版本找回仍在途（pending/running/paused）的 downloadId，无则 null。
     * 去重第一优先：不依赖镜像 URI，因为换线路 / 镜像列表升级都会改变 URI 前缀。
     * 默认实现返回 null，保证既有 Fake / PWA 无需改动即可编译。
     */
    fun activeIdForVersion(version: String): Long? = null

    /** 取消 / 移除一个下载任务（换线路重试用）。 */
    fun cancel(id: Long)

    /** 删除目标文件（坏包 / 换线路重试用）。 */
    fun clearTarget(version: String)

    /** 持久化 id↔version，WebView 重建 / 进程重启后仍可查进度。 */
    fun remember(version: String, id: Long)
}
