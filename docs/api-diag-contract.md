# 附件 2 · `POST /api/diag` 接口契约 + COS 落盘方案（P0-8 实现前置物）

> 归属：`docs/arch-v3.1.md` 附件 · 对应 PRD §5 / Q2 决议（三层：本地环形缓冲 → 手动打包 → COS 私有目录 + 回执短哈希）
> 结论先行：**不需要预签名服务、不需要改站点、不新增任何 Android 权限**。`scripts/cos-upload.py:38-72` 里已有可直接复刻到 Kotlin 的 COS v5 签名算法（HMAC-SHA1）。

---

## 1. 通道拓扑（三层，责任边界清晰）

```
┌─ 层 1 · 采集（前端，js/diag.js）────────────────────────────────┐
│ 内存 + localStorage 环形缓冲：200 条 / 1MB / 7 天 / FIFO        │
│ 自动留存，**永不上传**。开关 diagEnabled 只控这一层             │
└──────────────────────────────┬─────────────────────────────────┘
                               │ 用户点「一键上报」（唯一出口）
┌─ 层 2 · 打包 + 前端队列（js/diag.js）──────────────────────────┐
│ 打成一个 JSON（≤512KB）→ 脱敏 → 可预览 → 提交                  │
│ 失败/离线 → localStorage tg_diag_queue（≤5 份）/ 联网只提示     │
└──────────────────────────────┬─────────────────────────────────┘
                               │ POST /api/diag（同源，127.0.0.1）
┌─ 层 3 · 落盘 + 上云（原生，Router.kt → DiagStore.kt → COS）────┐
│ ① 先原子落本地 filesDir/diag/<traceId>.json（保证不丢）         │
│ ② 再 PUT 到 COS 私有目录 diag/<traceId>.json（私有 ACL）        │
│ ③ 回执 = COS key 短哈希（本地也成功才返回 ok:true）             │
└─────────────────────────────────────────────────────────────────┘
                               │
开发侧：python scripts/diag-fetch.py --receipt <短哈希|traceId>
```

**为什么离线队列放前端而不是代理侧**
- 「不静默上传、只提示有 N 条待上报」这条是 **UI 语义**，前端才知道何时该提示；
- 代理进程随 Activity 存活，队列放代理侧会在用户杀进程后静默丢失，且「N 条待上报」无法展示；
- 前端 `localStorage` 已按 origin（`127.0.0.1:18099`）隔离，天然跟随账号/设备，不会被别的 App 读到。

---

## 2. 鉴权：**不要求登录态**（这是刻意的）

| 场景 | 决策 | 理由 |
| --- | --- | --- |
| 已登录用户上报 | 允许 | 正常路径 |
| **未登录 / 会话失效 / 被误登出** | **允许** | 这类用户报「我一点就崩 / 一直转圈」时**根本登不进**。若要求登录，最需要日志的人反而交不出来 —— 直接打穿 P0-8 验收场景 |
| 外部来源 | 拒绝 | 代理只 bind `127.0.0.1`（`ProxyServer.kt:111-125`），WebView 同源；外部设备无法访问 |
| CSRF / 滥用 | 三重限制 | ① 请求体 ≤512KB ② 每进程生命周期最多 **20 次**上报，超出 `429` ③ 只写 `diag/` 前缀，不触碰其它对象 |

> 鉴权不用 token、不用 cookie，只依赖「同源 + 回环地址 + 频率上限」。**不要**把 `/api/diag` 加进 `ANON_ENDPOINTS`（Router.kt:1530）—— 那是 b2 业务端点的白名单，diag 属代理本地端点，走独立分支，语义别混。

---

## 3. 请求契约

**`POST /api/diag`**
`Content-Type: application/json; charset=utf-8`
`Content-Length: ≤ 524288`（512KB，超限 **在读取前**就按 `413` 拒绝，避免 OOM —— 参考 Router.kt:160-165 对 OOM 的兜底注释）

