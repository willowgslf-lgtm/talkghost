# 代理内嵌：Capacitor 打包 + 原生内嵌本地代理 · 架构文档

> 归属：TASK-B3 · 代理内嵌（Capacitor 打包 + 原生内嵌代理）
> 实现：程基岩团队（工程成员 B）· 适用项目：talkghost-app
> 版本：v1.0 · Capacitor 9.1.0（core/android/ios）· AGP 8.13 · compileSdk 36

## 1. 目标与总体架构

把「电脑本机 Python 代理 server.py (8124 端口) + PWA」形态升级为**手机 App**：App 内原生代码
实现等价的本地 HTTP 服务（进程内运行），WebView 页面通过同源调用它，由它直连
`https://www.talkghost.com` 完成登录与 REST 转发。

**数据隐私边界（核心要求）**：账号密码只从手机直达 talkghost.com，不经过任何第三方云服务器；
密码不落盘、不写日志；JWT 仅存进程内存。

```
┌─────────────────────────── 手机 App 进程 ───────────────────────────┐
│                                                                      │
│  WebView (Chromium / WKWebView)          内嵌本地代理（原生实现）    │
│  ┌─────────────────────────┐   同源 HTTP ┌────────────────────────┐  │
│  │ index.html + app.js     │ ──────────► │ 127.0.0.1:<随机端口>    │  │
│  │ fetch('/api/login') …   │ ◄────────── │  · 静态资源(assets)     │  │
│  └─────────────────────────┘             │  · /api/* 全套路由      │  │
│            ▲                             └──────────┬─────────────┘  │
│            │ 页面加载自代理同源                       │ HTTPS(密码/JWT) │
│            │                                         ▼               │
│  talkghost.com 图片/CDN (https)  ◄──────────────── talkghost.com     │
└──────────────────────────────────────────────────────────────────────┘
```

**同源设计**（与 server.py 形态完全一致）：内嵌代理同时提供静态文件与 `/api/*`，
WebView 直接加载 `http://127.0.0.1:<port>/`，页面内所有 `fetch('/api/...')` 为同源请求 ——
无跨域（CORS）、无混合内容问题，HttpOnly 会话 Cookie 由 WebView 原生管理。

- **Android（可构建，本次已出 APK）**：Kotlin 实现，`ServerSocket` 手写 HTTP/1.1 服务，
  **零第三方依赖**（JSON 用系统自带 org.json，HTML 解析为自研分词器）。
- **iOS（环境受限，交付代码 + 构建说明）**：Swift 等价实现，POSIX socket 服务，
  需在 Mac + Xcode 构建（见 §6）。

## 2. 端口动态注入机制（关键技术决策）

代理监听 **127.0.0.1 随机端口**（`bind(port=0)` 后读取实际端口）。WebView 加载地址由
原生代码在启动时注入：

- **Android**：`MainActivity.load()` 中 `CapConfig.Builder(applicationContext)
  .setServerUrl("http://127.0.0.1:<port>/").create()` 赋给 `BridgeActivity.config`
  （Capacitor 9 源码验证：`Bridge` 以 `config.getServerUrl()` 为 `appUrl` 执行
  `webView.loadUrl(appUrl)`；且 serverUrl 非空时 `WebViewLocalServer` 不再本地接管该
  origin，请求走真实网络栈直达进程内 Socket）。注入为 Capacitor 公开 API，无反射。
- **iOS**：覆写 `CAPBridgeViewController.instanceDescriptor()`（官方 open 钩子），
  设置 `descriptor.serverURL = "http://127.0.0.1:<port>/"`。

混合内容/明文策略：
- Android：`res/xml/network_security_config.xml` 仅放行 `127.0.0.1`/`localhost` 明文，
  对外仍强制 HTTPS；另设 `server.cleartext` 与 `android.allowMixedContent` 兜底。
- iOS：Info.plist `NSAppTransportSecurity → NSAllowsLocalNetworking = YES`（仅放行本地地址）。

## 3. 代码地图

