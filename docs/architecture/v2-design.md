# 中国灵异网 · 夜读 v2 — 技术设计与任务分解

| 项 | 值 |
|---|---|
| 版本 | v2.0-design · 2026-12-07 |
| 作者 | 架构师 高见远 |
| 需求基线 | `docs/prd-v2.md`（唯一需求来源，冲突时以本文件的「PRD 偏离清单」注明） |
| 实现基线 | 零构建原生 JS（`js/*.js` 10 个 classic script + `app.js` 入口）、`styles.css`、`server.py` |
| **硬边界** | **禁止修改 `android/`、`native/`、`capacitor.config.ts`、`package.json`**（本机无法编译验证） |
| 开发端口 | `python server.py --port 8130`（8124 已被占用运行旧版） |

---

## 1. 方案总览

v2 在**不引入框架、不引入打包工具、不改原生壳**的前提下重建前端：把单文件 `app.js`（1202 行）按职责拆成 10 个 IIFE 模块，共享 `window.TG` 命名空间；用「单 store + 视图级重绘 + 高频控件 refs 直改」替代旧的全量 DOM 重写；用 `TG.ui.stack` + History API 实现覆盖层压栈与物理返回键；播放器以 `Engine` 抽象统一 `edge`（代理 TTS）与 `system`（SpeechSynthesis）两种音源，段落级对齐、三层缓存、并发上限 2；互动数据经代理 `/api/call` 取站点真源，评论 HTML 片段**在前端用 DOMParser 解析**（原生壳无解析能力，必须前端做）；所有站点错误在代理侧归一为 `{ok:false,status,message}`，前端只判 `status===401`。TTS 两个新接口**只在 `server.py` 实现**，Android 壳未知路由返回 JSON 404 → 前端能力探测失败即静默降级为系统语音，**壳不会崩**。

```
┌───────────────────── 浏览器 / WebView（零构建，同源） ─────────────────────┐
│ index.html  <script> 顺序：data/articles.js → core → api → data → ui →     │
│            views → profile → overlays → reader → player → social → app.js │
│                                                                            │
│   core.js ── store/bus/toast/env ──┐                                       │
│   api.js  ── 唯一 fetch 出口 ──────┤                                       │
│   data.js ── 文章索引/合并/月组 ───┤   window.TG.{state,bus,api,ui,...}     │
│   ui.js   ── 行模板/覆盖层栈/History┘                                       │
│   views.js(发现·书库·收藏)  profile.js(我的·签到)  overlays.js(搜索·作者·auth)│
│   reader.js(正文·高亮·字号·收藏)   player.js(状态机·Engine·缓存·定时)       │
│   social.js(点赞·评论解析·评论提交链·missionVM)                            │
└───────────────────────────┬────────────────────────────────────────────────┘
                            │ fetch('/api/*')  同源，无 CORS
┌───────────────────────────┼────────────────────────────────────────────────┐
│ 桌面 PWA：server.py(8130)  │  手机壳：Kotlin/Swift 内嵌代理（本次只读不改） │
│  /api/status /sync /article /author /login /logout /avatar /call           │
│  /api/tts/status  /api/tts(POST)   ← 仅 Python；壳返回 JSON 404            │
│  /api/wp                           ← 仅 Python；壳返回 JSON 404            │
└───────────────────────────┬────────────────────────────────────────────────┘
                            │ HTTPS
              https://www.talkghost.com/wp-json/*
```

**能力三层**（前端启动即探测，全部走"拿不到就不展示"）：
`L0 静态离线`（articles.json + localStorage）→ `L1 站点匿名`（getPostVote / getCommentList / getNewComments / getStreamList，桌面可用、壳内 401 静默降级）→ `L2 登录态`（vote / comment / mission / 站点收藏）→ `L3 TTS`（仅桌面，壳内不可用）。

---

## 2. 关键决策表

