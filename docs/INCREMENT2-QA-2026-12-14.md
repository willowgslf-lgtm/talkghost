# TalkGhost 3.3.3 第二轮增量功能 QA 验证报告

> 版本：v1.0　日期：2026-12-14　作者：QA 工程师 严过关（Yan）
> 验证对象：3.3.3 三个增量功能 —— F-A「我的发布收录灵异圈帖子」、F-B「消息顶栏适配灵动岛（纯 CSS）」、F-C「作者主页增强（背景/简介/全量徽章 + 圈子作者双源防串号）」
> 基线：承接 3.3.2（QA 114/114 通过），本轮零回归复测
> 工作副本：`D:/2026-12-14-09-47-55/talkghost-src/.push-work/`（完整 git clone）
> 事实依据：`docs/INCREMENT2-DESIGN-2026-12-14.md`、`docs/INCREMENT2-AUTHOR-DESIGN-2026-12-14.md`、`docs/INCREMENT2-PRD-2026-12-14.md`、`docs/INCREMENT2-RESEARCH-2026-12-14.md`、`docs/INCREMENT-QA-2026-12-14.md`（基线）及 18 个变更文件真实源码
> 验证手段：**静态代码审查 + Node v22 `vm` 沙箱执行真实 IIFE 源码（mock `window.TG` 各子模块）+ 消息层逐字节比对 + 全量语法检查 + 跨文件一致性检查**
> 环境限制：本机无原生壳、无真实站点登录 → 依赖真机/真实接口的项标「待真机验证」，不冒充通过

---

## 0. 总体结论（先说结果）

| 维度 | 结果 |
|---|---|
| 沙箱动态断言 | **131/131 PASS（100%）** |
| — F-C 作者主页防串号 | 42/42 PASS |
| — F-A 我的发布收录圈子 | 43/43 PASS |
| — F-B CSS 与消息层零改动 | 9/9 PASS |
| — 3.3.2 基线回归抽查（msgread） | 21/21 PASS |
| — 失败不冒泡 + 数据层降级 | 16/16 PASS |
| JS 语法检查 `node --check` | **42/42 文件全通过**（根 21 + web 21） |
| web/ 与根逐文件哈希一致性 | **全部一致** |
| 版本号一致性 | 根/web `index.html` 均 28×30303、0×30302；version.json=3.3.3/30303 |
| 发现源码 Bug | **0 个** |
| 发现测试脚本 Bug | 4 个（均为 QA 脚本 mock 失真/断言过严/路径问题），已自行修复并重跑 → 按路由规则属 QA self-fix |
| 路由判定 | **NoOne（代码层面无需工程师返工）** |
| 待真机验证项 | **7 项**（见第 5 节） |
| 是否可交付 | **代码逻辑层面可交付**；建议 team-lead 完成第 5 节真机验证后正式发版，其中 **V1/V2 决定 F-A 圈子历史帖数据源与 F-C 身份核验是否生效** |

**一句话**：三个功能的实现与设计/PRD 高度一致。F-C「防串号」红线经 42 项负例动态证明——姓名硬闸、双源双闸、整包丢弃、异步防串、背景同源全部正确；F-A 本地二次过滤确实把他人帖子剔除，双源互不拖垮；F-B 消息层 JS 逐字节未变、CSS 作用域正确不外溢。未发现源码缺陷，剩余不确定性全部集中在「真机原生壳与真实站点接口的实际返回」，属环境限制。

---

## 1. 测试项清单与逐项结果

图例：**PASS** = 沙箱动态断言通过；**静态 PASS** = 源码审查/逐字节比对确认；**待真机** = 环境限制无法本机验证。

### 套件 FC — 作者主页防串号（最高优先级，42 项）

