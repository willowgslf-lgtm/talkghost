# TalkGhost v3.1.0 · 系统设计 + 任务分解

> **实施更正（2026-12-10，优先于正文中所有「底栏第 4 格=收藏」的旧设计）**
> 客户原话是「3.0.18 里第 4 格还是收藏，但那个位置应该是发帖」，即**第 4 格 = `compose` 发帖**，底栏无收藏格，收藏入口保留在「我的 → 站点收藏」。正文中 `TABBAR_ALIAS` / `TOPBAR.saved` / `ui.on('tab-me')` / `v310_tabbar_check.js` 断言 `saved` 第 4 格等条目**全部作废**。
> 已落地实现：`app.js`（TABS 含 compose、ROUTES 含 saved）、`index.html`（FB 五格 + 内联红标 + `#screen-compose`）、`js/compose.js`（发到灵异圈 / 发故事二选一，邮件式主体共用）、`js/circle.js`（圈内旧发帖弹层删除；`attachment.file/video` 归一并在信息流+详情层渲染）、`js/core.js`（compose 返回键回原 Tab）、`styles.css` 末尾 v4 增量段。
> 发故事分类：`js/compose.js` 走 `TG.api.wp({path:'wp/v2/categories',method:'GET'})`，`server.py` 与 `Router.kt` 已把该路径加入公开只读白名单（评论通道仍需登录）；`js/post.js:submit()` 新增 `category`，同时发送 `category` 与 `categories[]`。
> 最终落地补充：FB 信息流在 `js/circle.js` 的 `fbPool()/fbCardHTML()/fbTabsHTML()`（三段 + URL 全局去重 + 3:2 首字降级）；圈子评论自动翻页 `AUTO_COMMENT_PAGES=200`，故事评论 `parseItem()` 从 `<li>` 与 `<article>` 两处找 `ul.children > li` 并按 id 去重；徽章 18 档色与「名称 + lvN」在 `js/profile.js`，认证 `#000000`、称号 `rgba(0,0,0,.31)` 无底色；诊断日志 `js/diag.js` + `server.py:/api/diag` + `Router.kt:handleDiag`（本地先落盘、COS 密钥缺位时明确失败不伪造成功），COS 密钥走环境变量（dev）/ `assets/diag-config.json`（Android，CI 注入，不进包源码）。
> 开屏：用户提供的 `splash-v1` 已逐字移植为 `js/splash-ink.js`（2400 点太极点阵 + 螺旋聚合/悬停/消散 + 官网红色字标），`js/splash.js` 把同步任务进度与动画交棒绑定；原型存 `design/preview/splash-v1.html`；`ui-v4` 链接与本地原型字节一致未改。
> 验证：`node tests/v310_ui_visual_check.js`（真实浏览器 30+ 项断言，含开屏定帧截图）+ `node tests/v310_diag_check.js` + 全量 **18 个测试全绿**；本地代理实测匿名取分类 200、匿名取评论仍 401。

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
| ⚠️ **本项目偏离原型一处**：底栏第 4 格改用 **`saved` 收藏**（客户 2026-12-11 定稿），发帖改为顶栏动作 —— 其余 4 格与全部视觉数值仍严格按原型 | — |
| `fbPool()` 用 `Set` 按 `img` URL 去重；无图仅在 foryou 段尾补位 | 902–911 |
| `fbCardHtml()` 单图 3:2 + `onerror` 回落 `.noimg` 首字 | 912–932 |
| `renderCompose()` / `publishPost()`（标题→正文→发丝线→工具行→chip） | 957–997 |
| 顶栏 brand：`svg.site-mark` + `<use href="#i-site-logo"/>` | 647 / 657 |

**随本文交付的附件**

| 附件 | 文件 | 服务的 P0 | 内容 |
| --- | --- | --- | --- |
| 附件 1 · 站点徽章取色表 | `docs/site-badge-colors.md` | P0-9 | 实测抓取站点 CSS 得到的 **18 档等级色全表** + 认证 `#000000` + 称号无底色 + 暗色档位标注 |
| 附件 2 · diag 契约 | `docs/api-diag-contract.md` | P0-8 | `POST /api/diag` 完整契约、COS 受限子账号直传、回执短哈希、离线队列、隐私白名单 |
| 附件 3 · 圈子分类实测名单 | `docs/site-circle-taxonomy.md` | P0-4 | **25 个圈子 / 6 分组全量 id + 名单**、`getCircleTopCats` 8 个热门圈、chip 替代方案（D3 交付物） |
| 序列图 | `docs/sequence-diagram.mermaid` | 全部 | 6 条链路 |
| 类图 | `docs/class-diagram.mermaid` | 全部 | 数据结构 + 服务类 |

> ⚠️ 附件 1 推翻了两处 PRD 现有表述（`topic-lv*` 不是等级、等级是 18 档不是 10 档、称号无底色），附件 3 推翻一处（原型 4 个 chip 名站点不存在）。**先读这两份附件的「§0 结论」再开工**，否则等级色会整张取错、分类会提交到不存在的圈。

---

## 0. 基线说明（排期硬约束）

> **T01 起一律基于 `3.0.19` 的 tag**（原计划 30018，因客户反馈「点赞仍失败」、根因是接口用错 —— 普通动态应走 `postVote({type:'up', post_id})`，`topicVote` 只用于 PK 投票 —— 已先出 3.0.19）。**不是 3.0.17，也不是 30018。**

| 项 | 决定 |
| --- | --- |
| 发布顺序 | **先发 3.0.19**（只修 bug、UI 完全不动）→ 再按 T01→T05 做 3.1.0 一次交付 |
| 分支基线 | **3.0.19 的 release tag / commit**，不得从 3.0.17 / 30018 拉分支 |
| 为什么 | 客户有一批人拿 3.0.17 在测试，正被「点赞失败 / 被踢登录」卡着；3.0.19 先把这批救出去。而 T02/T03 会**重写 `js/circle.js` 的渲染层**，若基线是 3.0.17，8 项修复 + 点赞接口修复会在重写时被整体回退 |
| 工程纪律 | T01 开工第一步：`git checkout <3.0.19 tag>` 后跑**全量测试 16 个文件**（实测 3.0.19 已 16/16 绿），**全绿再动手**；T02/T03 每批结束再跑一次（见 §7.7） |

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

> **口径变更（2026-12-11 客户定稿）**：底栏第 4 格是 **「收藏」**，不是「发帖」。
> 顺序：**发现 / 书库 / 灵异圈 / 收藏 / 我的**。
> 发帖入口改为**顶栏动作**，不进底栏、不进 Tab 集合。见 §1.3-C。
> ⚠️ 此变更与 `视觉基调-v4.md §三`（第 4 格 compose、无收藏格）及 PRD v1.3 P0-1 验收（「底栏已无收藏 Tab」「第 4 格为发帖」）**直接冲突**，PRD 需同步改，否则 P0-1 会按旧条文判不通过。

1. `--tabbar-h`：`53px → 49px`（styles.css:17）。`--safe-bottom` 叠加逻辑不动（`.tg-tabbar{height:calc(var(--tabbar-h)+var(--safe-bottom))}`）。
2. `index.html` 5 个按钮改为，**按下表顺序**：

| 位次 | `data-tab`（内部路由键） | 文案 | 图标 symbol | 备注 |
| --- | --- | --- | --- | --- |
| 1 | `discover` | 发现 | `#i-fb-home` | 不变 |
| 2 | `library` | 书库 | `#i-fb-search` | 按原型（放大镜） |
| 3 | `circle` | 灵异圈 | `#i-fb-feed` | **位次从第 5 挪到第 3** |
| 4 | `saved` | 收藏 | **`#i-fb-bm`** | **保留既有键与屏幕**；图标取原型 439 行 `i-fb-bm`（不是 `i-bookmark-f`） |
| 5 | `me` | 我的 | `#i-fb-user` | 不变 |

   `data-action="tab"` 委托**不动**（仍是 `ui.on('tab')` → `tg:tab` → `go()`）。`saved` 的 `#screen-saved` 与 `views.js` 的 `mounted.saved` **原样保留**，不需要再「收进我的页」；`profile.js:672` 的 `site-saved` 入口继续可用（多一个入口，不冲突）。
   > 底栏**不得出现** `compose` 格（`#i-fb-compose` symbol 仍要进 sprite，供顶栏发帖按钮用）。
3. `.tg-tab .icon`（**styles.css:1620**）22→26px、`fill:none;stroke-width:1.9`；`.tg-tab__label` 字号与字重、`.tg-tab.is-active .icon` 由 `fill:currentColor` 改为 `stroke:var(--accent)`（**1625**）。
   > ⚠ **实测陷阱（必读）**：`.tg-tab__label` 在 styles.css 里定义了**两次** —— 1621 是 `10px/600`，**2878 又覆盖成 `11px/400`**（后出现者胜）。也就是说当前线上标签实际是 **11px/400**，不是 1621 写的 10px/600。若只改 1621，视觉**零变化**（看起来「改了没生效」）。本轮要求标签 11px、选中 600：必须**两处同步改**（1621 与 2878 都写 `11px`，选中态 1624 与 2882 都写 `600`），否则两处打架。同理 `.tg-tab.is-active .tg-tab__label` 也在 1624 与 2882 各出现一次。
4. **不需要** `TABBAR_ALIAS` 别名（第 4 格就是 `saved` 本身，直接高亮）。**不需要** `TOPBAR.saved` 的返回按钮。前两轮为「收藏收进我的页」设计的 `TABBAR_ALIAS` + `tab-me` 两条改动**全部撤销**。
5. **不改名** `me` / `saved` / `circle`。`compose` 是**新增的屏幕**，但**不是 Tab 键**（见 §1.3-C）。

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
- `topicHTML(t,index)` → `fbCardHtml(t,index)`：作者行（`.fb-ava` 首字 / `.fb-meta b`+`span`）、标题（`.fb-card-title`，`data-action="circle-open"`）、**单图**、互动三栏（赞 / 评论 / 收藏）。

  ⚠️ **封面字段必须改（实测纠正：`t.images` 根本不存在）** —— 真实 `getTopicList` / `getDataByTopicId` payload 里没有 `images` / `img` 字段。图片只可能在 **`attachment.image[]`**（与 `file` / `video` / `card` 同构；`type:"say"` 时全为 `[]`）。`author.cover` 是**作者主页封面**、`circle.icon` 是**圈子图标**，语义都不是文章封面，**不得**拿来当卡片图 —— 否则去重器等于「按作者去重」，同一作者连续发帖会被整条丢掉，造成内容覆盖度回归。

  ```js
  function coverOf(t) {                       // js/circle.js
    const arr = (t.attachment && Array.isArray(t.attachment.image)) ? t.attachment.image : [];
    if (!arr.length) return '';
    const first = arr[0];
    return typeof first === 'string' ? first : (first.url || first.src || '');
  }
  ```

  ⚠️ **实测：第一页 11 条全部 `type:"say"` 且 `attachment.image=[]` → 零封面**。首屏因此会是 11 张「首字占位」卡，一张 3:2 大图都没有。这使 P0-2「每卡一张 3:2 大图」与 P0-3「封面 URL 去重可列举前 5 个」**在当前真实数据上无法截图取证**（见 §9 A-3）。实现必须保证：无封面 → `.fb-media.noimg` 首字块（既有降级，符合 v4）；去重器对空封面**不得**整条丢弃（仅 `coverOf()` 非空时参与 URL 去重，空封面按 `topic_id` 保证唯一）。
  - 保留 `data-action="circle-open"` / `circle-vote` / `data-id` / `data-index`，**不采用**原型的 `[data-open]` / `[data-act]`（那是读内存 `A[]` 的 demo 接线，App 必须走真实 API 与 401 语义）。
  - 收藏动作：`circle-bookmark` 新 action → `TG.data.toggleSaved(topic_id)` + `TG.bus.emit('tg:bookmarks')`（复用既有收藏存储，不新增后端接口）。
