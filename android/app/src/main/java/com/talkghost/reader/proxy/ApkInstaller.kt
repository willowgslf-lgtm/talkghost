package com.talkghost.reader.proxy

import android.content.Context
import android.content.Intent
import android.os.Environment
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File

/**
 * APK 安装器：Router（前端点安装）与 MainActivity（通知栏点击）共用同一份
 * 文件定位 + 完整性校验 + FileProvider 授权逻辑，杜绝两套标准。
 *
 * 文件查找顺序：DownloadManager 新目录（应用专属外部 Download/） → legacy cacheDir/apk/。
 * 老包仍可安装；新下载路径的 APK 由 FileProvider 的 external-files-path 授权读取。
 */
object ApkInstaller {
    private const val LEGACY_APK_DIR = "apk"
    private const val BUNDLED_VERSION_ASSET = "public/update/version.json"

    /** 新目录优先、legacy 兜底（version 统一来自 resolveVersion，文件名与 save-apk 一致）。 */
    fun targetFile(ctx: Context, version: String): File {
        val name = "talkghost-$version.apk"
        ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)?.let { dir ->
            val candidate = File(dir, name)
            if (candidate.exists()) return candidate
        }
        return File(File(ctx.cacheDir, LEGACY_APK_DIR), name)
    }

    /**
     * 通知栏点击入口：Activity 侧拿不到 Router 的 meta，退而读内置 version.json 的
     * size/sha256 做同一套 apkFileValid 校验；线上 meta 未内置 size 时退化为存在性校验。
     */
    fun install(ctx: Context, file: File): Boolean {
        val meta = bundledExpected(ctx)
        return install(ctx, file, meta.first, meta.second)
    }

    /** 前端 /api/app/install 入口：size/sha 由 resolveVersion() 提供，强制校验。 */
    fun install(ctx: Context, file: File, expectedSize: Long, expectedSha: String): Boolean {
        if (!valid(file, expectedSize, expectedSha)) return false
        return try {
            val uri = FileProvider.getUriForFile(ctx, ctx.packageName + ".fileprovider", file)
            val intent = Intent(Intent.ACTION_VIEW)
            intent.setDataAndType(uri, "application/vnd.android.package-archive")
            // applicationContext 启动 Activity 必须 NEW_TASK；GRANT_READ 授权安装器读 FileProvider URI。
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            ctx.startActivity(intent)
            true
        } catch (e: Exception) {
            false
        }
    }

    /** 单一完整性标准：与 save-apk / download-status 共用 Router.kt 的 apkFileValid。 */
    fun valid(file: File, expectedSize: Long, expectedSha: String): Boolean =
        apkFileValid(file, expectedSize, expectedSha)

    private fun bundledExpected(ctx: Context): Pair<Long, String> = try {
        val json = JSONObject(String(ctx.assets.open(BUNDLED_VERSION_ASSET).readBytes(), Charsets.UTF_8))
        json.optLong("size", 0L) to json.optString("sha256", "")
    } catch (_: Exception) {
        0L to ""
    }
}