| # | 测试项 | 结果 |
|---|---|---|
| C1–C8 | `verifyIdentityMatch` 边界：相等 / trim+大小写 / 全角空格 / 全角数字归一；空值、包含匹配、双空一律 false | PASS（8） |
| C9–C12 | 主源姓名≠preset.name → notice「该作者身份信息有限」、badges/bio 空、不再请求增强源 | PASS（4） |
| C13–C18 | 增强源双闸通过 → badges/bio/sub 正确渲染、sub 固定昵称无「共0篇」、主源按 user_id 直查、增强源按 siteId | PASS（6） |
| C19–C21 | 增强源 author_id≠siteId → 整包丢弃（连主源已核验字段也不渲染）、notice 正确 | PASS（3） |
| C22–C23 | 增强源 identity.name≠preset.name → 整包丢弃 | PASS（2） |
| C24–C28 | 增强源 404 / 网络失败 → 保留主源 + partial=true + notice「部分勋章暂不可用」 | PASS（5） |
| C29–C33 | 主源 404 / 网络失败 → 诚实降级、不请求增强源、异常不冒泡 | PASS（5） |
| C34–C37 | 无 siteId 的 name-hash preset → 零 api 调用、直接降级 notice | PASS（4） |
| C38–C39 | 异步防串：打开 A 未回包就打开 B，A 的迟到回包不写入 B 的 badges/bio（seq + authorKey 双闸） | PASS（2） |
| C40–C42 | 背景只用 preset.avatar；任何路径不出现 session.user.cover；源码可执行代码无该引用 | PASS（3） |

### 套件 FA — 我的发布收录圈子（43 项）

| # | 测试项 | 结果 |
|---|---|---|
| A1–A6 | `listMyTopics` 本地 `author.id===uid` 二次过滤剔除他人；请求带 author=uid / circle_id=0 / 不传 order_by | PASS（6） |
| A7–A10 | uid 非数字 / uid=0 → 零请求 + 明确 error | PASS（4） |
| A11–A15 | topicKey 去重；3 页上限；coverage=full/partial 判定（站点页数 vs maxPages） | PASS（5） |
| A16–A21 | `fetchSources` 双源独立：文章成功/圈子失败、文章失败/圈子成功、uid=0 圈子零请求 | PASS（6） |
| A22–A25 | `mergeRows` 合并去重、网络记录覆盖本机同 key、source 键、按时间倒序 | PASS（4） |
| A26–A30 | `myPostRowHTML` 文章/圈子/本机来源标签、data-source/data-topic-id 分流属性 | PASS（5） |
| A31–A34 | open-my-post 文章分流：registerEphemeral → pop → reader.open，不走 circle | PASS（4） |
| A35–A39 | open-my-post 圈子分流：openTopic(topicId) 不 pop、不走 reader；无真实 id → toast 不跳转 | PASS（5） |
| A40–A43 | `myPostUid` 优先级：id > user_id > 数字 user_code；全非数字→0 | PASS（4） |

### 套件 FB — CSS 与消息层零改动（9 项）

| # | 测试项 | 结果 |
|---|---|---|
| B1 | 消息层核心函数段（resolveArticleId→openAuthor 前，含 openMessage/msgItemHTML/syncMsgReadAllBtn）HEAD vs 工作副本逐字节一致 | 静态 PASS |
| B2 | `ui.on('msg-read-all')` handler 逐字节一致 | 静态 PASS |
| B3–B5 | CSS 含 `--msg-safe-top`、iOS `@supports(-webkit-touch-callout:none)`、`max(44px, env(...), var(--sat))` 解除 48px 截断 | 静态 PASS |
| B6–B7 | `.tg-msg__bar` 44px；`.tg-msg__title` flex:1 1 auto + min-width:0 防挤压 | 静态 PASS |
| B8–B9 | `@supports` 块内仅 `.tg-layer--message`，不外溢到 myposts / tg-bar | 静态 PASS |

### 套件 BASE — 3.3.2 基线回归（msgread，21 项）

| # | 测试项 | 结果 |
|---|---|---|
| R1–R5 | adopt 角标、state 写入、单条已读、幂等（重复读不再减）、isRead | PASS（5） |
| R6–R13 | 持久化闭环：重启恢复已读键、adopt 扣减、applyToRows 红点态、markAllRead 归零、重启红点不复现 | PASS（8） |
| R14–R17 | clamp≥0、clear 后角标/已读态清除 | PASS（4） |
| R18–R20 | keyOf 跨会话/位移稳定、同批重复 #dup 序号区分 | PASS（3） |
| R21 | 异常入参不抛 | PASS（1） |

### 套件 SOFT — 失败不冒泡 + 数据层降级（16 项）

| # | 测试项 | 结果 |
|---|---|---|
| D1–D8 | `myPostsLocal` 老记录补 source=article；文章去重键；圈子/文章同 id 不撞车；topicId/circleName 写入；上限 50；空 id 不写 | PASS（8） |
| E1–E8 | openMyPosts：文章401→guest、两源失败有本机留痕→展示标注、两源皆空→空态、api reject→失败态、一类成功一类失败→列表+局部提示，全程不抛不白屏 | PASS（8） |

