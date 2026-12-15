package com.talkghost.reader.proxy

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import com.talkghost.reader.MainActivity
import java.io.File

/**
 * 分块下载通知：全程只用一个 id（[NOTIFICATION_ID]）。
 * 进度阶段显示「正在下载 vX · N%」；完成后**原地升级**为「点击安装 vX」，
 * 复用 MainActivity.EXTRA_OPEN_INSTALL / EXTRA_INSTALL_VERSION，绝不再发第二条通知。
 *
 * 新路径完全不经过 DownloadManager → 不触发 ACTION_DOWNLOAD_COMPLETE 广播 →
 * DownloadCompleteReceiver 天然不工作，因此不存在双通知。
 */
class DownloadNotifier(private val ctx: Context) {
    private val nm: NotificationManager =
        ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

    init {
        ensureChannel()
    }

    /** 供 startForeground() 使用的首帧通知。 */
    fun initial(version: String, pct: Int = 0, bytes: Long = 0L): Notification =
        build(version, "正在下载 v$version", progressText(pct, bytes), pct, install = false)

    /** 前台态期间原地更新同一 id 的进度通知。 */
    fun progress(version: String, pct: Int, bytes: Long) {
        notify(build(version, "正在下载 v$version", progressText(pct, bytes), pct, install = false))
    }

    /** 校验通过后原地变成可点击的安装入口（调用方随后 stopForeground(DETACH)）。 */
    fun complete(version: String, target: File) {
        notify(build(version, "安装包已下载", "点击安装 v$version", 100, install = true, versionForInstall = version))
    }

    /** 终态失败提示；同一 id，自动消失，不残留常驻通知。 */
    fun failed(version: String, reason: String) {
        notify(build(version, "下载失败", "v$version ${reason.ifBlank { "下载失败" }}", -1, install = false))
    }

    private fun notify(notification: Notification) {
        try {
            nm.notify(NOTIFICATION_ID, notification)
        } catch (_: Exception) {
            // POST_NOTIFICATIONS 被拒 / 系统限制后台通知：静默失败，回 App 面板照常安装。
        }
    }

    private fun progressText(pct: Int, bytes: Long): String = if (pct >= 0) {
        "$pct% · ${bytes / (1024L * 1024L)}MB 已下载"
    } else {
        "${bytes / (1024L * 1024L)}MB 已下载"
    }

    private fun build(
        version: String,
        title: String,
        text: String,
        pct: Int,
        install: Boolean,
        versionForInstall: String = version,
    ): Notification {
        val launch = Intent(ctx, MainActivity::class.java).apply {
            putExtra(MainActivity.EXTRA_OPEN_INSTALL, install)
            if (install) putExtra(MainActivity.EXTRA_INSTALL_VERSION, versionForInstall)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or
                Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0
        val pending = PendingIntent.getActivity(ctx, NOTIFICATION_ID, launch, flags)

        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(ctx, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(ctx)
        }
        builder
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(pending)
            .setOngoing(!install)
            .setAutoCancel(install)
            .setOnlyAlertOnce(true)
        if (!install && pct >= 0) builder.setProgress(100, pct.coerceIn(0, 100), false)
        return builder.build()
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val existing = nm.getNotificationChannel(CHANNEL_ID)
            if (existing == null) {
                nm.createNotificationChannel(
                    NotificationChannel(CHANNEL_ID, "应用更新", NotificationManager.IMPORTANCE_DEFAULT),
                )
            }
        }
    }

    companion object {
        /** 固定 id：进度 → 完成全程原地升级，永不出现第二条。 */
        const val NOTIFICATION_ID: Int = 0x54474E00
        private const val CHANNEL_ID = "tg_update_complete"
    }
}
