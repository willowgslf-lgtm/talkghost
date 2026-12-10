# TalkGhost v3.1.0 · 系统设计 + 任务分解

> 架构：高见远 · 目标版本 **v3.1.0**（一次交付，不拆包）· 基线线上 **3.0.17 / 30017**
> 需求真源：`docs/prd-v3.1.md` · 视觉规格：`design/preview/视觉基调-v4.md` · 布局真源：`design/preview/ui-v4.html`（已逐段提取，行号见正文）
> 本文只做设计与规划，不含代码改动。

**已实测提取的原型事实（不是规格文字推测）**

| 事实 | `ui-v4.html` 行号 |
| --- | --- |
| FB token 亮/暗两套值（`--fb-blue` … `--fb-bar`） | 315 / 316 |
| `.tabbar` 49px + `.icon` 26px + `.icon.solid{display:none!important}` + `.on` 不换填充 | 318–325 |
| `.fb-search` / `.fb-tabs` / `.fb-card` / `.fb-media` / `.fb-card-actions` / `.fb-end` | 334–360 |
| `.topbar .cp-publish` / `.cp-canvas` / `.cp-sheet` / `.cp-rule` / `.cp-body` / `.cp-chip` / `.cp-note` | 363–384 |
| sprite：`i-fb-home/search/feed/bm/user/compose` | 436–442 |
| `i-site-logo`（viewBox `0 0 132 141.73`，`fill="#E71F19"`，单条 path 内联） | 446 |
| `<nav class="tabbar">` 5 格 `data-tab=discover/library/circle/compose/profile` | 481–487 |
| `fbPool()` 用 `Set` 按 `img` URL 去重；无图仅在 foryou 段尾补位 | 902–911 |
| `fbCardHtml()` 单图 3:2 + `onerror` 回落 `.noimg` 首字 | 912–932 |
| `renderCompose()` / `publishPost()`（标题→正文→发丝线→工具行→chip） | 957–997 |
| 顶栏 brand：`svg.site-mark` + `<use href="#i-site-logo"/>` | 647 / 657 |

---

## 1. 实现方案

### 1.1 核心难点与取舍

| 难点 | 取舍 | 理由 |
| --- | --- | --- |
| 底栏 5 格改序、旧「收藏」格下线，但 `#screen-saved` 与 `mounted.saved` 必须存活 | **保留 `.tg-tabbar` / `.tg-tab` 类名与全部路由键**，只改视觉数值 + 增 `tabbar 别名` | 改类名会波及 `ui.tabbar()`、`views.activate()`、`app.js go()`、`styles.css` 十处；别名方案 3 行代码即可让「无收藏格但高亮不缺席」 |
| 灵异圈从三列 `tg-topic` 换 FB 单列卡 | **只重写渲染函数，不改数据层** | `loadFeed()` / `normalizeTopic()` / `applyDetail()` / `loadComments()` 是 3.0.18 四项修复的载体，动它们必回归；重写 `topicHTML→fbCardHtml`、`feedHTML`、`renderTopicLayer` 的 **HTML 部分** |
| 封面 URL 全局去重 vs 服务端分页 | `circle.js` 模块级 `coverSeen:Set` + `resetDedupe()`，`loadFeed(true)` 时清空 | 去重必须跨页生效，页面级 `Set` 才能保证「相邻卡必不同」；prototype 是全量内存池，App 是分页流，不能照抄 |
| 发帖「真实落库」但原型是演示态 | **写 `insertCircleTopic`（圈子动态），不写 `createPost`（WP 文章）** | 信息流读 `getTopicList`，`createPost` 写的是 WP posts，两者不同源；用 `createPost` 会出现「发布成功但信息流永远看不到」= 假成功。详见 §9 Q-A |
| 乐观反馈 ≤100ms 且失败回滚不串数 | 保留现有 `vote()` 的「先改对象 → `renderBody()` → 失败回滚」结构，只把 `renderBody()` 换成**局部 patch**（只改被点的那张卡的 action 行） | 整块 `innerHTML` 重建会让 60fps 帧差超 100ms，且滚动位可能跳动 |
| 转生码「站点即真源」 | 去掉 `Router.kt` 候选键猜测 + 30 分钟缓存冒充，改为「站点当次值 + `?force=1` 强制」；取不到显示「未获取」 | PRD 原则 A 明确禁止猜测与缓存充当当前值；`PREF_KEYS`（Router.kt:1573）与 `REBIRTH_PREFS`（Router.kt:1546）是主要违反点 |
| 徽章五处同色 | 新建 `js/badge.js` 单点解析 + 单点出 HTML，其余四处只调用 | 现缺陷是「只有我的页上色」（`profile.js` `badgesHTML()` 393–415 无颜色），五处各写一遍必然漂移 |
| 诊断日志上报通道 | 新增 `POST /api/diag`：落本地文件 + 返回回执；COS 为可选二次投递 | 不改站点服务端；无网必须可入队；回执 ID 必须真实可查（本地文件 hash） |

### 1.2 架构模式

沿用「**内嵌代理 + 单页 + 压栈覆盖层**」，不引入框架/构建工具：

```
WebView (http://127.0.0.1:18099/)         ← MainActivity.kt:122-124 注入 serverUrl
  ├─ index.html  屏幕容器 .tg-screen × 6 + 层 #layer-* × 8 + sprite
  ├─ styles.css  设计令牌 → 组件类（新增 FB/CP 两段，不改既有段）
  ├─ js/*.js     IIFE 模块，全部挂在 window.TG 命名空间
  └─ /api/*  ──→ Router.kt 路由 ──→ RemoteFetcher ──→ talkghost.com (b2/v1, wp-json)
                                  └→ 本地文件（diag / apk 缓存 / shared_prefs）
```

模块职责新增：`js/compose.js`（发帖页）、`js/badge.js`（徽章单点解析）、`js/diag.js`（诊断日志）。三者均为 IIFE + `window.TG` 导出，**脚本顺序**插在既有链路的固定位置（见 §2）。

### 1.3 UI 层落地细则

#### A. 底栏（`index.html:94-110` + `styles.css:17,1593-1628`）

1. `--tabbar-h`：`53px → 49px`（styles.css:17）。`--safe-bottom` 叠加逻辑不动（`.tg-tabbar{height:calc(var(--tabbar-h)+var(--safe-bottom))}`）。
2. `index.html` 5 个按钮改为：`discover / library / circle / compose / me`，图标换 `#i-fb-home / #i-fb-search / #i-fb-feed / #i-fb-compose / #i-fb-user`，第 4 格 `aria-label="发帖"`，删掉 `data-tab="saved"` 那格。`data-action="tab"` 委托不动。
3. `.tg-tab .icon`（**styles.css:1620**）22→26px、`fill:none;stroke-width:1.9`；`.tg-tab__label` 字号与字重、`.tg-tab.is-active .icon` 由 `fill:currentColor` 改为 `stroke:var(--accent)`（**1625**）。
   > ⚠ **实测陷阱（必读）**：`.tg-tab__label` 在 styles.css 里定义了**两次** —— 1621 是 `10px/600`，**2878 又覆盖成 `11px/400`**（后出现者胜）。也就是说当前线上标签实际是 **11px/400**，不是 1621 写的 10px/600。若只改 1621，视觉**零变化**（看起来「改了没生效」）。本轮要求标签 11px、选中 600：必须**两处同步改**（1621 与 2878 都写 `11px`，选中态 1624 与 2882 都写 `600`），否则两处打架。同理 `.tg-tab.is-active .tg-tab__label` 也在 1624 与 2882 各出现一次。
4. 路由别名：`app.js` 增 `const TABBAR_ALIAS = { saved: 'me' }`，`go()` 里 `TG.ui.tabbar(TABBAR_ALIAS[next] || next)`。收藏页被从「我的 → 站点收藏」推入时（`profile.js:672 site-saved` → `tg:tab saved`），底栏高亮停在「我的」，不会出现全灭。
5. 收藏页返回：`TOPBAR.saved` 加 `back:{ icon:'i-back', action:'tab-me', label:'返回我的' }`，`app.js` 增 `TG.ui.on('tab-me', () => go('me'))`（2 行）。
6. **不改名** `me` / `saved` / `circle`，只新增 `compose`。

#### B. 灵异圈（`js/circle.js`）

结构从「圈子横条 + 发动态大按钮 + 三列网格」改为原型顺序：

```
.fb-search (→ circle-search → openSearch)
.fb-tabs 3 段（为你推荐 / 灵异圈 / 热门，sticky 44px）
#circleBody
  .fb-feed  ← 卡片流（.fb-card × N）
  .fb-end   ← 「共 N 张不同封面 · 内容来自 talkghost.com」
  .tg-circle-more（分页保留）
```

- `mount()`（425–452）删掉 `tg-circle__bar` / `tg-circle__post` 两块 DOM；`renderBar()` 废除但 `circleBarHTML()` 的**圈子选择能力**移入 `.fb-tabs` 之外的「灵异圈」段内部（分段即分类切换，见下）。`loadCircles()` 保留（登录门槛与 toast 依赖它）。
- `topicHTML(t,index)` → `fbCardHtml(t,index)`：作者行（`.fb-ava` 首字 / `.fb-meta b`+`span`）、标题（`.fb-card-title`，`data-action="circle-open"`）、**单图**（`t.images[0]`，`.fb-card-img` 3:2）、互动三栏（赞 / 评论 / 收藏）。
  - 保留 `data-action="circle-open"` / `circle-vote` / `data-id` / `data-index`，**不采用**原型的 `[data-open]` / `[data-act]`（那是读内存 `A[]` 的 demo 接线，App 必须走真实 API 与 401 语义）。
  - 收藏动作：`circle-bookmark` 新 action → `TG.data.toggleSaved(topic_id)` + `TG.bus.emit('tg:bookmarks')`（复用既有收藏存储，不新增后端接口）。