| # | 决策点 | 备选 | **结论 / 理由** | 风险与缓解 |
|---|---|---|---|---|
| D01 | 前端模块化 | ① 单文件 app.js 继续膨胀（预计 2000+ 行）② ES module + 构建 ③ **多个 classic script + IIFE + `TG` 命名空间** | 选 ③。①单点冲突、无法并行、行数超 2000 后 grep 定位困难；②违反"无打包"基线且 `file://` 下 module 受 CORS 限制。③每个文件 ≤550 行、加载顺序在 `index.html` 显式声明、`sw.js` 可单文件级缓存；`web/` 侧只需 `sync-web.mjs` 加一个 `js` 目录（`cpSync` 已支持递归） | 脚本顺序错 → 全站白屏。缓解：`core.js` 提供 `TG.boot.missing()`，`app.js` 启动前校验 10 个模块存在，缺失则在顶栏下显示「前端资源不完整，请强刷」而不是白屏 |
| D02 | 状态与渲染 | ① 单 store + 全量 render ② 细粒度 DOM patch ③ **混合：视图级重绘 + 高频 refs** | 选 ③。列表/页面级内容变化用 `innerHTML` 一次性重绘（幂等、可预测、代码少）；播放进度、倒计时、点赞按钮、分段进度条走 `refs` + `textContent/style` 直改（每帧不重绘）。**表单区（登录/评论输入）永不重绘**，只改 `disabled/text`，避免丢焦点 | 重绘丢失滚动位置：每个视图 `mount()` 保存并恢复 `scrollTop`；重绘丢焦点：输入框用 `document.activeElement.id` 恢复 |
| D03 | 100 篇列表性能 | ① 虚拟列表（精确行高 + 滚动锚定，≈300 行代码）② 全量 innerHTML ③ **分批 append + CSS 容器可见性** | 选 ③。100 行 ≈ 30–40KB HTML，中端 Android 单次布局 30–60ms 可接受；虚拟化收益在 300+ 行才明显。首批同步 20 行 → `requestIdleCallback` 追加至 100；`.tg-row{content-visibility:auto;contain-intrinsic-size:auto 64px}` 让屏外行零布局代价。>300 行再引入虚拟化（预留 `data-vlist` 钩子） | `content-visibility` 与 `scrollIntoView` 冲突：只在列表行启用，阅读页/播放器不用 |
| D04 | 覆盖层栈 + 物理返回键 | ① 纯 CSS class 开关（v1 现状，返回键无响应）② Capacitor 原生插件 ③ **JS 栈 + History API** | 选 ③。每次 `push()` 调 `history.pushState({tg:name,seq})`；`popstate` → 关最上层；Android 返回键 = WebView `goBack` = `history.back()`，**零原生改动**即可生效。栈空时 `popstate` 回到首 Tab 并再 `pushState` 一次（避免退出 App） | 长按返回/快速连点导致状态错位：`seq` 单调递增，`popstate` 只处理 `state.seq <= top.seq`；`pushState` 节流 100ms |
| D05 | 播放器引擎抽象 | ① 两套播放逻辑分支 ② WebAudio 解码 ③ **统一 `Engine/Loader` 接口 + 两种实现** | 选 ③。`TG.player` 只与 `Speaker`（`play/pause/seek/stop/duration/position`）交互；`edge` 实现基于 `Audio` 元素，`system` 基于 `SpeechSynthesisUtterance`。UI 层零分支，只是 `engine.id==='system'` 时隐藏音色列表、进度条加 `≈` 前缀 | 系统引擎无 `seek`/`duration` → 接口允许返回 `null` 并置 `estimated:true`，UI 按段百分比估算 |
| D06 | 段落切分与对齐 | ① 逐字 timecode ② 段落级 ③ 句子级 | 选 ②。**已确认 edge-tts 不产生 WordBoundary**，逐字不可行；句子级会让高亮碎裂（短句抖动）。段 >240 字按 `。！？…；」』` 切子块但**共用 `paraIndex`**，高亮不跳 | 子块边界落在标点后 → 听觉顿挫；缓解：子块目标 180–240 字，切点优先句末再分号 |
| D07 | 音频播放方式 | ① `Audio` 元素 ② WebAudio `AudioBufferSourceNode` | 选 ①。需要 `currentTime` 精确 seek、系统级媒体控制、MediaSession 联动；WebAudio 增加解码内存（600 字 mp3 ≈ 100KB 无损比例更大）且锁屏后易被挂起 | iOS 需用户手势启动：`open()` 不 autoplay，仅来自「收听」按钮时在 click 栈内 `play()` |
| D08 | TTS 传输形态 | ① `GET /api/tts?text=...`（PRD §7.1 原案）② **`POST /api/tts` + JSON body** | 选 ②。600 字中文 = 1800 UTF-8 字节 → 编码后 ≈3600 字符 URL，超过部分代理/WebView 上限（实测 2KB 起有截断风险）。音频仍返回 `audio/mpeg`。**保留 GET 兼容 shim**（同参数，供浏览器冒烟测试） | 缓存/预取需可重放请求 → 不依赖 URL：**缓存键由服务端 `X-TTS-Key` 响应头下发**，前端与磁盘缓存共用同一 sha1（唯一真源） |
| D09 | `edge-tts` async vs 线程化 HTTPServer | ① 独立 asyncio 线程 + `run_coroutine_threadsafe` ② **请求线程内 `asyncio.run()`** ③ 换 aiohttp 全异步 | 选 ②。`ThreadingHTTPServer` 每连接一线程，`asyncio.run()` 只阻塞**该请求线程**约 2.3s；单用户场景并发 ≤2，可接受。①要维护跨线程事件循环（+40 行易错），③违反"仅标准库 + edge-tts"约束 | keep-alive 连接被阻塞期间无法复用 → 前端对 TTS 请求不并发复用连接；`Connection: close` 可选。全局 `BoundedSemaphore(2)` 防语音服务限流 |
| D10 | 评论 HTML 片段解析位置 | ① 代理用 `HTMLParser` 转结构化 ② **前端 `DOMParser`** | 选 ②。**关键事实：Android 壳的 `Router.kt` 只有 Kotlin 实现、本次禁止修改**；若在代理解析，手机端永远拿不到结构化评论。前端解析一次投入、双端一致；代理只做透传（零改动，只放宽白名单） | 选择器随站点改版失效 → 三级兜底链 + 解析 0 条时显示「在浏览器打开」而非空白；解析结果结构见 §4.5 |
| D11 | `commentSubmit` 参数名未确证 | ① 猜一个 ② 每次全试 ③ **兼容链 + 记忆胜出变体** | 选 ③。链：A1 `{post_id,content}` → A2 `{post_id,content,comment}` → B `/api/wp` `wp/v2/comments{post,content}`。前两次仅当判定为 `param` 才继续；胜出变体写入 `tg_comment_variant`，后续直达。判定规则见 §4.6 | 站点改参数名 → 自动回落到链首；每次最多 3 次请求，全部失败保留草稿 |
| D12 | WP 原生评论备用通道 | ① 扩 `/api/call` 支持任意前缀（开放写接口）② **新增 `/api/wp` 白名单** | 选 ②。`path` 必须匹配 `^wp/v2/comments(/[\w-]+)?$`，`method ∈ {GET,POST}`。最小面、无 SSRF 风险 | 站点关闭 WP 评论 → 返回 404，链终止，展示「站点暂不支持 App 评论」 |
| D13 | 登录态归一 | ① 前端判 6 种字符串 ② **代理统一映射 `status:401`** | 选 ②。`/api/call` 与 `/api/wp` 在无 token、HTTP 401/403、payload `code∈{user_error,rest_forbidden}` 或 message 命中「请先登录/未登录」时，一律返回 `{ok:false,status:401,message:"请先登录"}`（HTTP 401）。前端只剩一个分支 | 误判把业务 403 当登录失效（如"评论太快"）→ 归一顺序：**先测 message 白名单（审核/频率），再测登录关键词**，命中业务词不归一 |
| D14 | `missionVM` 诚实降级 | ① `signed: boolean`（PRD 原案，靠 `tk.days`+`date` 推）② **`signed: true|false|null` 三态 + `known` 字段** | 选 ②。实测 payload 无"今日已签"字段，`tk.days` 无法区分"今天签过"与"昨天签过" → **禁止猜**。`null` = 未知：按钮显示「立刻签到」可点；签到返回含「已签」文案或 200 成功 → 置 `true` 并记 `date`；跨日自动回 `null`。积分类同样用 presence 判定（键存在且为有限数 → known，含 0；键缺失 → `known:false` → UI 显示 `—`） | 用户已签到却看到可点按钮 → 点击后站点返回"今日已签到"，toast 说明并置 `true`，不产生副作用 |
| D15 | 三层缓存与 SW 冲突 | ① 全用 SW Cache ② **SW 静态缓存 + 独立 `tg-tts-v1` CacheStorage + 内存 LRU** | 选 ②。**现有 `sw.js` 的 `activate` 会删除所有 `k !== CACHE` 的缓存桶**，直接毁掉音频缓存 → 必须改为 `k !== CACHE && !k.startsWith('tg-tts-')`。音频桶版本 `tg-tts-v1`，条目上限 200，超限按 `insertion` 顺序淘汰 | 隐私模式无 CacheStorage → `caches` 不可用时仅内存层，`try/catch` 包裹全部调用 |
| D16 | 体积与首屏预算 | — | `index.html` ≤24KB（含 sprite + 骨架屏静态节点）、`styles.css` ≤1400 行 / ≤55KB、JS 合计 ≤4200 行 / ≤150KB。首屏（发现页三段）在 Moto G 级设备 ≤120ms 完成首批渲染 | 预算超限优先砍「相关故事」「热评」等非 P0 模块，不砍骨架 |

### 2.1 PRD 偏离清单（需主理人确认，均已在本文档内按新决策实现）

| # | PRD 原文 | 本设计 | 原因 |
|---|---|---|---|
| P1 | §7.1 `GET /api/tts?voice&rate&text` | **`POST /api/tts` JSON body**（保留 GET shim） | 600 字中文 URL 超长（D08） |
| P2 | §1 技术基线「`app.js` 单文件」 | 拆为 `js/*.js` 10 个 + `app.js` 入口，同步改 `sw.js` / `scripts/sync-web.mjs` | 单文件将达 2000+ 行，不可并行、不可维护（D01） |
| P3 | §6.4 `missionVM.signed: boolean` | **三态 `true/false/null`** | 站点无"今日已签"字段，禁止用 0/false 冒充未知（D14） |
| P4 | §5.8 播放器显示精确总时长 `06:10` | `edge` 引擎为「已加载段精确 + 未加载段按字数估算」，存在估算时前缀 `≈`；`system` 引擎全程 `≈` | edge-tts 逐段返回，总时长需预合成全部段落才能精确（40 次请求） |
| P5 | §7.2 备用通道 `wp/v2/comments`（未定义接口形态） | 新增 `POST /api/wp`（白名单） | 现有 `/api/call` 只允许 `b2/v1` 前缀 |

---