- 三段（`SEGMENTS`）：`foryou` = `circle:0` 原序 DESC；`circle` = `topCats` 逐分类串行拉取后合并；`hot` = 按 `comment_count`（`cmNum` 语义）降序，在已加载页内排序，接口支持 `order_by` 时走服务端。三段**共用** `coverSeen`。
- `fbPool()` 的 App 版：`visibleFeed()` = `dedupe(feed.list)`，`dedupe` 内部 `coverSeen.has(url)` 跳过重复封面；无 `images[0]` 的条目：`foryou` 段追加到尾部（`.fb-media.noimg` 首字块），其余段丢弃。
- 端部：`feed.paged >= feed.pages` → `.fb-end`，文案含 `visibleFeed().length`。
- 登录门槛（`renderBodyLogin()`）、`update()`、`loadMore()` 逻辑不动。

#### C. 发帖页（新增 `js/compose.js` + `#screen-compose`）

**入口与路由（客户定稿：顶栏动作，不是底栏格）**

| 项 | 决定 |
| --- | --- |
| 入口 | **顶栏动作按钮**（`TOPBAR.*.actions` 里的发帖按钮），**底栏无发帖格** |
| 屏幕 | `#screen-compose`，与 Tab 平级、占满 `#mainScroll`，**不是弹窗不是层** |
| 路由键 | `compose` **不进 `TABS` 数组、不进底栏高亮逻辑**、**不写入 `state.tab`** |
| 返回 | 返回键 / 顶栏返回 → 回到进入前的 Tab（记住 `prevTab`） |
| 底栏高亮 | 进入 compose 时**不调用** `ui.tabbar()` → 高亮**停在进入前的 Tab**，不会全灭也不会错位 |

> ⚠️ **两个必踩的坑（都已实测确认）**
> 1. **不能复用 `data-action="post-open"`**：`js/post.js:353` 已绑定 `ui.on('post-open')` 打开**旧弹层编辑器**。顶栏发帖按钮必须用**新 action `compose-open`**，否则一次点击会触发两条链路（弹层 + 整页）。`post-open` 绑定保留不动（P2-2 草稿/定时能力留存）。
> 2. **`TG.onBackRequest()` 当前只处理 `overlay` 栈**（`js/core.js:879-890`），compose 是屏幕不是层 → 不加处理的话，在 compose 页按返回键会**直接走原生退出**。必须扩展（见下）。

**落地实现（最小改动）**

```js
// app.js —— 新增 3 个函数 + 2 个委托，不动 TABS
const TABS = ['discover', 'library', 'saved', 'me', 'circle'];   // compose 不在其中
let prevTab = 'discover';
let composeOpen = false;

function openCompose() {
  if (composeOpen) return;
  prevTab = TG.state.get('tab') || 'discover';
  composeOpen = true;
  TG.views.showScreen('compose');        // 只切 is-active，不改 state.tab
  TG.ui.topbar(TOPBAR.compose);          // 顶栏换成「发布故事 + 发布按钮」
  TG.ui.tabbar(prevTab);                 // 高亮停在原 Tab（不改也能保持，显式写更稳）
}
function closeCompose() {
  if (!composeOpen) return;
  composeOpen = false;
  TG.views.showScreen(prevTab);
  TG.ui.topbar(TOPBAR[prevTab]);
  TG.ui.tabbar(prevTab);
}
TG.ui.on('compose-open', openCompose);
TG.ui.on('compose-close', closeCompose);
TG.app = { go, boot, openCompose, closeCompose, isComposeOpen: () => composeOpen };
```

```js
// views.js —— 新增一个「只切屏幕、不动路由」的入口
function showScreen(name) {
  Object.keys(mounted).forEach(function (k) {
    const el = screen(k);
    if (el) el.classList.toggle('is-active', k === name);
  });
  if (name === 'compose' && mounted.compose === false) {
    mounted.compose = true;
    if (TG.compose) TG.compose.mount(screen('compose'));
  }
  const main = document.getElementById('mainScroll');
  if (main) main.scrollTop = 0;
}
TG.views.showScreen = showScreen;
```

```js
// core.js:879 onBackRequest —— 加 5 行，compose 优先于层栈
TG.onBackRequest = function () {
  try {
    if (TG.app && typeof TG.app.isComposeOpen === 'function' && TG.app.isComposeOpen()) {
      TG.app.closeCompose();
      return 'true';
    }
  } catch (err) { /* 交回原生退出逻辑 */ }
  try {
    var overlays = TG.state.get('overlay');
    if (overlays && overlays.length > 0 && TG.ui && TG.ui.stack) {
      TG.ui.stack.pop();
      return 'true';
    }
  } catch (err) { /* 同上 */ }
  return 'false';
};
```

**为什么用 `showScreen` 而不是 `activate(tab)` 或 `ui.stack.push('compose')`**

| 方案 | 否决理由 |
| --- | --- |
| `activate('compose')` | `activate()` 原本只在 `go()` 里调用，直接复用会让 `state.tab` 与 DOM 不一致；且 `saved`/`circle` 的 `update()` 订阅仍按 `state.tab` 判断，容易被误触发 |
| `ui.stack.push('compose')` | 需要把 `compose` 加进 `LAYER_NAMES`（`ui.js:400`）并新增 `#layer-compose` —— 但 PRD 明确「独立整页，非弹窗」，加进层栈会让 `lockScroll()` 冻结 `#mainScroll`，整页滚动失效；同时 `closeTop()` 会 `unlockScroll()` 把滚动位还原成进入前的值，与整页语义冲突（风险 R2） |
| **`views.showScreen(name)`** | ✅ 复用 `mounted` 做屏幕清单（不会漏），不改 `state.tab`（不影响 Tab 相关订阅），不动层栈（不冻结滚动） |

**屏幕容器与脚本**
- `index.html` 在 `#mainScroll` 内新增 `<section class="tg-screen" data-screen="compose" id="screen-compose">`（紧跟 `screen-circle`）；底部 `<script src="js/compose.js?v=<build>">` 插在 `js/circle.js` 之后、`js/splash.js` 之前（compose 依赖 circle 的 `prependTopic`，不依赖 splash）。
- `views.js`：`mounted` 增 `compose:false`（17 行）——**这个键必须加**，否则 `activate()` 遍历不到它，`#screen-compose` 永远拿不到 `is-active`（v3.0.14 同型事故，风险 R1）。但 `compose` **不进 `TABS`**，两者互不矛盾：`mounted` 是「屏幕清单」，`TABS` 是「底栏 Tab 清单」。
- 页面结构严格按 `ui-v4.html:960-976`：`.cp-canvas > .cp-sheet > (.cp-field 主题/.cp-input + .cp-rule + .cp-body + .cp-rule + .cp-tools) + .cp-cats/.cp-chips + .cp-note`。顶栏 `TOPBAR.compose = { mode:'title', title:'发布故事', actions:[{ icon:'i-check', action:'compose-publish' }] }` —— 但原型是蓝色文字按钮，故用 `ui.iconBtn` 的 `variant:'primary'` 扩展（新增 `ui.publishBtn()`，只产出 `.cp-publish`）。
- 分类 chip **不得硬编码原型那 4 个中文名**（`灵异事件/民间奇谈/亲身经历/未解之谜`）—— 实测站点 25 个圈子里**一个都不存在**。chip 数据源 = `getCircleTopCats`（实测返回 **8 个**热门圈：`53 网站事务`、`54 作者认证`、`64 民俗文化`、`91 诡事档案馆`、`92 恐怖映相馆`、`440 灵异求助`、`93 解梦`、`354 闲聊圈`），**文案与数量一律取站点原值**。全量名单与替代方案见**附件 3 `docs/site-circle-taxonomy.md`**。
  > **站点无 `default:true` 圈子**（25 个全 false）→ App **不得**自造默认分类。`compose` 默认无选中，提交前加第三道校验：「未选分类 → toast『请选择分类』+ 高亮 `.cp-chips`」。
  > 圈名单复用 `js/circle.js` 已有的 `loadCircles()` 结果（`TG.circle.circles()` 暴露即可），**发帖页不重复发请求**（P1-4）。
  > `getCircleTopCats` 失败 → chip 区显示「分类加载失败，点击重试」，**不显示任何硬编码兜底分类**。
- 提交链路：`TG.compose.submit()` → 三道校验（标题空 → 「请先填写主题」；正文空 → 「写点正文再发布吧」；**未选分类 → 「请选择分类」**）→ 300ms 内 `TG.circle.prependTopic(optimistic)` 同步置顶 + `toast('已发布到灵异圈')` + `go('circle')` → 后台 `insertCircleTopic({type:'say', circle:<id>, title, content})` 回包：成功则 `loadFeed(true)` 静默校正（新条目替换乐观项），失败则**移除乐观项 + toast「未发布成功，已存为本地草稿（仅本机可见）」**（PRD Q1 指定原文，禁止静默当成功）。
  > 该参数契约与现网 `js/circle.js:1165-1169` `submitPost()` **完全一致**，T03 直接复用，**不改代理、不改 Kotlin**。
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

#### F. 「从原型提取 → 写入项目」的具体做法（逐类复刻，非重新设计）

客户要求「布局必须和 ui-v4.html 一模一样」，所以**不允许凭视觉重画**，必须按下列四步搬。

**Step 1 · 按段落切取，不整体搬运**
原型是单文件 543KB，CSS 分散在多个「v4 增量」段落里，且**前面是 v2/v3 的 IG 样式、后面才是 FB 覆盖**（184 行 IG、315 行起 FB）。必须只抄 FB/CP 两段，否则会把作废的 IG 规则一起搬进来。

| 原型行区间 | 内容 | 处置 |
| --- | --- | --- |
| 172–177 | v2 初版 `.tabbar`（53px / `.icon{fill:currentColor}`） | ❌ 作废，**不抄** |
| 278–287 | v3 IG `.tabbar`（50px / `#737373` / `.icon.solid` 双态） | ❌ 作废，**不抄** |
| **315–316** | FB token 亮/暗 | ✅ 抄 |
| **318–325** | FB `.tabbar`（49px / 26px / 11px / `.solid{display:none!important}` / `.on` 不换填充） | ✅ 抄 |
| **331–332** | `.fb-title` / 顶栏搜索色 | ✅ 抄 |
| **334–360** | `.fb-search` / `.fb-tabs` / `.fb-feed` / `.fb-card*` / `.fb-media*` / `.fb-end` | ✅ 抄 |
| **363–384** | `.cp-publish` / `.cp-canvas` / `.cp-sheet` / `.cp-field` / `.cp-k` / `.cp-input` / `.cp-rule` / `.cp-body` / `.cp-tools` / `.cp-tool` / `.cp-hint` / `.cp-cats*` / `.cp-chip` / `.cp-note` | ✅ 抄 |
| 45 | `.site-mark{width:26px;height:26px}` | ✅ 抄（改挂到 `.tg-topbar__brand .site-mark`） |
| 436–446 | sprite symbol × 8 | ✅ 抄 |
| 481–487 | nav 结构 | ✅ 抄（改 `profile`→`me`、加 `data-action="tab"`、`class="on"`→`is-active`；**第 4 格 `compose`→`saved`、icon `#i-fb-compose`→`#i-fb-bm`**，见 §1.3-A 口径变更） |
| 902–997 | `fbPool` / `fbCardHtml` / `renderCircle` / `renderCompose` / `publishPost` | ⚠️ **只抄 HTML 结构与 CSS 类名，不抄 JS 逻辑**（原型读内存 `A[]`/`S.posts`，App 走真实 API） |

**Step 2 · selector 前缀隔离（避免与既有 `styles.css` 冲突）**

`styles.css` 已有 101KB、含 `.tg-*` 体系与多轮覆盖段。原型用的是**裸类名**（`.tabbar`、`.fb-card`、`.cp-chip`），直接粘进来会与既有 `.tab-*`/`.feed*` 命名空间打架，且可能被后续覆盖段（如 2878 行）再次改写。

做法：**统一加作用域前缀**，全部收进一个新增段：