- 三段（`SEGMENTS`）：`foryou` = `circle:0` 原序 DESC；`circle` = `topCats` 逐分类串行拉取后合并；`hot` = 按 `comment_count`（`cmNum` 语义）降序，在已加载页内排序，接口支持 `order_by` 时走服务端。三段**共用** `coverSeen`。
- `fbPool()` 的 App 版：`visibleFeed()` = `dedupe(feed.list)`，`dedupe` 内部 `coverSeen.has(url)` 跳过重复封面；无 `images[0]` 的条目：`foryou` 段追加到尾部（`.fb-media.noimg` 首字块），其余段丢弃。
- 端部：`feed.paged >= feed.pages` → `.fb-end`，文案含 `visibleFeed().length`。
- 登录门槛（`renderBodyLogin()`）、`update()`、`loadMore()` 逻辑不动。

#### C. 发帖页（新增 `js/compose.js` + `#screen-compose`）

- `index.html` 在 `#mainScroll` 内新增 `<section class="tg-screen" data-screen="compose" id="screen-compose">`（紧跟 `screen-circle`）；底部 `<script src="js/compose.js?v=<build>">` 插在 `js/circle.js` 之后、`js/splash.js` 之前（compose 依赖 circle 的 `prependTopic`，不依赖 splash）。
- `views.js`：`mounted` 增 `compose:false`（17 行）；`mount()` 增分支 `if (tab === 'compose' && TG.compose) { TG.compose.mount(root); mounted.compose = true; activate(tab); return; }`。`activate()` 已遍历 `Object.keys(mounted)`（488–498），**无需改动即自动覆盖新屏幕**——这是 v3.0.14「circle 拿不到 is-active」事故的根因，此处不可退回写死数组。
- 页面结构严格按 `ui-v4.html:960-976`：`.cp-canvas > .cp-sheet > (.cp-field 主题/.cp-input + .cp-rule + .cp-body + .cp-rule + .cp-tools) + .cp-cats/.cp-chips + .cp-note`。顶栏 `TOPBAR.compose = { mode:'title', title:'发布故事', actions:[{ icon:'i-check', action:'compose-publish' }] }` —— 但原型是蓝色文字按钮，故用 `ui.iconBtn` 的 `variant:'primary'` 扩展（新增 `ui.publishBtn()`，只产出 `.cp-publish`）。
- 提交链路：`TG.compose.submit()` → 校验（标题空 → 「请先填写主题」；正文空 → 「写点正文再发布吧」）→ 600ms 内 `TG.circle.prependTopic(optimistic)` 同步置顶 + `toast('已发布到灵异圈')` + `go('circle')` → 后台 `insertCircleTopic` 回包：成功则 `loadFeed(true)` 静默校正（新条目替换乐观项），失败则**移除乐观项 + 明示「未真正发布」**（禁止静默当成功，PRD Q1）。
- 工具图标（图片 / 话题）→ `toast('暂未开放')`；`.cp-note` 文案按「当前是否落库」动态（成功后「已发布到 talkghost.com」/ 失败后「仅本机，未发布」）。

#### D. 官网品牌标（`index.html` sprite + `js/ui.js:569-575`）

- sprite 内新增 `#i-site-logo`，**逐字复制** `ui-v4.html:446` 的 `viewBox="0 0 132 141.73"` 与单条 `d`（`fill="#E71F19"` 写在 path 上）。零外部引用，飞行模式完整。
- `ui.topbar()` brand 分支前置 `<svg class="site-mark" aria-label="中国灵异网" aria-hidden="true"><use href="#i-site-logo"/></svg>`；`styles.css` 增 `.tg-topbar__brand .site-mark{width:26px;height:26px;flex:0 0 auto;display:block}`。
- `app.js` `TOPBAR.circle` 改 `mode:'brand'` + `nameClass:'fb-title'`（20px/600），删 `i-send / circle-post` 动作；`ui.topbar` brand 分支支持 `c.nameClass`。
- **删掉** `TOPBAR` 里除 compose 外的全部 `POST_ACTION`（PRD 3.3#1「不再出现两个发帖按钮」）。`post.js` 的 `post-open` 委托**保留**（P2-2 不接 UI，能力不删）。

#### E. 主题与暗色

- `styles.css` 在 `:root` 令牌之后新增两段（**只加不改**）：
  - `.tg-app.light{ --fb-blue:#1877F2; … --fb-bar:#FFFFFF }`（值取自 ui-v4.html:315）
  - `.tg-app.dark{ … }`（316）
- 新类全部只引用 `--fb-*`，不引用旧 `--surface/--line`，保证暗色一次生效（`.app.dark` 已是 `#app` 的现有类，切换路径不变）。
- 蓝的允许清单：底栏选中、分段选中、赞/收藏激活、发布按钮、chip 选中。其余处零蓝。
- 圆角：卡 8px / 图 4px / chip 与搜索药丸 9999px / **零 box-shadow**（`.fb-card` 不给 `box-shadow`）。

---

## 2. 文件清单

> 约定：**新增** = 新文件；**改** = 改逻辑；**仅同步** = 只随 `npm run sync:web` 进 `web/`，源文件不动。

### 2.1 Web 层

| 文件 | 类型 | 关键改动点（函数 / 行号） |
| --- | --- | --- |
| `index.html` | 改 | · `9-12` meta：`tg-app-version=3.1.0`、`tg-app-version-code=30100`、`tg-asset-build=30100`· `22` 可见构建标记 `30100`· `24-59` sprite：新增 **8 个** symbol —— `#i-fb-home #i-fb-search #i-fb-feed #i-fb-compose #i-fb-user`（取自 ui-v4.html:436-442）、`#i-site-logo`（446）、`#i-cp-image`（443）、`#i-cp-hash`（444）· `86-88` 之后新增 `#screen-compose`· `94-110` tabbar 改 5 格（删 saved、增 compose、改序、换图标）· `136-152` 脚本链：插 `js/badge.js`（`core.js` 后）、`js/compose.js`（`circle.js` 后）、`js/diag.js`（`update.js` 后）；所有 `?v=` 统一 `30100` |
| `styles.css` | 改 | · `17` `--tabbar-h:49px`· **底栏四处**：`1620` `.tg-tab .icon` 26px+`fill:none`+`stroke-width:1.9`、`1621` **与** `2878` `.tg-tab__label` 两处同步为 `11px`（后者是生效值，见 §1.3 陷阱）、`1624` **与** `2882` 选中字重 `700→600`、`1625` `.tg-tab.is-active .icon` 改 `stroke:var(--accent)`· 尾部**新增区段**：`--fb-*` 亮暗两套、`.site-mark`、`.tg-topbar__name--fb`、`.fb-search/.fb-tabs/.fb-feed/.fb-card*/.fb-media*/.fb-end`、`.cp-*`、`.diag-*`（诊断页）· **不动** `.tg-topic*`（阅读页/作者页相关故事仍用）、`2463-2537`、`2860-2895` 里除上述四处之外的主题覆盖段 |
| `js/ui.js` | 改 | · `569-575` `topbar()` brand 分支：前置 `site-mark`、支持 `c.nameClass`· `580-589` `tabbar()` 不变（由 `app.js` 传别名）· 新增 `publishBtn(b)`（只产出 `.cp-publish`，供 compose 顶栏）· `400` `LAYER_NAMES` **不改**（compose 是屏幕不是层；若误加成层会导致 `layer-compose` 取不到元素） |
| `js/views.js` | 改 | · `17` `mounted` 增 `compose:false`· `507-528` `mount()` 增 compose 分支· `531-544` `update()` 无需改· `488-498` `activate()` **保持遍历 `Object.keys(mounted)`** |
| `app.js` | 改 | · `14` `TABS` → `['discover','library','saved','me','circle','compose']`（`saved` 必须留，否则 `go('saved')` 被兜成 discover，收藏页断链）· `23-30` 删 `POST_ACTION` 注入、加 `TOPBAR.compose`、`TOPBAR.circle` 改 brand· `59-67` `go()` 增 `TABBAR_ALIAS`· `81-96` `bind()` 增 `ui.on('tab-me')`、`ui.on('compose-publish')` |
| `js/circle.js` | 改 | · `361-395` `topicHTML` → `fbCardHtml`（保留 `data-action` 全量）· `398-418` `feedHTML` 改 `.fb-feed` + `.fb-end`· `425-452` `mount()` 改三段 + 搜药丸 DOM· `471-474` `renderBody()` 走 `visibleFeed()`· `504-507` `loadMore()` 增去重· 新增 `coverSeen` / `resetDedupe()` / `visibleFeed()` / `loadSegment()` / `switchSegment()` / `prependTopic()` / `patchVoteCard()`· `696-752` `renderTopicLayer()` **只改作者区与互动区 HTML**（保留正文三态与评论容器 `#cComments`）· `996-1018` `commentHTML` 作者名后插 `TG.badge.html()` 挂点· `1204-1244` `bind()` 增 `circle-bookmark` / `circle-seg`· **禁止改动**：`856-918 loadComments`、`947-965 normalizeComment`、`640-665 applyDetail`、`675-693 loadTopicDetail`、`759-762 safeOrderBy`、`926-935 handleCommentsFailure`、`1055-1096 submitReply`、`1099-1123 voteDetail` 的**数据语义** |
| `js/profile.js` | 改 | · `393-415` `badgesHTML()` 改为委托 `TG.badge.html(p,{site:'me'})`（签名不变）· `370-386` `verifyText()` 保留（badge 内部复用）· `501-530` `fetchRebirthCode()`：手动点击必带 `force=true`，取不到写「未获取」不写 `—`· `672` `site-saved` 入口不动（`tg:tab saved`） |
| `js/overlays.js` | 改 | · `119-168` `openAuthor(key)` 增第二形态 `openAuthorById(userId, payload)`；同一 `#layer-author`，按 `mode:'local'|'user'` 分支· 容器行为（右侧压栈、关闭留在原滚动位）复用现有 `ui.stack` |
| `js/post.js` | 仅同步 | 不改逻辑；`post-open` 入口从顶栏移除后编辑器仍可被 `TG.post.open()` 调起（P2-2 不接 UI） |
| `js/api.js` | 改 | · `24-34` `READ_ONLY_ENDPOINTS` **不动**（401 语义修复载体）· `350-368` `rebirthCode(force)` 不动· 新增 `diagReport(payload)`（`POST /api/diag`，`timeout:20000`）· 新增 `userPublic(id)`（他人资料补齐，失败**不**触发 `noteAuthLost`） |
| `js/badge.js` | **新增** | `TG.badge = { resolve(fields), html(fields, opts), COLORS }`。单点解析 `verify / verify_icon / user_title / lv / ip_area / desc / b2zy_badges`，五处共用。≈180 行 |
| `js/compose.js` | **新增** | `TG.compose = { mount(root), update(), submit(), reset(), isDirty() }`。≈260 行 |
| `js/diag.js` | **新增** | `TG.diag = { init(), traceId, log(event), ring(), report(), preview(), clear(), crashGuard() }`。≈420 行 |
| `sw.js` | 仅同步 | 资源清单若含 `js/circle.js` 需同步新增三个 js；`?v=30100` 已可破缓存 |