```json
{
  "schema": 1,
  "traceId": "tg31-20260107143012-30100-9f3c",
  "parentTraceId": "tg31-20260105102033-30017-1a2b",
  "build": {
    "appVersion": "3.1.0",
    "versionCode": 30100,
    "assetBuild": "30100",
    "proxyVersion": "3.1.0"
  },
  "device": {
    "model": "Pixel 7",
    "osVersion": "14",
    "webviewVersion": "126.0.6099.144",
    "screen": "412x915@2.625",
    "lang": "zh-CN"
  },
  "runtime": {
    "platform": "android",
    "theme": "dark",
    "online": true,
    "proxyOk": true,
    "apiBase": "127.0.0.1:18099"
  },
  "auth": { "loggedIn": true, "userId": 1774, "tokenPresent": true, "tokenLen": 412 },
  "route": { "tab": "circle", "layer": "circle", "readerTopicId": "131334", "articleId": "" },
  "errors": [
    { "fingerprint": "a3f1c2", "name": "TypeError", "message": "x is not a function",
      "stack": "TypeError: x is not a function\n  at fbCardHtml (circle.js:412:18)\n  ...",
      "source": "api", "repeatCount": 3, "ts": 1767220203000 }
  ],
  "http": [
    { "endpoint": "getTopicCommentList", "method": "POST", "status": 403, "ms": 812,
      "ok": false, "retry": 1, "errorReason": "circle_error:参数错误",
      "traceId": "tg31-20260107143012-30100-9f3c" }
  ],
  "actions": [
    { "ts": 1767220199000, "action": "tab", "targetId": "circle" },
    { "ts": 1767220201000, "action": "circle-open", "targetId": "131334" },
    { "ts": 1767220202500, "action": "circle-vote", "targetId": "131334" }
  ],
  "meta": { "diagEnabled": true, "cacheSize": 148736, "fontScale": 1.0, "crashGuardFired": false }
}
```

### 3.1 字段约束

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `schema` | int | ✅ | 固定 `1`；未知 schema 按 `400` 拒绝（便于将来演进） |
| `traceId` | string | ✅ | 正则 `^tg31-\d{14}-\d{5}-\w{4,8}$`，**不匹配 → 400**（防脏路径） |
| `parentTraceId` | string | ❌ | 同正则；缺省 `""` |
| `build.appVersion` / `versionCode` / `assetBuild` / `proxyVersion` | string/int | ✅ | `assetBuild` 用于识别「加载了旧资源」，必填 |
| `device.*` | string | ✅ | **不采集** IMEI / 序列号 / Android ID / MAC / 广告 ID |
| `runtime.apiBase` | string | ✅ | 只记 host:port，不记完整 URL（防带 query） |
| `auth.userId` | int | ❌ | 站点用户 id，**不是** token |
| `auth.tokenPresent` / `tokenLen` | bool/int | ✅ | **只允许布尔与长度**，绝不允许 token 明文 |
| `errors[]` | array | ✅ | ≤200 条；按 `fingerprint` 合并，`repeatCount` 累加 |
| `errors[].stack` | string | ❌ | 原始栈（**不符号化**），单条截断 8KB |
| `http[]` | array | ✅ | ≤100 条；**只记 endpoint / method / status / ms / ok / retry / errorReason**，**不记请求体与响应体** |
| `actions[]` | array | ✅ | ≤20 条；`{ts, action, targetId}`，**不记输入内容** |
| `meta.cacheSize` | int | ❌ | localStorage 占用字节，用于复现配额问题 |

### 3.2 隐私白名单（双向）

**允许出现**：traceId、构建标记、设备型号/系统版本/WebView 版本/屏幕/语言、主题、在线状态、代理状态、登录布尔与 userId、token 是否存在的布尔与长度、tab/layer 名、topicId/articleId、endpoint 名、HTTP 状态与耗时、异常 name/message/stack、动作名 + 目标 id（**只 id，不含标题/正文/评论原文**）。

**必须剔除**（前端 `sanitize()` 与原生 `DiagStore.sanitize()` **双重执行**，任一侧漏了另一侧兜住）：

