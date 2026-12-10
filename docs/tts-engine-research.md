# TalkGhost 语音朗读引擎选型调研报告

> 调研人：寇豆码（软件工程师）
> 日期：2026-12-10
> 性质：**只读调研**（未修改任何产品代码）
> 目的：为「离线兜底 + 云端多音色扩展」的朗读方案提供决策依据
> 源码：`D:/2026-12-10-13-33-53/talkghost/`

---

## 0. 结论先行（TL;DR）

| 问题 | 结论 |
|---|---|
| sherpa-onnx 能否恢复离线？ | **能，且改动很小**：现有 `:tts` 独立进程、AIDL 契约、`noCompress` 配置、flatDir 仓库全部保留着，只是 3.0.9 把实现掏空成了空壳 |
| 官方 AAR 直链可用？ | **可用**。`sherpa-onnx-2.0.3.aar` = 52,411,426 字节（约 50MB），海外 GitHub Actions 可 `curl` 直下 |
| 有没有更好的开源引擎？ | 有（Kokoro/Melo/Zipvoice 音质更高），但**体积和许可证都不适合做兜底**；sherpa-onnx + Piper VITS 仍是移动端离线兜底的最优解 |
| 能否在一个引擎上实现全部语音功能？ | **不能单靠一个引擎**：离线音色受体积限制只能放 1 个；多音色必须走云端或按需下载。建议「sherpa-onnx 离线兜底 + edge-tts 云端扩展 + 系统 TTS 最终兜底」三层 |
| 不自建服务能不能有多音色？ | **能**：edge-tts 直连微软 Edge 朗读 WebSocket，免费、免密钥、无需部署服务端（但有 LGPLv3 与非官方接口风险，见 §3.3） |
| APK 能否 < 50MB？ | **能**：关键是模型不进 APK，改为首次使用时下载到 `filesDir`。AAR 约 50MB 且含 4 个 ABI，建议按 ABI split 或只保留 arm64-v8a |

**⚠️ 最重要的发现（许可证红线）**：项目原用的 `zh_CN-xiao_ya-medium` 训练数据集是 **BZNSYP（数据堂），明确标注"仅非商业用途"**。若 TalkGhost 是商业产品，**不能继续用 xiao_ya**。建议改用 **chaowen（MIT，数据集 CC0）** 或 **huayan（MIT）**。详见 §2.1。

---

## 1. 现状诊断：为什么现在完全不能朗读

### 1.1 代码残留（好消息：骨架都在）

| 文件 | 现状 | 恢复价值 |
|---|---|---|
| `android/app/src/main/java/com/talkghost/reader/tts/CompositeTtsEngine.kt` | 三层编排器结构完整，但 `localAvailable()` 硬编码 `return false`（第 93 行）、`isReady()` 只查云端（第 79-84 行）、`voices()` 返回空表（第 132 行）、`statusFields()` 写死 `"cloudOnly": true, "localError": "offline_engine_removed"`（第 192-195 行） | 只需把本地分支恢复；`noteLocalFailure()`/`resetLocalState()` 等熔断逻辑仍是死代码，可直接复用 |
| `android/app/src/main/java/com/talkghost/reader/tts/TtsService.kt` | `:tts` 独立进程完整保留：AIDL Binder、空闲 2 分钟自杀、WAV 落盘到 `outputPath`、native OOM 隔离策略全部成功 | **零改动**即可复用 |
| `android/app/src/main/aidl/com/talkghost/reader/tts/ITtsService.aidl` | 契约保留 | 零改动 |
| `android/app/src/main/java/com/talkghost/reader/proxy/ProxyServer.kt:376` | `AndroidTtsEngine` 是空壳：`statusCode() = 3`、`isReady() = false`、`synthesize()` 恒返回 `Failure` | **这是唯一需要真正实现 sherpa-onnx 的地方** |
| `android/app/build.gradle:28-36` | `androidResources { noCompress.addAll(['onnx','fst','txt']) }` 仍在（JNI `AAsset_getBuffer` 读未压缩 asset 的必要条件） | 零改动；若改为 `filesDir` 下载则不再依赖此配置，但保留无害 |
| `android/app/build.gradle:39-41` | `buildFeatures { aidl = true }` 仍在 | 零改动 |
| `android/app/build.gradle:68-72` | `flatDir { dirs 'libs' }` 仍在 | 恢复 AAR 只需放文件 + 加一行依赖 |
| `android/app/build.gradle:76-77` | 注释：`3.0.9：离线 sherpa-onnx.aar 依赖已移除` | 改回 `implementation fileTree(dir: 'libs', include: ['*.aar'])` |
| `.github/workflows/android-apk.yml` | 目前**没有**下载 aar / 模型的步骤 | 需新增 curl 步骤（见 §5.3） |

