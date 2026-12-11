# 诊断日志上报：接收端与取回指南（3.1 线）

## 1. 链路现状

```
用户点「一键上报」(js/diag.js)
  → POST /api/diag（同源本地代理）
  → 先本地原子落盘 filesDir/diag/<traceId>.json（不会丢）
  → PUT 到 COS 私有目录 talkghost/diag/<traceId>.json
  → 返回回执：receipt = sha256("talkghost/diag/<traceId>.json")[:10]
```

- **接收端（开发者取日志的地方）**：COS 桶 `willow-1540374946`，区域 `ap-nanjing`，私有前缀 `talkghost/diag/`，对象名 `<traceId>.json`。
- **回执短哈希**：`sha256(objectKey)` 前 10 位小写 hex。三处实现一致：`js/diag.js` 只透传 `receipt`，`server.py` 的 `handle_diag()` 与 `Router.kt` 的 `handleDiag()` 各自按同一公式计算。用户报回执或报 traceId 都能定位同一份日志，不需要索引表。
- **权限**：私有 ACL，不生成公开链接。App 内密钥应当是**受限子账号**（仅允许 `PutObject` 到 `talkghost/diag/*`，禁止 List/Get/Delete，更不能碰 APK 分发目录和 `version.json`）；开发侧取回建议另用只读子账号。

## 2. 用户要做什么

1. 在 App「诊断/故障日志」页点「一键上报」。
2. 页面显示回执（形如 `a1b2c3d4e5`）；把这个回执发给开发者即可。
3. 若显示「已存本地（待上传）」而不是回执，说明本机代理没有 COS 密钥或网络不通：日志仍在本地，联网后再次点「一键上报」会重试队首，不会静默上传。

## 3. 开发者怎么取回日志

凭据通过环境变量或脚本参数传入，**不要**写进仓库文件。推荐只读子账号：

```bash
export COS_DIAG_SID='<开发侧只读 SecretId>'
export COS_DIAG_SKEY='<开发侧只读 SecretKey>'

# 按用户报的回执短哈希反查（列举 talkghost/diag/ 后本地算 sha256(key)[:10] 比对）
python scripts/diag-fetch.py --receipt a1b2c3d4e5

# 按 traceId 直取
python scripts/diag-fetch.py --trace tg31-20260107143012-30100-9f3c

# 列最近 20 份（含回执、大小、时间）
python scripts/diag-fetch.py --list 20

# 同时把原始 JSON 存到本地
python scripts/diag-fetch.py --receipt a1b2c3d4e5 --out /tmp/diag.json
```

也可复制 `scripts/diag-fetch.env.example` 为 `scripts/diag-fetch.env` 填入凭据（该文件已在 `.gitignore`）。脚本会输出格式化 JSON：构建标记、设备/ WebView 版本、登录布尔、错误栈、HTTP 状态与动作轨迹；不含 token 明文、密码、验证码或正文原文。

## 4. CI 注入 App 上报密钥（出包必配）

GitHub 仓库 → **Settings → Secrets and variables → Actions → New repository secret**，新增：

| Secret 名 | 值 | 用途 |
| --- | --- | --- |
| `COS_SECRET_ID` | 受限子账号 SecretId | 写入 APK 的 `assets/diag-config.json`，仅能 PUT `talkghost/diag/*` |
| `COS_SECRET_KEY` | 受限子账号 SecretKey | 同上 |

`.github/workflows/android-apk.yml` 的 **Inject diag upload config** 步骤在 Capacitor copy 之后、Gradle 构建之前生成该文件。生成的 JSON 字段按 `Router.kt` 的 `handleDiag()` 读取方式：`secretId`、`secretKey`（必填），`bucket`、`region`、`prefix`（可选，缺省已内置）。文件已加入 `.gitignore`，CI 运行时生成，不进仓库、不进 git 历史。

- 两个 Secret 未配置：步骤会跳过注入并继续出包；此时用户点上报得到「日志已本地保存，COS 密钥未配置」（HTTP 503），不会误报成功。
- **绝不要**把主账号密钥放进这些 Secret 或 APK。逆向可提取 APK 内子账号密钥，所以必须靠 CAM 策略把权限锁死在 `PutObject talkghost/diag/*`。

### 4.1 不想把 COS 密钥放 GitHub Secrets 的替代方案

改成自建 HTTP 接收端点：把 `Router.kt:1017-1056` 的 COS PUT 换成对自有后端的 `POST`（例如 `https://your-domain/api/diag-ingest`），密钥只留在该后端环境变量里；`server.py:handle_diag()` 同步改成转发到该端点，`js/diag.js` 无需改动（仍 POST `/api/diag`）。开发侧取回改为从自有后端下载，可用 `scripts/diag-fetch.py` 的签名/比对逻辑替换为 HTTP 鉴权 + 回执反查。代价是需要一台可公网访问的服务器与备案域名，默认方案仍是 GitHub Secrets 注入。

## 5. 本地开发服务器（`server.py`）

`server.py` 的 `handle_diag()` 已实现同一条链路，本地联调时用通用环境变量（与 `cos-upload.py` 一致）：

```bash
export COS_SID='<本地联调 SecretId>'
export COS_SKEY='<本地联调 SecretKey>'
python server.py --host 127.0.0.1 --port 18099
curl -X POST http://127.0.0.1:18099/api/diag -H 'Content-Type: application/json' \
  -d '{"schema":1,"traceId":"tg31-20261210143000-30100-abcd", ...}'
# 返回 {"ok":true,...,"receipt":"<短哈希>","key":"talkghost/diag/<traceId>.json"}
```

本地落盘目录是仓库根的 `diag/`（已 `.gitignore`，验证完请删除临时文件）。未设置 `COS_SID/COS_SKEY` 时返回 503 且 `localSaved:true`，语义与 App 一致。