> 注：`#i-cp-image`（ui-v4.html:443）与 `#i-cp-hash`（444）在原型 sprite 里**有定义**，形状与 App 现有 `#i-image`（index.html:45）/ `#i-text`（34）不同（前者是带圆点的相框，后者是 `#`）。按「类名与 token 一律以 ui-v4 为准」逐字复制，**不要**用现有图标替代，否则发帖页工具行视觉与原型不一致。
> 注：`--fb-*` 令牌挂在 `.tg-app.light` / `.tg-app.dark` 上，与既有 `prefs.apply()` 的 `app.classList.toggle('light'|'dark')`（`js/core.js:717-718`）天然对齐，无需新增切换逻辑。

### 2.2 原生层

| 文件 | 类型 | 关键改动点 |
| --- | --- | --- |
| `android/.../proxy/Router.kt` | 改 | · `168-198` `route()` POST 分支增 `"/api/diag" -> handleDiag(req)`· 新增 `handleDiag()`（≈90 行：解析 → 脱敏 → 落盘 → 回执）· `289-513` `handleRebirthCode()`：删 `PREF_KEYS` 候选键猜测（1573）与 30 分钟缓存优先（1546 `REBIRTH_PREFS` 仅保留「UI 展示的 last-known」用途，不再作为返回值来源）· `551-628` `handleAuthor()` 增「数字 id 入参」分支（复用既有 `/users/<slug>` 推导，见 §9 Q-C） |
| `android/.../proxy/DiagStore.kt` | **新增** | `DiagStore(ctx)`：`write(snapshot): Receipt`（`filesDir/diag/<traceId>.json` + `index.ndjson` 追加）、`list()`、`read(traceId)`、`prune(7 天 / 1MB)`、`sanitize(JSONObject)`。≈160 行 |
| `android/.../proxy/DiagUploader.kt` | **新增**（P1） | `upload(file, presignedUrl): Result`，`HttpURLConnection` PUT；失败入 `queue/`。≈80 行 |
| `android/app/build.gradle` | 改 | `17-18` `versionCode 30100` / `versionName "3.1.0"`（CI 会 sed 覆盖，但本地构建必须自洽） |
| `update/version.json` | 改 | `version 3.1.0` / `versionCode 30100` / `size`（出包后回填）/ `changelog` 首条为 3.1.0 说明 |
| `android/.../proxy/ProxyServer.kt` | 仅审 | `47 FIXED_PORT=18099`、`111-125` 占用则回退随机端口 —— **不改**，但列为发布风险（§6 R7） |
| `android/.../MainActivity.kt` | 仅审 | `122-124` `setServerUrl("http://127.0.0.1:$port/")` —— **不改** |
| `scripts/sync-web.mjs` | 仅同步 | `FILES`/`DIRS` 无需改（`js/` 整目录拷贝，新 js 自动进 `web/`） |

### 2.3 测试与文档

| 文件 | 类型 | 说明 |
| --- | --- | --- |
| `tests/v310_feed_dedupe_check.js` | **新增** | `visibleFeed()` 封面 URL 无重复、相邻不同、无图只在 foryou 尾部 |
| `tests/v310_tabbar_check.js` | **新增** | 5 格键序、无 saved、`i-fb-*` 存在、`--tabbar-h=49`、`mounted.compose` 存在 |
| `tests/v310_compose_check.js` | **新增** | 标题/正文空提示、乐观置顶、失败移除且提示未发布 |
| `tests/v310_diag_check.js` | **新增** | traceId 格式、环形缓冲上限、脱敏断言（无 `token`/`password`/`cookie` 明文字段） |
| `tests/v310_badge_parity_check.js` | **新增** | 五处 `TG.badge.html()` 输出文本与色值一致 |
| `docs/arch-v3.1.md` | **新增** | 本文 |
| `docs/sequence-diagram.mermaid` / `docs/class-diagram.mermaid` | **新增** | 见 §3 / §4 |

---

## 3. 数据结构与接口

### 3.1 类图（完整版见 `docs/class-diagram.mermaid`）

```mermaid
classDiagram
    class DiagSnapshot {
        +int schema
        +string traceId
        +string parentTraceId
        +Build build
        +Device device
        +Runtime runtime
        +Auth auth
        +Route route
        +DiagError[] errors
        +HttpRecord[] http
        +Action[] actions
        +Meta meta
    }
    class Build {
        +string appVersion
        +int versionCode
        +string assetBuild
        +string proxyVersion
    }
    class Device {
        +string model
        +string osVersion
        +string webviewVersion
        +string screen
        +string lang
    }
    class Runtime {
        +string platform
        +string theme
        +bool online
        +bool proxyOk
        +string apiBase
    }
    class Auth {
        +bool loggedIn
        +int userId
        +bool tokenPresent
        +int tokenLen
    }
    class Route {
        +string tab
        +string layer
        +string readerTopicId
        +string articleId
    }
    class DiagError {
        +string fingerprint
        +string name
        +string message
        +string stack
        +string source
        +int repeatCount
        +long ts
    }
    class HttpRecord {
        +string endpoint
        +string method
        +int status
        +int ms
        +bool ok
        +int retry
        +string errorReason
        +string traceId
    }
    class Action {
        +long ts
        +string action
        +string targetId
    }
    class Meta {
        +bool diagEnabled
        +int cacheSize
        +float fontScale
        +bool crashGuardFired
    }
    class DiagReceipt {
        +bool ok
        +string receiptId
        +string path
        +int bytes
        +string sha256
        +string remoteUrl
    }
    class DiagStore {
        +write(DiagSnapshot) DiagReceipt
        +list() string[]
        +read(string) DiagSnapshot
        +prune() void
        +sanitize(JSONObject) JSONObject
    }
    class BadgeModel {
        +int lv
        +string verifyText
        +string verifyIconClass
        +string verifyColor
        +string titleText
        +string titleBg
        +string titleFg
        +string ipArea
        +string desc
        +string[] b2zy
    }
    class BadgeColors {
        +map verifyClass2Color
        +map titleClass2Color
        +string[] lv10
        +fallback()
    }
    class ComposeModel {
        +string title
        +string body
        +string cat
        +bool submitting
        +string mode
    }
    class TopicCard {
        +string topic_id
        +string title
        +string content
        +string[] images
        +Author author
        +int vote
        +bool vote_set
        +int comment_count
        +long time
    }
    class AuthorPublic {
        +int id
        +string name
        +string avatar
        +BadgeModel badge
        +string ipArea
        +string desc
        +bool loaded
        +string error
    }

    DiagSnapshot *-- Build
    DiagSnapshot *-- Device
    DiagSnapshot *-- Runtime
    DiagSnapshot *-- Auth
    DiagSnapshot *-- Route
    DiagSnapshot *-- Meta
    DiagSnapshot *-- "0..200" DiagError
    DiagSnapshot *-- "0..100" HttpRecord
    DiagSnapshot *-- "0..20" Action
    DiagStore ..> DiagSnapshot : 落盘 / 脱敏
    DiagStore ..> DiagReceipt : 回执
    BadgeModel ..> BadgeColors : 取色
    AuthorPublic *-- BadgeModel
    TopicCard *-- Author
```

### 3.2 `POST /api/diag` 契约

**请求**