### 1.2 失败链路

```
用户点朗读 → player.js → POST /api/tts → CompositeTtsEngine.synthesize()
  → cloud.isConfigured() == false（云端服务未部署）
  → TtsOutcome.Failure("tts_not_configured") → HTTP 500
  → 前端切系统 speechSynthesis → 中文语音包常缺失 → 静音
```

---

## 2. sherpa-onnx 恢复离线可行性（首选方案）

### 2.1 引擎与许可证

| 项目 | 值 |
|---|---|
| 仓库 | https://github.com/k2-fsa/sherpa-onnx |
| 代码 License | **Apache-2.0**（https://github.com/k2-fsa/sherpa-onnx/blob/master/LICENSE），允许商用，需保留声明 |
| 维护状态 | 活跃（v2.0.4 发布于 2026-12-09，调研时 1 天前） |
| Android 支持 | AAR 形式，`minSdk 21`，`compileSdk 34`，Kotlin JVM target 1.8；本项目 Kotlin/Java 21 向下兼容 |
| 中文 API 示例 | https://k2-fsa.github.io/sherpa/onnx/tts/apk.html |

### 2.2 AAR 直链（已用 GitHub API 核实精确字节数）

| 版本 | 文件 | 字节数 | 直链 |
|---|---|---:|---|
| v2.0.3 | `sherpa-onnx-2.0.3.aar` | 52,411,426 (~50MB) | https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.3/sherpa-onnx-2.0.3.aar |
| v2.0.3 | `sherpa-onnx-static-link-onnxruntime-2.0.3.aar` | 39,999,115 (~38MB) | https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.3/sherpa-onnx-static-link-onnxruntime-2.0.3.aar |
| v2.0.4 | `sherpa-onnx-2.0.4.aar` | 58,117,176 (~55MB) | https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/sherpa-onnx-2.0.4.aar |
| v2.0.4 | `sherpa-onnx-static-link-onnxruntime-2.0.4.aar` | 42,076,452 (~40MB) | https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/sherpa-onnx-static-link-onnxruntime-2.0.4.aar |

- Release 页：https://github.com/k2-fsa/sherpa-onnx/releases/tag/v2.0.3 / https://github.com/k2-fsa/sherpa-onnx/releases/tag/v2.0.4
- **推荐 v2.0.3**（与原项目一致，50MB，API 已验证；v2.0.4 仅 1 天新，暂不建议追新）。
- `static-link-onnxruntime` 变体体积小 10MB 左右，若在意体积可评估。
- **CI 下载**：`curl -L` 这些 URL 无鉴权、无验证码，海外 GitHub Actions `ubuntu-latest` 可直连。实测本调研环境也成功用 `curl -sL` 拉取到完整 release JSON。

### 2.3 中文离线音色模型（全部来自官方 `tts-models` release，精确字节数）

Release 页：https://github.com/k2-fsa/sherpa-onnx/releases/tag/tts-models
统一 URL 格式：

```
https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/<文件名>
```

