package com.talkghost.reader.tts

import android.app.Service
import android.content.Intent
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import com.talkghost.reader.proxy.AndroidTtsEngine
import com.talkghost.reader.proxy.TtsFailKind
import com.talkghost.reader.proxy.TtsOutcome
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.atomic.AtomicLong

/**
 * 离线 TTS 专用进程（AndroidManifest 声明 android:process=":tts"）。
 *
 * 3.0.5 播放闪退根治的核心：**把 Sherpa-ONNX 的 native 内存风险关进独立进程**。
 *
 * - 本进程不参与 Application 的本地代理初始化（见 TalkGhostApp.isMainProcess）；
 * - onCreate 阶段不加载模型，模型只在 preload() / synthesize() 中按需加载；
 * - native OOM / OOM killer 杀掉本进程时，主进程的 WebView、登录态、代理完全存活；
 *   主进程侧 TtsProxyClient 收到 onServiceDisconnected 后降级为系统语音。
 *
 * 进程生命周期：主进程 startService + bindService 拉起；每次调用重置空闲计时；
 * 空闲 [IDLE_STOP_MS] 后 stopSelf() 主动释放 ~200MB native 内存，避免长期占用。
 */
class TtsService : Service() {

    companion object {
        private const val TAG = "TalkGhostTtsSvc"

        /** 空闲 2 分钟自行退出，释放 native 推理内存（朗读一般不会连续空闲这么久）。 */
        private const val IDLE_STOP_MS = 120_000L

        private const val RC_OK = 0
        private const val RC_ENGINE = 1
        private const val RC_TIMEOUT = 2
    }

    /** 引擎实例：构造廉价，绝不在此处加载 63MB 模型。 */
    private val engine: AndroidTtsEngine by lazy { AndroidTtsEngine(applicationContext) }

    private val idleHandler = Handler(Looper.getMainLooper())
    private val lastTouchMs = AtomicLong(System.currentTimeMillis())

    private val idleStopRunnable = Runnable {
        if (System.currentTimeMillis() - lastTouchMs.get() >= IDLE_STOP_MS) {
            Log.i(TAG, ":tts 空闲超时，主动退出以释放 native 内存")
            stopSelf()
        } else {
            scheduleIdleStop()
        }
    }

    /** 每次 Binder 调用都刷新空闲计时，确保连续朗读期间不会被回收。 */
    private fun touch() {
        lastTouchMs.set(System.currentTimeMillis())
        idleHandler.removeCallbacks(idleStopRunnable)
        scheduleIdleStop()
    }

    private fun scheduleIdleStop() {
        idleHandler.postDelayed(idleStopRunnable, IDLE_STOP_MS)
    }

    private val binder = object : ITtsService.Stub() {

        override fun status(): Int = engine.statusCode()

        override fun preload() {
            touch()
            engine.preload()
        }

        /**
         * 同步合成并把 WAV 写到 outputPath。
         *
         * Binder 事务只传路径，不传音频字节（240 字 WAV 约 1~2MB，超过 ~1MB 事务上限）。
         * 两侧同属一个应用 UID，cacheDir 天然共享。
         */
        override fun synthesize(text: String?, voice: String?, rate: Float, outputPath: String?): Int {
            touch()
            if (text.isNullOrEmpty() || outputPath.isNullOrEmpty()) return RC_ENGINE
            val out = File(outputPath)
            return try {
                when (val outcome = engine.synthesize(text, voice ?: "", rate)) {
                    is TtsOutcome.Success -> {
                        FileOutputStream(out).use { stream -> stream.write(outcome.wav) }
                        RC_OK
                    }
                    is TtsOutcome.Failure -> {
                        if (outcome.kind == TtsFailKind.TIMEOUT) RC_TIMEOUT else RC_ENGINE
                    }
                }
            } catch (t: Throwable) {
                // native 侧 malloc 失败通常直接杀进程；这里兜住 JVM 层异常与写盘异常。
                Log.e(TAG, "合成/写盘失败(${t.javaClass.simpleName})")
                RC_ENGINE
            } finally {
                if (out.exists() && out.length() <= 0L) {
                    try { out.delete() } catch (_: Throwable) { }
                }
            }
        }
    }

    override fun onCreate() {
        super.onCreate()
        Log.i(TAG, ":tts 进程启动（模型仍未加载）")
        lastTouchMs.set(System.currentTimeMillis())
        scheduleIdleStop()
    }

    override fun onBind(intent: Intent): IBinder = binder

    /** 被 startService 拉起后不重建：进程被系统回收时也不自动重启，避免崩溃循环。 */
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int = START_NOT_STICKY

    override fun onDestroy() {
        idleHandler.removeCallbacksAndMessages(null)
        super.onDestroy()
        Log.i(TAG, ":tts 进程退出")
    }
}