```css
/* ===== 26.3 v3.1.0 · FB/CP 增量（真源 design/preview/ui-v4.html，勿手改数值） ===== */
.tg-app { /* 令牌 */ }
.tg-app.light { --fb-blue:#1877F2; /* … 315 行全量 */ }
.tg-app.dark  { --fb-blue:#1877F2; /* … 316 行全量 */ }

/* 底栏：原型 .tabbar → 项目 .tg-tabbar（沿用既有类名，不新增） */
.tg-tabbar { height:49px; border-top:1px solid var(--fb-divider); background:var(--fb-bar); }
.tg-tab    { color:#65676B; gap:2px; padding:0; min-height:44px; }
.tg-tab .icon { width:26px; height:26px; fill:none; stroke:#65676B; stroke-width:1.9; }
.tg-tab .tg-tab__label { font-size:11px; line-height:1.1; font-weight:400; }
.tg-tab.is-active { color:var(--fb-blue); }
.tg-tab.is-active .icon { stroke:var(--fb-blue); fill:none; }
.tg-tab.is-active .tg-tab__label { color:var(--fb-blue); font-weight:600; }

/* 信息流：原型 .fb-* 裸类 → 项目加 .tg-fb 作用域，杜绝全局泄漏 */
.tg-fb .fb-search { /* 334 行原值 */ }
.tg-fb .fb-card   { /* 343 行原值 */ }
/* … .fb-tabs / .fb-feed / .fb-card-* / .fb-media / .fb-end 同理 */

/* 发帖：原型 .cp-* → 项目加 .tg-cp 作用域 */
.tg-cp .cp-sheet  { /* 366 行原值 */ }
/* … 全部 .cp-* */
```

**三条隔离纪律**
1. **`.fb-*` / `.cp-*` 一律不裸用**，宿主元素加 `tg-fb` / `tg-cp` 容器类（`#screen-circle` 根 `div` 与 `#screen-compose` 根 `div` 各加一个）。这样即使将来站点/其它库引入同名类，也不会串。
2. **`.tabbar` 改成 `.tg-tabbar`**（复用项目既有类名），因为底栏是全局唯一元素，不需要作用域；但**必须同步改** 1621/2878 两处旧规则（见 §1.3-A 陷阱），否则旧的 10px/700 仍会盖上来。
3. **抄进来的每个数值后面标注原型行号注释**（`/* ui-v4:343 */`），评审时可直接对行，避免「看起来对了但数值被谁改过」。

**Step 3 · 结构照抄，绑定改造**

原型的 `renderCircle()` 用 `el.onclick = ...` 直接绑；项目用 `ui.on(data-action)` 事件委托（`js/ui.js` 统一 `document` 级委托）。因此：

- **结构 class 原样抄**，`data-*` 属性按项目约定改写（见 §2.4 接线表）；
- **不抄原型的事件绑定代码**，只把资源 id 挂上去；
- `#igSearch` / `#igTabs` 这类原型 id **不沿用**（`ig` 是 Instagram 时代遗产，会误导），改用 `circleSearch` / `circleTabs`。

**Step 4 · 逐类验收比对（复刻的证明方式）**

不只截图比对整页，要做**逐类计量比对表**（T01/T02 各出一份）：

| 原型类 | 关键数值 | 项目类 | 实测值（getComputedStyle） | 一致 |
| --- | --- | --- | --- | --- |
| `.tabbar` | `height:49px; border-top:1px solid #E4E6EB` | `.tg-tabbar` | 待填 | ☐ |
| `.tabbar button .icon` | `26×26; stroke-width:1.9; fill:none` | `.tg-tab .icon` | 待填 | ☐ |
| `.tabbar button span` | `11px; line-height:1.1` | `.tg-tab__label` | 待填 | ☐ |
| `.tabbar button.on` | `color:#1877F2`（**无填充切换**） | `.tg-tab.is-active` | 待填 | ☐ |
| `.fb-card` | `border-radius:8px; margin:0 8px 8px; padding:12px; box-shadow:none` | `.tg-fb .fb-card` | 待填 | ☐ |
| `.fb-card-img` | `aspect-ratio:3/2; object-fit:cover; border-radius:4px` | 同 | 待填 | ☐ |
| `.fb-tabs` | `height:44px; sticky; 选中 2px 下划线` | 同 | 待填 | ☐ |
| `.fb-ava` | `40×40; border-radius:9999px` | 同 | 待填 | ☐ |
| `.cp-body` | `min-height:220px; line-height:1.7; 15px` | `.tg-cp .cp-body` | 待填 | ☐ |
| `.cp-chip` | `min-height:44px; border-radius:9999px` | 同 | 待填 | ☐ |
| `.cp-tool` | `44×44; border-radius:9999px` | 同 | 待填 | ☐ |
| `.site-mark` | `26×26` | `.tg-topbar__brand .site-mark` | 待填 | ☐ |

**取实测值的方法**（不能用「看源码觉得对」）：
```js
// 真机/DevTools 控制台粘贴，输出上表「实测值」列
const probe = {
  'tabbar':      ['.tg-tabbar',        ['height','borderTopWidth','backgroundColor']],
  'tabIcon':     ['.tg-tab .icon',     ['width','height','strokeWidth','fill']],
  'tabLabel':    ['.tg-tab__label',    ['fontSize','lineHeight','fontWeight']],
  'tabActive':   ['.tg-tab.is-active', ['color']],
  'fbCard':      ['.fb-card',          ['borderRadius','padding','boxShadow','marginLeft']],
  'fbImg':       ['.fb-card-img',      ['aspectRatio','objectFit','borderRadius']],
  'cpBody':      ['.cp-body',          ['minHeight','lineHeight','fontSize']],
  'cpChip':      ['.cp-chip',          ['minHeight','borderRadius']],
  'siteMark':    ['.site-mark',        ['width','height']]
};
Object.entries(probe).forEach(([k,[sel,props]])=>{
  const el=document.querySelector(sel); if(!el) return console.log(k,'MISSING',sel);
  const cs=getComputedStyle(el);
  console.log(k, Object.fromEntries(props.map(p=>[p,cs[p]])));
});
```

---

## 2. 文件清单

> 约定：**新增** = 新文件；**改** = 改逻辑；**仅同步** = 只随 `npm run sync:web` 进 `web/`，源文件不动。

### 2.1 Web 层

| 文件 | 类型 | 关键改动点（函数 / 行号） |
| --- | --- | --- |
| `index.html` | 改 | · `9-12` meta：`tg-app-version=3.1.0`、`tg-app-version-code=30100`、`tg-asset-build=30100`· `22` 可见构建标记 `30100`· `24-59` sprite：新增 **8 个** symbol —— `#i-fb-home #i-fb-search #i-fb-feed #i-fb-compose #i-fb-user`（取自 ui-v4.html:436-442）、`#i-site-logo`（446）、`#i-cp-image`（443）、`#i-cp-hash`（444）· `86-88` 之后新增 `#screen-compose`· `94-110` tabbar 改 5 格：**发现/书库/灵异圈/收藏/我的**（`saved` 保留为第 4 格，`circle` 挪到第 3 格；**无 compose 格**），图标 `#i-fb-home / #i-fb-search / #i-fb-feed / #i-fb-bm / #i-fb-user`· `136-152` 脚本链：插 `js/badge.js`（`core.js` 后）、`js/compose.js`（`circle.js` 后）、`js/diag.js`（`update.js` 后）；所有 `?v=` 统一 `30100` |
| `styles.css` | 改 | · `17` `--tabbar-h:49px`· **底栏四处**：`1620` `.tg-tab .icon` 26px+`fill:none`+`stroke-width:1.9`、`1621` **与** `2878` `.tg-tab__label` 两处同步为 `11px`（后者是生效值，见 §1.3 陷阱）、`1624` **与** `2882` 选中字重 `700→600`、`1625` `.tg-tab.is-active .icon` 改 `stroke:var(--accent)`· 尾部**新增区段**：`--fb-*` 亮暗两套、`.site-mark`、`.tg-topbar__name--fb`、`.fb-search/.fb-tabs/.fb-feed/.fb-card*/.fb-media*/.fb-end`、`.cp-*`、`.diag-*`（诊断页）· **不动** `.tg-topic*`（阅读页/作者页相关故事仍用）、`2463-2537`、`2860-2895` 里除上述四处之外的主题覆盖段 |
| `js/ui.js` | 改 | · `569-575` `topbar()` brand 分支：前置 `site-mark`、支持 `c.nameClass`· `580-589` `tabbar()` **不变**（不再需要别名，`saved` 就是底栏格本身）· 新增 `publishBtn(b)`（只产出 `.cp-publish`，供 compose 顶栏）· `400` `LAYER_NAMES` **不改**（compose 是屏幕不是层；若误加成层会导致 `layer-compose` 取不到元素） |
| `js/views.js` | 改 | · `17` `mounted` 增 `compose:false`· **新增 `showScreen(name)`**（只切 `is-active` + 首次挂载 compose，**不改 `state.tab`、不动层栈**，见 §1.3-C）· `531-544` `update()` 无需改· `488-498` `activate()` **保持遍历 `Object.keys(mounted)`**（`compose` 键必须加，否则 R1 事故复发） |
| `app.js` | 改 | · `14` `TABS` **保持 `['discover','library','saved','me','circle']`，不加 `compose`**（加了 `go('compose')` 会改 `state.tab` 并让底栏去找 compose 格）· `23-30` **保留 `POST_ACTION`**（顶栏发帖按钮仍需要它），但 `action` 改为 **`compose-open`**（**不能用 `post-open`**，post.js:353 已占用）· `TOPBAR.compose = { mode:'title', title:'发布故事', actions:[{icon:'i-check', action:'compose-publish'}] }`· `TOPBAR.circle` 改 brand· `59-67` `go()` **不加 `TABBAR_ALIAS`**（已撤销）· `81-96` `bind()` 增 `ui.on('compose-open')` / `ui.on('compose-close')` / `ui.on('compose-publish')`，**不增 `tab-me`** |
| `js/circle.js` | 改 | · `361-395` `topicHTML` → `fbCardHtml`（保留 `data-action` 全量）· `398-418` `feedHTML` 改 `.fb-feed` + `.fb-end`· `425-452` `mount()` 改三段 + 搜药丸 DOM· `471-474` `renderBody()` 走 `visibleFeed()`· `504-507` `loadMore()` 增去重· 新增 `coverSeen` / `resetDedupe()` / `visibleFeed()` / `loadSegment()` / `switchSegment()` / `prependTopic()` / `patchVoteCard()`· `696-752` `renderTopicLayer()` **只改作者区与互动区 HTML**（保留正文三态与评论容器 `#cComments`）· `996-1018` `commentHTML` 作者名后插 `TG.badge.html()` 挂点· `1204-1244` `bind()` 增 `circle-bookmark` / `circle-seg`· **禁止改动**：`856-918 loadComments`、`947-965 normalizeComment`、`640-665 applyDetail`、`675-693 loadTopicDetail`、`759-762 safeOrderBy`、`926-935 handleCommentsFailure`、`1055-1096 submitReply`、`1099-1123 voteDetail` 的**数据语义** |
| `js/profile.js` | 改 | · `393-415` `badgesHTML()` 改为委托 `TG.badge.html(p,{site:'me'})`（签名不变）· `370-386` `verifyText()` 保留（badge 内部复用）· `501-530` `fetchRebirthCode()`：手动点击必带 `force=true`，取不到写「未获取」不写 `—`· `672` `site-saved` 入口不动（`tg:tab saved`） |
| `js/overlays.js` | 改 | · `119-168` `openAuthor(key)` 增第二形态 `openAuthorById(userId, payload)`；同一 `#layer-author`，按 `mode:'local'|'user'` 分支· 容器行为（右侧压栈、关闭留在原滚动位）复用现有 `ui.stack` |
| `js/post.js` | 仅同步 | 不改逻辑；`post-open` 入口从顶栏移除后编辑器仍可被 `TG.post.open()` 调起（P2-2 不接 UI） |
| `js/api.js` | 改 | · `24-34` `READ_ONLY_ENDPOINTS` **不动**（401 语义修复载体）· `350-368` `rebirthCode(force)` 不动· 新增 `diagReport(payload)`（`POST /api/diag`，`timeout:20000`）· 新增 `userPublic(id)`（他人资料补齐，失败**不**触发 `noteAuthLost`） |
| `js/badge.js` | **新增** | `TG.badge = { resolve(fields), html(fields, opts), COLORS }`。单点解析 `verify / verify_icon / user_title / lv / ip_area / desc / b2zy_badges`，五处共用。≈180 行。<br>⚠️ **等级 chip 必须显示「名称 + 编号」**（站点实测 `<span class="lv-icon user-lv b2-lv2"><b>通灵学士</b><i>lv2</i></span>`），即 `通灵学士 lv2`，**不能只显示 `LV.2`**；名称取 `author.lv.lv.name`，18 档色见附件 1 §3 |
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
| `android/.../proxy/DiagUploader.kt` | **新增（P0，不后置）** | COS v5 签名（`Mac("HmacSHA1")` 复刻 `scripts/cos-upload.py:38-72`）+ `HttpURLConnection` PUT + 元数据头；读 `update/diag.json`；未配置返回 `5030`。失败入 `queue/`。≈120 行 |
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
| `tests/v310_badge_parity_check.js` | **新增** | 五处 `TG.badge.html()` 输出文本与色值一致；18 档全命中、无 `topic-lv` 残留；暗色 18 档存在且对比度 ≥3:1 |
| `tests/v310_rebirth_stale_check.js` | **新增** | 转生码 S1/S2/S3 三态互斥、`fetchedAt` 为 13 位毫秒 |
| `docs/arch-v3.1.md` | **新增** | 本文 |
| `docs/site-badge-colors.md` | **新增** | 附件 1 · 站点取色表（P0-9 前置） |
| `docs/site-circle-taxonomy.md` | **新增** | 附件 3 · 圈子分类实测名单（P0-4 / D3 前置） |
| `site_probe/circle_cats.json` / `circle_topcats.json` | **新增** | 圈子接口落盘快照，供回归比对本附件 3 |
| `docs/api-diag-contract.md` | **新增** | 附件 2 · diag 契约（P0-8 前置） |
| `scripts/diag-fetch.py` | **新增** | 开发侧按 traceId/短哈希取回日志（只读） |
| `update/diag.example.json` | **新增** | COS 受限子账号配置模板（仓库内不含真密钥） |
| `docs/sequence-diagram.mermaid` / `docs/class-diagram.mermaid` | **新增** | 见 §3 / §4 |