| 模型文件名 | 字节数 | 约 MB | 说话人 | 音质/特点 | License | 商用 |
|---|---:|---:|---|---|---|---|
| `vits-piper-zh_CN-chaowen-medium.tar.bz2` | 60,443,846 | 58 | 1 女声 | Piper 中文，数据集 CC0 | **MIT** | ✅ 推荐 |
| `vits-piper-zh_CN-chaowen-medium-int8.tar.bz2` | **14,011,298** | **13.4** | 1 女声 | **INT8 量化，体积最小** | MIT | ✅ **首选兜底** |
| `vits-piper-zh_CN-chaowen-medium-fp16.tar.bz2` | 29,149,650 | 27.8 | 1 女声 | FP16，体积/音质折中 | MIT | ✅ |
| `vits-piper-zh_CN-huayan-medium.tar.bz2` | 67,255,926 | 64 | 1 女声 | 老牌中文音色，自然度较好，espeak cmn 音素 | **MIT** | ✅ 推荐（按需下载） |
| `vits-piper-zh_CN-xiao_ya-medium.tar.bz2` | 60,462,944 | 58 | 1 女声 | 原生中文，从零训练 | 模型 MIT，**数据集 BZNSYP 非商用** | ❌ **禁止商用** |
| `vits-piper-zh_CN-xiao_ya-medium-int8.tar.bz2` | 14,016,124 | 13.4 | 1 女声 | 同上，量化版 | 同上 | ❌ 禁止商用 |
| `vits-icefall-zh-aishell3.tar.bz2` | 31,559,701 | 30 | 174 | 多说话人（AISHELL3），可切换音色 | 需核 AISHELL3 数据条款 | ⚠️ 谨慎 |
| `vits-zh-aishell3.tar.bz2` | 146,922,607 | 140 | 174 | 多人，体积大 | 同上 | ⚠️ |
| `vits-zh-hf-*.tar.bz2`（echo/keqing/eula/doom/theresa 等 15 个） | ~118,000,000 | ~115 | 1~187 | 二次元/角色音色，音质较好 | 各模型卡不同，多为 CC-BY-NC | ⚠️ 逐个核 |
| `sherpa-onnx-vits-zh-ll.tar.bz2` | 118,810,709 | 113 | 5 | 多说话人 | 需核 | ⚠️ |
| `vits-melo-tts-zh_en.tar.bz2` | 167,006,755 | 159 | 1 | 中英混读好，MIT 上游 | 上游 MIT | ✅ 但太大 |
| `matcha-icefall-zh-baker.tar.bz2` | 75,447,879 | 72 | 1 女声 | Matcha-TTS，音质优于 VITS | 需核（BZNSYP 同源风险） | ⚠️ |
| `matcha-icefall-zh-en.tar.bz2` | 79,033,838 | 75 | 1 | 中英混读 | 需核 | ⚠️ |
| `kokoro-int8-multi-lang-v1_0.tar.bz2` | 132,353,410 | 126 | 53 | 中英双语多音色 | Apache-2.0（主权重） | ✅ 但太大 |
| `kokoro-int8-multi-lang-v1_1.tar.bz2` | 147,052,523 | 140 | 103 | 音色更多 | Apache-2.0 | ✅ 但太大 |
| `sherpa-onnx-zipvoice-distill-int8-zh-en-emilia.tar.bz2` | 109,162,785 | 104 | 多 | 最新一代，音质最佳 | 需核 | ⚠️ |

**许可证依据与链接**：
- Piper 音色许可证数据：https://piperhub.org/model/chaowen-chinese-cn-medium （License: MIT）、https://piperhub.org/model/huayan-chinese-cn-medium （License: MIT）、https://piperhub.org/model/xiao-ya-chinese-cn-medium （License: MIT，但数据集 Non-commercial）
- xiao_ya 数据集证据：https://huggingface.co/rhasspy/piper-voices/commit/1f265c6bbb3612a8581fc384c91b23fe0b5a0297 （MODEL_CARD 第 14-15 行：`URL: https://huggingface.co/openspeech/BZNSYP`、`License: Non-commercial use`）
- chaowen 数据集 CC0：https://blog.gitcode.com/d2972af36f4a157f675d7ff0238efdb8.html
- sherpa-onnx 官方提醒逐模型自查 license：https://k2-fsa.github.io/sherpa/onnx/tts/apk.html

### 2.4 与现有 Kotlin 代码的兼容性

