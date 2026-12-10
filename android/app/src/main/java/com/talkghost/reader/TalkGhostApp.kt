package com.talkghost.reader

import android.app.ActivityManager
import android.app.Application
import android.content.Context
import android.os.Build
import android.os.Process
import com.talkghost.reader.proxy.TalkGhostProxy

/** 应用入口：仅主进程启动内嵌代理，:tts 独立进程只跑语音引擎。 */
class TalkGhostApp : Application() {
    override fun onCreate() {
        super.onCreate()
        // 3.0.5：TTS 已拆到 :tts 进程。Application 会在每个进程各执行一次，
        // 若不在 :tts 中跳过代理初始化，会额外起一套 ServerSocket/工作线程池，
        // 既抢 18099 端口又吃内存，与「低配机减负」目标相反。
        if (isMainProcess()) {
            TalkGhostProxy.ensureStarted(this)
        }
    }

    /**
     * 判断当前是否主进程。API 28+ 用 Application.getProcessName()（精确）；
     * 低版本回退 ActivityManager.runningAppProcesses，取不到时按主进程处理。
     */
    private fun isMainProcess(): Boolean = try {
        val name = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            Application.getProcessName()
        } else {
            val am = getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
            val myPid = Process.myPid()
            am?.runningAppProcesses?.firstOrNull { it.pid == myPid }?.processName
        }
        name == null || name == packageName
    } catch (_: Exception) {
        // 探测失败按主进程处理：最多是 :tts 里多起一个回退随机端口的代理，
        // 不会导致朗读链路失效。
        true
    }
}