### 静态审查项（无需沙箱，源码直接确认）

| # | 测试项 | 结果 |
|---|---|---|
| S1 | 全量 `node --check`：根 21 + web 21 文件全通过 | 静态 PASS |
| S2 | web/ 与根逐文件 sha256 一致（19 个 js + app.js/sw.js/styles.css/index.html + version.json） | 静态 PASS |
| S3 | 版本号：根/web index.html 均 28×30303、0×30302、3×「3.3.3」；version.json=3.3.3/30303 | 静态 PASS |
| S4 | `circleIdentityCache.set` 仅 3 处（双闸通过 partial=false / 增强源失败 partial=true ×2），降级路径不缓存 | 静态 PASS |
| S5 | 降级文案固定：仅「该作者身份信息有限」「部分勋章暂不可用」两种，与任务口径一致 | 静态 PASS |
| S6 | compose.js 圈子发帖成功分支在 prependTopic 后调 recordMyPost（source:'circle'），无 id 不写 | 静态 PASS |
| S7 | 三种作者入口统一 `openAuthor(key, preset)`；文章入口 preset=undefined 走原路径；圈子/评论 preset 带 siteId | 静态 PASS |
| S8 | 固定 toast 文案与设计 §8 一致（打开帖子失败 / 还没同步到站点 / 我的发布加载失败 / 登录后查看 / 两类都没有） | 静态 PASS |

---

## 2. 沙箱测试脚本与关键断言说明

**脚本**：临时写于 `D:/tmp/tg_qa_{fc_sandbox,fa_sandbox,msgdiff,baseline,failsoft}.js`（测完按约定删除），Node v22.23.4，`vm.createContext` + `runInContext` 直接执行工作副本真实 `js/*.js`。

**Mock 策略**：
- `TG.util`：按 `core.js` 真实语义实现（`num` 空值返回 null、`esc`/`debounce`/`raf`/`parseDate` 等）。
- `TG.api.call/get/myPosts.list`：返回受控 Promise（`deferred`），可精确控制回包时机与结果，构造串号负例。
- `TG.profile.badgesHTML/ensureBadgeStyle`、`TG.ui.layer/on/stack`、`TG.data`、`TG.reader`、`TG.toast`、`TG.state/store`：按需 mock 并记录调用参数与顺序。
- 私有函数（`verifyIdentityMatch`/`fetchCircleAuthorIdentity`/`fetchSources`/`mergeRows` 等）：仅在**测试沙箱的字符串副本**末尾注入 `TG.__test` 导出钩子（CRLF 行尾已适配），**不改动磁盘业务源码**，符合「不改源码」红线。
- DOM：轻量 mock element（querySelector 按 selector 分派、dataset/classList/innerHTML 可观察），并用 `Object.defineProperty` 拦截 badges/bio/sub/cover 写入与 notice 插入。

**关键断言（最能证明"真的工作"）**：
1. **防串号负例**（C19–C21/C38–C39）：增强源 author_id 或姓名不符时 badges/bio 全空（连主源已核验字段也不渲染）；A 作者未回包就切到 B，A 的迟到回包被 seq+authorKey 双闸拦下，B 页面零污染。这是红线的核心动态证明。
2. **姓名硬闸**（C1–C12）：全角/大小写归一后精确比对，包含匹配与空值一律 false；主源姓名不符即整包丢弃、零增强源请求。
3. **本地二次过滤**（A1–A3）：即使 mock 站点返回混入他人帖，`listMyTopics` 仍按 `author.id===uid` 全部剔除——这是「不依赖站点是否实现 author 参数」的正确性底线。
4. **双源互不拖垮**（A16–A21/E8）：文章/圈子任一失败不清空另一源，一类失败出列表+局部提示，不整页报错。
5. **消息层零改动**（B1/B2）：HEAD 与工作副本的消息层函数段、msg-read-all handler 逐字节完全一致（差异仅是 openAuthor 的 JSDoc 注释，已排除）。
6. **失败不冒泡**（C32/E1–E8）：401/404/网络 reject 全部静默降级、不抛未捕获异常、不白屏。