- 接口匹配：`AndroidTtsEngine` 实现的 `TtsEngine` 接口（`Router.kt:94`）要求 `synthesize(text, voice, rate): TtsOutcome`，返回的 WAV 字节经 `TtsService` 写入 `outputPath`。sherpa-onnx 的 `OfflineTts.generate()` 返回 `samples: FloatArray` + `sampleRate`，按 WAV 头封装即可，**契约完全匹配**。
- 内存隔离：`TtsService` 已在 `android:process=":tts"` 独立进程，native OOM 只杀子进程。`OfflineTts` 构造放进 `AndroidTtsEngine.preload()`/`synthesize()` 即可。
- 资源读取：v2.0 起不再需要 `espeak-ng-data` 的 `data_dir`，直接用模型的 `lexicon.txt` + `tokens.txt` + `rule_fsts`。原 `build.gradle` 的 `noCompress` 保留即可，但如果模型改为 `filesDir` 下载，**直接传文件路径给 `OfflineTts` 更简单**，绕过 AAsset 压缩问题。
- 结论：**恢复工作量集中在 1 个类 + 1 处 Gradle 依赖 + CI 下载步骤**。

### 2.5 APK 体积测算与「首次使用时下载」方案

**AAR 体积Impact**：AAR 内含 4 个 ABI 的 `.so`（arm64-v8a、armeabi-v7a、x86、x86_64）。

| 策略 | AAR 计入体积 | 模型计入体积 | APK 增量 |
|---|---:|---:|---:|
| 原版（全打进包） | ~50MB | ~58MB（huayan/xiao_ya） | ~108MB → 原版约 200MB |
| AAR 全 ABI + int8 模型打进包 | ~50MB | ~13.4MB | ~65MB |
| **AAR + 模型按需下载（推荐）** | ~50MB（或按 ABI split 后 ~13MB） | 0 | **~50MB（split 后 ~15MB）** |

**推荐实现：模型首次使用时下载到 `filesDir`**

1. **打包 AAR，不打包模型**：`app/libs/sherpa-onnx-2.0.3.aar`，Gradle `implementation fileTree(dir: 'libs', include: ['*.aar'])`。
2. **模型作为 GitHub Release asset 单独发布**：把 `vits-piper-zh_CN-chaowen-medium-int8.tar.bz2` 解压后的 4~6 个文件（`.onnx`、`.onnx.json`、`tokens.txt`、`lexicon.txt`、`phone.fst`、`date.fst`、`number.fst`）上传到 TalkGhost 自己的 GitHub Release，或用 GitHub Raw / jsDelivr CDN。
3. **下载器**（新增 `TtsModelDownloader.kt`）：
   - 目标目录 `context.filesDir/tts-models/chaowen-int8/`；
   - `HttpURLConnection` 流式下载到 `.part` 临时文件 → 校验 SHA-256 → 原子 `renameTo`；
   - 下载完成后写 SharedPreferences 标记 `model_ready=true`；
   - 支持断点续传（`Range` 头）和失败重试 3 次；
   - 下载 Wi-Fi 限制可选（模型 ~13MB，流量可控）。
4. **按需触发**：`CompositeTtsEngine.preload()` 或首次 `synthesize()` 时，若模型未就绪 → 返回 `TtsOutcome.Failure(TtsFailKind.LOADING)`，前端提示"首次朗读需下载语音包（约 13MB）"，后台下载完成后自动重试。
5. **ABI split 可选**：在 `build.gradle` 加 `splits { abi { ... } }`，只保留 `arm64-v8a` + `armeabi-v7a`，每个 APK 的 AAR native 部分约 13MB，APK 总量可压到 ~30MB（但需处理应用更新逻辑）。
6. **沙箱注意**：`filesDir` 无需存储权限；不要把模型放外置存储，避免被系统清理。

**CI 配置示例**（在 `.github/workflows/android-apk.yml` 的 `Install npm deps` 前插入）：

```yaml
- name: Download sherpa-onnx AAR
  run: |
    mkdir -p android/app/libs
    curl -fL --retry 3 \
      -o android/app/libs/sherpa-onnx-2.0.3.aar \
      https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.3/sherpa-onnx-2.0.3.aar
    stat -c '%n %s bytes' android/app/libs/sherpa-onnx-2.0.3.aar
```