## 3. 文件清单与改动矩阵

| # | 路径 | 动作 | 职责（单一职责，不跨层） | 规模上限 |
|---|---|---|---|---|
| 1 | `index.html` | **改写** | 骨架 + SVG sprite（保留 21 + 新增 12）+ 9 个覆盖层容器 + 骨架屏静态节点 + **12 个 `<script>` 顺序**（`data/articles.js` → 10 个 `js/` 模块 → `app.js`） | 340 行 |
| 2 | `styles.css` | **改写** | Token（暗/亮全量）、布局、6 种行型、覆盖层、播放器、三态、动效 | **1400 行** |
| 3 | `js/core.js` | 新增 | `TG.state`（store+订阅）、`TG.store`（localStorage 前缀 `tg_`）、`TG.bus`、`esc/icon/fmtCls` 等 util、`TG.env`（在线/代理/TTS 能力）、`TG.toast` | 260 行 |
| 4 | `js/api.js` | 新增 | **唯一 `fetch` 出口**：`call/get/post/tts/ttsStatus/wp/login/logout/status`，错误归一 + `reason` 分类 | 220 行 |
| 5 | `js/data.js` | 新增 | 文章索引（`byId`、`live` 合并、`categories`、`monthGroups`）、搜索、阅读进度、收藏读写 | 230 行 |
| 6 | `js/ui.js` | 新增 | 行模板 `row--f/r/c/d/t`、封面/头像占位、骨架/空/错、`TG.ui.stack`（压栈+History+滚动锁）、`TG.ui.on(action)` 事件委托、topbar/tabbar 同步 | 430 行 |
| 7 | `js/views.js` | 新增 | 发现 / 书库 / 收藏 三 Tab 的 mount/update | 480 行 |
| 8 | `js/profile.js` | 新增 | 我的 Tab：账号区、签到&积分面板（渲染 `missionVM`）、功能宫格、设置组、离线缓存体积 | 330 行 |
| 9 | `js/overlays.js` | 新增 | 搜索（防抖+高亮+历史）、作者页、登录面板、通用 bottom sheet（字号/音色/定时） | 320 行 |
| 10 | `js/reader.js` | 新增 | 阅读页：正文渲染、顶部进度、字号、收藏、文末互动条**挂载点**、段落高亮 API（`highlight(paraIndex)` / `scrollToPara`） | 320 行 |
| 11 | `js/player.js` | 新增 | 状态机、段落切分、Engine 抽象、三层缓存、预取队列、定时器、MediaSession、迷你条 + 全屏面板 | **560 行** |
| 12 | `js/social.js` | 新增 | 点赞（乐观/回滚）、评论列表解析 + 分页、评论提交兼容链、签到、`missionVM` 归并 | 420 行 |
| 13 | `app.js` | **改写** | 入口：模块完整性校验、启动序列、Tab 路由、全局事件绑定、`popstate` 兜底（≤220 行，禁止写业务） | 220 行 |
| 14 | `sw.js` | **改写** | `talkghost-reader-v4`、ASSETS 含 `js/*`、`activate` 保护 `tg-tts-*` | 70 行 |
| 15 | `scripts/sync-web.mjs` | **改写** | `FILES` 不变（`app.js` 保留）；`DIRS += 'js'` | 15 行 |
| 16 | `server.py` | **改写** | 匿名白名单、登录态归一、`/api/tts/status`、`/api/tts`、`/api/wp`、TTS 磁盘缓存/锁/超时 | 1050 行 |
| — | `data/articles.json` `data/articles.js` | **保留** | 100 篇基线，字段契约不变 | — |
| — | `web/**` | 生成 | `npm run sync:web`（每次发布前必跑） | — |
| — | `android/` `native/` `capacitor.config.ts` `package.json` | **禁止改动** | 只读参考：`Router.kt` 的路由表即壳的能力边界 | — |

**为什么 `views.js` / `profile.js` / `overlays.js` 三分**：三者会被不同任务（T02 / T03 / T05）分别改写，合一会产生文件级冲突；若工程师更倾向少文件，可合并为 `views.js`（≈1100 行），但必须单任务独占。

---

## 4. 数据结构与接口契约

### 4.1 `TG.state`（唯一可变状态，其余都是派生）

```js
TG.state = {
  boot:    { type:'skeleton'|'ready'|'offline'|'fatal', proxyOk:false, ttsOk:false, reason:'' },
  tab:     'discover'|'library'|'saved'|'me',
  list:    { filter:'all'|'hot'|'new', cat:null|string, sort:'date'|'hot', rendered:0 },
  session: { ok:false, user:null },            // user = {id,name,avatar}
  prefs:   { fontScale:1, theme:'dark'|'light', bg:'default', voice:'zh-CN-XiaoxiaoNeural', rate:1 },
  overlay: [ {name, seq, opts} ],              // 栈，见 D04
  reader:  { id:null, paraIdx:-1, scrollTop:0 },
  mission: null,                               // missionVM
  network: { online:true, proxy:true }
}
// API：TG.state.get(path), TG.state.set(patch), TG.state.sub(key, fn) → unsubscribe
// 只允许顶层 key 级订阅（session/prefs/mission/boot/network），视图内部自管列表缓存
```

### 4.2 模块导出契约（工程师照此实现，禁止跨层直接调用他人内网函数）

| 模块 | 导出 | 关键签名 |
|---|---|---|
| `TG.store` | `get(k,fb)`,`set(k,v)`,`del(k)` | key 不带 `tg_` 前缀（内部加） |
| `TG.bus` | `on(ev,fn)`,`emit(ev,payload)`,`off` | 事件名 `tg:player-state` / `tg:session` / `tg:mission` / `tg:open-article` / `tg:toast` |
| `TG.env` | `probe()`,`online()`,`ttsCaps()` | `probe()` 启动时一次：`GET /api/status` + `GET /api/tts/status` |
| `TG.api` | `call(endpoint, params, opts)`,`get(path)`,`post(path,body)`,`tts({text,voice,rate},signal)`,`ttsStatus()`,`wp({path,method,body})`,`login(u,p)`,`logout()`,`status()`,`article(id)`,`author(key)`,`sync(after,limit)`,`classify(env)` | 全部返回 `Envelope`，除 `AbortError` 外不抛异常 |
| `TG.data` | `all()`,`byId(id)`,`categories()`,`months()`,`search(q)`,`progress(id)`,`setProgress(id,p)` | `all()` 返回按 `date` 倒序的活列表 |
| `TG.ui` | `stack.push/pop/popAll/top`,`lockScroll/unlockScroll`,`row.a/f/r/c/d/t(item,opts)`,`cover(a)`,`avatar(name,url)`,`skeleton(kind)`,`empty(o)`,`errorBox(o)`,`on(action,fn)`,`refs(root)` | `on()` 为全局事件委托，`data-action` 路由 |
| `TG.player` | `open(id,{autoplay})`,`play()`,`pause()`,`next()`,`prev()`,`seekRatio(r)`,`setVoice`,`setRate`,`setTimer`,`close`,`state()` | 见 §4.3 |
| `TG.social` | `vote.get(id)`,`vote.tap(id)`,`comments.fetch(id,paged,order)`,`comments.submit(id,content)`,`mission.refresh(force)`,`mission.sign()` | 见 §4.5/4.6 |
| `TG.reader` | `open(id)`,`close()`,`highlight(paraIdx)`,`element()` | 播放器只调 `highlight`，不碰 DOM 结构 |

**Envelope（全局唯一错误信封）**

