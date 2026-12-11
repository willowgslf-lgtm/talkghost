package com.talkghost.reader.tts

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.util.Log
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.apache.commons.compress.compressors.bzip2.BZip2CompressorInputStream
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean

/**
 * sherpa-onnx 中文离线音色（Piper chaowen-int8，MIT/CC0，13.4MB）的下载器。
 *
 * 设计要点：
 * - 模型**不进 APK**，首次使用时下载到 `filesDir/tts-models/`；
 * - 下载到 `.part` 临时文件 → 校验 SHA-256 → 解压到 staging → 原子替换，
 *   任何一步失败都不会破坏上一次可用的模型；
 * - 默认只在 Wi-Fi 下自动下载；用户在音色面板显式点「启用离线音色」可绕过；
 * - 本类只在 :tts 进程或后台线程被调用，绝不阻塞主线程 / WebView。
 */
object TtsModelDownloader {

    private const val TAG = "TalkGhostTtsModel"

    /** 国内 COS 直链（实测 206 / 0.19s），无需 GitHub。 */
    const val MODEL_URL: String =
        "https://willow-1540374946.cos.ap-nanjing.myqcloud.com/talkghost/tts/" +
            "vits-piper-zh_CN-chaowen-medium-int8.tar.bz2"

    /** 由上传方提供的官方归档摘要，逐字节校验后才允许解压。 */
    const val EXPECTED_SHA256: String =
        "f5f7c8628427fbb259ea4b7ec1a9a822a0c04e3f267071f0abfa0610371d9e0c"

    private const val ARCHIVE_NAME = "vits-piper-zh_CN-chaowen-medium-int8.tar.bz2"
    private const val DIR_NAME = "vits-piper-zh_CN-chaowen-medium-int8"
    private const val PREFS_NAME = "tg_tts_model"
    private const val KEY_READY = "ready"
    private const val CONNECT_TIMEOUT_MS = 10_000
    private const val READ_TIMEOUT_MS = 30_000
    private const val BUFFER_SIZE = 64 * 1024
    private const val MAX_ARCHIVE_BYTES = 40 * 1024 * 1024

    /** 防止并发下载（主进程与 :tts 进程同时触发时各自独立，靠原子目录替换兜底）。 */
    private val downloading = AtomicBoolean(false)

    val requiredFiles: List<String> = listOf(
        "zh_CN-chaowen-medium.onnx",
        "zh_CN-chaowen-medium.onnx.json",
        "tokens.txt",
        "lexicon.txt",
        "date.fst",
        "number.fst",
        "phone.fst",
    )

    /** 模型最终目录（所有进程共享同一 filesDir）。 */
    fun modelDir(context: Context): File =
        File(File(context.filesDir, "tts-models"), DIR_NAME)

    /** sherpa-onnx 需要的 ONNX 模型绝对路径。 */
    fun modelPath(context: Context): String = File(modelDir(context), requiredFiles[0]).absolutePath

    /** 逗号分隔的 rule fst 路径（对齐 sherpa-onnx OfflineTtsConfig.ruleFsts）。 */
    fun ruleFsts(context: Context): String = listOf("date.fst", "number.fst", "phone.fst")
        .map { File(modelDir(context), it).absolutePath }
        .joinToString(",")

    /**
     * 模型是否已完整落地。以文件为准（主进程与 :tts 进程共享 filesDir），
     * SharedPreferences 只作为诊断辅助——跨进程 prefs 缓存不能当作就绪依据。
     */
    fun isReady(context: Context): Boolean {
        val dir = modelDir(context)
        return requiredFiles.all { File(dir, it).let { f -> f.exists() && f.length() > 0L } }
    }

    /** 供状态面板显示：ready / downloading / failed / absent。 */
    fun state(context: Context): String = when {
        isReady(context) -> "ready"
        downloading.get() -> "downloading"
        else -> "absent"
    }

    /** 当前是否连接 Wi-Fi（读取失败返回 false，走安全侧不自动下载）。 */
    fun isWifi(context: Context): Boolean = try {
        val manager = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        val network = manager?.activeNetwork
        val caps = network?.let { manager.getNetworkCapabilities(it) }
        caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
    } catch (_: Throwable) {
        false
    }