> 若选择模型打进包，再加一步下载 `tts-models` 并 `tar -xjf` 到 `android/app/src/main/assets/`。注意 `noCompress` 已配好。

---

## 3. 其它开源移动端中文 TTS 引擎对比

### 3.1 总览表

| 引擎 | License | 中文音质 | 离线可行 | Android 集成难度 | 模型体积 | 活跃维护 | 定位 |
|---|---|---|---|---|---|---|---|
| **sherpa-onnx + Piper VITS (chaowen/huayan)** | Apache-2.0 代码 / MIT 模型 | 中上（RTF 低、稳定） | ✅ 完全离线 | **低**（现成 AAR + Kotlin API） | 13~64MB | ✅ 活跃（v2.0.4） | **离线兜底首选** |
| sherpa-onnx + Kokoro multi-lang | Apache-2.0 | 高（103 音色，中英双语） | ✅ | 低（同 AAR） | **126~140MB（int8）** | ✅ | 云端/大包扩展，不适合兜底 |
| sherpa-onnx + Melo-TTS zh_en | 上游 MIT | 高（中英混读最佳） | ✅ | 中（需 lexicon/FST） | **159MB** | ✅ | 音质扩展，体积劝退 |
| sherpa-onnx + Zipvoice | 需核 | **最高**（新一代，Emilia） | ✅ | 中 | **104MB+** | ✅ | 未来可选项 |
| PaddleSpeech / Paddle Lite | Apache-2.0 代码；**CSMSC 数据集非商用** | 中上（FastSpeech2+HiFi-GAN） | ✅ | **高**（NDK/CMake/JNI 自建） | 压缩后 ~60MB | 维护一般 | 不推荐（集成成本高） |
| **edge-tts** | **LGPLv3**（库）/ MIT(srt.py) | **极高**（微软神经语音，晓晓/云扬等） | ❌ 必须联网 | 中（需 Kotlin WebSocket 实现） | 0 | ✅ 活跃 | **云端多音色扩展首选** |
| Android 系统 TextToSpeech | 系统/厂商 | 依赖语音包，参差 | ✅（有中文包时） | **极低**（原生 API） | 0 | 系统级 | **最终兜底**（当前前端已有） |
| Coqui TTS | MPL-2.0（已停止维护） | 中上 | ⚠️ 需自行转 ONNX | 高 | 60~120MB | ❌ **已停运** | 不推荐 |
| espnet | Apache-2.0 | 研究级 | ⚠️ | 极高（Python 栈） | 100MB+ | ✅ 学术活跃 | 不适合移动端 |
| GPT-SoVITS | MIT | 极高（声音克隆） | ⚠️ 理论可行 | **极高**（Rust/ONNX 自建，包体 360MB+） | 360MB+ | ✅ | 不实用 |

### 3.2 逐个说明

**PaddleSpeech / Paddle-Lite**
- 代码 Apache-2.0：https://github.com/PaddlePaddle/PaddleSpeech
- Android demo 基于 Paddle Lite Java API（`fastspeech2_csmsc_arm.nb` + `mb_melgan_csmsc_arm.nb`），需 Gradle 自动下载模型，NDK/CMake 编译：https://github.com/PaddlePaddle/PaddleSpeech/tree/develop/demos/TTSAndroid
- 量化后 FastSpeech2+HiFi-GAN 约 60MB：https://blog.csdn.net/weixin_36019375/article/details/154808545
- **硬伤**：CSMSC（数据堂）数据集非商用限制，与 xiao_ya 同类问题；且要引入整套 Paddle Lite 推理库和 NDK 构建链，与现有 Capacitor 工程差异大。**不推荐**。

**Sherpa-ONNX + Melo-TTS / Kokoro / VITS 中文**
- MeloTTS 上游 MIT：https://github.com/myshell-ai/MeloTTS （中文仅 1 个 speaker，中英混读自然）
- Kokoro：https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/kokoro.html （v1_1 有 103 个中英音色，Apache-2.0）
- 共同问题：**模型 120~160MB**，打进 APK 不可接受；按需下载也需用户等 1~2 分钟。适合作为"云端扩展的离线替代"，但 edge-tts 音色更多且零体积，性价比低。

