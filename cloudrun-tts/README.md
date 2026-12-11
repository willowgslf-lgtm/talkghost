# TalkGhost edge-tts 网关（多音色云端朗读）

把原来的 sherpa-onnx 单音色服务替换为 **edge-tts 网关**：**24 个可选音色**（14 个真实中文神经音色 + 10 个明确标注「变体」的 pitch/rate 演绎预设，含普通话 / 粤语 / 台湾 / 辽宁话 / 陕西话），免密钥、免模型、纯 Python。

> 说明：微软 Edge 免费朗读接口目前只提供 **14 个**中文音色（用 `edge_tts.list_voices()` 实测，其余中文声线属 Azure 付费目录、在这里会失败，故不列入）。为真正满足「音色多一些」，网关额外提供 10 个由 pitch/rate 实现的演绎变体（温柔/活力/沉稳/播报/慢速等），在音色面板里带「变体」标签，用户可清楚区分。若微软后续增加中文音色，`/voices` 会自动带上，无需改代码或重打包。

## API 契约（已对齐现有 `CloudTtsClient.kt`，无需改合成路径）

| 端点 | 方法 | 请求 | 响应 |
|---|---|---|---|
| `/health` | GET | — | `{"ok":true,"ready":true,"model_loaded":true,"engine":"edge-tts","voices":N}` |
| `/voices` | GET | 可选 `?refresh=1` 强制刷新 | `{"ok":true,"count":N,"voices":[{"id","name","gender","tags"},...]}` |
| `/tts` | POST | `{"text":"...","voice":"zh-CN-XiaoxiaoNeural","rate":1.0,"format":"mp3"}` | MP3 字节流 `audio/mpeg` |
| `/info` | GET | — | 诊断信息（不泄露 apiKey） |
| `/warmup` | GET/POST | — | 强制刷新音色缓存 |

可选鉴权：服务端设置 `API_KEY` 后，客户端需在 `/tts`、`/voices` 带 `X-API-Key` 头（Android 客户端已支持）。`/health` 保持公开。

## Railway 部署步骤

1. 登录 https://railway.app → **New Project** → **Deploy from GitHub repo**，选择本仓库；Root Directory 设为 `cloudrun-tts`（关键，否则 Dockerfile 找不到）。
2. Railway 检测到 `Dockerfile` 后会自动构建；无需设置 Build Command / Start Command（镜像内已写 `CMD ["python","-u","/app/server.py"]`）。
3. **Settings → Networking → Generate Domain**，得到形如 `https://xxx.up.railway.app` 的地址（必须是海外可访问微软的地域，Railway 默认机房即可）。
4. **Variables** 按需添加：
   - `PORT=3000`（Railway 会自动注入，可不填）
   - `API_KEY=<自定义密钥>`（可选；填了则 App 的 `tts-cloud.json.apiKey` 也要填同一个值）
   - `XIAOMI_API_KEY=<小米 MiMo Key>`（可选；填了才会在 `/voices` 里列出 9 个小米音色并允许 `mimo:` 合成）
   - `MAX_CONCURRENCY=4`（默认 4；并发上限，微软限流时调小）
   - `SYNTHESIS_TIMEOUT=55`、`MAX_TEXT_CHARS=3000`、`SEGMENT_CHARS=1200`（一般无需改）
   - `DEFAULT_VOICE=zh-CN-XiaoxiaoNeural`（默认音色）
5. 等待部署完成，访问 `https://<域名>/health` 应返回 `ready:true`；访问 `/voices` 应返回 20+ 音色。
6. 把域名填进 App 的 `android/app/src/main/assets/tts-cloud.json`：
   ```json
   { "enabled": true, "url": "https://<域名>", "apiKey": "" }
   ```
   已安装的用户也可在代理服务里 `POST /api/tts/cloud/config` 运行时配置，无需重打包。
7. 在播放器点「音色 → 重新探测音色」即可拉到网关的最新音色列表。

### 小米 MiMo TTS（可选云端音色来源，限时免费）

设置环境变量 `XIAOMI_API_KEY` 后，`/voices` 会额外列出 9 个 MiMo 预置音色（`mimo:mimo_default`、`mimo:冰糖`、`mimo:茉莉`、`mimo:苏打`、`mimo:白桦`、`mimo:Mia`、`mimo:Chloe`、`mimo:Milo`、`mimo:Dean`，ID 带 `mimo:` 前缀，面板标签显示「小米 / MiMo」）。`/tts` 收到 `mimo:` 开头的音色即走 MiMo：`POST https://api.xiaomimimo.com/v1/chat/completions`，`model=mimo-v2.5-tts`，目标文本放 `role=assistant` 的 message，`audio.format=mp3`、`audio.voice=<音色名>`，响应 `choices[0].message.audio.data` 是 base64 MP3。Key 只从环境变量读取，**不写进代码、日志或任何端点**。

**失败自动降级**：MiMo 超时/报错 → 网关改用 edge-tts 默认音色合成 → App 侧再降级到本地 sherpa-onnx → 系统 TTS。MiMo 输出格式、音色和 `[laugh]` 等音频标签均按官方文档实现。

> 注意：微软 Edge 朗读接口为**非官方接口**，依赖社区维护的 edge-tts 协议，可能随时变更；网关是无状态代理，出问题只需升级 `edge-tts` 版本重新部署。

## 本地离线兜底（App 侧，与本网关无关）

APK 不打包模型：首次联网时下载 13.4MB 的 `vits-piper-zh_CN-chaowen-medium-int8` 到 `filesDir/tts-models/`，SHA-256 校验后原子解压。无网/网关不通时可用音色「晓文（离线）」。合成策略：**云端多音色优先 → 本地离线兜底 → 系统 TTS**；用户显式选择离线音色时改为本地优先。

## 本地开发

```bash
python -m pip install -r requirements.txt
PORT=3000 python server.py
curl http://127.0.0.1:3000/health
curl http://127.0.0.1:3000/voices
curl -X POST http://127.0.0.1:3000/tts -H 'Content-Type: application/json' \
  -d '{"text":"你好，欢迎使用 TalkGhost","voice":"zh-CN-XiaoxiaoNeural","rate":1.0}' --output out.mp3
```
