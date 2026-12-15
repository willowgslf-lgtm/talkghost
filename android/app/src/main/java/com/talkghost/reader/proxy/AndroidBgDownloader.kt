package com.talkghost.reader.proxy

import android.app.DownloadManager
import android.content.Context
import android.net.Uri
import android.os.Environment
import java.io.File

/**
 * 系统 DownloadManager 适配器：下载驱动权在系统进程，WebView 挂起 / App 切后台 /
 * 进程被杀都不影响下载；系统自己负责断点续传、重试与进度通知栏。
 *
 * 行为差异（已记录）：DownloadManager 用系统网络栈，不带我们的 UA / 自定义头；
 * GitHub Release 资产走 DownloadMirror.rewrite() 拼出的镜像直链（Router 负责）。
 */
class AndroidBgDownloader(private val ctx: Context) : BgDownloader {
    private val dm: DownloadManager = ctx.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
    private val prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    override fun targetFile(version: String): File = ApkInstaller.targetFile(ctx, version)

    override fun findActive(sourceUrl: String): Long? {
        val query = DownloadManager.Query().setFilterByStatus(
            DownloadManager.STATUS_PENDING or
                DownloadManager.STATUS_RUNNING or
                DownloadManager.STATUS_PAUSED,
        )
        val cursor = try { dm.query(query) } catch (_: Exception) { null } ?: return null
        cursor.use { c ->
            val idIdx = c.getColumnIndex(DownloadManager.COLUMN_ID)
            val uriIdx = c.getColumnIndex(DownloadManager.COLUMN_URI)
            if (idIdx < 0 || uriIdx < 0) return null
            while (c.moveToNext()) {
                if (sourceUrl == c.getString(uriIdx)) return c.getLong(idIdx)
            }
        }
        return null
    }

    override fun enqueue(sourceUrl: String, version: String, title: String, desc: String): Long {
        // 换线路重试：先取消旧任务、清掉坏包/残包，再重新入队（同 URI 的活动行已在 Router 去重）。
        val oldId = prefs.getLong(idKey(version), 0L)
        if (oldId > 0L) cancel(oldId)
        clearTarget(version)
        val id = dm.enqueue(buildRequest(sourceUrl, version, title, desc))
        remember(version, id)
        return id
    }

    override fun status(id: Long, version: String): BgStatus {
        val cursor = try {
            dm.query(DownloadManager.Query().setFilterById(id))
        } catch (_: Exception) {
            null
        } ?: return BgStatus(state = BgStates.MISSING)
        cursor.use { c ->
            if (!c.moveToFirst()) return BgStatus(state = BgStates.MISSING)
            val statusIdx = c.getColumnIndex(DownloadManager.COLUMN_STATUS)
            val bytesIdx = c.getColumnIndex(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR)
            val totalIdx = c.getColumnIndex(DownloadManager.COLUMN_TOTAL_SIZE_BYTES)
            val reasonIdx = c.getColumnIndex(DownloadManager.COLUMN_REASON)
            val status = if (statusIdx >= 0) c.getInt(statusIdx) else DownloadManager.STATUS_FAILED
            val bytes = if (bytesIdx >= 0) c.getLong(bytesIdx) else 0L
            val total = if (totalIdx >= 0) c.getLong(totalIdx) else 0L
            val reasonCode = if (reasonIdx >= 0) c.getInt(reasonIdx) else 0
            val name = targetFile(version).name
            return when (status) {
                DownloadManager.STATUS_SUCCESSFUL -> BgStatus(
                    state = BgStates.SUCCESS, progress = 100,
                    bytes = bytes, total = total, name = name,
                )
                DownloadManager.STATUS_FAILED -> BgStatus(
                    state = BgStates.FAILED, progress = -1,
                    bytes = bytes, total = total, reason = reasonText(reasonCode), name = name,
                )
                else -> BgStatus(
                    state = BgStates.RUNNING,
                    progress = if (total > 0L) ((bytes * 100L / total).coerceIn(0L, 99L)).toInt() else -1,
                    bytes = bytes, total = total, name = name,
                )
            }
        }
    }