**edge-tts（强烈建议作为云端扩展）**
- 仓库：https://github.com/rany2/edge-tts
- **License 注意**：不是纯 MIT！`src/edge_tts/srt.py` 为 MIT，其余文件为 **LGPLv3**（https://github.com/rany2/edge-tts/blob/master/LICENSE）。若只调用其协议、不分发其代码，用 Kotlin 自己实现 WebSocket 客户端可规避 LGPL 传染。
- 免费、无 API Key、无需注册：https://edge-tts.com/zh-CN/
- 中文音色：`zh-CN-XiaoxiaoNeural`（晓晓，女）、`zh-CN-YunxiNeural`（云希，男）、`zh-CN-YunjianNeural`（云健）、`zh-CN-XiaoyiNeural`（晓伊）、`zh-CN-YunyangNeural`（云扬）等，支持 rate/pitch 调节。
- 限制：单次请求 >3000~5000 字符截断；微软未公开接口，稳定性依赖社区；国内网络可能需代理。
- **本项目适配点**：`CloudTtsClient` 已有 `MAX_TEXT_CHARS = 300` 分段，天然满足长度限制；`configure(url, apiKey, enabled)` 可把 url 指向自建的 edge-tts 网关。**若不想自建服务**：用 OkHttp 直连微软 WebSocket `wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1`，实现 `Sec-MS-GEC` token 生成（Python 版可见于 edge-tts 源码），即可完全免去服务端。
- ⚠️ **必须标注**：这是"不需要密钥/服务地址"的方案，但**依赖微软非官方接口**，存在随时失效风险；建议保留现有 `CloudTtsClient` 的自建服务地址作为可配置项，双轨并行。

**Android 系统内置 TTS**
- 原生 `android.speech.tts.TextToSpeech`，零模型体积、零依赖。
- 中文音质完全取决于手机是否安装 Google TTS 中文语音包 / 厂商引擎（如讯飞）；国内定制 ROM 通常有，原生 AOSP 可能缺失。
- 当前 `player.js` 已实现"全失败后切系统语音"，**无需改动**。

**Coqui TTS / espnet / GPT-SoVITS**
- Coqui TTS：MPL-2.0，但公司已停止运营，仓库归档，不建议新项目采用。
- espnet：Apache-2.0，研究框架，Python 依赖栈过重，无现成 AAR。
- GPT-SoVITS：MIT，音质极高（5 秒零样本克隆），但端侧需 Rust/ONNX 自建（如 https://github.com/nulldefine/gpt-sovits-onnx-rs），包体 360MB+，不适合阅读 App 兜底场景。
- 结论：**三者都不适合 TalkGhost 当前需求**。

---

## 4. 推荐方案（具体可落地）

### 4.1 架构：三层朗读保障

```
第 1 层（默认，有网时）：edge-tts 云端多音色
    ↓ 失败/无网
第 2 层（离线兜底）：sherpa-onnx + chaowen-int8（13.4MB，首次下载到 filesDir）
    ↓ 模型未下载/内存不足
第 3 层（最终兜底）：Android 系统 TextToSpeech（现有 player.js 逻辑）
```

**为什么这样排序**：有网时优先用高质量的微软神经语音（多音色）；无网时自动落到本地小模型；极端情况还有系统语音。用户感知是"永远有声音"。

### 4.2 具体推荐配置

| 项 | 选择 | 理由 |
|---|---|---|
| 引擎版本 | sherpa-onnx **v2.0.3** AAR | 与原项目一致，稳定，50MB |
| 离线模型 | `vits-piper-zh_CN-chaowen-medium-int8.tar.bz2` | **MIT + CC0 数据集可商用**，13.4MB 最小，单女声够兜底 |
| 备选离线模型 | `vits-piper-zh_CN-huayan-medium.tar.bz2`（64MB，MIT） | 音质更好，按需下载，作为"高级离线音色"可选 |
| 模型分发 | App 内首次下载到 `filesDir/tts-models/` | APK 保持 < 50MB |
| 云端音色 | edge-tts（Kotlin OkHttp WebSocket 直连，或复用现有 `CloudTtsClient` 指向自建网关） | 免密钥、免部署、音色多 |
| 最终兜底 | 系统 TTS（保留现状） | 零改动 |