| 类别 | 判定方式 | 处理 |
| --- | --- | --- |
| 键名命中 `token|password|passwd|pwd|cookie|authorization|auth|secret|key|otp|code|verify_code|sms` （大小写不敏感） | 递归遍历 JSON key | **整键删除**，`tokenLen`/`tokenPresent` 属白名单例外，单独放行 |
| 值形如 JWT（`^[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}$`） | 递归遍历 string 值 | 替换为 `"<jwt-redacted>"` |
| 值形如 11 位手机号（`^1\d{10}$`） | 同上 | 替换为 `"<phone-redacted>"` |
| 键名命中 `content|comment|body|text|title` **且** 长度 > 40 | 同上 | 截断为前 16 字 + `"…"`（保留可定位性，不泄露原文） |
| 键名命中 `avatar|cover|img|image` | 同上 | 仅保留 `https://` 后的 host，去掉 path/query |
| 任何 string > 16KB | 长度检查 | 截断并置 `"truncated":true` |

**验收口径**：PRD 要求「人工抽检一屏无密码/验证码/token 明文」——上述规则下不可能出现。`v310_diag_check.js` 内置反向断言：喂一份**故意含** `password`、`token`、`verify_code`、JWT 的样本，断言输出里这四类字符串**一个都不存在**。

---

## 4. 响应契约

### 4.1 成功（HTTP 200）

```json
{
  "code": 0,
  "message": "ok",
  "data": {
    "receiptId": "dg-30100-9f3c-a1b2c3d4e5",
    "receiptShort": "a1b2c3d4e5",
    "traceId": "tg31-20260107143012-30100-9f3c",
    "localPath": "/data/data/com.talkghost.reader/files/diag/tg31-20260107143012-30100-9f3c.json",
    "bytes": 18432,
    "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    "remoteKey": "diag/tg31-20260107143012-30100-9f3c.json",
    "remoteUrl": "",
    "uploaded": true
  }
}
```

### 4.2 回执短哈希的构造（必须「一对一、可反查」）

```
remoteKey   = "diag/" + traceId + ".json"
receiptShort = sha256(remoteKey)[0..10]        // 10 位小写 hex
receiptId    = "dg-" + versionCode + "-" + traceIdSuffix(4) + "-" + receiptShort
```

**为什么这样能反查**（满足 PRD「用户报短哈希或 traceId 均可定位同一份文件」）：

- 用户报 **traceId** → `diag/<traceId>.json` 直取，一步到位；
- 用户只报 **短哈希** → 开发侧跑 `python scripts/diag-fetch.py --receipt a1b2c3d4e5`：列举 COS `diag/` 前缀（对象数有限，百级），对每个 key 本地算 `sha256(key)[0..10]` 比对，命中即得 traceId。**不需要任何服务端索引表**；
- 同时 COS 对象写入自定义元数据 `x-cos-meta-trace-id: <traceId>`，控制台也可按元数据筛。

> 反面设计（**不要采用**）：随机 UUID 当回执 —— 那样短哈希与 traceId 无映射关系，只能靠索引表反查，而「不建公开索引」是 PRD 明确约束（§5.3）。哈希派生是唯一同时满足「可反查」与「无索引」的构造。

### 4.3 失败码表

| code | HTTP | message（固定文案，前端直接展示） | 前端后续动作 |
| --- | --- | --- | --- |
| `0` | 200 | ok | 展示回执 + 可复制 |
| `4001` | 400 | 日志格式不合法 | 入队 + toast「日志格式异常，已存本地待重试」 |
| `4002` | 400 | 日志版本不兼容 | 入队（不重试同一份，避免死循环） |
| `4130` | 413 | 日志过大 | 原生已 FIFO 截断到 512KB 后再试一次；仍失败则入队 |
| `4290` | 429 | 上报过于频繁，请稍后再试 | 入队 + toast |
| `5001` | 500 | 日志写入失败，请重试 | 入队 + toast「已存本地待重试」 |
| `5021` | 502 | 云端上传失败，已存本地 | **算部分成功**：`uploaded:false` + `localPath` 有效，UI 文案「已存本地（待上传）」 |
| `5030` | 503 | 云端未配置 | `uploaded:false`，UI 文案「已存本地」；不视为故障 |