### 2.4 功能接线表（原型 → App 事件委托）

> 客户要求「功能都在对应位置、无遗漏」。下表是**逐项穷举**：原型 `ui-v4.html` 里所有 `data-tab` / `data-e` / `data-act` / `data-open` / `data-cat` / 交互 `id` 共 6 类，全部落到 App 现有 `ui.on(data-action)` 委托或既有入口上，每项标注 **复用 / 新增 / 废弃**。
> 铁律：**原型的事件绑定代码一律不抄**（原型是 `el.onclick=…` 直绑内存数组，App 必须走 `ui.on` 委托 + 真实 API）。

#### 2.4.1 `data-tab`（底栏 5 格 · 位置已按客户定稿调整）

| 位次 | 原型（ui-v4:481-487） | 原型值 | App 值 | 处置 | 落点 |
| --- | --- | --- | --- | --- | --- |
| 1 | 发现 | `discover` | `discover` | **复用** | 键名不变 |
| 2 | 书库 | `library` | `library` | **复用** | 键名不变 |
| 3 | 灵异圈 | `circle` | `circle` | **复用（位次前移）** | 原型在第 3 位，App 原来在第 5 位 → **本轮挪到第 3 位** |
| 4 | ~~发帖~~ | ~~`compose`~~ | **`saved`** | **① 收藏格保留 ② compose 不作 Tab** | `saved` 沿用既有 `#screen-saved` + `mounted.saved`，图标 `#i-fb-bm`；**底栏不出现 compose** |
| 5 | 我的 | **`profile`** | **`me`** | **复用（键名不改）** | ⚠️ **原型叫 `profile`，App 内部叫 `me`**。按「不改内部路由键」约束，**保留 `me`**，仅 UI 文案「我的」 |

| 非 Tab 屏幕 | 入口 | 处置 | 落点 |
| --- | --- | --- | --- |
| `compose` 发帖页 | **顶栏动作**（`data-action="compose-open"`） | **新增（非 Tab）** | 见 §2.4.2 与 §1.3-C：不进 `TABS`、不进底栏高亮、不写入 `state.tab` |

**底栏点击链路（端到端，确认无断点）**

```
tap .tg-tab[data-tab=X]
  → data-action="tab"（index.html 每格都带）
  → ui.on('tab')（app.js:82-84）
  → TG.bus.emit('tg:tab', X)
  → app.js go(X)
      ├ TG.state.set({tab:X})
      ├ TABS 校验（discover/library/saved/me/circle —— compose 不在此列）
      ├ TG.views.mount(X) → activate(X) 遍历 Object.keys(mounted)
      ├ TG.ui.tabbar(X)                      ← 无别名，X 就是格子本身
      ├ TG.ui.topbar(TOPBAR[X])
      └ mainScroll.scrollTop = 0
```

**顶栏发帖链路（端到端，确认无断点）**

```
tap 顶栏发帖按钮 [data-action="compose-open"]
  → ui.on('compose-open')（app.js）
  → app.openCompose()
      ├ prevTab = TG.state.get('tab')          ← state.tab 不变
      ├ TG.views.showScreen('compose')         ← 只切 is-active + 首次 mount
      ├ TG.ui.topbar(TOPBAR.compose)           ← 「发布故事」+ .cp-publish
      └ TG.ui.tabbar(prevTab)                  ← 高亮停在原 Tab
返回 → TG.onBackRequest() 先判 compose → app.closeCompose() → showScreen(prevTab)
```

#### 2.4.2 `data-e`（灵异圈三段）

| 原型（ui-v4:935-943） | App 落地 | 处置 |
| --- | --- | --- |
| `data-e="foryou"` 为你推荐 | `data-action="circle-seg" data-seg="foryou"` | **新增** |
| `data-e="circle"` 灵异圈 | `data-action="circle-seg" data-seg="circle"` | **新增** |
| `data-e="hot"` 热门 | `data-action="circle-seg" data-seg="hot"` | **新增** |

> 原型用 `data-e` 是 IG 时代缩写；App 统一走 `data-action` 委托（`ui.on` 只认 `data-action`），故**必须改属性名**，不能照抄 `data-e` —— 否则点击无任何反应（这是最容易被漏掉的一处）。

#### 2.4.3 `data-open`（卡片进详情）

| 原型（ui-v4:919-925，10 处） | App 落地 | 处置 |
| --- | --- | --- |
| `.fb-card-title[data-open=id]` | `data-action="circle-open" data-id data-index` | **复用**既有 `circle-open` |
| `.fb-media[data-open=id]` / `.fb-media.noimg[data-open=id]` | 同上 | **复用** |

> 原型 `data-open` → `openReader(id)` 读内存 `A[]`；App 必须走 `circle-open` → `openTopicDetail(id, index)`，因为它承载了 3.0.18 的防串帖校验（`topicKey` 比对）与详情补拉（`getDataByTopicId`）。**照抄 `data-open` = 丢掉四项修复**。

#### 2.4.4 `data-act`（卡片互动栏）

| 原型（ui-v4:927-931） | App `data-action` | 处置 | 后端/存储 |
| --- | --- | --- | --- |
| `data-act="like"` | `circle-vote`（既有） | **复用** | `b2/v1/topicVote` |
| `data-act="comment"` | `circle-open`（既有，打开详情看评论） | **复用** | `getTopicCommentList` |
| `data-act="bm"` 收藏 | **`circle-bookmark`** | **新增** | 复用 `TG.data.toggleSaved()`（本地收藏，无新接口） |
| `data-act="more"` 更多 | `circle-more-menu` | **新增（仅示意）** | `toast('更多入口暂未开放')`，P2 |
| `data-act="open"`（发现页 tweet 卡，ui-v4 非 FB 卡） | `open-reader`（既有） | **复用** | 与本次无关 |
| `data-act="share"`（发现页 tweet 卡） | `share`（既有，`views.js:583`） | **复用** | 与本次无关 |

> `data-act="bm"` 原型调 `doBookmark(id, btn, true)` 写 `S.bookmarks`；App 必须走 `TG.data.toggleSaved()` + `TG.bus.emit('tg:bookmarks')`，才能与阅读页书签、收藏页列表三处同步（既有 `views.js:614-631` 机制）。

#### 2.4.5 `data-cat`（发帖分类 chip）

| 原型（ui-v4:972-980，5 处） | App 落地 | 处置 |
| --- | --- | --- |
| `.cp-chip[data-cat="灵异事件/民间奇谈/亲身经历/未解之谜"]` | `data-action="compose-cat" data-cat="…"` | **新增** |

> 原型点击直接切 `classList.toggle('on')`（原型类名）→ App 必须切 `is-active`（项目约定），且 `aria-checked` 同步（4 个 chip 是单选）。

#### 2.4.6 交互 `id`（原型直绑的元素）

| 原型 id（ui-v4:937/967-968/962-964） | App 替代 | 处置 | 原因 |
| --- | --- | --- | --- |
| `#igSearch` | `data-action="circle-search"` → `openSearch()` | **新增委托** | `ig` 是 IG 遗产；且 App 搜索走既有 `openSearch`（`overlays.js:87`） |
| `#igTabs` | 容器 id 改 `circleTabs` | **改名** | 同上 |
| `#cpTitle` | `id="cpTitle"` 保留 | **复用** | 无冲突，且原型/实现同名便于对照 |
| `#cpBody` | `id="cpBody"` 保留 | **复用** | 同上 |
| `#cpImg` / `#cpHash` | `data-action="compose-tool"` | **新增委托** | 原型 `onclick=toast(...)`；App 走委托 |

#### 2.4.7 既有能力接线（不得因改版断链）

| 能力 | 原入口 | 改版后入口 | 处置 | 验证 |
| --- | --- | --- | --- | --- |
| 发帖 → 整页 compose | 顶栏 `POST_ACTION`（除 circle 外 4 个 Tab） | **顶栏 `POST_ACTION` 保留，action 改 `compose-open`** → 打开 `#screen-compose` | **入口保留、指向改整页** | 点顶栏进整页；**`post-open` 不得被顶栏使用**（`js/post.js:353` 已占用，用了会同时开旧弹层） |
| 发帖（旧弹层编辑器 `TG.post.open()`） | `data-action="post-open"` | 无按钮触发（顶栏改用 `compose-open`） | **入口废弃，能力保留** | `TG.post.open()` 仍可调；`js/post.js` 的 `ui.on('post-open')` 绑定**不删** |
| 发动态（圈子面板） | `TOPBAR.circle` 的 `i-send / circle-post` | 移除（由顶栏 compose 替代） | **入口废弃，面板保留** | `TG.circle.openPost()` 仍可调，`layer-sheet` 代码不删 |
| 搜索 | 顶栏 `i-search / open-search` | 发现/书库保留 + 灵异圈新增 `.fb-search` | **复用** | 三处都能开 `openSearch` |
| 收藏页 | 底栏第 3 格 | **底栏第 4 格（`saved`）** | **保留，位次后移一位** | 点第 4 格直接进收藏，高亮正确；「我的 → 站点收藏」入口仍可用 |
| 灵异圈圈子切换 | `tg-circle__bar` 横条 | 三段中的「灵异圈」段 | **改造** | 段内按 4 分类拼接，等效原圈子切换 |
| 灵异圈登录门槛 | `renderBodyLogin()` | 不变 | **复用** | 未登录仍不空跑请求 |
| 阅读页 / 播放器 / 评论 / 签到 / 主题 / 节日 | — | 不变 | **不动** | 按 §8 回归清单验 |

#### 2.4.8 反向清单：原型里有、App 必须**不做**的