| 路径 | 职责 |
|---|---|
| `capacitor.config.ts` | appId `com.talkghost.reader`，webDir=`web`（不写死 server.url） |
| `web/` | webDir 暂存目录，由 `scripts/sync-web.mjs` 从项目根**仅拷贝同步** |
| `android/app/src/main/java/com/talkghost/reader/TalkGhostApp.kt` | Application：代理随进程启动 |
| `android/.../reader/MainActivity.kt` | 动态注入 serverUrl（替换模板 MainActivity.java） |
| `android/.../reader/proxy/ProxyServer.kt` | ServerSocket 服务：accept/keep-alive/读写/静态资源(assets/public) |
| `android/.../reader/proxy/Router.kt` | 全部 `/api/*` 路由（复刻 server.py） |
| `android/.../reader/proxy/SiteSync.kt` | do_sync / WP REST / 作者资料 |
| `android/.../reader/proxy/RemoteFetcher.kt` | HttpURLConnection 转发客户端 |
| `android/.../reader/proxy/PageParsers.kt` | 列表页/详情页解析器（复刻 server.py 解析行为） |
| `android/.../reader/proxy/HtmlTokenizer.kt` | 自研分词器（语义对齐 Python HTMLParser） |
| `android/.../reader/proxy/JsonUtil.kt` | parse_json / strip_tags / find_avatar / token_urlsafe 等价实现 |
| `android/.../reader/proxy/Sessions.kt` | 内存会话（7 天过期）+ Cookie 解析 |
| `android/app/src/test/java/...` | JVM 单元测试（真实页面夹具 + FakeRemote 路由测试） |
| `native/ios/App/TalkGhostProxy/*.swift` | iOS 等价实现（HtmlParser/SiteProxy/TalkGhostProxyServer） |
| `native/ios/App/MainViewController.swift` | serverURL 注入（覆写 instanceDescriptor） |
| `native/ios/App/SceneDelegate.swift` | 模板改动版：rootViewController 用 MainViewController |

## 4. 接口契约（与 server.py 逐条对应）

内嵌代理与 `server.py` 的行为**逐条等价**（同一路由表、同一响应结构、同一错误码）：

| server.py | 内嵌代理 (Kotlin `Router.kt` / Swift `TalkGhostProxyServer.swift`) | 说明 |
|---|---|---|
| `GET /api/status` | `handleStatus` | `{ok, user}`；user 未登录为 null |
| `GET /api/sync?after&limit` | `handleSync` → `SiteSync.doSync` | limit 钳制 1–50 默认 20；WP REST 优先，失败回退 HTML 列表页解析（mode=rest/html）；id 去重、时间倒序；`updatedAt` 为本地时间 |
| `GET /api/article/<id>` | `handleArticle` | 抓 `<id>.html` 解析 title/date/paragraphs(≤400)/images(≤12 去重)/作者；失败 502「文章抓取失败，请稍后重试」 |
| `GET /api/author/<key>` | `handleAuthor` | key 为数字 id 走 `wp/v2/users/<id>`，否则 search；取作者页列表 ≤50；REST 失败回退 HTML；未找到 404「未找到该作者」 |
| `POST /api/login` | `handleLogin` | 转发 `jwt-auth/v1/token`；成功后调 `b2/v1/getUserInfo` 抓头像/昵称（失败不影响登录）；JWT 仅存内存；`Set-Cookie: tg_session=...; Path=/; HttpOnly; SameSite=Lax`；错误码 4xx 直传否则 401 |
| `POST /api/avatar` | `handleAvatar` | 需登录态（401「请先登录」）；getUserInfo → find_avatar 递归探测；更新会话内用户头像 |
| `POST /api/logout` | `handleLogout` | 清会话 + `Set-Cookie: tg_session=; Max-Age=0; HttpOnly; SameSite=Lax` |
| `POST /api/call` | `handleCall` | 需登录态；endpoint 校验（字母/数字/`_`/`-`/`/`，否则 400「接口名不合法」）；转发 `b2/v1/<endpoint>`；响应 `{ok, status, data}`，HTTP 状态码直传 |
| 其余 GET | 静态文件 | assets/public（Android）/ Bundle public（iOS）；路径穿越防护；MIME 等价 mimetypes.guess_type（text/js/json 加 charset=utf-8） |
| 其余 POST / 其他方法 | 404「不支持的接口」/ 501 | 对齐 BaseHTTPRequestHandler 行为 |

安全等价项（与 server.py 相同）：
- `request_remote`：POST + `application/x-www-form-urlencoded`、`User-Agent: Mozilla/5.0 (compatible; TalkGhostLocalClient/1.0)`、`Accept: application/json`、`Authorization: Bearer <JWT>`、超时 25s。
- `find_avatar`：候选键优先级数组、`{"url","src","srcset","original","full"}` 嵌套、深度 ≤4、URL 形如 `http(s)://、//、/wp-content/、data:image/`。
- 会话：内存 Map，7 天过期清理；sid 为 24 随机字节的 base64url（32 字符，等价 `secrets.token_urlsafe(24)`）。
- 日志：仅「方法 + 路径 + 状态码」，**不记录请求体/Cookie/鉴权头** —— 密码不可能进日志。

## 5. Android 构建步骤（Windows 已验证）

前置依赖（本机已具备）：
1. **JDK 21**（Capacitor 9 要求 Java 21，JDK 17 会报「无效的源发行版：21」）
   —— 本机：`D:\tools\jdk-21.x`（Temurin 21.0.13.1_2）
2. **Android SDK**：`D:\tools\android-sdk`（platform-tools、platforms;android-36 或 34、build-tools）
3. Node.js ≥ 20（Capacitor 9 要求）