```ts
Envelope = {
  ok: boolean; status: number;        // 0 = 网络/代理不可用；401 = 未登录；404 = 壳不支持
  data: any; message: string;         // message 一定非空（前端直接 toast）
  reason?: 'auth'|'param'|'moderated'|'network'|'unsupported'|'parse'|'timeout'|'engine'
}
```

### 4.3 播放器（`player` + 分段 + Engine 接口）

```js
player = {
  state: 'closed'|'idle'|'preparing'|'playing'|'paused'|'seeking'|'ended'|'error',
  articleId: null, segIndex: 0, paraIdx: -1,
  segs: [{ i, paraIndex, text, chars, dur:null }],   // dur 加载后回填（秒）
  voice: 'zh-CN-XiaoxiaoNeural', rate: 1.0,
  engine: 'edge'|'system',
  timer: { kind:'off'|'min'|'seg', remain:0 },        // remain 秒；paused 时冻结
  cache: new Map(),                                  // key → {url, bytes, at}，上限 40，LRU
  inflight: new Map()                                // key → Promise，去重
}
```

**Engine 统一接口（唯一抽象点，UI 不可见）**

```js
// probe(): Promise<{id:'edge'|'system', voices?:Voice[], maxChars?:number}>
// load(seg, {voice, rate}, cb) → Promise<Speaker>
//   cb = { onReady(duration|null), onTime(position, duration|null), onEnd(), onError(err) }
// Speaker = { play(), pause(), seek(sec|null), stop(), dispose(),
//             duration: number|null, position: number, estimated: boolean }
```

- `edge` 实现：内存/CacheStorage → `fetch POST /api/tts` → `blob` → `new Audio(URL.createObjectURL(blob))`；`onloadedmetadata` → `onReady(audio.duration)`。
- `system` 实现：`new SpeechSynthesisUtterance(text)`，`lang='zh-CN'`，选中文 voice；`onboundary` 若存在则 `onTime(charIndex/chars)`，否则 `position = elapsed / estDur`；`duration=null, estimated=true`。
- 引擎选择：启动探测 `tg:edge` 可用 → `edge`；`/api/tts/status` 404/`ok:false` → `system`（一次性 toast）；`edge` 连续 2 次单段失败 → 运行时切 `system` 并记住本次会话。
- 语速映射：`rate ∈ {0.75,1,1.25,1.5,1.75}`；`edge` 侧 `pct = Math.round((rate-1)*100)`（→ `-25/0/+25/+50/+75`，服务端转 `"-25%"`）；`system` 侧 `{0.75:0.85, 1:1, 1.25:1.15, 1.5:1.3, 1.75:1.45}`。
- 进度语义：`totalChars = Σ seg.chars`；`pos = (charsBefore[i] + charsInside) / totalChars`；拖动 `pos` → 反查段 + 段内比例 → `offset = ratio * (seg.dur ?? estDur(seg))`。`estDur = chars / 5.5 / rate` 秒（中文 ≈5.5 字/秒，实测 2.3s/句 的保守估计）。
- 状态迁移：完全按 PRD §6.1 表实现，额外约束——`seeking` 期间禁止 `preparing` 覆盖；`ended` 后 `open()` 复用 segs 不重算；`close` 必须 `revokeObjectURL` 全部内存条目。

### 4.4 `missionVM`（诚实降级，替代 PRD 的 boolean）

```js
missionVM = {
  signed: true|false|null,        // null = 站点未提供今日状态且无本次会话写确认
  days:   3|null,                 // tk.days
  credit: 1280|null,              // my_credit ?? credit ?? user.info.credit
  money:  12|null,                // user_data.money
  taskPct: 50|null,               // user_data.task 归一 0-100
  known:  {credit:true, days:true, money:false, task:false},  // 键存在且有限 → true
  sources:{credit:'my_credit', days:'tk.days'},
  fetchedAt:'ISO', stale:false, expired:false, date:'2026-12-07'
}
```

推导规则（禁止用 0 冒充未知）：
1. `pick(obj, keys)` 返回首个**键存在且 `Number.isFinite`** 的值；全缺 → `null` + `known=false`。
2. `credit`：`mission.my_credit` → `mission.credit` → `user_data.credit`；若前两者都存在且不等 → 取 `my_credit`，`sources.credit='my_credit*(conflict)'`。**值为 0 且键存在 → 显示 `0`。**
3. `signed`：① payload 显式布尔（`mission.signed/is_sign/tk.is_sign`）→ 用之；② 否则若 `cached.signed===true && cached.date===today` → `true`；③ 否则 `null`。
4. `days`：`tk.days`/`tk.continue_days`；`null` 时**不画 7 日格**，只显示「连续 N 天」文字（N 未知则整块隐藏）。
5. `taskPct`：`task` 为 `{done,total}` → `round(100*done/total)`；`number≤1` → `*100`；`number>1` → clamp；否则 `null`。
6. `stale = now-fetchedAt>10min || lastFail`；`expired = now-fetchedAt>24h`（>24h 隐藏数字，只显示「联网后查看」）。

### 4.5 评论列表适配（前端 DOMParser）

```js
Comment = { id, userId, name, avatar, content, timeText, timeISO, floor, replies:Comment[] }
// content 为纯文本：img[alt] → "[alt]"，<br> → "\n"，其余标签剥离，连续空白折叠
```

| 字段 | 主选择器 | 兜底链 | 缺失时 |
|---|---|---|---|
| 容器 | `data` 字符串包 `<ul id="w">` | 直接 `parseFromString(data,'text/html')` | 解析 0 条 → `hasMore=false`，展示「评论解析失败，可在浏览器查看」 |
| 项 | `#w > li` | `li.comment` / 全部 `li`（无嵌套者） | 跳过 |
| 昵称 | `.comment-author a` | `.comment-author` / `a[href*="/users/"]` | `'匿名'` |
| userId | 昵称 `href` 正则 `/users/([^/?#]+)` | `li[data-user]` | `''` |
| 头像 | `img.avatar` 的 `data-src` \|\| `src` | `img[class*=avatar]` | 首字占位；`/default-avatar/` 视为无 |
| 正文 | `.comment-content-text` | `.comment-content` → `.comment-text` | 用 `li` 全文本减去昵称/时间 |
| 时间 | `time` `textContent` | `time[datetime]` / `.comment-date` | `''`（不渲染该行） |
| 楼层 | `.comment-floor` 数字 | — | `null` |
| 子评论 | `li.children li` | `ul.children > li` | 仅展开 1 层（PRD Q4） |
| 结束 | 响应含 `error` 字段 | 解析 0 条 | `hasMore=false`，**不再请求**（防死循环） |

排序 `order ∈ {desc,asc}`；每页 20，`paged` 从 1 递增；总数用 `articles[].comments` 首屏展示，列表返回后若可得则覆盖。

### 4.6 评论提交兼容链与判定表

尝试顺序（**最多 3 步，每步 12s 超时**，胜出变体写 `tg_comment_variant`）：
`A1 /api/call {endpoint:'commentSubmit', post_id, content}` → `A2 同上 + comment:content` → `B /api/wp {path:'wp/v2/comments', method:'POST', body:{post:post_id, content}}`