```json
{
  "schema": 1,
  "traceId": "tg31-20260107143012-30100-9f3c",
  "parentTraceId": "tg31-20260105102033-30017-1a2b",
  "build":  { "appVersion": "3.1.0", "versionCode": 30100, "assetBuild": "30100", "proxyVersion": "3.1.0" },
  "device": { "model": "Pixel 7", "osVersion": "14", "webviewVersion": "126.0", "screen": "412x915@2.625", "lang": "zh-CN" },
  "runtime":{ "platform": "android", "theme": "dark", "online": true, "proxyOk": true, "apiBase": "127.0.0.1:18099" },
  "auth":   { "loggedIn": true, "userId": 1774, "tokenPresent": true, "tokenLen": 412 },
  "route":  { "tab": "circle", "layer": "circle", "readerTopicId": "131334", "articleId": "" },
  "errors": [ { "fingerprint": "a3f1", "name": "TypeError", "message": "x is not a function",
                "stack": "...", "source": "api", "repeatCount": 3, "ts": 1767220203000 } ],
  "http":   [ { "endpoint": "getTopicCommentList", "method": "POST", "status": 403,
                "ms": 812, "ok": false, "retry": 1, "errorReason": "circle_error:参数错误",
                "traceId": "tg31-20260107143012-30100-9f3c" } ],
  "actions":[ { "ts": 1767220199000, "action": "tab", "targetId": "circle" },
              { "ts": 1767220201000, "action": "circle-open", "targetId": "131334" } ],
  "meta":   { "diagEnabled": true, "cacheSize": 148736, "fontScale": 1.0, "crashGuardFired": false }
}
```

**响应（成功）**

```json
{ "code": 0, "message": "ok",
  "data": { "receiptId": "dg-30100-9f3c-20260107143012",
            "path": "/data/data/com.talkghost.reader/files/diag/tg31-20260107143012-30100-9f3c.json",
            "bytes": 18432, "sha256": "e3b0c442…", "remoteUrl": "" } }
```

**响应（失败）** — 沿用既有 `Response.errorJson`：`{ "code": <非0>, "message": "<中文可读>", "data": null }`

| 场景 | HTTP | message | 前端表现 |
| --- | --- | --- | --- |
| 请求体非 JSON | 400 | 日志格式不合法 | 「上报失败：日志格式不合法」，入待发队列 |
| 脱敏后 > 512KB | 413 | 日志过大，已截断后保存 | 原生先按 FIFO 截断再落盘，仍返回成功（不阻断用户） |
| 落盘 IO 失败 | 500 | 日志写入失败，请重试 | 「已存本地待重试」+ 入队 |
| 未登录 | — | — | **不鉴权**：诊断上报必须允许未登录（故障者可能登不进） |

**存储与回执**

- 原始文件：`filesDir/diag/<traceId>.json`（`MODE_PRIVATE`，原子写：`.tmp` → `rename`）
- 索引：`filesDir/diag/index.ndjson`（每行 `{traceId, bytes, sha256, at, versionCode}`，供「最近 N 份」列表）
- 保留：7 天 / 1MB FIFO（`prune()` 在 `write()` 后执行）
- `receiptId = "dg-" + versionCode + "-" + traceIdSuffix + "-" + yyyymmddHHmmss` —— **可从本地文件反查，不是随机装饰串**

**COS 私有目录（P1，可后置到 3.1.1 而不阻断 3.1.0）**

| 项 | 规格 |
| --- | --- |
| 开关 | `assets/public/update/diag.json`：`{"enabled":true,"bucket":"willow-…","region":"ap-nanjing","prefix":"talkghost/diag/","presignUrl":"https://…/diag-presign"}`。缺失即视为关闭 |
| 路径 | `talkghost/diag/<versionCode>/<yyyymmdd>/<traceId>.json`（**私有读**，ACL=private，不开公共读） |
| 上传 | 原生 `DiagUploader` 用 `presignUrl` 换一次性 PUT URL（或直读配置里的静态 pre-signed 模板），`Content-Type: application/json`，5s 超时，失败入 `queue/` |
| 回执扩展 | 成功上传回执 `remoteUrl` 填 `cos://<bucket>/<path>`；仅本地成功则 `remoteUrl:""`，UI 文案区分「已上报（云端）」/「已存本地（待上传）」 |
| 二次投递 | 只在用户**再次点一键上报**时重试队列，不后台静默上传（PRD 5.2） |

### 3.3 徽章颜色映射表

```js
// js/badge.js
TG.badge.COLORS = {
  // ① 站点 verify_icon.classList 里的语义 class → 色对
  verify: {
    'verify-icon-gold':   { bg: '#FBF0D0', fg: '#7A5A11', border: '#E6C766' },
    'verify-icon-blue':   { bg: '#E7F3FF', fg: '#0A5FC8', border: '#B3D4F5' },
    'verify-icon-red':    { bg: '#FDECEC', fg: '#B42318', border: '#F3B4B0' },
    'verify-icon-silver': { bg: '#F1F3F5', fg: '#4A4F55', border: '#D5D9DE' }
  },
  // ② 站点 user_title 的 class 或 style 解析出的底色 → 文字色（对比度已校验 ≥4.5:1）
  title: {
    'user-title--default': { bg: 'transparent', fg: 'var(--text)', border: 'var(--line-strong)' }
  },
  // ③ 站点 lv0..lv9 十级色（与站点一致的顺序，不得重排）
  lv: ['#8A8F98','#8A8F98','#5B8C5A','#5B8C5A','#3E7BB6','#3E7BB6','#8A5BB6','#B65B8A','#B6895B','#B64B4B'],
  fallback: {
    verify: { bg: 'transparent', fg: 'var(--jade)', border: 'var(--jade)' },
    title:  { bg: 'transparent', fg: 'var(--text)', border: 'var(--line-strong)' },
    lv:     { bg: 'var(--accent)', fg: 'var(--accent-ink)', border: 'transparent' }
  }
};
```

**取值优先级（对齐 PRD §6.1 + Q3 默认决策）**

1. 站点返回**内联 style 的颜色值**（`style="background:#xxx;color:#yyy"`）→ 直接采用，`title`/`verify` 都适用。
2. `verify_icon` / `user_title` 的 **class 名** → `COLORS.verify[cls]` / `COLORS.title[cls]` 同名映射。
3. 都取不到 → `fallback`（`--jade` 描边 / `--line-strong` 描边），并在 P0-9 验收中标为「未闭环项」。
4. **禁止**：App 自造文案（「未认证」）、自造图标、`0`/`—`/空串冒充。

`TG.badge.html(fields, opts)` 统一输出：

```html
<span class="tg-badge tg-badge--verify" style="--badge-bg:#FBF0D0;--badge-fg:#7A5A11;--badge-bd:#E6C766">
  <svg class="tg-badge__icon"><use href="#i-verify"/></svg>南天门马马小队下等兵甘
</span>
```

五处调用点（同值同色由同一函数保证）：

| # | 展示位 | 文件 / 函数 |
| --- | --- | --- |
| 1 | 信息流作者行 | `circle.js` `fbCardHtml()` `.fb-meta` 后 |
| 2 | 帖子详情作者区 | `circle.js` `renderTopicLayer()` `.tg-ctopic__meta` 后 |
| 3 | 评论行 | `circle.js` `commentHTML()` 作者名后 |
| 4 | 作者层徽章行 | `overlays.js` `openAuthorById()` |
| 5 | 我的页徽章行 | `profile.js` `badgesHTML()`（委托） |

### 3.4 他人公开资料层数据结构

```js
// overlays.openAuthorById(userId, seed)  —— seed 来自列表/评论 payload，可缺字段
const AuthorPublic = {
  id: 1774,
  name: '止卿尘',                    // payload 必有
  avatar: 'https://cdn…/xxx.webp',  // payload 常有
  badge: BadgeModel,                // 见 3.3；缺失字段一律 null，不造值
  ipArea: '新加坡' | null,          // 站点没公开 → null → 整行不渲染
  desc: '…' | null,                 // 站点没公开 → null → 整块不渲染
  loaded: false,                    // 补齐是否完成
  error: '' | 'forbidden' | 'network'
};
```

**边界（原则 A / P1-3）**

| 情形 | 表现 |
| --- | --- |
| payload 已含全部展示字段 | **零请求**，直接渲染（满足 P1-4） |
| payload 缺徽章颜色 | 走一次 `api.userPublic(id)`，同作者 10 分钟内不重复请求（`Map<id,{at,promise}>`） |
| 401 / 403 | `error='forbidden'` → 显示「资料仅本人可见」，**不阻断返回**，不触发 `noteAuthLost` |
| 网络失败 | 昵称+头像保留 + 「加载失败，重试」；**绝不显示猜测值** |
| 他人转生码 | **永不请求、永不展示** |
| 跨账号串值 | 层内 `currentUserId` 与响应 `id` 不等即整包丢弃（同 `isCurrentTopic()` 语义） |

---

## 4. 调用流程（完整版见 `docs/sequence-diagram.mermaid`）

### 4.1 点赞：乐观更新 + 局部重绘 + 失败回滚

```mermaid
sequenceDiagram
    autonumber
    actor U as 用户
    participant FE as circle.js
    participant UI as ui.js / DOM
    participant API as api.js
    participant R as Router.kt
    participant S as talkghost.com

    U->>FE: tap .fb-card-actions [data-action=circle-vote]
    FE->>FE: t = feed.list[index]（topicKey 校验，不盲信下标）
    FE->>FE: 记录 wasOn / wasVote（回滚基线）
    FE->>FE: t.vote_set = !wasOn; t.vote = max(0, vote + (wasOn ? -1 : +1))
    FE->>UI: patchVoteCard(index)  ← 只改这一张卡的图标+计数（≤16ms）
    UI-->>U: 图标变蓝 + 计数 +1（帧差 ≤100ms，不等网络）
    FE->>API: call('topicVote', {topic_id, index})
    API->>R: POST /api/call
    R->>S: POST b2/v1/topicVote (Bearer)
    alt 成功
        S-->>R: 200 {...}
        R-->>API: {code:0, ok:true}
        API-->>FE: ok
        FE->>FE: 标记 pending=false（无需再重绘）
    else 业务失败 / 网络失败
        API-->>FE: ok:false / reject
        FE->>FE: t.vote_set = wasOn; t.vote = wasVote（精确还原，不做二次 ±1 运算）
        FE->>UI: patchVoteCard(index)
        UI-->>U: 图标复原 + toast('点赞失败，请重试')（≤1 次）
    end
    Note over FE: 原实现回滚用「再算一次 ±1」，<br/>连点时会被两次点击的中间态污染 → 改为<br/>快照还原（wasVote 而非增量）
```