| 原型行为 | 为什么不做 |
| --- | --- |
| **原型底栏第 4 格放「发帖」（`data-tab="compose"`）** | **客户已定稿：底栏第 4 格是「收藏」**。发帖走顶栏动作。`compose` 不进 `TABS`、不被 `ui.tabbar()` 高亮、不写入 `state.tab` |
| 原型 `compose` 作为 `switchTab()` 的 Tab 分支（`ui-v4:1005`） | App 用 `views.showScreen('compose')` 切换，**不走 `go()`**（走 `go()` 会改 `state.tab` 并让底栏去找一个不存在的格子） |
| `S.liked / S.bookmarks / S.posts` 内存态（`fbCardHtml` 917 行） | App 有真实后端 + `TG.social.vote` 缓存 + `TG.data` 收藏存储；改用内存态会丢持久化与跨页同步 |
| `publishPost()` 只 unshift 内存（984-997） | 违反 Q1「必须真实落库」；App 走 `insertCircleTopic` |
| `toast('原型阶段：更多入口仅示意')`（952） | 文案必须改成正式中文，不能出现「原型阶段」 |
| `cp-hint` 文案「演示态 · 不保存」（969） | 改版后是真实发布，文案须改（成功「已发布」/ 失败「仅本机」） |
| 生成器 `data-page-node-id` 属性 | 设计工具产物，App 不需要，进包只会增大体积 |
| `<!--pnid:...-->` 注释 | 同上 |

---

**表覆盖率自查**：原型 6 类接线点（`data-tab` 5、`data-e` 3、`data-open` 10、`data-act` 6、`data-cat` 5、交互 id 5）**全部在下表出现**，无遗漏项；额外补了 2.4.7「既有能力迁移」与 2.4.8「反向不做」两张表，防「漏功能」与「多抄错功能」两个方向。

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

> **完整契约见附件 2 `docs/api-diag-contract.md`（含字段约束、失败码、COS 签名、离线队列、隐私白名单、开发侧取回脚本）。本节只留开工必需的最小摘要，避免两处漂移——以附件 2 为准。**

| 维度 | 结论 |
| --- | --- |
| 鉴权 | **不要求登录态**（故障者常登不进，要求登录会打穿 P0-8 场景）；靠「回环地址 + 同源 + 512KB 上限 + 每进程 20 次」四重限制。**日志必须无条件记 `auth.loggedIn` 与 `auth.tokenPresent`**（PRD 新增约束：否则无法判断是否登录态故障）；P0-8 新增第 ⑦ 条验收 = 未登录态一键上报成功的截图 + 日志内 `loggedIn:false` |
| 请求 | `POST /api/diag`，`application/json`，`Content-Length ≤ 524288`（**读体前**校验，防代理线程 OOM，同 Router.kt:160-165 已记的历史事故） |
| 响应 | `{code, message, data:{receiptId, receiptShort, traceId, localPath, bytes, sha256, remoteKey, remoteUrl, uploaded}}`。**`remoteKey` 必须是完整可读路径 `diag/<traceId>.json`**（主理人要求：便于在 COS 控制台按 traceId 直接找） |
| 回执 | `remoteKey = "diag/<traceId>.json"`；`receiptShort = sha256(remoteKey)[0..10]`（10 位 hex）。**哈希派生**而非随机 UUID——这样「按短哈希反查」可本地重算 key 完成比对，不需要任何服务端索引表（PRD 明确「不建公开索引」） |
| 落盘顺序 | ① 先原子落本地 `filesDir/diag/<traceId>.json`（`.tmp`→`rename`）+ `index.ndjson` + `prune(7d/1MB FIFO)` ② 再 PUT COS。**本地成功即不丢日志**，云端失败只降级文案（`uploaded:false`） |
| COS | 桶 `willow-1540374946` / 区 `ap-nanjing`（与 `scripts/cos-upload.py:28-30` 同桶）；key `diag/<traceId>.json`；ACL **private**；元数据 `x-cos-meta-trace-id` / `x-cos-meta-version-code` / `x-cos-meta-sha256` |
| **通道（决议）** | **不用预签名、不经过任何中转服务、3.1.0 必做（不后置 P1）**。链路固定为：WebView `fetch('/api/diag')` → 代理进程 → COS。**客户端永远不直连 COS**（WebView 里做不了也没必要） |
| 签名 | **直接复刻 `scripts/cos-upload.py:38-72` 的 COS v5 签名**（HMAC-SHA1），Kotlin 用 `Mac("HmacSHA1")` 照抄，**不引腾讯云 SDK**（省体积省依赖） |
| 密钥 | CAM 子账号，策略**只允许 `PutObject` 到 `diag/*` 前缀，显式禁止 `GetObject` / `DeleteObject` / `ListBucket`**；一对独立 `SecretId/SecretKey`，置于 `update/diag.json`（`.gitignore`），CI 从 secrets 注入。已评估：密钥会被逆向提取，但滥用上限 = 往 `diag/` 前缀灌垃圾，**动不了 APK 分发目录与 `version.json`**，可接受。<br>**⛔ 主账号密钥绝不进包：不得复用 `COS_SID` / `COS_SKEY`（CI 上传 APK / version.json 用的那对）——一旦泄露可读写删整个桶。** |
| 失败码 | `4001` 格式不合法 / `4002` 版本不兼容 / `4130` 过大 / `4290` 频繁 / `5001` 本地写失败 / `5021` 云端失败已存本地 / `5030` 云端未配置 |
| 离线队列 | **前端侧** `localStorage tg_diag_queue`，≤5 份，FIFO；只在用户再次点上报时重试；联网**只提示**「有 N 条待上报」，**不自动上传** |
| 隐私 | 前端 `sanitize()` + 原生 `DiagStore.sanitize()` **双重执行**；白名单见附件 2 §3.2；反向断言写进 `v310_diag_check.js` |
| 权限声明 | **无需新增**（COS 走 https，`INTERNET` 已有；`network_security_config` 只约束回环明文，不受影响） |

#### 3.2.1 与本次唯一的**返回值结构变更**（转生码 stale 标记）

PRD §6.0 指出：代理解析失败时把过期值以 **`ok:true, stale:true`** 返回，而 `js/api.js:350-362` 只取 `code` 字符串，**丢掉了 `stale/cached` 标记** → 旧码被当当前值展示。

**决定：改，且必须改。** 这是原则 A 的直接落地项。

| 侧 | 现状 | 目标 |
| --- | --- | --- |
| `Router.kt handleRebirthCode` | 失败时返回 `{code:"8167", stale:true}` 且 `ok:true`；取值靠 `REBIRTH_CODE_KEYS` 候选键（1573）+ `REBIRTH_HTML_PATTERNS`（1592/1600）正则兜底 + 30 分钟缓存（1556） | **删候选键猜测**；**不返回 ok:true 的过期值**。改成两种明确返回：① 取到当前值 → `{ok:true, code:"8167", stale:false, fetchedAt:<ts>}`；② 取不到 → `{ok:false, reason:'unavailable', message:'未获取', stale:<bool>, fetchedAt:<ts>}`（`stale` 仅在确有历史值时给，用于前端标注） |
| `js/api.js rebirthCode(force)` | `350-362` 把 `data.code` 取成字符串返回，`stale` 丢弃 | 透传 `{code, stale, fetchedAt}`；`force` 语义不变（手动点击必须 `force=1`） |
| `js/profile.js fetchRebirthCode()` | 有值就写 `rebirthCode`，取不到写 `—` | 三态：有当前值 → 显示原值；仅有过期值 → 显示原值 **+ 后缀「离线数据 · 更新于 HH:mm」**；都没有 → 显示 **「未获取」**（不是 `—`） |

> 为什么要动代理返回值：**不改结构就无法区分「当前值」与「过期值」**，前端无论怎么改都是猜。这是 PRD §6.0 点名的硬伤，属必改项，不是可选项。

#### 3.2.2 `fetchedAt` 的格式与单位（定稿）

**决定：`fetchedAt` = epoch 毫秒（13 位数字，`Long`）。不用 ISO8601。**

| 侧 | 表示 | 理由 |
| --- | --- | --- |
| 代理返回（JSON） | `"fetchedAt": 1767220203000` | 数字便于前端直接 `new Date(ms)`；跨时区不会因为字符串解析差异出错 |
| 前端存储 | 同上，原样存 `Long` | 不做格式转换，避免二次解析 |
| 前端展示 | `HH:mm`（**本地时区**，24 小时制，个位不补零可用 `9:05` 或补零 `09:05`——**定为一个**：**补零 `09:05`**） | 「离线数据 · 更新于 09:05」 |
| 取不到（无历史值） | `0` | 前端 `fetchedAt <= 0` 即视为无历史值，不显示时间后缀 |
| 展示逻辑 | `stale===true && fetchedAt>0` → 值 + 「离线数据 · 更新于 HH:mm」；`fetchedAt<=0` → 只显示「未获取」 | 三态互斥，不会出现「未获取 · 更新于…」这种自相矛盾 |

```js
// js/profile.js 展示层（唯一实现处）
function rebirthText(state) {
  if (state.code) {                                   // 有当前值
    return esc(state.code);
  }
  if (state.stale && state.fetchedAt > 0) {           // 仅有历史值
    const d = new Date(state.fetchedAt);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return esc(state.code || state.lastCode) + ' · 离线数据 · 更新于 ' + hh + ':' + mm;
  }
  return '未获取';                                     // 都没有
}
```

#### 3.2.3 stale 三态的可复现构造方法（QA 逐态截图用）

> 产品侧要求「stale 三态各一张截图」。下面三种构造**不依赖改代码**，QA 照做即可复现每一态。

| 态 | 期望 UI | 构造步骤（可直接执行） | 判定 |
| --- | --- | --- | --- |
| **S1 · 当前值** | 只显示 `8167` | ① 正常登录；② 进「我的」；③ 点转生码触发刷新（`?force=1`）；④ 同一时刻在浏览器看站点 `circle-people?id=<自己>` 的转生码 | App 值 **===** 站点当次值，且**无**「离线数据」后缀 |
| **S2 · 仅过期值（stale）** | `8167 · 离线数据 · 更新于 14:30` | ① 先联网刷新一次成功（把值缓存进本地/代理）；② `adb shell svc wifi disable && adb shell svc data disable`（或开飞行模式）；③ 杀掉 App 重进「我的」；④ 点转生码（此时站点不可达） | 显示**原值 + 灰字后缀 + 本地时间 HH:mm**；**不得**只显示裸值（那就是当前 `api.js` 的缺陷） |
| **S3 · 无任何值** | `未获取` | ① 清除 App 数据 `adb shell pm clear com.talkghost.reader`（或代理侧清 `REBIRTH_PREFS`）；② 登录后**立刻**断网，再进「我的」；③ 点转生码 | 显示 **「未获取」**；**不得**显示 `—`、`0`、空串、或任何自造值 |

**自动化补充**（写进 `tests/v310_rebirth_stale_check.js`）：用 vm 沙箱给 `api.rebirthCode` 喂三份代理响应（`{ok:true,code,stale:false,fetchedAt}` / `{ok:false,stale:true,fetchedAt}` / `{ok:false,stale:false,fetchedAt:0}`），断言 `profile.js` 输出文本分别为 `8167` / 含「离线数据 · 更新于」 / `未获取`，且**三态互斥**（不会同时出现两个后缀）。

### 3.3 徽章颜色映射表（已按站点 CSS 实测取色）

> **完整取色表见附件 1 `docs/site-badge-colors.md`。本节的表是它的落地形态，值必须与附件 1 逐字相同。**

#### 3.3.1 三条必须先接受的实测事实（推翻 PRD 现表述）