| 判定依据（`TG.api.classify`，唯一实现点） | reason | 行为 |
|---|---|---|
| `status===401`（已由代理归一） | `auth` | **停链** → 打开登录面板 + 草稿保留 + 登录成功后自动重放 |
| `status∈{400,422}` 或 message 命中 `/参数|缺少|不能为空|invalid|missing|required/i` | `param` | 下一步 |
| message 命中 `/审核|待审|敏感|禁止|频率|太快|间隔|重复/` | `moderated` | **停链**，原样展示 message，禁用发送 30s，草稿保留 |
| `2xx` 且 (`!payload.error`) | — | 成功：清空草稿、插入列表顶部、toast（若响应含 `credit/exp` 增量则追加「+N 积分」） |
| `status>=500` 或 `status===0` 或 `status===404`（壳） | `network`/`unsupported` | **停链**，按钮变「重试」，草稿保留，toast「发送失败，内容已保留」 |

### 4.7 新增/改造代理接口（`server.py` 契约）

| 方法 | 路径 | 请求 | 成功 | 失败（均带 `{ok:false,status,message,reason?}`） |
|---|---|---|---|---|
| GET | `/api/tts/status` | — | `200 {ok:true, engine:'edge-tts', version:'7.4.2', maxChars:600, cached:<int>, voices:[{id,name,gender,tags}]}` | `200 {ok:false, engine:null, reason:'edge_tts_missing'}`（**必须 200**，不是 5xx） |
| POST | `/api/tts` | JSON `{text, voice, rate}` | `200 audio/mpeg`，头 `X-TTS-Key:<sha1>`、`X-TTS-Cache:hit|miss`、`Cache-Control: public, max-age=604800, immutable` | `400` 文本空/超 600 字/control 字符；`400` voice 不在白名单（附 `allowed` 数量）；`400` rate 越界 `[0.5,2.0]`；`503 {reason:'edge_tts_missing'}`；`503 {reason:'busy'}`（信号量超时 5s）；`504 {reason:'timeout'}`（合成 >15s）；`500 {reason:'engine'}` |
| GET | `/api/tts` | 同参 query | 同 POST | 同 POST（**兼容 shim**，仅供冒烟测试，前端不使用） |
| POST | `/api/wp` | JSON `{path, method:'GET'\|'POST', body}` | `{ok,status,data,message}`，状态码直传 | `400` path 不匹配 `^wp/v2/comments(/[\w-]+)?$`；`401` 未登录；`502` 转发异常 |
| POST | `/api/call` | 改动：无 token 时 `endpoint∈{getPostVote,getCommentList,getNewComments,getStreamList}` 允许匿名透传 | 不变 `{ok,status,data,message}` | **统一**：登录类错误 → `401 {message:'请先登录',reason:'auth'}`；参数类 → 透传原状态 + `reason:'param'` |

**TTS 服务端实现要点**（`server.py`）
- 依赖：`try: import edge_tts except ImportError: edge_tts=None`（可选依赖，缺失不报错）；另支持环境变量 `TG_NO_TTS=1` 强制视为缺失（**供降级验收，勿用卸载包的方式**）。
- 音色白名单 12 条（**已实测存在于 edge-tts 7.4.2**）：
  `zh-CN-XiaoxiaoNeural(女)` `zh-CN-XiaoyiNeural(女)` `zh-CN-YunxiNeural(男)` `zh-CN-YunjianNeural(男)` `zh-CN-YunxiaNeural(男)` `zh-CN-YunyangNeural(男)` `zh-CN-liaoning-XiaobeiNeural(女,东北)` `zh-CN-shaanxi-XiaoniNeural(女,陕西)` `zh-HK-HiuMaanNeural(女,粤语)` `zh-HK-WanLungNeural(男,粤语)` `zh-TW-HsiaoChenNeural(女,台湾)` `zh-TW-YunJheNeural(男,台湾)`。
- 缓存键：`sha1(f"{voice}|{rate:.2f}|{text}".encode())`，文件 `.cache/tts/<sha1>.mp3`；启动时 `_prune(500)` 按 mtime 删旧。
- 并发：`threading.BoundedSemaphore(2)` + `dict[key] → Lock`（双重检查，防同键重复合成）。
- 合成：`asyncio.run(_synth(text, voice, pct))`，内部 `edge_tts.Communicate(...).stream()` 累积 `audio` 分片；`asyncio.wait_for(..., 15)`。
- 长连接：TTS 响应发 `Connection: close`，避免阻塞 keep-alive 复用（线程化服务器的代价，见 D09）。

### 4.8 localStorage 键（`TG.store` 自动加 `tg_` 前缀）

| 逻辑键 | 内容 | 写时机 |
|---|---|---|
| `bookmarks` | `string[]` | 收藏切换（v1 兼容，不迁移） |
| `progress_<id>` | `{p, at}` | 阅读滚动节流 500ms |
| `font` `bg_mode` `bg_photo` | 既有（v1 保留） | 设置变更 |
| `theme` | `'dark'\|'light'` | 主题切换 |
| `votes` | `{[id]:{up,isset_up,at}}` | 点赞校准（10 分钟 TTL） |
| `mission` | `missionVM` | 每次成功刷新 |
| `player` | `{voice, rate}` | 语速/音色变更 |
| `recent_search` | `string[8]` | 搜索提交 |
| `draft_comment` | `{postId, content, at}` | 输入即存（防抖 600ms） |
| `comment_variant` | `'a1'\|'a2'\|'wp'` | 兼容链胜出 |
| `sync_date` `sync_at` `sync_articles` | v1 增量同步（保留） | `TG.data.sync()` |

---

## 5. 时序图

### 5.1 播放器：打开 → 切段 → 预取 → 结束 → 定时

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户
  participant RD as reader.js
  participant PL as player.js
  participant EN as Engine(edge/system)
  participant CA as 缓存(内存 → tg-tts-v1)
  participant API as /api/tts
  U->>RD: 阅读页点「收听」/ 文末 ▶
  RD->>PL: open(id,{autoplay:true})
  PL->>PL: splitSegs(paragraphs) → segs(≤400)，paraIndex 映射
  PL->>EN: probe()（复用 TG.env.ttsCaps，不重复探测）
  EN-->>PL: {id:'edge'} 或 {id:'system'}
  PL->>PL: state=preparing(seg 0)
  PL->>CA: get(key)
  alt 内存命中
    CA-->>PL: blobUrl
  else CacheStorage 命中
    CA-->>PL: Response → blobUrl
  else 未命中
    PL->>API: POST {text,voice,rate}（signal=AbortController）
    API-->>PL: 200 audio/mpeg + X-TTS-Key
    PL->>CA: put(key, blob)
  end
  PL->>EN: load(seg,{voice,rate},cb)
  EN-->>PL: cb.onReady(duration) → seg.dur 回填
  PL->>RD: highlight(seg.paraIndex) + scrollIntoView(center)
  PL-->>U: state=playing（迷你条出现）
  loop timeupdate ≥30%
    PL->>PL: prefetch(i+1)，并发上限 2，inflight 去重
  end
  EN-->>PL: cb.onEnd
  alt i+1 < segs.length
    PL->>PL: segIndex++ → 已就绪则直接 playing，否则 preparing
  else 末段
    PL->>PL: state=ended；清 timer；UI 显示「重新播放」；进度归零不自动重播
    PL->>RD: highlight(null)
  end
  opt 定时到点（15/30/60/本段结束）
    PL->>PL: 200ms volume 淡出 → pause() → state=paused → toast「定时结束，已暂停」
  end
  opt 关闭（✕ / 下拉 / close）
    PL->>CA: 逐条 URL.revokeObjectURL
    PL->>PL: state=closed，迷你条隐藏，--mini-h=0
  end