### 4.2 进详情：先渲染已知 → 预取评论 → 补详情 → 收敛

```mermaid
sequenceDiagram
    autonumber
    actor U as 用户
    participant FE as circle.js
    participant API as api.js
    participant R as Router.kt
    participant L as #layer-circle

    U->>FE: tap .fb-card-title / .fb-media（data-id + data-index）
    FE->>FE: id=normalizeTopicId(); key=topicKey(id); key 空/0 → toast 并 return
    FE->>FE: card=feed.list[idx]；仅当 topicKey(card.topic_id)===key 才采用（防串帖）
    FE->>FE: openTopic = same ? topicFromCard(card,id) : createOpenTopic(id)（全字段有默认值）
    FE->>FE: comments.list=[]; comments.seq+=1（废弃上一条在途）; locked=false
    FE->>L: renderTopicLayer()（作者名/标题即刻可见，正文「正在加载动态正文…」）
    FE->>L: ui.stack.push('circle')
    U-->>L: ≤200ms 已可读（有列表缓存时）
    par 详情
        FE->>API: call('getDataByTopicId', {topic_id: id})
        API->>R: POST /api/call
        R-->>API: 原始动态对象
        API-->>FE: pickDetail(res) → applyDetail(raw)（只覆盖有值字段）
        FE->>L: renderTopicLayer()（保留已加载评论，不清空）
    and 评论
        FE->>API: call('getTopicCommentList', {topicId: id, paged:1, orderBy:'DESC'})
        Note right of FE: orderBy 白名单 ASC|DESC（safeOrderBy）<br/>topicId 原样透传（非数字 ID 不得 num() 成 0）
        API-->>FE: {list, pages}
        FE->>FE: seq 比对 + isCurrentTopic(key) 双校验 → 过期整包丢弃
        FE->>L: renderComments()（含二级回复一层；pages=0 不显示「加载更多」）
    end
    Note over FE,L: 任一分支失败必须收敛成可见错误态<br/>handleCommentsFailure → renderCommentsError（禁止静默 return 留骨架屏）
```

### 4.3 一键上报日志

```mermaid
sequenceDiagram
    autonumber
    actor U as 用户
    participant P as profile/设置
    participant D as diag.js
    participant API as api.js
    participant R as Router.kt
    participant ST as DiagStore

    U->>P: 我的 → 设置 → 诊断日志
    P->>D: diag.openPanel()
    D->>D: 展示 traceId（可复制）/ 最近错误条数 / 构建标记 / [查看内容]
    U->>P: tap「一键上报」
    D->>D: newTraceId()；parentTraceId=当前会话 id
    D->>D: 组装 DiagSnapshot（errors≤200 + http≤100 + actions≤20）
    D->>D: sanitize：删 token/password/cookie/authorization/code 字段，正文只留 id
    D->>API: diagReport(snapshot)
    alt 代理可用
        API->>R: POST /api/diag
        R->>ST: write(snapshot)
        ST->>ST: 原子写 .tmp→rename + index.ndjson 追加 + prune(7d/1MB)
        ST-->>R: Receipt
        R-->>API: {code:0,data:{receiptId,path,bytes,sha256}}
        API-->>D: ok
        D->>P: toast('已上报 · 回执 '+receiptId)；回执可复制
        opt COS 已配置（P1）
            R->>R: DiagUploader.upload（失败入 queue/，回执 remoteUrl 留空）
        end
    else 代理不可用 / 离线
        API-->>D: reject
        D->>D: 入待发队列（≤5 份）+ 本地留存
        D->>P: 「已存本地待重试（N 条待上报）」
    end
    U->>P: 关闭「自动留存」
    D->>D: diagEnabled=false → 只停自动记录，手动上报仍可用
```

### 4.4 发帖：乐观置顶 + 真实提交 + 失败可视

```mermaid
sequenceDiagram
    autonumber
    actor U as 用户
    participant C as compose.js
    participant CI as circle.js
    participant API as api.js
    participant R as Router.kt

    U->>C: 底栏第 4 格 → go('compose')
    C->>C: mount()：主题/正文/chip/工具行（chip 单选，命中区 44px）
    U->>C: 输入标题+正文，选分类，点顶栏「发布故事」
    C->>C: title 空 → toast('请先填写主题') + focus；body 空 → toast('写点正文再发布吧')
    C->>C: optimistic = {id:'local-'+ts, title, content, author:{name:'我'}, time:now, cat, images:[]}
    C->>CI: prependTopic(optimistic)  ← 同步 unshift 进 feed.list 顶部
    CI-->>U: 300ms 内信息流已见新卡（作者「我」/时间「刚刚」/首字占位/摘要 80 字）
    C->>C: toast('已发布') + go('circle')
    C->>API: call('insertCircleTopic', {type:'say', circle, title, content})
    API->>R: POST /api/call
    alt 成功
        R-->>API: {code:0,data:{topic_id}}
        API-->>C: ok
        C->>CI: replaceLocal(localId, realTopic)，再 loadFeed(true) 静默校正
    else 失败（含未登录 / 站点拒收）
        API-->>C: ok:false / reject
        C->>CI: removeTopic(localId)（撤掉乐观项）
        C->>C: toast('发布失败：<原因>，本次内容未真正发布', 'warn')
        Note over C: 禁止静默当成功（PRD Q1）<br/>保留草稿在本地（内存），不跳回信息流
    end
```

---

## 5. 任务列表（5 批 · 按依赖顺序）

> 硬约束：**同一文件绝不并行改**。`js/circle.js` 只在 **T02** 与 **T03** 出现，且 T03 严格在 T02 之后；T04 / T05 与 T02/T03 并行时**不触碰** `circle.js`（靠 §5.1 的契约先行）。

| Task ID | 任务名 | 涉及文件 | 依赖 | 优先级 |
| --- | --- | --- | --- | --- |
| **T01** | 底座：底栏 5 格 + 品牌标 + FB/CP 令牌 + compose 屏幕骨架 | `index.html`、`styles.css`、`js/ui.js`、`app.js`、`js/views.js` | — | P0 |
| **T02** | 灵异圈 FB 信息流：单列卡 + 三段 + 封面全局去重 + 局部重绘 | `js/circle.js`、`styles.css`（新增段）、`tests/v310_feed_dedupe_check.js`、`tests/v310_tabbar_check.js` | T01 | P0 |
| **T03** | 发帖整页：`js/compose.js` + 真实落库 + 乐观置顶/失败撤回 | `js/compose.js`（新增）、`js/circle.js`（仅 `prependTopic`/`replaceLocal`/`removeTopic`）、`index.html`（script 标签）、`tests/v310_compose_check.js` | T01, T02 | P0 |
| **T04** | 资料一致性：`js/badge.js` 单点解析 + 作者层他人公开资料 + 转生码去猜测 | `js/badge.js`（新增）、`js/profile.js`、`js/overlays.js`、`js/api.js`、`android/.../Router.kt`、`tests/v310_badge_parity_check.js` | T01（+ T02 的挂点契约） | P0 |
| **T05** | 诊断日志 + 发布前验证闭环 | `js/diag.js`（新增）、`android/.../DiagStore.kt`（新增）、`android/.../DiagUploader.kt`（新增 P1）、`android/.../Router.kt`（`/api/diag`）、`index.html`、`js/api.js`、`android/app/build.gradle`、`update/version.json`、`tests/v310_diag_check.js` | T01 | P0 |

### 5.1 契约先行（让 T04/T05 能与 T02/T03 并行）

在 T01 收尾时**先落地空实现桩**（各 10 行，保证任何调用不炸）：

```js
// js/badge.js（T01 落地桩，T04 填实现）
TG.badge = { resolve: () => null, html: () => '', COLORS: {} };

// js/diag.js（T01 落地桩，T05 填实现）
TG.diag = { init(){}, log(){}, traceId: '', report: () => Promise.resolve({ok:false}) };

// js/circle.js（T02 落地，T03 使用）
TG.circle.prependTopic(optimistic)   // → 插入 feed.list 顶部 + renderBody + scrollTop=0
TG.circle.replaceLocal(localId, real) // → 替换乐观项
TG.circle.removeTopic(id)             // → 删除并重绘
```

### 5.2 每批的可交付与可验证