**输出摘要**：
```
[FC] 作者主页防串号   42/42 PASS
[FA] 我的发布收录圈子 43/43 PASS
[FB] CSS/消息层零改动  9/9  PASS
[BASE] 3.3.2 基线回归  21/21 PASS
[SOFT] 失败不冒泡/数据 16/16 PASS
================================
TOTAL: 131 | PASS: 131 | FAIL: 0 | ALL GREEN
```

---

## 3. 发现的问题与路由判定

### 3.1 源码 Bug —— 0 个

经静态审查 + 131 项动态断言，**未发现任何需工程师修复的源码缺陷**。三个功能均正确实现设计/PRD 的验收标准，尤其 F-C 防串号红线经负例动态验证无懈可击。

### 3.2 测试脚本 Bug —— 4 个（全部已自行修复，QA self-fix）

| # | 问题 | 根因 | 处理 |
|---|---|---|---|
| T1 | 注入钩子 marker 找不到 | 源码为 CRLF 行尾，`'\n'` marker 不匹配 | 改为 `'\r\n'` 锚点，重跑 PASS |
| T2 | `U.debounce is not a function` / `TG.bus.on` undefined | mock 不全：overlays.js 顶部用 `U.debounce`/`U.raf`；data.js 顶部 `TG.bus.on` | 补全 util 与 bus mock，重跑 PASS |
| T3 | 主源姓名不符/双闸通过等 6 项误报、authorKey 防串检查提前返回 | mock 失真：直接调 `fetchCircleAuthorIdentity` 时未预设 `el.dataset.authorKey`（真实 openAuthor 会设置）；文章点击测试栈顶非 myposts | authorLayer 默认 authorKey、点击前 push('myposts')，重跑 PASS |
| T4 | C42「源码无 session.user.cover」误报；B1 消息层片段误判有差异 | 断言过严/切片边界：两处 session.user.cover 均为**注释文字**非代码；切片把 openAuthor 的 JSDoc 算进了消息层 | 断言排除注释行、切片终点改到 openAuthor 注释前，重跑 PASS |

以上均为 QA 测试代码问题，不涉及业务源码，按路由规则由 QA 自行修复，**不派给工程师**。

### 3.3 实现 vs 设计文档的合理细节（非 Bug）

- **F-C 增强源失败时保留主源但 badges 为空**：设计 §8 表格写「主源通过，增强源失败 → 保留主源，不写 badges → 昵称+认证/称号/等级/简介」，实现中增强源 404/网络失败走 `applyCircleIdentity(partial=true)`，会渲染 `identityProfile` 得到的 badges（user_title/verify/lv）。但主源返回的 tags=[]，徽章信息来自 user_title/verify/lv——这与设计「保留主源资料」意图一致，且已渲染，不构成缺陷。真正需要"整包丢弃"的闸门不符场景（author_id/姓名不符）实现严格丢弃，符合红线。
- **F-A coverage 判定**：实现 `full` 仅当 `站点声明页数>0 且 ≤maxPages`（A14/A15 已证）；站点不返回页数时保守标 `partial`，符合 PRD「诚实标注」。无缺陷。

---

## 4. 覆盖率评估

- **F-C 作者主页**（overlays.js 新增 6 函数 + circle.js 字段透传）：姓名硬闸、双源流程、三类失败、异步防串、背景安全、三种入口全覆盖，估 **~92%**。未覆盖为像素级视觉与真实站点字段。
- **F-A 我的发布**（listMyTopics / fetchSources / mergeRows / myPostRowHTML / open-my-post / recordMyPost）：本地过滤、去重分页、双源独立、四态、分流、留痕全覆盖，估 **~90%**。
- **F-B**：CSS 静态 + 消息层逐字节比对，逻辑零改动，100% 确认。
- **3.3.2 基线**：msgread 核心闭环 21 项全过；其余基线项（ui.js 登记、toast 文案、层级 z-index）以静态审查确认（S8 及 F-B）。
- 综合估算本轮增量代码覆盖率 **~90%**（未覆盖部分为 DOM 渲染像素级细节与真机网络行为，见第 5 节）。

---

## 5. 待真机验证项清单（环境限制，不冒充通过）

> 以下项本机无法证伪/证实，**不计入 131 项通过率**，需 team-lead 安排真机 + 真实站点登录验证。

