package com.talkghost.reader.proxy

import android.app.DownloadManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import com.talkghost.reader.MainActivity

/**
 * 下载完成通知：DownloadManager.Request 没有 setContentIntent API，因此系统只发
 * 进度通知（VISIBILITY_VISIBLE），由本 Receiver 在 ACTION_DOWNLOAD_COMPLETE 时
 * 自己发一条「点击安装」通知，PendingIntent 带 FLAG_IMMUTABLE 指向 MainActivity。
 *
 * MainActivity（singleTask）收到 EXTRA_OPEN_INSTALL 后走 onNewIntent → ApkInstaller.install，
 * 不需经过 WebView；即使 App 进程此刻刚被系统杀掉，静态 Receiver 也会把它拉起来。
 */
class DownloadCompleteReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != DownloadManager.ACTION_DOWNLOAD_COMPLETE) return
        val id = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1L)
        if (id <= 0L) return
        val ctx = context.applicationContext
        val version = AndroidBgDownloader.versionForId(ctx, id) ?: return

        // 系统成功 ≠ 可安装：再查一次状态并过同一把 apkFileValid 尺子，坏包不发可点通知。
        val dm = ctx.getSystemService(Context.DOWNLOAD_SERVICE) as? DownloadManager ?: return
        val cursor = try {
            dm.query(DownloadManager.Query().setFilterById(id))
        } catch (_: Exception) {
            null
        } ?: return
        cursor.use { c ->
            if (!c.moveToFirst()) return
            val statusIdx = c.getColumnIndex(DownloadManager.COLUMN_STATUS)
            if (statusIdx < 0 || c.getInt(statusIdx) != DownloadManager.STATUS_SUCCESSFUL) return
        }
        if (!ApkInstaller.valid(ApkInstaller.targetFile(ctx, version), 0L, "")) return

        val launch = Intent(ctx, MainActivity::class.java).apply {
            putExtra(MainActivity.EXTRA_OPEN_INSTALL, true)
            putExtra(MainActivity.EXTRA_INSTALL_VERSION, version)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or
                Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0
        val pending = PendingIntent.getActivity(ctx, requestCode(ctx), launch, flags)

        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "应用更新", NotificationManager.IMPORTANCE_DEFAULT),
            )
        }
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(ctx, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(ctx)
        }
        val notification = builder
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle("安装包已下载")
            .setContentText("点击安装 v$version")
            .setContentIntent(pending)
            .setAutoCancel(true)
            .build()
        try {
            nm.notify(id.toInt(), notification)
        } catch (_: Exception) {
            // 通知权限被拒 / 系统限制后台通知：静默失败，回 App 面板仍可安装。
        }
    }

    /** requestCode 用版本码，避免多版本通知互相覆盖。 */
    private fun requestCode(ctx: Context): Int = try {
        @Suppress("DEPRECATION")
        ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionCode
    } catch (_: Exception) {
        0
    }

    private companion object {
        const val CHANNEL_ID = "tg_update_complete"
    }
}
