package com.talkghost.reader.tts

import android.app.ActivityManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.DeadObjectException
import android.os.IBinder
import android.os.RemoteException
import android.util.Log
import com.talkghost.reader.proxy.AndroidTtsEngine
import com.talkghost.reader.proxy.TtsEngine
import com.talkghost.reader.proxy.TtsFailKind
import com.talkghost.reader.proxy.TtsOutcome
import com.talkghost.reader.proxy.TtsVoice
import java.io.BufferedReader
import java.io.File
import java.io.FileReader
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 主进程内的 TTS 代理：实现 [TtsEngine] 接口，把所有 native 工作转发到 :tts 进程。
 *
 * 契约保持 3.0.4 不变（Router / 前端零改动即可工作）：
 * - isReady() 非阻塞，低配机直接返回 false → /api/tts/status 报 503 → 前端走系统语音；
 * - synthesize() 同步阻塞到结果或超时，任何失败都返回 Failure，绝不抛异常到代理线程。
 *
 * 崩溃处理：:tts 进程 native OOM 被杀时 onServiceDisconnected/onBindingDied 触发，
 * 计数达到 [MAX_CRASHES] 后本会话永久降级（degraded=true）；期间所有 /api/tts 返回
 * 503 edge_tts_missing，player.js 立即切系统语音。第一次崩溃允许一次重连。
 */
class TtsProxyClient(context: Context) : TtsEngine {

    companion object {
        private const val TAG = "TalkGhostTtsClient"

        /** 绑定 :tts 的等待上限；超时即降级，绝不无限阻塞代理工作线程。 */
        private const val BIND_TIMEOUT_MS = 8_000L

        /** 复用缓存 Binder 前的廉价探活上限；空闲自杀留下的死引用不得计入崩溃。 */
        private const val BINDER_PING_TIMEOUT_MS = 500L

        /**
         * 单次合成的端到端超时（含 Binder 往返）：后端 native 卡死也不拖垮主进程。
         * 3.0.6：30s → 28s。:tts 侧预算为「加载 8s + 合成 18s = 26s」，
         * 必须留在本值以内，也留在前端 60s 请求超时以内。
         */
        private const val CALL_TIMEOUT_MS = 28_000L

        /** 连续崩溃达到该次数后本会话不再重连。 */
        private const val MAX_CRASHES = 2

        /** :tts 回报的模型状态，与 TtsService/AndroidTtsEngine.statusCode() 对齐。 */
        const val STATUS_IDLE = 0
        const val STATUS_LOADING = 1
        const val STATUS_READY = 2
        const val STATUS_FAILED = 3

        /**
         * 允许启用内嵌模型的最低 heap 上限（MB）。
         * 512MB RAM 的低配机 memoryClass 通常 64~96MB，直接降级；
         * 1GB 机型一般 128MB 及以上，可尝试（即使失败也已被进程隔离兜住）。
         */
        private const val MIN_MEMORY_CLASS_MB = 128

        /** /proc/meminfo MemAvailable 低于该值（MB）时同样降级（0 表示读取失败，不拦截）。 */
        private const val MIN_AVAILABLE_MEMORY_MB = 160

        /** WAV 头长度：小于等于它视为无有效音频。 */
        private const val WAV_HEADER = 44
    }

    private val appContext: Context = context.applicationContext

    private val lock = Any()

    @Volatile
    private var binder: ITtsService? = null

    /** 是否已实际 bindService（unbind 需要配对，且只能 unbind 一次）。 */
    private var bound = false

    /** 并发合成槽位（Router 上限 2）共享同一个绑定，引用计数归零才 unbind。 */
    private var bindRefs = 0

    @Volatile
    private var degraded = false

    @Volatile
    private var crashCount = 0

    /** 最近一次已知的 :tts 模型状态；未持有 Binder 时读它，绝不为探测而拉起进程。 */
    @Volatile
    private var lastKnownStatus = STATUS_IDLE

    /** 最近一次失败原因（诊断用，只放固定枚举串，不含用户文本）。 */
    @Volatile
    private var lastError = ""