> **关键**：`5021` / `5030` 不返回 `ok:false`（`code` 非 0 但 HTTP 200 亦可，为简化统一用非 0 code + HTTP 5xx）。设计原则是 **本地落盘成功即不丢日志**，云端失败只降级文案。前端 `uploaded` 为 false 时**不得**显示「已上报」，只能说「已存本地」——避免用户在验收时被误导。

---

## 5. COS 落盘方案

| 项 | 值 | 出处/理由 |
| --- | --- | --- |
| Bucket | `willow-1540374946` | 与 `update/version.json` 的 `apkUrl`、`scripts/cos-upload.py:28` 同一个桶 |
| Region | `ap-nanjing` | `cos-upload.py:29` |
| Host | `willow-1540374946.cos.ap-nanjing.myqcloud.com` | `cos-upload.py:30` |
| **对象 key** | `diag/<traceId>.json` | PRD Q2 原文：`diag/<traceId>.json` |
| 分目录 | 可选 `diag/<versionCode>/<yyyymmdd>/`。**本期不采用**，严格按 PRD 单层 `diag/` | PRD 要求「按 traceId 唯一定位」，多层会破坏「一个 key = 一个 traceId」的直觉 |
| ACL | **private**（默认桶权限即可，**不加** `x-cos-acl: public-read`） | PRD：不公开可读、不建对外分享链接 |
| Method | `PUT`，`Content-Type: application/json` | — |
| 自定义元数据 | `x-cos-meta-trace-id`、`x-cos-meta-version-code`、`x-cos-meta-sha256` | 控制台可按 traceId 筛 |
| 单份上限 | 512KB | 环形缓冲本身 1MB 上限，脱敏后必然更小；512KB 足够 200 条错误 + 100 条 http |
| 超时 | 连接 5s / 读取 8s / 总 12s | 弱网下不阻塞用户（上报是后台动作） |
| 重试 | **不自动重试**。失败入前端队列，等用户下次点上报 | PRD：不静默上传 |
| 生命周期 | 建议 180 天自动删除（桶规则，非本期代码范围） | 登记建议，不实现 |

### 5.1 签名：直接复刻 `scripts/cos-upload.py:38-72`

现有脚本已实现 COS v5 签名（`q-sign-algorithm=sha1`），Kotlin 侧用 `javax.crypto.Mac("HmacSHA1")` 逐行照抄即可，**无需引入腾讯云 SDK**（避免 APK 体积与依赖风险）：

```
signKey        = hmacSha1(SecretKey, "<start>;<end>")            // hex
path           = "/diag/<traceId>.json"（按 RFC3986 分段编码）
headerStr      = "host=" + quote(host)
httpString     = "put\n" + path + "\n\n" + headerStr + "\n"
stringToSign   = "sha1\n<keyTime>\n" + sha1(httpString) + "\n"
signature      = hmacSha1(signKey, stringToSign)                 // hex
Authorization: q-sign-algorithm=sha1&q-ak=<SID>&q-sign-time=<keyTime>
               &q-key-time=<keyTime>&q-header-list=host
               &q-url-param-list=&q-signature=<signature>
```

有效期 `start = now-60, end = start+3600`（与脚本一致，1 小时窗口足够单次 PUT）。

### 5.2 密钥放哪：**权限最小化的子账号，不是主账号**

| 方案 | 安全性 | 采纳 |
| --- | --- | --- |
| 主账号 `COS_SID/COS_SKEY` 打进 APK | ❌ 泄露后可读写删整个桶（含 APK 分发目录、version.json） | **禁止** |
| **受限子账号**（仅 `PutObject` 到 `diag/*`，无 List/Get/Delete） | ⚠️ 泄露后只能往 diag/ 灌垃圾日志，无法读取、无法删站内资产 | ✅ **采用** |
| 预签名服务（向站点换） | ✅ 最安全 | ❌ 需改站点服务端，违反「不改站点」约束 |
| 完全不传（只落本地） | — | ❌ PM 已否决 |