| # | PRD 现表述 | 实测 | 后果 |
| --- | --- | --- | --- |
| 1 | 等级 `lv0..lv9` / class `topic-lv1..lv9` | `topic-lv1/2` 是**评论层级**；真实等级是 **`b2-lv0..b2-lv17`（18 档）**，色值在 `<style id="b2zy-circle-levels">` | 照 `topic-lv*` 取色 → 等级色全错；只做 10 档 → lv10~17 无 color |
| 2 | 称号 tag「文本 + **底色/字色**」 | `.user-title` 只有 `color: rgb(0 0 0 / 31%)`，**无底色、无描边**（PM 已定为**硬口径，不豁免**） | 画成带底色 chip → 双端截图必判不达标。`profile.js` 的 `.tg-badge--title` 底色/描边**必须移除** |
| 3 | 「认证在**昵称后**」（PRD 原文） | 站点认证角标是 `.avatar-parent > span > i.b2-vrenzhengguanli{position:absolute; bottom:-5px; right:-5px}` → 落在**头像右下角**，不是昵称后的 chip | 按 PRD 放昵称后 → 位置错，P0-9 位置项不达标 |
| 4 | 认证「无独立色」 | `verify_icon` 真实值含 **`b2-color`** class（`.b2-color{color:#000000!important}`）→ 认证图标色 = **`#000000`** | 若不设色则继承父色，与站点黑色不一致 |

#### 3.3.2 等级色（18 档 · 逐字取自站点，禁止调色）

选择器对应：`.lv-icon.user-lv.b2-lvN i`（头像角标）与 `.author-lv.b2-lvN`（作者行 chip），**同色同表**。

```js
// js/badge.js · 真源 <style id="b2zy-circle-levels">（站点内联，带 !important）
// 实测 2026-12-10。18 档一个值都不许改，含 lv9/lv10 对比度不足 3.6/4.0 的两档（站点原样 = 原则 A）
TG.badge.COLORS.lv = [
  ['#E7C6D8','#4D2638'], ['#D8BFD8','#5D3A5D'], ['#008B8B','#FFFFFF'], ['#7FFFAA','#1F5C3A'],
  ['#ADFF2F','#355A00'], ['#556B2F','#FFFFFF'], ['#FFFF00','#5A4A00'], ['#FFD700','#5A4200'],
  ['#8B4513','#FFFFFF'], ['#FF4500','#FFFFFF'], ['#FF0000','#FFFFFF'], ['#006400','#FFFFFF'],
  ['#20B2AA','#003F3C'], ['#AFEEEE','#14515A'], ['#4169E1','#FFFFFF'], ['#8A2BE2','#FFFFFF'],
  ['#FF69B4','#5C1738'], ['#8F1D18','#FFFFFF']
];
```

#### 3.3.3 认证与称号（PM v1.3 已定为硬口径）

```js
// 认证：色 = #000000（.b2-color），位置 = 头像右下角（不是昵称后）
TG.badge.COLORS.verify = { bg: 'transparent', fg: '#000000', border: 'transparent' };

// 称号：无底色、无描边、12px、31% 黑。PM §6.4 E2 为硬口径——出现底色/描边即判不通过
TG.badge.COLORS.title  = { bg: 'transparent', fg: 'rgba(0,0,0,.31)', border: 'transparent', size: '12px' };
```

| 项 | 站点实测 | App 实现 | 验收 |
| --- | --- | --- | --- |
| 认证位置 | `.avatar-parent > span > i{position:absolute; bottom:-5px; right:-5px}` | `.tg-avatar{position:relative}` + `.tg-avatar__verify{position:absolute;bottom:-5px;right:-5px}` | 截图：角标在**头像右下角**，不在昵称后 |
| 认证色 | `#000000`（`.b2-color`） | `--badge-verify-fg:#000000` | 取色器抽查 |
| 认证字形 | 字体 glyph（`b2-vrenzhengguanli`） | App 线性对勾 SVG | **不判字形**（PM §6.4 E1 豁免）+ 落 `unknown-badge-class` 日志 |
| 称号色/底 | `rgba(0,0,0,.31)` / **无底色无描边** | 同上，`12px`，单行截断 | **出现底色或描边即不通过**（硬口径，无豁免） |
| 称号在列表处的色 | `.post-user-name .user-title` 只做 1 行截断，**继承父色** | 列表作者行的称号不覆写色值，跟随宿主 `--fb-text-2` | 截图对比父色 |
| 暗色 | 站点无逐类参照（用整页滤镜反相） | PM §6.4 E3：暗色只验**可读性**，不验逐色；逐色比对只在亮色做 | 暗色截图肉眼可读即通过 |

> **认证展示位要在五个位置都改**：原 PRD 说"昵称后 chip"，实际站点是头像角标。若某处（如评论行）头像太小放不下角标，**降级为不显示角标 + 保留认证文案**，不要硬塞成昵称后的 chip（位置含义不同）。

#### 3.3.4 降级与凭据（PRD Q3 唯一允许的豁免路径）

```js
TG.badge.fallback = {
  verify: { bg:'transparent',        fg:'var(--jade)',     border:'var(--jade)' },
  title:  { bg:'transparent',        fg:'var(--text-2)',   border:'transparent' },
  lv:     { bg:'var(--surface-2)',   fg:'var(--text-2)',   border:'var(--line-strong)' }
};
// 任何命中 fallback 的解析，必须留一条日志作为豁免凭据：
TG.diag.log({ source:'ui', name:'unknown-badge-class',
              message:'未收录徽章 class: '+cls, fingerprint:'ubc-'+cls, repeatCount:1 });
```

#### 3.3.5 五处同源（同值同色由单一出口保证）

`TG.badge.html(fields, opts)` 是唯一出口，五处调用点：

| # | 展示位 | 文件 / 函数 | 备注 |
| --- | --- | --- | --- |
| 1 | 信息流作者行 | `circle.js` `fbCardHtml()` `.fb-meta` 后 | 等级 chip + 认证 + 称号 |
| 2 | 帖子详情作者区 | `circle.js` `renderTopicLayer()` `.tg-ctopic__meta` 后 | 同上 |
| 3 | 评论行 | `circle.js` `commentHTML()` 作者名后 | 同上 |
| 4 | 作者层徽章行 | `overlays.js` `openAuthorById()` | 同上 |
| 5 | 我的页徽章行 | `profile.js` `badgesHTML()`（委托 `TG.badge.html`） | 签名不变 |

**铁律**：除 `js/badge.js` 外，任何文件**不得**手写 `tg-badge--verify` / `tg-badge--title` / `tg-badge--lv` 的构造逻辑。`v310_badge_parity_check.js` 用 `grep` 断言这一点。

#### 3.3.6 暗色口径（需产品确认，附件 1 §7 C-3）

站点暗色是**整页 CSS 滤镜**（`html.b2dm-dark{filter:invert(1) hue-rotate(180deg)}`），等级色会整体反相（红→青）。App 是真暗色 token 体系，**不复刻滤镜反相**。建议明确：暗色沿用同一组 18 档色，P0-9 暗色截图项豁免「滤镜反相」比对。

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
| **T01** | 底座：底栏 5 格（**发现/书库/灵异圈/收藏/我的**）+ 品牌标 + FB/CP 令牌 + `#screen-compose` 骨架与顶栏入口 | `index.html`、`styles.css`、`js/ui.js`、`app.js`、`js/views.js`、`js/core.js`（`onBackRequest` 加 compose 分支） | — | P0 |
| **T02** | 灵异圈 FB 信息流：单列卡 + 三段 + 封面全局去重 + 局部重绘 | `js/circle.js`、`styles.css`（新增段）、`tests/v310_feed_dedupe_check.js`、`tests/v310_tabbar_check.js` | T01 | P0 |
| **T03** | 发帖整页（**顶栏入口**）：`js/compose.js` + 真实落库 + 乐观置顶/失败撤回 | `js/compose.js`（新增）、`js/circle.js`（仅 `prependTopic`/`replaceLocal`/`removeTopic`）、`index.html`（script 标签）、`tests/v310_compose_check.js` | T01, T02 | P0 |
| **T04** | 资料一致性：`js/badge.js` 单点解析（**18 档色，见附件 1**）+ 作者层他人公开资料 + 转生码去猜测/stale 结构 | `js/badge.js`（新增）、`js/profile.js`、`js/overlays.js`、`js/api.js`、`android/.../Router.kt`、`tests/v310_badge_parity_check.js` | T01（+ T02 的挂点契约）· **前置物：附件 1 已就绪** | P0 |
| **T05** | 诊断日志 + COS 回传 + 发布前验证闭环 | `js/diag.js`（新增）、`android/.../DiagStore.kt`（新增）、`android/.../DiagUploader.kt`（新增）、`android/.../Router.kt`（`/api/diag`）、`index.html`、`js/api.js`、`android/app/build.gradle`、`update/version.json`、`update/diag.json`(gitignore)+`update/diag.example.json`、`scripts/diag-fetch.py`（新增）、`scripts/preflight.sh`（新增）、`tests/v310_diag_check.js` | T01 · **前置物：附件 2 已就绪 + 受限子账号密钥就位** | P0 |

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
| **T01** | 底栏变 5 格 FB 样式（49px/26px/11px/`#1877F2`），顺序 **发现/书库/灵异圈/收藏/我的**（第 4 格收藏、无发帖格）；顶栏发帖按钮能进一个空的 `#screen-compose`（可进可出、返回键能回原 Tab、不白屏）；发现页与灵异圈顶栏出现红色图形标（飞行模式仍在）；暗色切换无白块 | · `node tests/circle_tab_visibility_check.js`（5 Tab 都能 `is-active`）· `node tests/v310_tabbar_check.js`（断言 `saved` 是第 4 格、**无 `compose` 格**）· `node tests/bug8_back_nav_check.js`（compose 页返回键回原 Tab，不是退出 App）· 量取 375×812 截图：栏高/图标/标签三项 |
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
| **R13** | **等级色整张取错**：按 PRD 字面去找 `topic-lv1..lv9`，但那是评论层级样式；真实等级是 `b2-lv0..17` | PRD v1.2 原文写错（已实测纠正，见附件 1 §0）；且 `b2-lv*` 色只在站点**内联** `<style id="b2zy-circle-levels">` 里，外链 CSS 查不到 | ① 只认附件 1 §3 的 18 档表，**不自行搜色**；② T04 验收先跑 `v310_badge_parity_check.js` 断言 18 档全命中、无 `topic-lv` 残留；③ 未收录 class 必须落 `unknown-badge-class` 日志 |
| **R14** | 称号画成带底色 chip → 双端截图一比就判「颜色不一致」 | 站点 `.user-title` 实测无底色无描边（仅 31% 灰字），而 App 现有 `.tg-badge--title` 带描边 | ① 按附件 1 §4 改成 `rgba(0,0,0,.31)` 灰字、去描边；② 若产品侧坚持 chip 观感，须先拿到 PRD 书面豁免，否则不要动；③ P0-9 截图比对项里单列「称号」一行，避免被整页近似掩盖 |
| **R15** | 照抄原型的 `data-e` / `data-open` / `data-act` 属性名 → 点击**完全没反应** | App 的事件委托只认 `data-action`（`ui.on`），原型是 `el.onclick` 直绑；属性名不同就等于没绑 | ① 严格按 §2.4 接线表逐项改写属性名；② T02 验收加「点击探针」：对三段/标题/大图/三栏各点一次，断言 `TG.state` 或 DOM 有预期变化；③ 代码评审禁止出现 `data-e=` / `data-open=` / `data-act=` |
| **R16** | `data-index` 在去重过滤后错位 → 点赞/进详情**串到别的动态**（3.0.18 防串帖修复被绕过） | 原型是全量内存数组无过滤；App 有 `visibleFeed()` 过滤 + 分页，下标必须映射回原始 `feed.list` | ① 视图项挂 `origIndex`，`circle-vote` 传 `origIndex`，`topicFromCard` 用 `origIndex` 取；② `openTopicDetail` 仍做 `topicKey` 比对（双保险）；③ `v310_feed_dedupe_check.js` 断言「过滤后每项的 `origIndex` 指向的 `feed.list[origIndex].topic_id` 与自身相同」 |
| **R17** | COS 主账号密钥被打进 APK → 泄露即可读写删整个桶（含 APK 分发目录与 `version.json`） | 附件 2 §5.2 已判定；内置密钥是唯一可行通道（预签名服务需改站点，被约束禁止） | ① **只允许受限子账号**（`PutObject diag/*`，无 List/Get/Delete）；② `update/diag.json` 进 `.gitignore`，仓库只留 `diag.example.json`；③ §7.1 加一条「解包后 `assets/public/update/diag.json` 的 sid 不得等于 CI 主账号 SID」断言；④ 日志本身不含正文/凭证（附件 2 §3.2）作为兜底 |
| **R18** | **卡片大图会整批消失**：照原型写 `a.img`、照 PRD 写 `t.images[0]` —— 但真实 payload 里这两个字段都不存在（图片只在 `attachment.image[]`，且首屏 11 条全空） | 原型跑的是内存假数据 `D.arts[]`，每篇都带 `img`；真实站点 `type:"say"` 动态无配图。设计与实现双方都容易默认「反正有图」 | ① `coverOf()` 从 `attachment.image[0]` 取，**禁止**用 `author.cover` / `circle.icon` 顶替；② 无封面走 `.fb-media.noimg` 首字块；③ 去重器仅对非空 URL 生效，空封面按 `topic_id` 去重；④ T02 验收必须先跑一次**真实取数**，把「有图/无图条数」写进报告，不能只验本地 mock |
| **R19** | **内容覆盖度下降**：为凑大图而用 `author.cover` 当封面 → 去重器把同一作者的多条动态全去掉，用户感觉「内容变少了」 | 若实现方为过 P0-3「去重证明」而抓 `author.cover`，能同时满足「无重复」却牺牲内容量，验收看不出、用户会报 | ① 封面只认 `attachment.image[0]`；② 去重单元是**封面 URL**，不是作者 id；③ `v310_feed_dedupe_check.js` 加反向用例：喂 3 条同作者不同封面的数据，断言 **3 条都在**（证明确实按 URL 而非按作者去重） |
| **R20** | **顶栏发帖按钮用了 `post-open` → 一次点击同时开「旧弹层」+「整页」** | `js/post.js:353` 已绑定 `ui.on('post-open')` 打开旧编辑器；顶栏若沿用 `POST_ACTION` 原来的 action 名，两条链路都会触发，用户看到一个整页 + 一个盖在上面的弹层 | ① 顶栏发帖按钮一律用 **`compose-open`**；② `post-open` 绑定**保留但不被任何按钮触发**（P2-2 能力留存）；③ T01 验收断言 `grep -c 'action="compose-open"' index.html` = 1 且顶栏无 `post-open`；④ 点击探针：点一次只出现 `#screen-compose`，`#layer-sheet` 不出现 |
| **R21** | **compose 按返回键直接退出 App**：`TG.onBackRequest()`（`js/core.js:879-890`）只处理 `overlay` 栈，compose 是屏幕不是层 → 返回键走到原生退出逻辑 | 这是「屏幕 vs 层」的语义差；v3.1 新增屏幕时最容易漏 | ① `onBackRequest` 最前面加 compose 分支（§1.3-C 已给 5 行代码），**先判 compose 再判层栈**；② `tests/bug8_back_nav_check.js` 加用例：打开 compose → 按返回 → 回原 Tab 且**不退出**；③ 若 compose 内部还有未提交内容，返回时给一次「放弃编辑？」确认（可选，P1） |
| **R22** | **底栏第 4 格改回收藏后，旧设计残留**：`TABBAR_ALIAS`、`TOPBAR.saved` 的返回按钮、`ui.on('tab-me')` 都是为「收藏收进我的页」写的，若一并实现会造成双入口/高亮错乱 | 方案在 3 天内改过两次（compose 格 → 收藏格），实现者可能按上一版动工 | ① 这三处**全部不实现**（§1.3-A 第 4 条已撤销）；② T01 验收断言 `grep -c TABBAR_ALIAS app.js` = 0、`grep -c "tab-me" app.js` = 0；③ 底栏第 4 格点进去是收藏列表，不是「我的」 |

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
| 5.1 | 5 个 Tab 依次切换 | **发现/书库/灵异圈/收藏/我的** 全部有内容，`is-active` 正确，无空白屏；**底栏无「发帖」格** |
| 5.2 | 底栏量取 | 栏高 49px、图标 26px、标签 11px、选中 `#1877F2` 描边无填充、未选中 `#65676B`、**第 4 格「收藏」**（顺序：发现/书库/灵异圈/收藏/我的） |
| 5.3 | 灵异圈信息流 | 单列白卡 8px 圆角零阴影、三段蓝字蓝下划线、`共 N 张不同封面`；`img src` 列表无重复（导出 URL 清单）。<br>⚠️ **首屏出现 11 张「首字占位」卡是合法结果**（站点真实数据 `attachment.image=[]`）——**不得据此判失败**；有 `attachment.image[0]` 的条目才需渲染 3:2 大图 |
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