    /**
     * 确保模型可用；本方法阻塞，调用方必须在后台线程执行。
     *
     * @param allowCellular 是否允许在非 Wi-Fi 网络下载（用户显式启用时为 true）
     * @param onProgress 0..100 的进度回调，可能被调用多次
     * @return 模型是否可用
     */
    fun ensureDownloaded(
        context: Context,
        allowCellular: Boolean = false,
        onProgress: (Int) -> Unit = {},
    ): Boolean {
        if (isReady(context)) {
            onProgress(100)
            return true
        }
        if (!allowCellular && !isWifi(context)) {
            Log.i(TAG, "当前非 Wi-Fi，跳过自动下载离线语音包")
            return false
        }
        if (!downloading.compareAndSet(false, true)) {
            Log.i(TAG, "已有下载任务在进行")
            return false
        }
        try {
            val root = File(context.filesDir, "tts-models")
            root.mkdirs()
            val archive = File(root, ARCHIVE_NAME)
            val part = File(root, "$ARCHIVE_NAME.part")
            if (!archive.exists() || !sha256Matches(archive)) {
                downloadTo(part, onProgress)
                if (!sha256Matches(part)) {
                    Log.e(TAG, "SHA-256 校验失败，丢弃下载文件")
                    part.delete()
                    return false
                }
                if (!part.renameTo(archive)) {
                    // Windows/部分文件系统 renameTo 会失败：退化为复制后删除。
                    archive.delete()
                    part.copyTo(archive, overwrite = true)
                    part.delete()
                }
            }
            onProgress(85)
            val staging = File(root, ".staging-${System.currentTimeMillis()}")
            if (!extract(archive, staging)) {
                staging.deleteRecursively()
                return false
            }
            if (!requiredFiles.all { File(staging, it).let { f -> f.exists() && f.length() > 0L } }) {
                Log.e(TAG, "解压后缺少必要模型文件")
                staging.deleteRecursively()
                return false
            }
            val target = modelDir(context)
            val backup = File(root, ".old-${System.currentTimeMillis()}")
            if (target.exists() && !target.renameTo(backup)) {
                Log.w(TAG, "旧模型目录无法重命名，尝试直接覆盖")
                staging.copyRecursively(target, overwrite = true)
                staging.deleteRecursively()
            } else {
                if (!staging.renameTo(target)) {
                    staging.copyRecursively(target, overwrite = true)
                    staging.deleteRecursively()
                }
                backup.deleteRecursively()
            }
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
                .putBoolean(KEY_READY, true).apply()
            onProgress(100)
            Log.i(TAG, "离线语音包就绪: ${target.absolutePath}")
            return true
        } catch (t: Throwable) {
            Log.e(TAG, "离线语音包下载失败(${t.javaClass.simpleName}): ${t.message}")
            return false
        } finally {
            downloading.set(false)
        }
    }

    /** 流式下载到 .part，带 40MB 上限与有界进度回调。 */
    private fun downloadTo(target: File, onProgress: (Int) -> Unit) {
        var conn: HttpURLConnection? = null
        try {
            conn = URL(MODEL_URL).openConnection() as HttpURLConnection
            conn.requestMethod = "GET"
            conn.connectTimeout = CONNECT_TIMEOUT_MS
            conn.readTimeout = READ_TIMEOUT_MS
            conn.instanceFollowRedirects = true
            val code = conn.responseCode
            if (code !in 200..299) throw IllegalStateException("HTTP $code")
            val total = conn.contentLength.toLong()
            BufferedInputStream(conn.inputStream, BUFFER_SIZE).use { input ->
                FileOutputStream(target).use { output ->
                    val buffer = ByteArray(BUFFER_SIZE)
                    var written = 0L
                    var lastPercent = -1
                    while (true) {
                        val n = input.read(buffer)
                        if (n < 0) break
                        written += n
                        if (written > MAX_ARCHIVE_BYTES) throw IllegalStateException("archive too large")
                        output.write(buffer, 0, n)
                        if (total > 0) {
                            val percent = (written * 80L / total).toInt().coerceIn(0, 80)
                            if (percent != lastPercent) {
                                lastPercent = percent
                                onProgress(percent)
                            }
                        }
                    }
                    output.flush()
                }
            }
        } finally {
            try { conn?.disconnect() } catch (_: Throwable) { }
        }
    }

    /** 计算文件 SHA-256（小写十六进制）。 */
    private fun sha256Matches(file: File): Boolean {
        if (!file.exists()) return false
        return try {
            val digest = MessageDigest.getInstance("SHA-256")
            FileInputStream(file).use { input ->
                val buffer = ByteArray(BUFFER_SIZE)
                while (true) {
                    val n = input.read(buffer)
                    if (n < 0) break
                    digest.update(buffer, 0, n)
                }
            }
            val actual = digest.digest().joinToString("") { "%02x".format(Locale.ROOT, it) }
            actual.equals(EXPECTED_SHA256, ignoreCase = true)
        } catch (_: Throwable) {
            false
        }
    }

    /** 解压 tar.bz2 到 staging，阻止路径穿越。 */
    private fun extract(archive: File, staging: File): Boolean {
        staging.mkdirs()
        return try {
            BZip2CompressorInputStream(BufferedInputStream(FileInputStream(archive))).use { bz2 ->
                TarArchiveInputStream(bz2).use { tar ->
                    val rootPath = staging.canonicalPath
                    while (true) {
                        val entry = tar.nextTarEntry ?: break
                        val name = entry.name.substringAfterLast('/')
                        if (name.isEmpty() || entry.isDirectory) continue
                        val out = File(staging, name)
                        if (!out.canonicalPath.startsWith(rootPath + File.separator)) {
                            throw IllegalStateException("unsafe tar entry: ${entry.name}")
                        }
                        out.parentFile?.mkdirs()
                        BufferedOutputStream(FileOutputStream(out)).use { sink ->
                            val buffer = ByteArray(BUFFER_SIZE)
                            while (true) {
                                val n = tar.read(buffer)
                                if (n < 0) break
                                sink.write(buffer, 0, n)
                            }
                            sink.flush()
                        }
                    }
                }
            }
            true
        } catch (t: Throwable) {
            Log.e(TAG, "解压失败(${t.javaClass.simpleName}): ${t.message}")
            false
        }
    }
}