**落地位置**：`android/app/src/main/assets/public/update/diag.json`（与 `version.json` 同目录，随 web 层打包，CI 从 secrets 注入，不进仓库）：

```json
{
  "enabled": true,
  "bucket": "willow-1540374946",
  "region": "ap-nanjing",
  "prefix": "diag/",
  "sid": "<受限子账号 SecretId>",
  "skey": "<受限子账号 SecretKey>"
}
```

> 该文件**必须写进 `.gitignore`**，CI 用 `secrets.COS_DIAG_SID` / `secrets.COS_DIAG_SKEY` 生成。仓库里只保留 `update/diag.example.json`。

**开发侧取回**（只读，用**另一把只读子账号**，与 App 的写密钥隔离）：

```bash
# 按 traceId 直取
python scripts/diag-fetch.py --trace tg31-20260107143012-30100-9f3c

# 按回执短哈希反查（列举 diag/ 前缀后本地算 sha256(key)[0..10] 比对）
python scripts/diag-fetch.py --receipt a1b2c3d4e5

# 列最近 20 份
python scripts/diag-fetch.py --list 20
```

`scripts/diag-fetch.py`（新增，≈90 行）复用 `cos-upload.py` 的 `sign()`，只需补 `GET` 与 `GET ?prefix=diag/&max-keys=1000` 的 method 参数。

---

## 6. 离线队列语义（前端侧）

| 项 | 规格 |
| --- | --- |
| 存储键 | `tg_diag_queue`（localStorage，`TG.util.store` 前缀 `tg_`） |
| 结构 | `[{queuedAt, traceId, payloadHash, payload}]`，`payload` 为完整 JSON（已脱敏） |
| 上限 | **5 份**，超出丢最旧（FIFO）；单份 ≤512KB，超则丢弃并在环形缓冲记一条 `diag-queue-overflow` |
| 触发入队 | 请求 reject / `code` ∈ {4001,4002,4130,4290,5001} / `uploaded:false` **不入队**（本地已成功） |
| 重试时机 | **只在用户再次点「一键上报」时**：先发队首，成功则出队；不做定时器、不做后台重试 |
| 联网提示 | `window.online` 触发时**只**更新诊断页文案「有 N 条待上报」，**不自动上传**（PRD §5.2 硬要求） |
| 清理 | 诊断页提供「清空本地日志」（同时清队列）；上报成功后可选「已上报的自动出队」 |
| 隐私 | 队列内容同样是脱敏后的 payload，预览入口可查看 |

---

## 7. 原生侧改动清单

| 文件 | 改动 | 量 |
| --- | --- | --- |
| `Router.kt` | `route()` POST 分支加 `"/api/diag" -> handleDiag(req)`（约 Router.kt:193 之后）；新增 `handleDiag()`：Content-Length 预检 → 读体 → schema/traceId 校验 → `DiagStore.write()` → `DiagUploader.upload()` → 组 `Response.json()` | +90 行 |
| `DiagStore.kt`（新增） | `write()` 原子落盘 + `index.ndjson` + `prune()` + `sanitize()`（正则表与 §3.2 一致） | ≈170 行 |
| `DiagUploader.kt`（新增） | COS v5 签名 + `HttpURLConnection` PUT + 元数据头；读 `update/diag.json`；未配置返回 `5030` | ≈120 行 |
| `ProxyServer.kt` | **不改**（固定端口/回环绑定已满足） | 0 |
| `AndroidManifest.xml` | **不改**：COS 走 https，`INTERNET` 权限已有；`network_security_config.xml` 只约束回环明文，不受影响 | 0 |
| `scripts/diag-fetch.py`（新增） | 开发侧只读取回 | ≈90 行 |
| `update/diag.example.json`（新增） | 配置模板，仓库内**不含真实密钥** | 8 行 |