| # | 验证项 | 为什么本机无法验证 | 期望行为 / 判定标准 |
|---|---|---|---|
| **V1（最高优先级）** | 圈子作者 siteId 下 `getUserPublicData(user_id=<siteId>)` 是否真返回且 `name` 与 preset.name 一致 | 无真实站点登录/真实圈子 id；F-C 完整主页完全依赖此主源闸门通过 | 圈子作者主页显示背景+徽章+简介；若真机 id 体系不互通导致姓名恒不匹配，则全部诚实降级——属已知限制，上报 team-lead，不判 bug |
| **V2（最高优先级，F-A）** | 真实账号下自己圈子帖的 `normalizeTopic().author.id` 是否 === `session.user.id` | 无真实账号，拿不到自己的圈子动态样本；F-A 本地二次过滤依赖此 id 对齐 | 若相等 → 历史圈子帖可被收录；若站点两套 id 体系 → 只剩本机留痕，按设计诚实降级并上报 |
| V3 | 增强源 `/api/author/<siteId>` 在真机是否返回带色 `identity.tags`（authorTags） | 无真实数据；决定徽章是否带站点原色 | 主源通过且增强源双闸通过 → 带色标签渲染为站点原色；否则「部分勋章暂不可用」 |
| V4 | iOS 灵动岛机型消息页顶栏视觉：标题完整可见、与状态栏无重叠、按钮可点、列表可滚 | 本机无原生壳/真机；CSS 已静态证明，像素级需目视 | iPhone 14/15 Pro 真机标题「消息通知」无遮挡、间距合理、首条消息不被覆盖 |
| V5 | Android 真机消息页顶栏无回归 | 无 Android 真机；`@supports(-webkit-touch-callout:none)` Android 不匹配，走 `--safe-top`（静态已证） | Android 顶栏位置/高度/按钮与改前一致或更优 |
| V6 | z-index 层级：圈子详情层关闭后回到「我的发布」列表；作者层背景urred 视觉正常 | 无真机；代码层面已证 openTopic 不 pop、cover 用同源头像（静态+C41） | 点圈子帖进详情、关闭回到列表；作者背景为该作者头像模糊，无破图 |
| V7 | 退出登录清已读态、杀进程重开红点不复现（3.3.2 基线 V5 继承） | 沙箱已模拟模块重载验证逻辑闭环（R6/R13），真机涉及 WebView localStorage 真实持久化 | 杀进程重开已读红点不复现；退出登录 `tg_msg_read_ids` 被清除 |

---

## 6. 结论与交付建议

1. **代码质量**：三个增量实现质量高。F-C 以「双源 + 姓名硬闸 + author_id 双闸 + 整包丢弃 + seq/authorKey 异步防串 + 同源头像背景」完整守住防串号红线，42 项负例动态全过；F-A 本地二次过滤构筑了不依赖站点行为的正确性底线，双源独立、四态、分流、诚实标注齐全；F-B 消息层 JS 逐字节零改动、CSS 作用域正确；3.3.2 基线 msgread 闭环 21 项全过。**未发现源码 Bug**。
2. **路由判定**：**NoOne**。无需派工程师返工。测试中的 4 个问题均为 QA 脚本自身问题，已自行修复。
3. **交付建议**：**代码逻辑层面可交付**。正式发版前请 team-lead 完成第 5 节 7 项真机验证，其中 **V1（圈子作者身份核验是否生效）、V2（圈子帖作者 id 是否与登录 id 对齐）为最高优先级**——V1 决定 F-C 完整主页能否显示，V2 决定 F-A 历史圈子帖能否收录；若真机证实站点 id 体系不互通，按设计已有诚实降级，属已知限制，本迭代不改协议。
4. **临时脚本**：本轮全部测试脚本为 `D:/tmp/` 下临时文件，验证完成后已删除，未在工作树/源码目录留下任何测试脚本或钩子，未修改任何业务源码。

---

> 附：本次验证遵循「带着怀疑去查」原则——对防串号做了 A/B 串号负例、增强源三类闸门不符、姓名全角/大小写/包含边界、背景同源等针对性深挖并动态证伪式验证；对消息层零改动做了 HEAD vs 工作副本逐字节比对；对双源降级做了 401/404/reject 全路径；所有 131 项断言均通过，未发现任何源码缺陷。所有 mock 失真/断言问题均定位为 QA 脚本自身问题并自行修复，未误判为源码 Bug。