| 批次 | 交付物（可演示） | 结束点可跑的测试 / 观察 |
| --- | --- | --- |
| **T01** | 底栏变 5 格 FB 样式（49px/26px/11px/`#1877F2`）、第 4 格「发帖」能切到一个空的 `#screen-compose`（页面可进可出，不白屏）、发现页与灵异圈顶栏出现红色图形标（飞行模式仍在）、暗色切换无白块 | · `node tests/circle_tab_visibility_check.js`（5 Tab 都能 `is-active`）· `node tests/v310_tabbar_check.js`· 量取 375×812 截图：栏高/图标/标签三项· `?tab=compose` 深链直达不报错 |
| **T02** | 灵异圈：药丸搜索 + 三段蓝下划线 + 单列 8px 圆角白卡 + 3:2 单图 + 三栏互动 + `共 N 张不同封面`；封面 URL 无重复 | · `node tests/v310_feed_dedupe_check.js`（去重断言）· `node tests/circle_feed_parse_check.js`· `node tests/circle_detail_load_check.js`（详情不被破坏）· `node tests/circle_comments_check.js` + `circle_comment_check.js`（401/字段/二级回复三项不回归）· 网络面板：同详情 5s 内重复进入请求数 = 0 |
| **T03** | 发帖页五态截图（空/有内容/分类选中/两条空提示/发布成功）；发布后 300ms 内信息流置顶；断网发布 → 撤卡 + 明示未发布 | · `node tests/v310_compose_check.js`· `node tests/bugfix_3018_check.js`（乐观/回滚相关断言）· 录屏帧差 ≤300ms· 断网场景截图 |
| **T04** | 五处徽章同值同色（双端截图比对）；作者层从右侧压栈、关闭留原滚动位、缺字段显示降级态；转生码点刷新 = 站点当次值 | · `node tests/v310_badge_parity_check.js`· `node tests/bugfix_3018_check.js`（G 转生码 force 断言）· `cd android && gradlew :app:testDebugUnitTest`（Router 转生码改动）· 站点 `circle-people?id=<自己>` 与 App 双端截图 |
| **T05** | 诊断日志页（traceId 可复制 / 错误条数 / 构建标记 / 查看内容）+ 一键上报回执；断网入队提示；本地 `diag/` 文件可 `adb pull` | · `node tests/v310_diag_check.js`（格式 + 上限 + 脱敏）· `adb shell run-as com.talkghost.reader ls files/diag`· 人工抽检一屏无明文 token/密码 · **§7 全部条目** |

### 5.3 依赖图

```mermaid
graph LR
    T01["T01 底座<br/>tabbar/品牌标/令牌/compose 骨架"]
    T02["T02 灵异圈<br/>FB 信息流+去重"]
    T03["T03 发帖页<br/>真实落库"]
    T04["T04 资料一致性<br/>badge+作者层+转生码"]
    T05["T05 诊断日志<br/>+发布验证"]
    T01 --> T02
    T01 --> T04
    T01 --> T05
    T02 --> T03
    T03 --> REL["出包 · §7 验证清单"]
    T04 --> REL
    T05 --> REL
```

---

## 6. 风险与回归点

> 排序 = 破面 × 概率。每条给「防护措施」，防护必须写进 T0x 的验收里，不能只写在文档里。

| # | 风险 | 为什么会破 | 防护措施 |
| --- | --- | --- | --- |
| **R1** | `views.js` `activate()` 漏掉新 Tab → `#screen-compose` 永远 `display:none`，点「发帖」一片空白 | v3.0.14 已出过完全同型事故（`circle` 拿不到 `is-active`，DOM 有内容但用户看到空白）。**根因就是写死屏幕清单** | ① `mounted` 加 `compose` 键后**禁止**改 `activate()`；② T01 验收跑 `circle_tab_visibility_check.js` 并**手动加一条 compose 断言**；③ `grep` 校验 `activate` 内无硬编码键数组 |
| **R2** | `LAYER_NAMES`（`ui.js:400`）误加 `compose` → `ui.layer('compose')` 返回 `null`，或 `ui.stack` 把 compose 当层压栈导致返回键语义错乱（compose 是**屏幕**不是层） | compose 与 `post.js` 旧编辑器（层 70 `sheet`）概念易混；PRD 明确「独立整页，非弹窗」 | ① `LAYER_NAMES` 保持 8 项，代码评审单列一条；② `tests/v310_tabbar_check.js` 断言 `LAYER_NAMES.indexOf('compose') < 0`；③ 返回键走 `ui.onBackRequest()` 由 `views`/`go` 处理，不经栈 |
| **R3** | `--tabbar-h` 53→49px 使 `#mainScroll` 底部内边距少 4px → 列表最后一行被底栏压住；`tg-toast` 的 `bottom:calc(var(--tabbar-h)+…)` 也随动 | `.tg-main{padding-bottom:calc(var(--sp-4)+var(--mini-h))}`（styles.css:240-245）**不含** tabbar 高度，靠 flex 布局 `flex:1` 挤出来；改高度后视觉余量变化 | ① 375×812 逐页截图检查末项可点（发现/书库/收藏/我的/灵异圈/发帖 6 页）；② `mini-h>0`（播放中）时再验一次；③ 不改 `.tg-main` 公式，只验不修 —— 若确被压住，改的是 `--sp-4` 而非加联动公式 |
| **R4** | `styles.css` 全局改（101KB，阅读页/播放器共用）导致阅读页排版塌陷 | 视觉纪律注释明确写「通栏行负边距盒模型与字号缩放属于已修真机 bug，任何视觉改动都不得覆盖」（styles.css:1-10） | ① **只允许新增区段 + 6 处原位改**（`--tabbar-h`、1620 图标、1621+2878 标签、1624+2882 选中字重、1625 选中图标）；② 禁止改动 `2463-2537` `.tg-topic*` 与 `2860-2895` 除上述四处之外的覆盖段；③ T02 结束跑 `node tests/reader_related_layout_css_check.js`、`library_layout_css_check.js`、`author_layout_css_check.js`、`bookmark_active_check.js` |
| **R4b** | **`.tg-tab__label` / `.tg-tab.is-active` 各被定义了两次**（1621+2878、1624+2882），只改一处则线上视觉零变化，排查时极易误判为「样式没生效 / 资源没更新」 | 该文件历史上叠加过多轮「26.x 收敛」覆盖段，同类双定义可能还有别的选择器（如 `.tg-feedtabs__btn` 2886） | ① 改任何既有选择器前先 `grep -n "<选择器>" styles.css` 确认出现次数，**两处一起改**；② T01 验收加一条断言：「编译后 `.tg-tab__label` 的 `font-size` 只出现在 11px 相关规则里，无 10px 残留」；③ 底栏量取用真机 getComputedStyle 而非看源码 |
| **R5** | `circle.js` 重写渲染时把 3.0.18 四项修复冲掉：`orderBy` 白名单、`topic_id` 参数名、`topicKey` 防串帖、`loadComments(true,true)` 强制刷新 | 这四项**全在渲染函数相邻区域**，一次 `innerHTML` 重构极易顺带删掉守卫 | ① §8 的「禁止改动清单」写进 T02/T03 的开工 checklist；② `normalizeComment` / `loadComments` / `applyDetail` / `safeOrderBy` / `handleCommentsFailure` 函数体**逐字节不变**（`git diff` 可查）；③ T02 结束跑全套 circle 测试（4 个文件） |
| **R6** | 乐观更新与 401 修复冲突：点赞/评论失败时「回滚 + toast」若被 401 逻辑再触发一次 `tg:auth-lost`，会误登出 | `api.js` `noteAuthLost()` 30s 去重；`READ_ONLY_ENDPOINTS` 只覆盖读接口，**写接口 401 仍登出**（设计如此） | ① `vote` / `voteDetail` 失败分支**只**做状态还原 + toast，不读 `env.reason` 决定登出；② 跑 `bugfix_3018_check.js` 的 F 项（`reason='forbidden'` 不得反推 401）；③ 断网 + 500 + 403 三场景各点 5 次赞，断言登录态不变 |
| **R7** | 固定端口 18099 被占用 → 回退随机端口 → **`localStorage` 按 origin 隔离，签到/积分/资料缓存全失效**，用户体感「又误登出了」 | `ProxyServer.kt:107-125` 的回退是显式设计，但后果没在 UI 上暴露 | ① 不改回退逻辑（越界风险大）；② `TG.env.probe()` 结果里补 `port===18099` 布尔，进 `notice` 细条文案「存储不可用（端口被占），重启设备后恢复」；③ §7 加一条「端口占用降级」验证项 |
| **R8** | 预览版资源与仓库不一致（`web/` 未同步 / `?v=` 未改）→ 装上新包仍是旧 JS，看起来「改了没生效」 | v3.0.13 就是踩这个坑才引入 `tg-asset-build` | ① 所有 `?v=` 与 `tg-asset-build`/`tg-app-version-code` 统一 `30100`，T01 一次改完；② §7 的 sha256 比对项；③ 「我的」页左下角可见构建标记必须显示 `前端构建 30100` |
| **R9** | 版本三处不一致 → 更新检查判错、用户永远收不到更新 | **现状已不一致**：`index.html:9` 是 `3.0.16`、`:10` 是 `30017`、`build.gradle:17-18` 是 `30017/3.0.17` | ① 三处统一 `3.1.0` / `30100` / `30100`（`--fb-*` 无关，但同批改）；② §7 加「三源一致」脚本断言；③ `update/version.json` 同步 |
| **R10** | 顶栏 `POST_ACTION` 收敛后，`post.js` 的 `post-open` 委托没人触发，草稿/定时能力变成不可达代码 | PRD 3.3#1 要求「不再出现两个发帖按钮」 | ① 保留 `post-open` 委托与 `TG.post.open()` 导出（P2-2 能力不删）；② T01 验收断言 `grep -c "post-open" app.js` 为 0 但 `js/post.js` 内 `post-open` 绑定仍在 |
| **R11** | 徽章只在「我的」上色，其它四处仍是灰字（现缺陷复发） | 五处渲染分散在 3 个文件，容易各写一遍 | ① `TG.badge.html()` 是唯一出口，五处 `grep` 不得出现 `tg-badge--verify` 手写；② `v310_badge_parity_check.js` 对同一 `fields` 断言五处输出字符串全等 |
| **R12** | 发帖乐观项在 `loadFeed(true)` 校正时被服务端尚未返回的新条目吞掉 → 用户看到「发完就没了」 | 服务端有索引延迟，`loadFeed(true)` 可能拿到不含新帖的列表 | ① `replaceLocal` 只在 `real.topic_id` 存在时替换；② `loadFeed(true)` 后若本地乐观项 id 仍在 `feed.list` 则**保留**（去重用 `localId` 集合）；③ 失败时明确 `removeTopic` |