**内存安全**：`handleDiag` 必须在读体**之前**检查 `Content-Length`，超 512KB 直接 `413` 返回，不缓冲 —— 否则异常大包会在代理线程里 OOM，正是 Router.kt:160-165 注释里记录过的「开屏同步 OOM 导致进程闪退」同类风险。

---

## 8. 与 P0-8 验收项的逐条对应

| PRD P0-8 验收 | 本契约如何满足 |
| --- | --- |
| ② 页面显示 traceId 可复制、最近错误条数、构建标记 | `js/diag.js` 页面头部三项；traceId 由 `newTraceId()` 生成，构建标记取 `meta[name=tg-asset-build]` |
| ③ 点击后显示**回执 = COS 对象 key 短哈希**（可复制） | `data.receiptShort` 展示 + 复制；`uploaded:true` 才称「已上报」 |
| ④ **开发侧**在 COS 私有目录 `diag/<traceId>.json` 能找到并打开 | §5 对象 key 规则 + `scripts/diag-fetch.py`；截图 = 回执短哈希 + COS 目录对象列表并列 |
| ⑤ 发送前可预览 | 诊断页「查看内容」渲染 `JSON.stringify(snapshot, null, 2)`（已脱敏版本） |
| ⑥ 无密码/验证码/token 明文/正文原文 | §3.2 双重脱敏 + `v310_diag_check.js` 反向断言 |
| 离线 → 队列 ≤5 份、不静默上传 | §6 全部约束 |
| 回执短哈希与 traceId 一对一可反查 | §4.2 哈希派生构造 + `--receipt` 反查脚本 |

---

## 9. 决议状态（主理人与产品侧均已拍板）

| # | 事项 | 决议 | 落点 |
| --- | --- | --- | --- |
| **D-1** | 短哈希反查需要 `diag/` 前缀 List，是否算「公开索引」 | ✅ **不构成**。List 是开发侧人工动作（`scripts/diag-fetch.py`），不经站点、不对用户暴露。**但主理人要求回执同时给完整路径**，故契约以 `remoteKey = diag/<traceId>.json` 为第一定位手段，短哈希作辅 | 本文件 §4.2；arch §3.2 |
| **D-2** | 受限子账号密钥内置 APK 可被逆向提取 | ✅ **接受**。CAM 子账号策略**只允许 `PutObject diag/*`，显式禁止 `GetObject`/`DeleteObject`/`ListBucket`**；滥用上限 = 往 `diag/` 灌垃圾，动不了 APK 分发目录与 `version.json`。**主账号密钥绝不进包** | 本文件 §5.2；arch §3.2 |
| **D-3** | COS 是否可后置到 3.1.1 | ✅ **不后置，3.1.0 必做**（「日志拿不回开发手里」= 需求没做） | 本文件 §1 三层拓扑；arch §2.2（`DiagUploader.kt` 标为 P0） |
| **D-4** | `/api/diag` 是否要求登录态 | ✅ **不要求**。故障者常登不进。但**必须无条件记 `auth.loggedIn` 与 `auth.tokenPresent`**（否则无法判断是否登录态故障）；P0-8 新增第 ⑦ 条验收 = 未登录态上报成功 + 日志内 `loggedIn:false` | 本文件 §2、§3.1、§8 |
| **D-5** | 客户端是否直连 COS | ✅ **禁止**。链路固定 WebView `fetch('/api/diag')` → 代理进程 → COS。WebView 里做不了也没必要 | 本文件 §1 |

**仍未闭环**：CAM 子账号的那对 `SecretId/SecretKey` 需客户提供（PRD §7.1 **D1 交付依赖**）。在拿到之前 T05 可先完成「本地落盘 + 回执」全部逻辑，COS 分支返回 `5030 云端未配置`，UI 显示「已存本地」；**但出包前必须补上**，否则 P0-8 第 ④ 条（开发能在 COS 按 traceId 找到文件）交不出截图。