### 4.3 需要改哪些文件（实现路径）

| 文件 | 改动 |
|---|---|
| `android/app/build.gradle` | 第 76-77 行注释改为恢复依赖：`implementation fileTree(dir: 'libs', include: ['*.aar'])`；可选加 ABI splits |
| `android/app/libs/` | 新增 `sherpa-onnx-2.0.3.aar`（CI 下载，不入库） |
| `android/app/src/main/java/com/talkghost/reader/proxy/ProxyServer.kt:376` | **核心**：重写 `AndroidTtsEngine`，内部持有 `com.k2fsa.sherpa.onnx.OfflineTts`，实现 `preload()`/`synthesize()`/`statusCode()`/`voices()`；把 `FloatArray` 封成 WAV `ByteArray` |
| `android/app/src/main/java/com/talkghost/reader/tts/CompositeTtsEngine.kt` | 恢复 `localAvailable()`（第 93 行）：模型已下载 + 内存闸门通过 + 未熔断；`synthesize()`（第 138 行）改为本地优先 → 云端兜底；修正 `isReady()`/`voices()`/`statusFields()`/`activeEngineName()` |
| `android/app/src/main/java/com/talkghost/reader/tts/TtsService.kt` | 零改动（AIDL 与进程隔离已就绪） |
| **新增** `android/app/src/main/java/com/talkghost/reader/tts/TtsModelDownloader.kt` | 模型下载器：SHA-256 校验、原子替换、进度回调、Wi-Fi 策略 |
| **新增** `android/app/src/main/java/com/talkghost/reader/tts/EdgeTtsClient.kt`（可选） | 若走免服务端路线：OkHttp WebSocket + Sec-MS-GEC token + MP3 字节流；实现 `TtsOutcome` 转换 |
| `android/app/src/main/assets/tts-cloud.json`（若存在） | 云端 URL 可留空（edge-tts 直连不需要）或指向用户自建网关 |
| `.github/workflows/android-apk.yml` | 增加 AAR 下载步骤（见 §2.5）；若模型打进包则再加模型下载解压步骤 |
| `docs/` | 新增本调研报告（已完成） |

### 4.4 CI 依赖来源汇总

| 依赖 | 直链 | 是否需密钥 |
|---|---|---|
| sherpa-onnx AAR | https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.3/sherpa-onnx-2.0.3.aar | ❌ 完全开源免配置 |
| chaowen-int8 模型 | https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-zh_CN-chaowen-medium-int8.tar.bz2 | ❌ 完全开源免配置 |
| huayan 模型（可选） | https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-zh_CN-huayan-medium.tar.bz2 | ❌ 完全开源免配置 |
| edge-tts 云端音色 | 微软 Edge WebSocket（Kotlin 直连） | ❌ **不需要密钥、不需要服务地址** |
| 自建 TTS 服务（可选保留） | `CloudTtsClient.configure(url, apiKey, enabled)` | ⚠️ **需用户提供 url + apiKey**（若启用此路径） |
| 系统 TTS | Android 原生 API | ❌ 免配置 |

---

## 5. 风险与注意事项

1. **许可证红线**：`xiao_ya` 数据集 BZNSYP 非商用 → 商业产品禁止使用。`vits-zh-hf-*` 多为 CC-BY-NC，商用前必须逐个核模型卡。
2. **edge-tts 非官方接口**：微软随时可能变更协议或加鉴权；建议保留 `CloudTtsClient` 的可配 URL 作为逃生舱，且前端重试逻辑已有。
3. **edge-tts LGPLv3**：若直接把 Python 库打进 Android 会引入 LGPL 义务；建议用 Kotlin 自行实现协议（仅参考其开源实现），避免分发其代码。
4. **模型首次下载体验**：需 UI 提示"下载语音包"并允许取消；下载失败要有清楚的错误码和手动重试入口。
5. **native OOM**：`OfflineTts` 必须在 `:tts` 进程构造，绝不能在主进程；现有 `TtsService` 已隔离，勿破坏。
6. **AAR 版本匹配**：v2.0.3 的 Kotlin API 与 v2.0.4 可能有细微差异，恢复时以 v2.0.3 的 `SherpaOnnxTtsEngine` 示例为准（https://github.com/k2-fsa/sherpa-onnx/tree/v2.0.3/android/SherpaOnnxTtsEngine）。