### 7.7 每批最小可验证集（按批验收 · 不接受一次性交付一大坨）

> 主理人按批验收的口径。**每批必须自己跑绿了再交**；任一项红 → 本批不通过，不进下一批。
> 「必绿」= 硬门槛；「截图」= 必须交的图；「禁红」= 允许有已知问题但不得新增红。

#### T01 · 底座（底栏 5 格 / 品牌标 / 令牌 / compose 骨架 + 顶栏入口）

| 类别 | 内容 |
|---|---|
| **必跑测试** | `node tests/circle_tab_visibility_check.js`（5 个 Tab 都能 `is-active`）· `node tests/v310_tabbar_check.js`（**断言第 4 格是 `saved`、底栏无 `compose`**）· `node tests/bug8_back_nav_check.js`（**compose 页返回键回原 Tab**）· `node tests/bugfix_3018_check.js` + `circle_vote_check.js`（**基线守卫，必绿**） |
| **必绿断言** | ① `--tabbar-h === 49px`（`getComputedStyle`，不是看源码）② `.tg-tab .icon` = `26×26`、`stroke-width:1.9`、`fill:none` ③ `.tg-tab__label` = `11px`（**1621 与 2878 两处都改，用计算值验证**）④ 选中态 `color === rgb(24,119,242)` 且 `.icon` 的 `fill` 仍为 `none`（**证明无填充切换**）⑤ `mounted.compose === true`（屏幕清单要有）**且** `TABS.indexOf('compose') === -1`（Tab 清单不得有）⑥ `LAYER_NAMES.indexOf('compose') === -1` ⑦ 进入 compose 后 `TG.state.get('tab')` **仍是进入前的 Tab**（未被改成 `compose`）⑧ 底栏第 4 格 `data-tab === 'saved'`、图标 `<use href="#i-fb-bm">`、页面里**不存在** `data-tab="compose"` 的按钮 ⑨ `index.html` 里 `tg-asset-build`/`tg-app-version-code`/`?v=` **三处全为 30100**，`tg-app-version` = `3.1.0` |
| **必交截图** | ① 底栏 375×812 特写（5 格，第 4 格「收藏」）② 发现页顶栏品牌标（亮色）③ 灵异圈顶栏品牌标（亮色）④ **飞行模式下的品牌标**（证明零外部引用）⑤ 暗色首页（**无白块**）⑥ 空 `#screen-compose`（顶栏进入，可进可出、不白屏、**底栏高亮仍停在原 Tab**） |
| **禁红** | 阅读页 / 播放器 / 书库 / 收藏 / 我的 —— 5 页各截一张，与 **3.0.19** 对比**不得新增视觉差异** |
| **失败即回退** | 底栏高度 / 标签字号 / 图标尺寸任一不符 → 回查 §1.3-A 陷阱（双定义），不要改设计值 |

#### T02 · 灵异圈 FB 信息流

| 类别 | 内容 |
|---|---|
| **必跑测试** | `node tests/v310_feed_dedupe_check.js` · `node tests/circle_feed_parse_check.js`（**先修掉它的假红**，见 §8.2 注）· `node tests/circle_detail_load_check.js` · `node tests/circle_comments_check.js` · `node tests/circle_comment_check.js` · `node tests/bugfix_3018_check.js` |
| **必绿断言** | ① 渲染的 `img src` 列表**无重复**（导出清单）② 相邻两卡封面必不同 ③ **同作者 3 条不同封面 → 3 条全在**（证明按 URL 而非按作者去重）④ 无封面条目走 `.fb-media.noimg` 首字块 ⑤ `data-index` 映射：`feed.list[origIndex].topic_id === 该卡 data-id` ⑥ `orderBy` 恒为 `DESC`（不得出现 `new`）⑦ 同详情 5s 内重复进入 → 请求数 0 |
| **必交截图** | ① 信息流全屏（三段可见）② 卡片特写（8px 圆角、零阴影、3:2、三栏互动）③ 三段各一张（选中蓝字 + 2px 下划线）④ 断网卡片（首字占位块，非假封面）⑤ 底部 `.fb-end`「共 N 张不同封面」⑥ **真实取数报告**：有图/无图条数（对应 A-3，见 §9） |
| **禁红** | 详情层（正文/作者/时间齐全，非「匿名」非「(无正文)」）· 评论列表（非骨架屏 + 二级回复）· 点赞乐观反馈 |
| **失败即回退** | 评论/详情任一红 → 立刻查是否误改 §8.1 的「禁止改动函数」，**不要**从渲染层找原因 |

#### T03 · 发帖整页

| 类别 | 内容 |
|---|---|
| **必跑测试** | `node tests/v310_compose_check.js` · `node tests/circle_tab_visibility_check.js` · `node tests/bugfix_3018_check.js` |
| **必绿断言** | ① 三道校验各自触发（标题空 / 正文空 / **未选分类**）② `insertCircleTopic` 参数 = `{type:'say', circle:<数字id>, title, content}`，且 `circle` 来自 `getCircleTopCats`（**不是硬编码 4 个名字**）③ chip 数量/文案 === 站点 `getCircleTopCats` 返回值 ④ 无 `default` 圈子时**初始无选中** ⑤ 乐观项 300ms 内出现在 `feed.list[0]` ⑥ 失败 → 乐观项被移除 + 文案为「未发布成功，已存为本地草稿（仅本机可见）」**原文** |
| **必交截图** | ① 空态（两条提示各一）② 有内容态 ③ chip 选中态（蓝描边 + `--fb-blue-weak` 底）④ 发布成功：**App 新卡 / 站点灵异圈同一条 并排** ⑤ 失败态（本地草稿文案）⑥ 暗色发帖页 |
| **禁红** | `post.js` 旧编辑器仍可被 `TG.post.open()` 调起（P2-2 能力不丢）· 顶栏**无**第二个发帖按钮 |
| **失败即回退** | 若「站点灵异圈看不到这条」→ 先验 `circle` id 是否真实（附件 3），**不要**改回 `createPost` |

#### T04 · 资料一致性（徽章 / 作者层 / 转生码）

| 类别 | 内容 |
|---|---|
| **必跑测试** | `node tests/v310_badge_parity_check.js` · `node tests/v310_rebirth_stale_check.js` · `node tests/bugfix_3018_check.js`（G 项）· `cd android && gradlew :app:testDebugUnitTest` |
| **必绿断言** | ① 18 档等级色**全命中**、**无 `topic-lv` 残留** ② 五处 `TG.badge.html()` 对同一 `fields` 输出**字符串全等** ③ 除 `js/badge.js` 外**无**手写 `tg-badge--verify/title/lv` ④ 称号**无底色无描边**（硬口径）⑤ 认证角标在**头像右下角**（`position` 计算值 = `absolute`，`bottom/right` = `-5px`）⑥ 未收录 class → 必落 `unknown-badge-class` 日志 ⑦ 转生码三态互斥（S1/S2/S3）⑧ `fetchedAt` 为 13 位毫秒 |
| **必交截图** | ① 站点主页 vs App「我的」**并排**（转生码/认证/称号/简介/IP 逐项打勾）② **五处一致 5 连截**（作者行/详情/评论行/作者层/我的）③ 作者层缺字段降级态 ④ 转生码 **S1/S2/S3 各一张** |
| **禁红** | 签到（不重复加分）· 主题切换（≤200ms）· 作者层关闭后**留在原滚动位** |
| **失败即回退** | 称号出现底色/描边 → 直接判不通过（PM 硬口径，无豁免）；等级色错 → 查是否又按 `topic-lv*` 取色（附件 1 §0） |