    @Volatile
    private var bindLatch = CountDownLatch(1)

    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, service: IBinder?) {
            binder = ITtsService.Stub.asInterface(service)
            bindLatch.countDown()
        }

        override fun onServiceDisconnected(name: ComponentName?) = handleRemoteDisconnect()

        override fun onBindingDied(name: ComponentName?) = handleRemoteDisconnect()

        override fun onNullBinding(name: ComponentName?) = handleRemoteDisconnect()
    }

    /**
     * 断开回调：先 countDown 唤醒可能持锁等待的 acquire()，再进锁清理状态。
     * 只有此前存在活跃绑定/Binder 才计为崩溃；release() 主动解绑后的空闲退出不计。
     */
    private fun handleRemoteDisconnect() {
        val hadBinder = binder != null
        binder = null
        bindLatch.countDown()
        val wasBound = synchronized(lock) {
            val active = bound || hadBinder
            bound = false
            active
        }
        if (wasBound) onRemoteCrash()
    }

    /** :tts 进程消失：第一次允许重连，反复崩溃则永久降级。 */
    private fun onRemoteCrash() {
        crashCount += 1
        lastError = "process_crash"
        if (crashCount >= MAX_CRASHES) {
            degraded = true
            Log.e(TAG, ":tts 进程连续崩溃 $crashCount 次，本会话降级为系统语音")
        } else {
            Log.w(TAG, ":tts 进程断开（第 $crashCount 次），允许一次重连")
        }
    }

    /**
     * 低配闸门：与 /api/tts/status 的语义保持一致。
     *
     * 低 RAM 设备根本不拉起 :tts 进程，连 63MB 模型文件都不会读，
     * 最大限度保护主进程；朗读由 WebView 的 SpeechSynthesis（系统语音）承接。
     */
    override fun isReady(): Boolean {
        if (degraded) return false
        // 3.1.4：模型不进 APK，必须先下载落地；否则 :tts 进程没有可加载的模型。
        if (!TtsModelDownloader.isReady(appContext)) return false
        return !isLowMemoryDevice()
    }

    private fun isLowMemoryDevice(): Boolean {
        return try {
            val am = appContext.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
                ?: return true
            if (am.isLowRamDevice) {
                Log.i(TAG, "低 RAM 设备：内嵌 TTS 降级为系统语音")
                return true
            }
            val memoryClass = am.memoryClass
            if (memoryClass < MIN_MEMORY_CLASS_MB) {
                Log.i(TAG, "heap 上限 ${memoryClass}MB < ${MIN_MEMORY_CLASS_MB}MB：内嵌 TTS 降级为系统语音")
                return true
            }
            val availableMb = readMemAvailableMb()
            if (availableMb in 1 until MIN_AVAILABLE_MEMORY_MB) {
                Log.i(TAG, "系统可用内存 ${availableMb}MB 偏低：内嵌 TTS 降级为系统语音")
                return true
            }
            false
        } catch (t: Throwable) {
            // 探测失败按低配处理（安全侧），绝不因为探测异常而拉起高内存引擎
            Log.w(TAG, "内存探测失败(${t.javaClass.simpleName})，按低配降级")
            true
        }
    }

    /** 读取 /proc/meminfo 的 MemAvailable（MB）；读取失败返回 0 表示「不拦截」。 */
    private fun readMemAvailableMb(): Int {
        return try {
            BufferedReader(FileReader("/proc/meminfo")).use { reader ->
                var result = 0
                while (true) {
                    val line = reader.readLine() ?: break
                    if (!line.startsWith("MemAvailable:")) continue
                    val kb = line.substringAfter(':').trim()
                        .split(Regex("\\s+")).firstOrNull()?.toIntOrNull() ?: 0
                    result = kb / 1024
                    break
                }
                result
            }
        } catch (_: Throwable) {
            0
        }
    }

    /** 3.1.4：模型就绪后暴露单一离线音色；面板会标注「离线可用」。 */
    override fun voices(): List<TtsVoice> = if (isReady()) {
        listOf(
            TtsVoice(
                AndroidTtsEngine.LOCAL_VOICE_ID,
                "晓文（离线）",
                "女",
                listOf("离线可用", "本地", "女声"),
            )
        )
    } else {
        emptyList()
    }

    /**
     * 登录后的 fire-and-forget 预加载：只拉起 :tts 进程并投递指令，立即返回。
     * 解绑不影响加载：进程已由 startService 持有，加载线程在 :tts 中继续执行。
     */
    override fun preload() {
        if (!isReady()) return
        val service = acquire() ?: return
        try {
            service.preload()
        } catch (t: Throwable) {
            onBinderFailure(t)
        } finally {
            release()
        }
    }

    /**
     * 查询 :tts 的模型状态（非阻塞）：0=idle 1=loading 2=ready 3=failed。
     *
     * 未持有 Binder 时返回最近一次已知值——本方法绝不为了探测而绑定/拉起进程，
     * 保证 /api/tts/status 仍然是「开屏瞬时返回」。DeadObject 只清引用、不计崩溃
     * （真正的进程死亡由 onServiceDisconnected 计数）。
     */
    fun status(): Int {
        val current = binder ?: return lastKnownStatus
        return try {
            val s = current.status()
            lastKnownStatus = s
            if (s == STATUS_FAILED) lastError = "native_load_failed"
            s
        } catch (_: DeadObjectException) {
            binder = null
            lastKnownStatus
        } catch (_: RemoteException) {
            binder = null
            lastKnownStatus
        } catch (_: Throwable) {
            lastKnownStatus
        }
    }

    /** 最近一次已知失败原因；空串表示本轮没有记录到失败。 */
    fun lastError(): String = when {
        degraded -> "session_degraded"
        lastKnownStatus == STATUS_FAILED -> lastError.ifEmpty { "native_load_failed" }
        else -> lastError
    }

    /**
     * 用户主动「重新探测音色」时调用：清空降级/崩溃计数；
     * 若 :tts 已停在 FAILED（模型加载失败在该进程内是粘性的），就结束它，
     * 让下一次合成拉起一个干净进程重试，用户不必杀 App。
     */
    fun resetDegradation() {
        synchronized(lock) {
            degraded = false
            crashCount = 0
            lastKnownStatus = STATUS_IDLE
            lastError = ""
            val current = binder ?: return
            val failed = try {
                current.status() == STATUS_FAILED
            } catch (_: Throwable) {
                true
            }
            if (!failed) return
            Log.i(TAG, ":tts 处于 FAILED，重置时结束该进程以便重新加载模型")
            val shouldUnbind = bound
            bound = false
            binder = null
            bindRefs = 0
            if (shouldUnbind) {
                try { appContext.unbindService(connection) } catch (_: Throwable) { }
            }
            try { appContext.stopService(Intent(appContext, TtsService::class.java)) } catch (_: Throwable) { }
        }
    }

    /** 模型是否就绪；仅用于 /api/tts/preload 回报，绝不主动拉起进程。 */
    override fun isModelLoaded(): Boolean = status() == STATUS_READY

    /** 预留给未来能力探测：当前 :tts 进程存活即视为已加载尝试过。 */
    fun isProcessAlive(): Boolean = binder != null && !degraded

    /**
     * 合成一段语音。所有异常都被转成 TtsOutcome.Failure，
     * 保证 Router 的 catch 永远不需要处理 native 侧问题。
     */
    override fun synthesize(text: String, voice: String, rate: Float): TtsOutcome {
        if (!isReady()) {
            lastError = if (isLowMemoryDevice()) "low_memory" else "unavailable"
            return TtsOutcome.Failure(TtsFailKind.ENGINE)
        }
        val service = acquire() ?: run {
            lastError = "bind_failed"
            return TtsOutcome.Failure(TtsFailKind.ENGINE)
        }

        val outDir = File(appContext.cacheDir, "tts-out")
        if (!outDir.exists()) {
            try { outDir.mkdirs() } catch (_: Throwable) { }
        }
        val wavFile = File(outDir, "tg-" + System.nanoTime() + "-" + Thread.currentThread().id + ".wav")

        var result: TtsOutcome = TtsOutcome.Failure(TtsFailKind.ENGINE)
        val latch = CountDownLatch(1)
        Thread({
            try {
                val rc = service.synthesize(text, voice, rate, wavFile.absolutePath)
                result = when (rc) {
                    0 -> {
                        val bytes = if (wavFile.exists()) wavFile.readBytes() else ByteArray(0)
                        if (bytes.size > WAV_HEADER) {
                            lastKnownStatus = STATUS_READY
                            lastError = ""
                            TtsOutcome.Success(bytes)
                        } else {
                            lastError = "empty_audio"
                            TtsOutcome.Failure(TtsFailKind.ENGINE)
                        }
                    }
                    2 -> {
                        lastError = "engine_timeout"
                        TtsOutcome.Failure(TtsFailKind.TIMEOUT)
                    }
                    else -> {
                        lastError = "engine_error"
                        TtsOutcome.Failure(TtsFailKind.ENGINE)
                    }
                }
            } catch (t: Throwable) {
                onBinderFailure(t)
                Log.e(TAG, "Binder 合成调用失败(${t.javaClass.simpleName})")
                lastError = "binder_error"
                result = TtsOutcome.Failure(TtsFailKind.ENGINE)
            } finally {
                latch.countDown()
            }
        }, "tg-tts-binder").apply { isDaemon = true }.start()

        val done = try {
            latch.await(CALL_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            false
        }
        if (!done) {
            Log.w(TAG, ":tts 合成超时（${CALL_TIMEOUT_MS}ms），降级")
            lastError = "call_timeout"
            result = TtsOutcome.Failure(TtsFailKind.TIMEOUT)
        }
        try { wavFile.delete() } catch (_: Throwable) { }
        release()
        return result
    }

    /** Binder 远端异常：DeadObject/RemoteException 意味着 :tts 进程已死。 */
    private fun onBinderFailure(t: Throwable) {
        if (t is DeadObjectException || t is RemoteException) {
            binder = null
            synchronized(lock) { bound = false }
            onRemoteCrash()
        }
    }

    /** 500ms 内调用 status() 探活；DeadObject/RemoteException/超时均视为可重绑的陈旧引用。 */
    private fun pingBinder(service: ITtsService): Boolean {
        val done = CountDownLatch(1)
        val alive = AtomicBoolean(false)
        Thread({
            try {
                service.status()
                alive.set(true)
            } catch (_: DeadObjectException) {
                // :tts 空闲退出遗留的死 Binder：只重绑，不计崩溃
            } catch (_: RemoteException) {
                // 同上
            } catch (_: Throwable) {
                // 其它 Binder 异常同样按陈旧引用处理
            } finally {
                done.countDown()
            }
        }, "tg-tts-binder-ping").apply { isDaemon = true }.start()
        return try {
            done.await(BINDER_PING_TIMEOUT_MS, TimeUnit.MILLISECONDS) && alive.get()
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            false
        }
    }

    /**
     * 获取 Binder（引用计数）。startService 保证 :tts 在 unbind 后仍存活，
     * 直到它自己的空闲计时器到期，避免反复加载 63MB 模型。
     */
    private fun acquire(): ITtsService? {
        synchronized(lock) {
            if (degraded) return null
            val cached = binder
            if (cached != null) {
                if (pingBinder(cached)) {
                    bindRefs += 1
                    return cached
                }
                Log.w(TAG, ":tts Binder 已失效，重新绑定（不计崩溃）")
                binder = null
                if (bound) {
                    bound = false
                    try { appContext.unbindService(connection) } catch (_: Throwable) { }
                }
                bindRefs = 0
            } else {
                bindRefs = 0
            }

            val latch = CountDownLatch(1)
            bindLatch = latch
            val intent = Intent(appContext, TtsService::class.java)
            val started = try {
                appContext.startService(intent)
                appContext.bindService(intent, connection, Context.BIND_AUTO_CREATE)
            } catch (t: Throwable) {
                Log.e(TAG, "拉起 :tts 进程失败(${t.javaClass.simpleName})")
                false
            }
            if (!started) return null

            val connected = try {
                latch.await(BIND_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                false
            }
            val service = binder
            if (!connected || service == null) {
                Log.w(TAG, "绑定 :tts 超时/失败，降级")
                if (bound) {
                    try { appContext.unbindService(connection) } catch (_: Throwable) { }
                    bound = false
                }
                return null
            }
            bound = true
            bindRefs = 1
            return service
        }
    }

    /** 引用计数归零才解绑；:tts 进程由 startService 保持存活至空闲退出。 */
    private fun release() {
        synchronized(lock) {
            if (bindRefs > 0) bindRefs -= 1
            if (bindRefs == 0) {
                val shouldUnbind = bound
                // 先清状态再 unbind：避免空闲退出/断开回调把正常解绑误计为崩溃。
                bound = false
                binder = null
                if (shouldUnbind) {
                    try { appContext.unbindService(connection) } catch (_: Throwable) { }
                }
            }
        }
    }
}