---

## 6. 全部来源链接

### sherpa-onnx 官方
- 仓库：https://github.com/k2-fsa/sherpa-onnx
- License：https://github.com/k2-fsa/sherpa-onnx/blob/master/LICENSE
- v2.0.3 Release：https://github.com/k2-fsa/sherpa-onnx/releases/tag/v2.0.3
- v2.0.4 Release：https://github.com/k2-fsa/sherpa-onnx/releases/tag/v2.0.4
- tts-models Release：https://github.com/k2-fsa/sherpa-onnx/releases/tag/tts-models
- 预训练模型文档：https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/index.html
- 全部模型与试听：https://k2-fsa.github.io/sherpa/onnx/tts/all/index.html
- 中文模型页：https://k2-fsa.github.io/sherpa/onnx/tts/all/Chinese/index.html
- Android APK 与 demo：https://k2-fsa.github.io/sherpa/onnx/tts/apk.html
- Kotlin API 示例（xiao_ya）：https://k2-fsa.github.io/sherpa/onnx/tts/all/Chinese/vits-piper-zh_CN-xiao_ya-medium.html

### Piper 音色许可证
- PiperHub chaowen：https://piperhub.org/model/chaowen-chinese-cn-medium
- PiperHub huayan：https://piperhub.org/model/huayan-chinese-cn-medium
- PiperHub xiao-ya：https://piperhub.org/model/xiao-ya-chinese-cn-medium
- xiao_ya MODEL_CARD（BZNSYP 非商用证据）：https://huggingface.co/rhasspy/piper-voices/commit/1f265c6bbb3612a8581fc384c91b23fe0b5a0297
- 中文 Piper 音色对比：https://blog.gitcode.com/d2972af36f4a157f675d7ff0238efdb8.html

### 其它引擎
- edge-tts：https://github.com/rany2/edge-tts ，License：https://github.com/rany2/edge-tts/blob/master/LICENSE
- edge-tts 中文音色列表：https://edge-tts.com/zh-CN/
- edge-tts 实战（音色 ID/踩坑）：https://www.smallfiredragon.com/skills/edge-tts-skill-voice-synthesis-practical-guide-2026
- MeloTTS：https://github.com/myshell-ai/MeloTTS （MIT）
- Kokoro 文档：https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/kokoro.html
- PaddleSpeech：https://github.com/PaddlePaddle/PaddleSpeech （Apache-2.0）
- Paddle Lite TTS Android demo：https://github.com/PaddlePaddle/PaddleSpeech/tree/develop/demos/TTSAndroid
- GPT-SoVITS：https://github.com/RVC-Boss/GPT-SoVITS （MIT）
- GPT-SoVITS ONNX Rust（端侧）：https://github.com/nulldefine/gpt-sovits-onnx-rs

### 项目内文件
- `android/app/src/main/java/com/talkghost/reader/tts/CompositeTtsEngine.kt`
- `android/app/src/main/java/com/talkghost/reader/tts/TtsService.kt`
- `android/app/src/main/java/com/talkghost/reader/proxy/ProxyServer.kt`（`AndroidTtsEngine` 在第 376 行）
- `android/app/build.gradle`
- `.github/workflows/android-apk.yml`

---

## 7. 决策建议（一句话）

**恢复 sherpa-onnx v2.0.3 离线兜底，模型选 `chaowen-int8`（MIT/CC0，13.4MB，首次下载），云端改用 edge-tts 直连（免密钥免部署）做多音色扩展，系统 TTS 保留为最终兜底——即可在 APK < 50MB 的前提下，做到"没网能读、有网好听"；务必避开 xiao_ya 的非商用数据集红线。**