#### T05 · 诊断日志 + 出包验证

| 类别 | 内容 |
|---|---|
| **必跑测试** | `node tests/v310_diag_check.js`（含**反向断言**：喂含 `password`/`token`/`verify_code`/JWT 的样本，断言输出**一个都不存在**）· `node tests/bugfix_3018_check.js` · `bash scripts/preflight.sh`（§7.6） |
| **必绿断言** | ① `traceId` 匹配 `^tg31-\d{14}-\d{5}-\w{4,8}$` ② 环形缓冲 ≤200 条 / 1MB / 7 天 FIFO ③ 队列 ≤5 份、联网**只提示不上传** ④ `receiptShort === sha256("diag/<traceId>.json")[0..10]` ⑤ `remoteKey` === `diag/<traceId>.json` ⑥ 日志含 `auth.loggedIn` 与 `auth.tokenPresent` ⑦ **解包后 `assets/public/update/diag.json` 的 `sid` ≠ CI 主账号 `COS_SID`** |
| **必交截图** | ① 诊断日志页（traceId 可复制 + 错误条数 + 构建标记）② **上传成功回执短哈希 + COS 目录 `diag/<traceId>.json` 对象并列** ③ 断网入队「有 N 条待上报」④ **未登录态上报成功 + 日志内 `loggedIn:false`**（P0-8 第 ⑦ 条）⑤ 发送前「查看内容」预览 ⑥ 抽检一屏无明文凭证 |
| **必绿（全量）** | **§7.1–7.5 全部为绿**，`preflight.sh` 输出 `PREFLIGHT OK` |
| **失败即回退** | `5021/5030`（云端未配置/失败）**不算失败**（本地已成功），但 UI 文案必须显示「已存本地」而非「已上报」 |

#### 批间公共门槛（每批都要）

```bash
# 1) 基线守卫：8 项修复一项都不许退
node tests/bugfix_3018_check.js
# 2) 三处副本一致性（js / web / android assets）
node tests/circle_comment_check.js   # 内含 sha256 x3 断言
# 3) 语法与体积
node --check js/circle.js && node --check js/compose.js && node --check js/badge.js && node --check js/diag.js
find js -size 0 -name '*.js'   # 必须无输出
# 4) 版本三源一致
grep -o 'tg-asset-build" content="[0-9]*"' index.html
grep -o 'tg-app-version" content="[^"]*"' index.html
grep -E 'versionCode|versionName' android/app/build.gradle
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
node tests/circle_feed_parse_check.js    # 列表解析不被 FB 卡片重写破坏（注意：该用例当前是假红，见下）
node tests/circle_tab_visibility_check.js# 5 Tab（含 compose）都能 is-active
node tests/bug8_back_nav_check.js        # 返回键：层回退 / compose 屏幕回退
node tests/v310_feed_dedupe_check.js     # 新增：去重
node tests/v310_tabbar_check.js          # 新增：底栏 5 格 / LAYER_NAMES 不含 compose
node tests/v310_compose_check.js         # 新增：发帖三态
node tests/v310_badge_parity_check.js    # 新增：五处同色 + 18 档 + 无 topic-lv 残留 + 暗色对比度
node tests/v310_rebirth_stale_check.js   # 新增：转生码 S1/S2/S3 三态互斥 + fetchedAt 13 位毫秒
node tests/v310_diag_check.js            # 新增：日志格式/上限/脱敏（含反向断言）
cd android && gradlew :app:testDebugUnitTest   # Kotlin：JsonUtil / PageParser / Router
```

#### ⚠️ `circle_feed_parse_check.js` 是**假红**，T02 开工前必须处理（QA 实测结论）

我在 2026-12-10 21:00 跑基线时它失败，定性为**测试设计缺陷，不是代码回归**：

- 用例 `circle_feed_parse_check.js:198` 断言首条必须是作者「猫廿叁」、标题「记录」、圈子「解梦」、`topic_id=131015`；
- 但 `site_probe/topiclist.json` 被于 21:00 **重新抓取**，站点首页已换批：现在首条是「翔哥 / 随笔 记一次调酒经理 / 随笔收录 / 131686」；
- **前一条断言「渲染 11 张卡」是通过的** → 解析逻辑没问题，只是把**站点可变内容**写死成了不变量。

| 处置 | 做法 |
| --- | --- |
| **不要** | 不要为了让测试变绿去改 `circle.js` 的解析逻辑 —— 那会把真 bug 引进来 |
| **要** | 把断言改成**结构性不变量**：① 渲染条数 === 数据条数 ② 每条 `author.name` 非空且非「匿名」 ③ `topic_id` 互不重复 ④ 每条 `circle_name` 非空 ⑤ `time` 可解析 |
| **同时** | 该用例的 `countArticles()` 找的是 `class="tg-topic"`，T02 换成 `.fb-card` 后**必然归零** → T02 必须同步改选择器（这不是回归，是改造预期），并在注释里写明「结构随 v4 变更」 |

> 结论：**3.0.18 的 8 项修复经 QA 实测全部有效**（`circle_comment_check` 11/11 含 3 组反向用例、`circle_comments_check` 7 组、`circle_detail_load_check` 7 组、`circle_tab_visibility_check`、`bugfix_3018_check` 全绿；`circle.js` 三处副本 sha256 = `71097ac9…` 一致）。唯一失败项是上述假红。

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

## 9. 决议与残余项

> PRD v1.3 + 主理人已拍板全部关键决策。**本节只列「已定」与「仍未闭环」**，避免实现者以为还需要等回复。

### 9.1 已定（不要再问，直接执行）

| # | 事项 | 决定 | 依据/落点 |
| --- | --- | --- | --- |
| A-1 | 发帖落库目标 | **`insertCircleTopic({type:'say', circle, title, content})`**；`TG.post.submit`/`createPost` 原样保留不删 | 主理人 + PM 追认；§1.3-C、附件 3 |
| A-2 | 等级 class | **`b2-lv0..b2-lv17` 18 档**，色取 `#b2zy-circle-levels`；**不按 `topic-lv*`** | PM 已改 PRD；附件 1 §3 |
| B-1 | 称号样式 | **灰字 `rgba(0,0,0,.31)`、12px、无底色无描边**（硬口径，出现 chip 即判不通过） | PM §6.4 E2；附件 1 §4 |
| B-2 | 暗色等级色 | **不反相**；暗色只验可读不验逐色，亮色逐档比对 | PM §6.4 E3；附件 1 §3.1 |
| C-1 | 端口 18099 回退 | **不改回退逻辑**，只加 `notice` 提示 + §7.4 验证项 4.7 | 主理人 |
| D-1 | `/api/diag` 鉴权 | **不要求登录态**；必须记 `loggedIn`/`tokenPresent`；P0-8 增第 ⑦ 条「未登录上报成功」 | 主理人 + PM；附件 2 §2 |
| D-2 | COS 通道 | **受限子账号 `PutObject diag/*` 直传，3.1.0 必做不后置**；**主账号密钥绝不进包**；客户端不直连 COS；回执附 `remoteKey` 完整路径 | 主理人；附件 2 §5 |
| D-3 | 圈子 chip 数据源 | 取 **`getCircleTopCats` 实测 8 个**真实圈子，**不硬编码原型 4 个中文名**（实测一个都不存在） | 附件 3；PM §3.3#3 |
| D-4 | 原型图标 | `#i-cp-image` / `#i-cp-hash` **逐字复制**，不用现有图标顶替 | 主理人 |
| D-5 | 排期基线 | **T01 起基于 30018 tag**（不是 3.0.17），先发 30018 再发 3.1.0 | 主理人；本文 §0 |
| D-6 | `fetchedAt` 格式 | **epoch 毫秒（13 位 `Long`）**；展示 `HH:mm` 补零、本地时区 | 本文 §3.2.2 |
| A-3 | **封面缺失的验收口径** | **按原型自身降级规则执行，不新增口径**：有 `attachment.image[0]` → 3:2 大图；无图 → 首字占位块（**不跳卡、不占图位**）；P0-3 去重只对真实存在的封面 URL 生效。<br>**首屏 0 张图时验收改为**：①「11 张首字块」为**合法结果**（不得判失败）② 相邻两卡按 `topic_id` **必不同** ③ 全流无重复封面 URL（当前为空集，**允许**）。<br>**绝不用 `author.cover` 凑大图**（会把去重器变成按作者去重，内容变少且验收看不出） | 主理人定稿；§7.5-5.3 已写入「首字块合法」；护栏见 R18/R19 |
| D-7a | COS 密钥到位前的跑通方式 | 用**测试桶** + `scripts/cos-upload.py` 同一套签名把链路跑通（本地能出回执）；密钥到位只换配置。**不得**用主账号密钥打进包 | 主理人；附件 2 §5.2 |

### 9.2 仍未闭环（4 条，全部需要外部输入；**均不阻塞开工**）

| # | 事项 | 需要谁 | 影响 | 临时处置 |
| --- | --- | --- | --- | --- |
| **O-1** | 等级 chip 是否显示**名称**（站点 `通灵学士 lv2` vs App `LV.2`） | 产品侧一句话 | P0-9「等级逐字一致」 | 字段现成（`author.lv.lv.name`），默认**显示名称**（成本零）；若要改只删一个字符串 |
| **O-2** | 认证角标在**小头像**（评论行 32px）放不下时的降级 | 产品侧一句话 | 评论行认证展示 | 默认方案：≥40px 显示角标，<40px 只保留认证文案、不显示角标 |
| **D-7** | **CAM 子账号 `SecretId/SecretKey`** 需客户提供（PRD §7.1 D1 交付依赖） | 客户 / 主理人 | P0-8 第 ④ 条（COS 目录截图） | T05 可先完成「本地落盘 + 回执」全部逻辑，COS 分支返回 `5030`；**出包前必须补上** |
| **D-8** | `verify_icon` **精确字形**需有认证的测试账号抓真实值 | 主理人申请账号 | P0-9 认证字形 | 按 PM §6.4 E1 豁免（只判位置 + 有无认证 + 继承色），字形用 App 线性对勾 + `unknown-badge-class` 日志。**不算漏项** |

> 一句话：**只有 A-3 会影响「能不能收工」**（验收取证方式）；D-7 是**出包前必须补的密钥**；O-1/O-2/D-8 都有默认方案，不回也不阻塞开工。

---

## 10. 一句话交付口径

> 底栏 5 格按 `ui-v4.html:481-487` **逐类复刻**（§1.3-F 四步法 + 计量比对表）、灵异圈按 `fbCardHtml` 单列 3:2 + 封面 URL 全局去重、发帖走 `insertCircleTopic` 真发布并 300ms 乐观置顶（**圈子 id 取自附件 3 实测名单**）、徽章五处由 `TG.badge` 单点同色（**18 档色逐字取自站点，附件 1**）、诊断日志本地落盘 + COS 受限子账号直传 + 回执短哈希（**附件 2**）—— 8 项旧修复逐字节保留，出包以 §7 清单全绿为唯一放行条件。

**开工前必读顺序（5 步）**
1. 本文 **§0 基线说明** —— T01 起基于 `30018` tag，先跑 `bugfix_3018_check.js` 绿了再动手
2. 附件 1 **§0**（`topic-lv*` 不是等级 / 18 档 / 称号无底色）+ 附件 3 **§0**（原型 4 个 chip 名站点不存在）
3. 本文 **§1.3-F**（怎么从原型抄，含必须跳过的作废段落）
4. 本文 **§2.4** 接线表（防漏功能 / 防多抄）
5. 附件 2 **§3.2**（隐私白名单）+ 本文 **§6**（20 条风险）+ **§7.7**（每批验收集）

**按批验收口径**：每批只交 §7.7 该批的「必跑测试 + 必绿断言 + 必交截图 + 禁红项」，**不通过不进下一批**。
