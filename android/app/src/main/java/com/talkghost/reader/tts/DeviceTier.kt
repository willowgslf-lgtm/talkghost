package com.talkghost.reader.tts

import android.app.ActivityManager
import android.content.Context

/** 设备内存档位：决定朗读能力链路（LOW 永不创建 :tts 进程）。 */
enum class DeviceTier {
    LOW,
    MID,
    HIGH,
}

/**
 * 设备档位探测：只读系统 API，无网络、无模型加载、无阻塞。
 *
 * - LOW：isLowRamDevice 或 memoryClass < 128MB。直接走云端合成，
 *   连 :tts 进程都不创建，彻底避开 63MB 模型的 native 内存风险。
 * - MID：memoryClass 128~191MB，本地隔离进程优先，失败转云端。
 * - HIGH：memoryClass >= 192MB，本地隔离进程优先，失败转云端。
 */
object DeviceTierDetector {

    private const val MID_MEMORY_CLASS_MB = 128
    private const val HIGH_MEMORY_CLASS_MB = 192

    fun detect(context: Context): DeviceTier {
        return try {
            val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
                ?: return DeviceTier.LOW
            if (am.isLowRamDevice) return DeviceTier.LOW
            val memoryClass = am.memoryClass
            when {
                memoryClass < MID_MEMORY_CLASS_MB -> DeviceTier.LOW
                memoryClass < HIGH_MEMORY_CLASS_MB -> DeviceTier.MID
                else -> DeviceTier.HIGH
            }
        } catch (_: Throwable) {
            // 探测失败按最低档处理：只走云端，绝不在未知内存状况的设备上加载模型
            DeviceTier.LOW
        }
    }
}