---

## 7. 发布前验证清单（可执行 · 每项失败即阻断发布）

> 环境：Windows + Git Bash。变量：`APK=dist/app-release.apk`、`PKG=com.talkghost.reader`。
> 先说结论口径：**任一项 FAIL → 不发布**；WARN 需主理人书面豁免。

### 7.1 构建产物完整性

| # | 命令 | 观察点 | 失败即阻断 |
| --- | --- | --- | --- |
| 1.1 | `unzip -t "$APK" \| tail -3` | 末行 `No errors detected in compressed data` | ✅ |
| 1.2 | `unzip -l "$APK" \| grep -E "assets/public/(index\.html|styles\.css|app\.js|js/(core\|circle\|compose\|badge\|diag)\.js)$"` | 8 条全在 | ✅ |
| 1.3 | `unzip -l "$APK" \| awk '$1+0<200 && $4 ~ /^assets\/public\/js\// {print}'` | **输出为空**（无 0 字节/极小 js） | ✅ |
| 1.4 | `unzip -p "$APK" assets/public/js/circle.js \| sha256sum; sha256sum js/circle.js web/js/circle.js` | 三值完全相同 | ✅ |
| 1.5 | 同 1.4 一次覆盖 `core.js api.js circle.js compose.js badge.js diag.js styles.css index.html` | 每对相同 | ✅ |
| 1.6 | `unzip -p "$APK" assets/public/index.html \| grep -o 'tg-asset-build" content="[0-9]*"'; unzip -p "$APK" assets/public/index.html \| grep -o 'name="tg-app-version"[^>]*'` | `30100` / `3.1.0` | ✅ |
| 1.7 | `unzip -p "$APK" assets/public/js/circle.js \| grep -c 'orderBy'` ≥1 且 `grep -c "safeOrderBy"` ≥2 | 3.0.18 修复在包内 | ✅ |
| 1.8 | `unzip -p "$APK" assets/public/index.html \| grep -c 'i-site-logo'` ≥2；`grep -c 'http.*\.svg' assets/public/index.html` = 0 | 品牌标内联、零外部引用 | ✅ |
| 1.9 | `unzip -p "$APK" assets/public/update/version.json` | `version=3.1.0` 且 `versionCode=30100` | ✅ |

### 7.2 Manifest / 签名关键项

| # | 命令 | 观察点 | 失败 |
| --- | --- | --- | --- |
| 2.1 | `aapt2 dump badging "$APK" \| head -3` | `package: name='com.talkghost.reader' versionCode='30100' versionName='3.1.0'` | ✅ |
| 2.2 | `aapt2 dump badging "$APK" \| grep sdkVersion` | `sdkVersion:'23'`（或项目既定）`targetSdkVersion:'36'` | ✅ |
| 2.3 | `aapt2 dump badging "$APK" \| grep -E "application-debuggable"` | **无输出**（release 不得 debuggable） | ✅ |
| 2.4 | `apksigner verify --print-certs "$APK"` | ① 有 1 个签名者 ② `DN` 与上一版 3.0.17 **完全一致** ③ `Verified using v2/v3` 均 true | ✅ |
| 2.5 | 与上一版对比 versionCode | `30100 > 30017`（严格递增） | ✅ |
| 2.6 | `aapt2 dump permissions "$APK" \| sort \| uniq -d` | **输出为空**（无重复权限声明） | ✅ |
| 2.7 | `aapt2 dump badging "$APK" \| grep -E "launchable-activity"` | `com.talkghost.reader.MainActivity`，且 `aapt2 dump xmltree "$APK" --file AndroidManifest.xml \| grep -A2 MainActivity` 含 `android:exported=true` 与 `MAIN/LAUNCHER` intent-filter | ✅ |
| 2.8 | `aapt2 dump xmltree "$APK" --file AndroidManifest.xml \| grep -c "REQUEST_INSTALL_PACKAGES"` | ≥1（应用内更新安装必需；缺失则「点安装无反应」复发） | ✅ |

### 7.3 安装可用性（真机 / 模拟器）

| # | 命令 | 观察点 | 失败 |
| --- | --- | --- | --- |
| 3.1 | `adb shell dumpsys package $PKG \| grep -E "versionCode\|versionName"` (装前) | 记录旧值基线 | 记录 |
| 3.2 | `adb install -r "$APK"` | `Success`，**不得出现** `INSTALL_FAILED_UPDATE_INCOMPATIBLE` / `INSTALL_PARSE_FAILED_*` / `INSTALL_FAILED_INVALID_APK` | ✅ |
| 3.3 | `adb shell pm path $PKG` | 返回单条 `package:`（未被拆包/覆盖异常） | ✅ |
| 3.4 | `adb shell dumpsys package $PKG \| grep -E "flags=\[|pkgFlags"` | **不含** `DEBUGGABLE` | ✅ |
| 3.5 | `adb shell run-as $PKG ls -l` | 能进入私有目录（说明非 debuggable 的 release 下用 `adb exec-out run-as` 亦可；失败则改用 `adb backup` 口径，不算 FAIL） | WARN |
| 3.6 | 低存储设备（<300MB 可用）安装 | 成功安装且首启不 ANR | ✅ |

### 7.4 启动可用性

| # | 命令 | 观察点 | 失败 |
| --- | --- | --- | --- |
| 4.1 | `adb logcat -c` 然后 `adb shell am start -n $PKG/.MainActivity` | 启动无 `FATAL EXCEPTION` / 无 `AndroidRuntime` 崩溃 | ✅ |
| 4.2 | `adb logcat -s TalkGhostProxy:I \| grep "内嵌代理已启动"` | 打印 `http://127.0.0.1:18099`（若为随机端口 → 记 R7 降级，需人工确认） | 18099 才算 PASS |
| 4.3 | `adb forward tcp:18099 tcp:18099 && curl -s -m 5 http://127.0.0.1:18099/api/status` | 返回 JSON 且 `code` 字段存在（代理存活） | ✅ |
| 4.4 | `curl -s -m 10 http://127.0.0.1:18099/ \| head -c 200` | 含 `<!DOCTYPE html`，非空 | ✅ |
| 4.5 | `curl -s -m 10 http://127.0.0.1:18099/api/app/version` | `version=3.1.0` / `versionCode=30100` | ✅ |
| 4.6 | 首屏不白屏 | 冷启 ≤1.2s 内可见 `.tg-sk` 骨架或真实内容；截图非纯色 | ✅ |
| 4.7 | 端口占用降级 | 先用另一进程占 18099 再启动 App：App 不崩、`notice` 显示降级文案、内容仍可读 | ✅ |
| 4.8 | 「我的」页左下角构建标记 | 显示 `前端构建 30100` | ✅ |
| 4.9 | 飞行模式启动 | 图形标完整、无裂图；`notice` 显示离线文案；不白屏 | ✅ |

### 7.5 功能冒烟（逐项截图留档）

| # | 操作 | 通过标准 |
| --- | --- | --- |
| 5.1 | 5 个 Tab 依次切换 | 发现/书库/灵异圈/发帖/我的 全部有内容，`is-active` 正确，无空白屏 |
| 5.2 | 底栏量取 | 栏高 49px、图标 26px、标签 11px、选中 `#1877F2` 描边无填充、未选中 `#65676B`、第 4 格「发帖」 |
| 5.3 | 灵异圈信息流 | 单列白卡 8px 圆角零阴影、3:2 单图、三段蓝字蓝下划线、`共 N 张不同封面`；`img src` 列表无重复（导出一份 URL 清单） |
| 5.4 | 灵异圈详情 | 标题/正文/作者/时间齐全，评论列表可见（非骨架屏、非「匿名」），二级回复展开 |
| 5.5 | 点赞 | 点击 ≤100ms 图标+计数变化；断网点赞 → 复原 + 1 次提示（计数不串） |
| 5.6 | 提交评论 | 300ms 内自己评论出现；断网提交 → 失败提示 + 计数不变 |
| 5.7 | 发帖 | 两条空提示各一屏；成功 → 300ms 置顶 + toast；断网 → 撤卡 + 明示未发布 |
| 5.8 | 阅读页 | 正文不塌陷、字号 A± 生效、背景照片生效、相关故事排版不塌 |
| 5.9 | 播放器 | 全屏/迷你条/定时/音色面板均可开；朗读出声或明确降级提示 |
| 5.10 | 登录 | 正常登录成功；401/403 不误登出（点 5 次赞后仍登录）；登出后灵异圈显示登录引导 |
| 5.11 | 主题切换 | ≤200ms 全站生效，暗色画布 `#18191A`/卡 `#242526`/分隔 `#3E4042`，无白块残留 |
| 5.12 | 我的 → 站点收藏 | 收藏页可进、列表可见、底栏高亮停在「我的」、可返回 |
| 5.13 | 作者层 | 头像/昵称可点、右侧压栈、关闭留原滚动位、缺字段显示降级态（非猜测值） |
| 5.14 | 转生码 | 点刷新后 = 站点当次值；取不到显示「未获取」 |
| 5.15 | 签到 | 今日已签到不重复；签到后积分/连续天更新 |
| 5.16 | 更新检查 | 我的 → 检查更新能拿到 `3.1.0`；下载/安装按钮可点（不实际覆盖安装） |
| 5.17 | 诊断日志 | 页内 traceId 可复制、错误条数、构建标记；一键上报回执 ID 可复制；`adb pull` 到 json 非空且无明文 token |