    override fun statusForVersion(version: String): BgStatus {
        val id = prefs.getLong(idKey(version), 0L)
        if (id <= 0L) return BgStatus(state = BgStates.MISSING)
        return status(id, version)
    }

    /** 版本记忆的 id 仍在 DownloadManager 中活动才返回，完成/失败/被移除都返回 null。 */
    override fun activeIdForVersion(version: String): Long? {
        val id = prefs.getLong(idKey(version), 0L)
        if (id <= 0L) return null
        val cursor = try {
            dm.query(DownloadManager.Query().setFilterById(id))
        } catch (_: Exception) {
            null
        } ?: return null
        cursor.use { c ->
            if (!c.moveToFirst()) return null
            val idx = c.getColumnIndex(DownloadManager.COLUMN_STATUS)
            if (idx < 0) return null
            val state = c.getInt(idx)
            if (state == DownloadManager.STATUS_PENDING ||
                state == DownloadManager.STATUS_RUNNING ||
                state == DownloadManager.STATUS_PAUSED
            ) return id
        }
        return null
    }

    override fun cancel(id: Long) {
        try { dm.remove(id) } catch (_: Exception) { /* 已结束的任务 remove 无效，忽略 */ }
    }

    override fun clearTarget(version: String) {
        try { targetFile(version).delete() } catch (_: Exception) { /* 无法删除时由下载覆盖 */ }
    }

    override fun remember(version: String, id: Long) {
        prefs.edit().putLong(idKey(version), id).apply()
    }

    /** 任意网络（WiFi + 移动 + 漫游）、完成通知可见、点击通知直接调起安装。 */
    fun buildRequest(url: String, version: String, title: String, desc: String): DownloadManager.Request {
        val request = DownloadManager.Request(Uri.parse(url))
        request.setTitle(title)
        request.setDescription(desc)
        request.setMimeType("application/vnd.android.package-archive")
        request.setDestinationInExternalFilesDir(
            ctx, Environment.DIRECTORY_DOWNLOADS, "talkghost-$version.apk",
        )
        request.setAllowedNetworkTypes(
            DownloadManager.Request.NETWORK_WIFI or DownloadManager.Request.NETWORK_MOBILE,
        )
        request.setAllowedOverRoaming(true)
        // 系统只显示进度通知；完成通知由 DownloadCompleteReceiver 自己发，
        // 这样点击通知能带 EXTRA_OPEN_INSTALL 直接安装（DownloadManager.Request
        // 没有 setContentIntent API，这是官方文档推荐的做法）。
        request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE)
        return request
    }

    private fun reasonText(code: Int): String = when (code) {
        DownloadManager.ERROR_FILE_ERROR -> "存储写入失败"
        DownloadManager.ERROR_UNHANDLED_HTTP_CODE -> "HTTP 响应异常"
        DownloadManager.ERROR_HTTP_DATA_ERROR -> "网络传输中断"
        DownloadManager.ERROR_TOO_MANY_REDIRECTS -> "重定向过多"
        DownloadManager.ERROR_INSUFFICIENT_SPACE -> "存储空间不足"
        DownloadManager.ERROR_DEVICE_NOT_FOUND -> "存储设备不可用"
        DownloadManager.ERROR_CANNOT_RESUME -> "断点续传失败，请重新下载"
        DownloadManager.ERROR_FILE_ALREADY_EXISTS -> "目标文件已存在，请重试"
        else -> "下载失败（错误码 $code）"
    }

    companion object {
        private const val PREFS_NAME = "tg_bg_download"
        private fun idKey(version: String): String = "id:$version"

        /** 由 downloadId 反查版本（完成通知的 Receiver 用；进程重启后仍可读）。 */
        fun versionForId(ctx: Context, id: Long): String? {
            val prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            for ((key, value) in prefs.all) {
                if (key.startsWith("id:") && value is Long && value == id) return key.removePrefix("id:")
            }
            return null
        }
    }
}