```

### 5.2 互动：点赞乐观更新 / 评论提交

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户
  participant RD as reader.js
  participant SO as social.js
  participant AP as api.js
  participant PX as server.py
  participant WP as talkghost.com
  Note over RD,SO: 点赞
  RD->>SO: vote.get(postId)（缓存 >10min 或首次进入）
  SO->>AP: call('getPostVote',{post_id})（匿名允许）
  AP->>PX: POST /api/call
  PX->>WP: b2/v1/getPostVote
  WP-->>PX: {up:12,down:0,isset_up:false,isset_down:false}
  PX-->>AP: {ok:true,status:200,data}
  SO-->>RD: {up:12,active:false} → 渲染「赞 · 12」
  U->>RD: 点「赞」
  alt 未登录（session.ok=false）
    RD->>RD: 打开登录面板（文案「登录后可以点赞」），成功后重放 tap()
  else 已登录
    RD->>SO: vote.tap(postId)
    SO->>SO: 乐观 up+1 / active=true / 按钮禁用 700ms
    SO->>AP: call('postVote',{type:'up',post_id})
    AP->>PX: POST /api/call
    PX->>WP: b2/v1/postVote（Bearer）
    alt 200 且 {up:1}
      WP-->>PX: 增量 ok
      SO->>SO: 写 tg_votes{up,isset_up:true,at}
    else 401 / 网络失败
      SO->>SO: 回滚 up-1 / active=false
      alt status===401
        SO->>RD: 打开登录面板 + toast「登录已过期」
      else 其它
        SO->>U: toast「点赞没成功，请稍后再试」
      end
    end
  end
  Note over RD,SO: 评论
  RD->>SO: comments.fetch(id,1,'desc')
  SO->>AP: call('getCommentList',{post_id,paged:1,order:'desc'})
  AP->>PX: POST /api/call
  PX->>WP: b2/v1/getCommentList
  WP-->>PX: {data:"<li class=...>…</li>"}  ← HTML 片段，代理原样透传
  PX-->>AP: {ok:true,status:200,data:{data:'<li…>'}}
  SO->>SO: DOMParser 解析 → Comment[]（选择器映射 §4.5）
  SO-->>RD: {list,hasMore:true,total}
  U->>RD: 输入 2–500 字 → 发送
  alt 未登录
    RD->>RD: 登录面板「登录后可以评论」，草稿存 tg_draft_comment
  else 已登录
    SO->>AP: call('commentSubmit',{post_id,content})  ← A1
    AP->>PX: POST /api/call
    PX->>WP: b2/v1/commentSubmit
    alt 参数类失败
      WP-->>PX: 400/422 + 参数提示 → reason='param'
      SO->>AP: A2 + comment:content；仍失败 → B /api/wp wp/v2/comments
    else 403 / 请先登录
      WP-->>PX: 403 → 归一 401 → reason='auth'
      SO->>RD: 登录面板 + 草稿保留（输入框不清空）
    else 2xx
      SO->>SO: 清草稿、插入列表顶部、toast「评论成功（+N 积分）」
    else 审核词
      SO->>U: 原样展示 message，禁用发送 30s，草稿保留
    end
  end
```

---

## 6. 共享知识（跨文件约定，工程师**必须**照此实现）

### 6.1 命名与类名
- CSS 采用 BEM-ish：`块__元素--修饰`，块名统一 `tg-` 前缀：`tg-app` `tg-topbar` `tg-tabbar` `tg-row` `tg-mini` `tg-reader` `tg-comments` `tg-sheet` `tg-auth`。
- 行型修饰：`tg-row--f`（焦点 232）/`--r`（榜单 56）/`--c`（紧凑 64）/`--d`（双行 76）/`--t`（设置 48）。
- 状态类只用 `is-*`：`is-open` `is-active` `is-speaking` `is-stale` `is-loading` `is-offline` `is-disabled`。
- **必须保留 PRD 指定的名字**：`p.is-speaking` 的 `.is-speaking`、CSS 变量 `--hl` `--mini-h` `--topbar-h` `--tabbar-h`。
- 图标沿用 `<symbol id="i-*">` + `.icon`，新增 12 个 `i-like/i-play/i-prev-seg/i-next-seg/i-speed/i-voice/i-timer/i-refresh/i-send/i-login/i-chevron/i-trophy`（`i-play` 实心用 `fill:currentColor`）。
- JS：`TG.<模块>.<函数>`；文件内不用 `var`；每个文件必须 `(function (TG) { 'use strict'; … })(window.TG = window.TG || {});`。
- 事件委托钩子：`data-action="open-reader|like|comment|bookmark|tab|close|sign|retry|sheet"`，必带 `data-id`；**禁止在列表行上 addEventListener**。

### 6.2 z-index（CSS 变量，与 PRD §3.1 一一对应）
```css
--z-content:1; --z-mini:10; --z-reader:20; --z-comments:30; --z-author:40;
--z-player:50; --z-search:60; --z-sheet:70; --z-auth:80; --z-toast:90;
```
覆盖层容器统一 `.tg-layer { position:absolute; inset:0; z-index:var(--z-*) }`，父级为 `.tg-app`（`position:relative; overflow:hidden; max-width:var(--max-app-w)`）。

### 6.3 事件总线
`TG.bus.emit('tg:player-state', {state, segIndex, segCount, articleId})`；`tg:session`（登录态变化，所有视图必须响应）、`tg:mission`（missionVM 更新）、`tg:toast`（`{msg, kind}`）、`tg:open-article`（`{id, from}`）。

### 6.4 布局常量（`styles.css` 顶层定义，禁止散落魔法数）
`--topbar-h:48px` `--tabbar-h:52px` `--mini-h:0|56px` `--gutter:16px` `--max-app-w:480px` `--sp-1..6:4/8/12/16/24/32` `--r-0:0 --r-1:4px --r-2:8px --r-pill:999px` `--dur-1:120ms --dur-2:160ms --dur-3:200ms`。
间距只允许 `4/8/12/16/24/32`；圆角只允许 `0/4/8/999`（验收 grep）。

### 6.5 强制约束（自动化可验）
- `box-shadow` 全站 ≤2 处（底部面板顶边、阅读页 sticky 条）；`backdrop-filter` = 1 处；`linear-gradient` 不得用于封面。
- `grep -E "fog-|grain|vignette|glow-"` → 0 结果。
- 所有可点元素 bounding box ≥44×44；图标按钮必须有 `aria-label`；`prefers-reduced-motion` 下所有动效 `0ms`。
- 每个 Tab / 覆盖层必须实现 `skeleton` / `empty` / `error` 三态，文案取自 PRD 5.x 原文。
- 数字一律 `font-variant-numeric: tabular-nums`。

### 6.6 构建与调试
1. 开发：`python server.py --port 8130` → `http://127.0.0.1:8130/`。
2. 发布前：`node scripts/sync-web.mjs`（把根目录 5 个文件 `index.html/app.js/styles.css/sw.js/manifest.webmanifest` + `js/` + `data/` + `icons/` 拷进 `web/`）→ `sw.js` 版本号 +1。
3. 冒烟 TTS：`http://127.0.0.1:8130/api/tts?text=测试&voice=zh-CN-XiaoxiaoNeural&rate=1`。
4. 故障注入三个开关（验收用，**均为非破坏性**）：① 停代理 → 直接用浏览器打开 `index.html`（`file://`）；② 模拟未安装 edge-tts → `TG_NO_TTS=1 python server.py --port 8130`（**禁止 `pip uninstall` 动用户环境**）；③ DevTools → Network → Offline。
5. **不新增任何 npm/pip 依赖**（`edge-tts` 已是本机既有可选依赖）。

