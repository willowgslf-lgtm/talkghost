package com.talkghost.reader.tts;

/**
 * 主进程 <-> :tts 独立进程的 Binder 契约（3.0.5 播放闪退根治）。
 *
 * 设计要点：
 * 1. Sherpa-ONNX 的 63MB 模型与 native 推理缓冲区全部驻留 :tts 进程。
 *    native malloc 失败 / Linux OOM killer 最多杀掉 :tts 进程，主进程（WebView +
 *    本地代理 + 登录态）不受影响，朗读降级为系统语音即可。
 * 2. 音频**不**通过 Binder 传递：Binder 同步事务上限约 1MB，而一段 240 字 WAV
 *    通常 1~2MB。改为 :tts 写共享 cacheDir 下的临时文件，主进程读回后删除，
 *    Binder 只传文件路径（几百字节）。
 * 3. 所有方法都不在主进程加载模型；status() 是纯状态查询，绝不阻塞。
 */
interface ITtsService {
    /** 引擎状态：0=IDLE, 1=LOADING, 2=READY, 3=FAILED。 */
    int status();

    /** 幂等触发后台加载模型，立即返回；低配机上引擎侧直接判定失败。 */
    void preload();

    /**
     * 合成语音并写入 outputPath（应用共享 cacheDir 内的临时文件）。
     * @return 0=成功, 1=引擎失败, 2=超时/超时降级
     */
    int synthesize(String text, String voice, float rate, String outputPath);
}