```bash
# 0) 环境（PowerShell/CMD 亦可，此处 Git Bash 示例）
export JAVA_HOME=/d/tools/jdk-21.0.13+1          # 以实际解压目录为准
export PATH="$JAVA_HOME/bin:$PATH"
export ANDROID_HOME="D:/tools/android-sdk"

# 1) 同步 web 资源（根目录 web 层改动后重跑；仅拷贝，不改源文件）
npm run sync:web        # 拷贝 index.html/app.js/styles.css/sw.js/manifest/data/icons → web/

# 2) 同步进安卓工程
npx cap copy android    # web/ → android/app/src/main/assets/public/

# 3) 单元测试（JVM，无需模拟器）
cd android && ./gradlew :app:testDebugUnitTest

# 4) 构建 APK
./gradlew assembleDebug
# 产物：android/app/build/outputs/apk/debug/app-debug.apk
# 签名发布：./gradlew assembleRelease（需配 signingConfig）
```

安装验证：`adb install -r android/app/build/outputs/apk/debug/app-debug.apk`

## 6. iOS 构建步骤（需 Mac + Xcode，本 Windows 机无法构建）

1. 在 Mac 上（Node ≥ 20）进入项目根：
   ```bash
   npm install
   npm run sync:web
   npx cap add ios          # 生成 ios/ 原生工程（SPM 模板）
   ```
2. 拷贝交付的原生代码进工程（与本仓库同路径对应）：
   - `native/ios/App/TalkGhostProxy/*.swift` → `ios/App/App/TalkGhostProxy/`
     （或 SPM 工程 `ios/App/CapApp-SPM` 的 target 内，二选一，保证编译进 app target）
   - `native/ios/App/MainViewController.swift` → `ios/App/App/`
   - `native/ios/App/SceneDelegate.swift` → 覆盖 `ios/App/App/SceneDelegate.swift`
     （唯一改动：rootViewController = MainViewController()）
3. **ATS 豁免**（Info.plist，放行访问本地 http）：
   ```xml
   <key>NSAppTransportSecurity</key>
   <dict>
       <key>NSAllowsLocalNetworking</key>
       <true/>
   </dict>
   ```
4. 构建运行：
   ```bash
   npx cap copy ios
   npx cap open ios      # Xcode 中 Cmd+Run（真机或模拟器）
   ```

## 7. 安全说明

1. **密码只直达 talkghost.com**：登录请求由原生代理经 `HttpsURLConnection`/`URLSession`
   直发 `https://www.talkghost.com/wp-json/jwt-auth/v1/token`；App 内无任何第三方服务参与。
2. **不落盘**：密码与 JWT 均不写入存储；会话（sid→JWT/user）仅存进程内存 Map，7 天过期；
   App 进程退出即全部失效。
3. **不写日志**：代理日志仅含「方法 + 路径 + 状态码」；请求体、Cookie、Authorization 头一律不记录。
4. **本地端口仅回环**：绑定 127.0.0.1，局域网/外部设备不可访问；WebView 与代理同进程。
5. **明文放行最小化**：Android NSC / iOS ATS 仅豁免回环地址，对外全部强制 HTTPS。
6. `endpoint` 白名单校验（字母/数字/`_`/`-`/`/`），静态资源路径穿越防护，与 server.py 一致。

## 8. 已知限制

1. **作者解析选择器**：内嵌代理忠实复刻 server.py 的 `_ArticleParser`（作者容器
   `.post-author/.b2-author-box/.author-box`）。经真实页面夹具验证，站点现为 B2 Pro
   （`.post-user-info` + `a.link-block`），故详情页作者字段会为空 —— 与 server.py 当前
   行为一致（TASK-B1 文档已确认该站点实况）。如需修正应同时改 server.py 与内嵌代理。
2. **端口随进程重启变化**：WebView Cookie 作用域为 host（127.0.0.1，不分端口），重启后
   旧 Cookie 会随新代理新建会话而自然失效，用户需重新登录（与 server.py 重启同行为）。
3. **Service Worker**：`sw.js` 在 `http://127.0.0.1` 源上注册（Chromium 视回环为安全上下文）；
   静态资源网络优先、`/api/*` 不缓存，逻辑与 PWA 形态一致。
4. **iOS 未实机验证**：Swift 代码与 Android 侧同构编写，需在 Mac 上构建后回归 §4 接口清单。
5. **HTML 解析器为「够用实现」**：自研分词器对齐 Python HTMLParser 的本用途语义
   （CDATA、实体、void 元素、自闭合），不追求完整 HTML5 规范。
6. 单元测试覆盖路由/解析/会话/编码逻辑（JVM）；端到端需真机验证（模拟器/USB 调试）。

## 9. 验证记录

- `./gradlew :app:testDebugUnitTest`：路由全流程 + 解析器（真实页面夹具）+ 会话/编码测试。
- APK 构建与真机链路验证：见 TASK-B3 回传（team-lead 汇总）。
- 等价性核对：与运行中的 server.py（8124）对 `/api/sync`、`/api/article/<id>`、
  `/api/author/<key>` 的响应结构逐字段比对。