---

## 7. 任务列表（5 个任务 / 3 个批次）

> 批次 A = 骨架与视觉（T01–T03）· 批次 B = 播放器（T04）· 批次 C = 互动与代理（T05）
> 串行主干：T01 → T02 → T03 → T04 → T05；**可并行的部分已标注**。

### T01 · 基础设施与设计令牌（P0，无依赖）
- **文件**：`index.html`(改写) · `styles.css`(改写：Token+布局+tabbar/topbar+6 种行型+骨架/空/错+覆盖层容器) · `js/core.js`(新增) · `sw.js`(改写 v4) · `scripts/sync-web.mjs`(改写)
- **内容**：全量替换 Token（明暗两套）、删除雾气/颗粒/光晕/10+ 圆角；`index.html` 写入 sprite（+12 图标）、10 个 `<script>` 顺序、9 个覆盖层空容器、发现页骨架静态节点；`core.js` 完成 `state/store/bus/env/toast`；`sw.js` 加 `js/*` 且 `activate` 保护 `tg-tts-*`。
- **验收**：① 375×812 无横向滚动、顶栏 48 / tabbar 52 与 safe-area 正确；② `grep fog-|grain|vignette|glow-` = 0，`box-shadow` ≤2，`backdrop-filter` =1，圆角 grep 只含 0/4/8/999；③ 四 Tab 可点切换（内容为空态）；④ SW 安装无 404（DevTools Application 面板）；⑤ `--mini-h` 变量存在且为 0。
- **并行**：`server.py` 的 TTS 部分可在本任务期间由另一人并行开工（无文件冲突）。

### T02 · 数据层与三 Tab 列表（P0，依赖 T01）
- **文件**：`js/api.js`(新增) · `js/data.js`(新增) · `js/ui.js`(新增) · `js/views.js`(新增：发现/书库/收藏) · `app.js`(改写入口)
- **内容**：`api.js` 完成 Envelope 归一与 `reason` 分类、匿名白名单降级、`X-TTS-Key` 解析；`data.js` 合并 `articles.json` + 同步数据、`byId/categories/months/search/progress`；`ui.js` 六种行模板 + 覆盖层栈 + History + 滚动锁 + 事件委托；`views.js` 三 Tab（三密度首屏、分类 2×2、月分组 sticky、收藏分段）；`app.js` 启动序列（`env.probe()` → 首屏骨架替换 → Tab 路由）。
- **验收**：① 375×812 首屏同屏可见焦点卡(232)+榜单≥2 行(56)+最新≥1 行(64)；② 榜单序号 1..10 单调、`up` 未知不渲染「N 赞」、`comments` 为空不渲染该段；③ 分类矩阵真实计数 25×4、点击滚动定位且格选中；④ 月分组 sticky 吸附在顶栏下；⑤ 收藏页 `已读 x 篇（y%）` 来自 `progress_<id>`；⑥ 100 篇分批（首批 20）；⑦ 停代理时顶栏下 32px「本地服务未启动 · 仅离线阅读」细条，无白屏无无限 loading。
- **并行**：与 T03 无文件重叠，**两人可同时进行**（T03 只依赖 `ui.js` 的行模板与 `TG.ui.stack` 接口签名，接口在本文档 §4.2 已冻结）。

### T03 · 阅读页 + 我的 + 覆盖层（P0，依赖 T02）
- **文件**：`js/reader.js`(新增) · `js/profile.js`(新增) · `js/overlays.js`(新增) · `styles.css`(追加阅读页/我的/覆盖层样式)
- **内容**：阅读页（顶部 2px 进度、h1/meta/1px 分割、正文 17/1.85、文末互动条挂载点、作者卡、相关故事、sticky 毛玻璃条 `A−/A+ + 收听`、`highlight(paraIndex)` API、`tg_progress` 节流写）；我的（账号区、签到面板骨架 + `missionVM` 渲染全部诚实降级分支、功能宫格、设置组）；`overlays.js`（搜索防抖 200ms + `<mark>` + 历史 8 条、作者页、登录面板 + 登录后动作重放、通用 sheet 容器）。
- **验收**：① 阅读页滚动进度无动画、`字/听/藏` 热区 44；② 字号 85–130% 只影响正文；③ 正文缺失/`/api/article` 502 → 「需在网页端阅读 + 在浏览器打开」，不白屏；④ 我的 Tab 在 `signed=null` / `credit=null` 时显示 `—` 而非 0，未登录整块降级为登录引导；⑤ 搜索关键词高亮、最近 8 条可清可点；⑥ 登录成功后面板关闭且重放触发动作（点赞/评论/签到各一次）；⑦ 物理返回键（DevTools 无原生，用浏览器 back）逐层关闭。
- **注**：签到按钮此阶段用 `TG.social.mission` 的**接口占位**（返回 `{ok:false,reason:'unsupported'}` 时显示禁用态），真实接线在 T05。

### T04 · 播放器（批次 B，P0，依赖 T03）
- **文件**：`server.py`(改写：`/api/tts/status` + `/api/tts` + 白名单 + 磁盘缓存 + 并发锁 + 超时) · `js/player.js`(新增) · `styles.css`(追加迷你条/全屏/三个 sheet) · `index.html`(追加迷你条、全屏面板、音色/定时 sheet 容器)
- **内容**：段落切分（240 字子块共用 `paraIndex`、上限 400）、Engine 抽象双实现、状态机全表、三层缓存 + `inflight` 去重 + LRU 40、预取（`timeupdate≥30%`、并发 ≤2、离线跳过）、定时 15/30/60/本段结束（暂停时冻结）、MediaSession 全套、`setPositionState` 随段更新、迷你条与全屏面板联动（`--mini-h`）。
- **验收**：① 段落高亮跟随 + `scrollIntoView center`，reduced-motion 时 `auto`；② 上下段、末段变「重新播放」、首段「上段」禁用；③ 进度条可拖且映射按字数比例，存在估算时前缀 `≈`；④ 二次播放同一段 **DevTools Network 无请求**（缓存命中）；⑤ 预取并发峰值 ≤2；⑥ 定时 15 分钟生效且暂停时倒计时冻结；⑦ Media Session 元数据 + play/pause/next/prev 可用；⑧ `TG_NO_TTS=1 python server.py --port 8130` 后 `/api/tts/status` 返回 200 `ok:false` → 自动 `system`，高亮仍跟随，一次性 toast；⑨ 12 音色可选、试听 3 秒自动停；⑩ 单段失败 2 次 → 面板重试，不静默跳段。
- **并行**：`server.py` 部分与前端部分可分两人（接口契约 §4.7 已冻结），用 `curl` 冒烟独立验收。