### 7.6 一键汇总脚本（建议新增 `scripts/preflight.sh`，T05 内落地）

```bash
set -euo pipefail
APK=${1:-dist/app-release.apk}
unzip -t "$APK" | tail -1 | grep -q "No errors detected"
for f in index.html styles.css app.js js/core.js js/circle.js js/compose.js js/badge.js js/diag.js; do
  test "$(unzip -p "$APK" "assets/public/$f" | sha256sum | cut -d' ' -f1)" = \
       "$(sha256sum "$f" | cut -d' ' -f1)" || { echo "MISMATCH $f"; exit 1; }
done
aapt2 dump badging "$APK" | grep -q "versionCode='30100'"
aapt2 dump badging "$APK" | grep -q "versionName='3.1.0'"
! aapt2 dump badging "$APK" | grep -q application-debuggable
apksigner verify --print-certs "$APK" | grep -q "Verified using v2 scheme: true"
echo "PREFLIGHT OK"
```

---

## 8. 与既有 8 项修复的整合策略

### 8.1 逐项归档

| # | 修复项 | 载体（不可动的函数） | 本次改造影响 | 处置 |
| --- | --- | --- | --- | --- |
| 1 | 评论 401（`orderBy` 传 `'new'` 恒 403） | `circle.js:759 safeOrderBy()` + `881-887` 请求体 | `loadComments()` 不动 → **不受影响** | **保留不动**（逐字节） |
| 2 | 详情无数据（参数名必须 `topic_id`） | `circle.js:675 loadTopicDetail()` + `623 pickDetail()` + `640 applyDetail()` | `renderTopicLayer()` 的 HTML 区被重写，数据函数不动 | 渲染重写，**数据链路保留** |
| 3 | 防串帖（非数字 ID 不清 0、`topicKey` 比对） | `circle.js:116 normalizeTopicId` / `136 topicKey` / `771 isCurrentTopic` / `589-615 openTopicDetail` 的下标校验 | `fbCardHtml` 的 `data-index` 必须与 `feed.list` 下标一致（重排后下标错位会串帖！） | **高风险**：`visibleFeed()` 过滤后必须回写 `data-index` 为**过滤后数组下标**，且 `vote/topicFromCard` 一律按过滤后 `feed.view[]` 取值 |
| 4 | 提交刷新（`loadComments(true,true)` 强制绕过在途去重） | `circle.js:1055 submitReply()` 的 `force=true` | 不改 | **保留不动** |
| 5 | 点赞编码（`topic_id` + `index` 参数） | `circle.js:517` / `1108` `call('topicVote',{topic_id,index})` | 参数不变，但 `index` 语义随 `visibleFeed()` 变化 | 改为传 **`feed.list` 原始下标**（新增 `origIndex` 字段挂在视图项上），请求契约不变 |
| 6 | 误登出（403 `reason=forbidden` 不得反推 401） | `api.js:24-34 READ_ONLY_ENDPOINTS` + `93 classify()` + `47 noteAuthLost()` | 新增 `diagReport` / `userPublic` 两个调用，**不得**进 `READ_ONLY_ENDPOINTS` 以外的特殊分支 | **保留不动**；`userPublic` 的 401/403 **不触发** `noteAuthLost`（显式列为只读旁路） |
| 7 | 签到（多种字段/日期形态判定，判不出必须 `null`） | `social.js` mission 全段 + `profile.js:580 signButtonHTML()` | 只改「我的」页视觉，逻辑不动 | **保留不动** |
| 8 | 转生码防呆（手动必带 `force=1`、取不到不猜） | `profile.js:501 fetchRebirthCode()` + `api.js:350 rebirthCode(force)` | 本次要**加强**：去掉 `Router.kt` 候选键猜测与缓存冒充 | **强化不改弱**：`force` 语义保持，Kotlin 侧删猜测 |

### 8.2 改造后如何证明 8 项仍有效（回归用例清单）

```bash
# 一键全跑（T02 / T03 / T04 结束各跑一次，T05 出包前再跑一次）
node tests/bugfix_3018_check.js          # 6.F 误登出 / 6.G 转生码 force / 6.H 签到 / 四份文件三处 sha256
node tests/circle_detail_load_check.js   # 2 详情数据 + 3 防串帖 + 4 提交刷新
node tests/circle_comments_check.js      # 1 评论 401（orderBy 白名单）
node tests/circle_comment_check.js       # 1 + 字段映射 + 二级回复 + 失败可见
node tests/circle_feed_parse_check.js    # 列表解析不被 FB 卡片重写破坏
node tests/circle_tab_visibility_check.js# 5 Tab（含 compose）都能 is-active
node tests/bug8_back_nav_check.js        # 返回键：层回退 / compose 屏幕回退
node tests/v310_feed_dedupe_check.js     # 新增：去重
node tests/v310_tabbar_check.js          # 新增：底栏 5 格 / LAYER_NAMES 不含 compose
node tests/v310_compose_check.js         # 新增：发帖三态
node tests/v310_badge_parity_check.js    # 新增：五处同色
node tests/v310_diag_check.js            # 新增：日志格式/上限/脱敏
cd android && gradlew :app:testDebugUnitTest   # Kotlin：JsonUtil / PageParser / Router
```

**人工必做（脚本测不到）**

| 修复项 | 人工用例 | 通过标准 |
| --- | --- | --- |
| 1 | 断点打 `console.log(orderBy)` 进任一条详情 | 只有 `DESC`（或 `ASC`），永不出现 `new` |
| 2 | 从「作者页 → 该用户的动态」进入详情（无列表索引入口） | 标题/正文/作者/点赞数齐全，非「加载中…」 |
| 3 | 连点 3 条不同动态的详情来回切 5 次 | 评论永不出现别的动态的内容；标题与评论属同一帖 |
| 5 | 连点同一卡的赞 10 次 | 计数最终为 0 或 1，不出现 2、3、-1 |
| 6 | 未登录状态点全部互动入口 | 只弹登录，「我的」页不显示「已过期」 |
| 7 | 已签到后再点签到 | 「今天已经签过了」，不重复加分 |
| 8 | 转生码：站点改值 → App 点刷新 | 与站点新值一致；断网刷新 → 「未获取」，不显示旧缓存 |

---

## 9. 待明确事项（≤5 条，只列真正阻塞）

| # | 问题 | 我的默认决策（未回复即按此执行） | 若不确认会怎样 |
| --- | --- | --- | --- |
| **Q-A** | **发帖落库目标**：PRD §3.3#5 说「复用 `post.js` → `b2/v1/createPost`」，但验收要求「发布后新卡出现在灵异圈信息流」。`createPost` 写的是 WP 文章（`wp/v2/posts`），**不会**出现在 `getTopicList` | 走 **`insertCircleTopic`**（圈子动态），与信息流同源；`TG.post.submit` 保持原样不删（P2-2 草稿/定时能力留存） | 若坚持 `createPost`，P0-4 的「发布后置顶于灵异圈」只能靠纯本地乐观项实现，等于假发布，违反 Q1「禁止静默当成功」 |
| **Q-B** | **诊断日志 COS 私有目录的写入凭证**：App 内无法安全内置 COS SecretKey；预签名 URL 从哪来（每次上报向站点换？静态预签名模板？） | 3.1.0 **先只保证本地落盘 + 回执**；COS 走 `update/diag.json` 配置的预签名端点，未配置则 `remoteUrl` 留空、UI 显示「已存本地」。COS 部分标 **P1，可后置 3.1.1** | 若必须 3.1.0 就直传 COS，需客户提供预签名服务或允许内置密钥（安全不可接受），会卡住 T05 出包 |
| **Q-C** | **他人资料补齐**：`Router.kt handleAuthor(key)` 现按「本地文章作者 key / `user_nicename` 推导 `/users/<slug>`」工作。能否由**数字 userId** 可靠解析出用户主页？（站点是否支持 `/users/?id=` 或 `circle-people?id=` 直取） | **能解析就补齐；不能就只展示列表/评论 payload 里的公开字段**（昵称/头像/徽章），不做补齐请求 —— 这已满足 P1-4「payload 已带字段时不额外请求」 | 若必须补齐却无法解析，作者层的「IP 归属/简介」在他人页会恒为空；不影响 P0-9（P0-9 的核心是「同值同色」，空也是合法降级） |
| **Q-D** | **底栏「书库」图标**：原型用放大镜 `i-fb-search`，与顶栏搜索同形，可能被误认为搜索 | **按原型执行**（PRD 3.1#4 明确「按原型执行，QA 判定混淆可原位换书册线性图标，不阻塞验收」） | 不阻塞；若客户要求换，仅需替换一个 symbol 的 `d`，不影响任何逻辑 |
| **Q-E** | **端口 18099 被占用时的降级**：现有实现回退随机端口 → `localStorage` 因 origin 变化全部失效（签到/积分/资料缓存丢失，体感=误登出） | **不改回退逻辑**（越界风险），只在 `notice` 细条明示「存储不可用（端口被占），重启设备后恢复」，并列入 §7 验证项 4.7 | 若不接受该体感，需要原生侧把固定端口改为「启动失败重试 + 引导用户重启」，属另一批改动，会推迟出包 |

---

## 10. 一句话交付口径

> 底栏 5 格按 `ui-v4.html:481-487` 落地、灵异圈按 `fbCardHtml` 单列 3:2 + URL 全局去重、发帖走 `insertCircleTopic` 真发布并 300ms 乐观置顶、徽章五处由 `TG.badge` 单点同色、诊断日志本地落盘可回执 —— 8 项旧修复逐字节保留，出包以 §7 清单全绿为唯一放行条件。