### T05 · 互动数据与代理改造（批次 C，P0，依赖 T03）
- **文件**：`js/social.js`(新增) · `server.py`(改写：匿名白名单 + 登录态归一 + `/api/wp`) · `js/reader.js`(接线文末互动条) · `js/profile.js`(接线签到) · `js/overlays.js`(接线评论页)
- **内容**：点赞（10 分钟缓存、乐观 +1、失败回滚、`isset_up` 后禁用）、评论页（DOMParser 解析、分页、自动加载、结束态）、评论提交兼容链 + `tg_comment_variant`、草稿持久化、签到（`userMission` → 立刻 `Promise.allSettled([getUserMission, getUserInfo])` 重建 `missionVM`，六种刷新时机）、`/api/wp` 最小透传。
- **验收**：① 未登录点赞 → 登录面板 → 成功后自动重放；② 已登录乐观 +1 且 **Mock 502 必回滚**；③ 重进阅读页以站点真值覆盖本地缓存；④ 评论列表分页 + `{"error":"没有更多评论了"}` 结束态且不再请求（Network 验）；⑤ 提交 403 → 登录面板 + 草稿保留（重开 App 仍在）；⑥ 签到成功后 Network 可见**第二次** `getUserMission`；⑦ 网页端签到后 App 进「我的」≤1 次刷新显示已签到；⑧ 断网签到按钮禁用 + 「离线，无法签到」，恢复网络自动刷新；⑨ 匿名白名单四接口在无 token 下 200；⑩ Android 壳场景模拟（把 `/api/tts/status`、`/api/wp` 强制返回 404 JSON）→ 不崩、按钮不无响应。

### 依赖图

```mermaid
graph LR
  T01[T01 基建与令牌] --> T02[T02 数据与三 Tab]
  T01 --> S[server.py TTS 部分·可并行]
  T02 --> T03[T03 阅读页/我的/覆盖层]
  T03 --> T04[T04 播放器]
  T03 --> T05[T05 互动与代理]
  S --> T04
  subgraph 批次A
    T01; T02; T03
  end
  subgraph 批次B
    T04
  end
  subgraph 批次C
    T05
  end
```

---

## 8. 降级矩阵（对齐 PRD §8，补技术实现点）

| # | 场景 | 检测点（代码级） | 用户可见 | 技术实现点 |
|---|---|---|---|---|
| D1 | 代理未启动 | `fetch('/api/status')` 抛错 → `boot.type='offline'` | 顶栏下 32px 细条；需登录/网络动作禁用 | `TG.env.proxyOk=false`，`TG.api` 全部返回 `status:0,reason:'network'` |
| D2 | 正文 WAF 拦截 | `/api/article/<id>` 502 | 「需在网页端阅读」+ 按钮 | `reader.js` 渲染 errorBox，不写正文区 |
| D3 | 会话过期 | 任意 `status===401`（代理已归一） | 静默登出 + 一次 toast | `TG.bus.emit('tg:session',{ok:false})`，去重 30s 防连弹 |
| D4 | 无网络 | `navigator.onLine===false` 或 `status===0` | 顶栏「离线模式」；写操作禁用 | 写操作前置检查 `TG.env.canWrite()` |
| D5 | 点赞失败 | 非 200 | 回滚 + toast 可重试 | 乐观值存于 DOM `data-optimistic`，回滚即恢复 |
| D6 | 评论无更多 | `payload.error` 或解析 0 条 | 「没有更多评论了」 | `hasMore=false` 后 `IntersectionObserver` 解绑 |
| D7 | 评论 403 | `status===401` | 登录面板 + 草稿保留 | 草稿双写：输入框 + `tg_draft_comment` |
| D8 | TTS 不可用 | `/api/tts/status` → 404 或 `ok:false` | 一次 toast「已切换系统语音（音质受限）」 | `TG.env.ttsCaps.engine=null` → `system` |
| D9 | 单段合成失败 | 同段连续 2 次 `onError`/非 200 | 面板主键变 `i-refresh`，点重试 | 失败计数存 `player._fail[key]`，成功即清零 |
| D10 | 签到失败 | 非 200 | 保留旧值 + `↻` 变 `--warn` + 「签到失败，请重试」 | `is-stale` 类，不写 `tg_mission` |
| D11 | 积分接口失败但有缓存 | `fetch` 抛错 + `store.get('mission')` | 数字保留 + 「离线数据 · 更新于 hh:mm」 | `missionVM.stale=true`；`known` 不降级 |
| D12 | 图片 404 | `img.onerror` | `replaceWith` 首字占位 | 统一 `TG.ui.cover()` 生成 `<span>`，CSS `--surface-3` |
| D13 | 封面缺失 | `!article.image` | 同上 | 同上，无渐变 |
| D14 | 评论数未知 | `comments===''`/非数字 | 不渲染该 meta 段 | `fmtMeta()` 拼接时跳过 null |
| D15 | 音频被系统中断 | `visibilitychange→hidden` / `audio.onpause` 非本端触发 | 转 `paused`，回前台不自动播 | 记录 `interrupted=true`，`play()` 需用户手势 |
| **D16** | Android 壳无 TTS | `/api/tts/status` HTTP 404 + `{ok:false}` | 同上 D8（无 toast 噪音，仅首次） | 壳 `Router.kt` 未知路由 JSON 404，**无需改壳** |
| **D17** | 评论片段解析失败 | DOMParser 结果 0 条且 `data.length>0` | 「评论加载异常，可在浏览器查看」+ `在浏览器打开` | 保留计数元信息，不显示空白列表 |
| **D18** | CacheStorage 不可用 | `typeof caches==='undefined'` 或 `open` 抛错 | 无感知 | 缓存降为内存层，全部 `try/catch` |
| **D19** | TTS 并发超限 | 503 `reason:'busy'` | 该段显示重试，其它段继续 | 前端退避 600ms 重试 1 次，之后降 `system` |
| **D20** | 白名单接口在壳内 401 | `status===401` 且 `endpoint` 属匿名白名单 | 静默：不显示「N 赞」/热评整块隐藏 | `TG.api` 标记 `reason:'auth'` + `anonWhitelist=true` → 视图不报错不弹登录 |

---

## 9. 待明确事项（每条含默认决策，不阻塞开发）

| # | 待明确 | **默认决策（按此实现）** |
|---|---|---|
| U1 | `getUserMission` 是否含「今日已签」字段（未确证） | `signed` 三态：有显式字段用字段；否则 `null`（按钮可点）；签到返回成功或文案含「已签/今日已签」→ 置 `true` 并记本地日期；跨日重置 `null`。**永不用 false 冒充未知** |
| U2 | `commentSubmit` 真实参数名（未确证） | 兼容链 A1→A2→`/api/wp`，判定表见 §4.6，胜出变体记忆到 `tg_comment_variant` |
| U3 | `postVote` 是否支持取消点赞 | **单向**：`isset_up=true` 后按钮保持激活并 `aria-disabled`，不发起第二次请求（与 PRD Q3 一致） |
| U4 | 榜单「热度」无公开接口 | `comments` 降序 → `date` 降序（确定性、本地可算），标题写「本周热议」，不写「周榜」 |
| U5 | Android WebView 是否内置中文 `SpeechSynthesis` 音色（未知） | 优先选 `lang^zh` 音色；无中文音色仍用默认音色并在**首次**播放时 toast「系统语音可能不支持中文发音」；不阻断播放、不隐藏高亮 |

---

## 附：给工程师的落地顺序建议（1 天内可交付的最小路径）

1. T01 完成后立刻用 `python server.py --port 8130` 出 375×812 空壳截图（4 Tab × 明暗 2 套 = 8 张），避免后期返工视觉。
2. T02 完成后先验「三密度首屏 + 100 篇分批」，这是 P0-3/P0-4 的硬验收。
3. T04 的 `server.py` 部分先于前端完工，用 `curl` 打通 `/api/tts/status` 与 `/api/tts` 后前端才有稳定联调对象。
4. T05 最后做，但**先改 `server.py` 的匿名白名单与 401 归一**——它是 T05 全部前端逻辑的前置。
