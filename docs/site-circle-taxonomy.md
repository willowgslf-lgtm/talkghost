# 附件 3 · 站点圈子分类实测名单（D3 交付物）

> 归属：`docs/arch-v3.1.md` 附件 · 对应 PRD v1.3 §7.1 依赖 **D3**（`insertCircleTopic` 的 `circle` 字段从哪来）
> 实测：2026-12-10 · `POST https://www.talkghost.com/wp-json/b2/v1/getAllCircleData` 与 `getCircleTopCats`（均匿名 200，无需登录）
> 落盘快照：`site_probe/circle_cats.json`、`site_probe/circle_topcats.json`

---

## 0. 四条结论（前两条直接改掉 PRD 与原型）

| # | 事实 | 后果 |
| --- | --- | --- |
| **A** | 站点共 **25 个圈子 / 6 个分组** | 发帖不是"4 选 1"，是"25 选 1"——原型那 4 个 chip 表达不了 |
| **B** | **原型 4 个 chip 名 `灵异事件 / 民间奇谈 / 亲身经历 / 未解之谜` 在站点 25 个圈子里一个都不存在** | 按原型硬编码 = App 造了 4 个站点没有的分类，直接违反原则 A。PRD §3.3#3 已加此约束，本表给出替代值 |
| **C** | **没有任何 `default:true` 的圈子**（25 个全部 `default:false`），也没有 `in_circle:true` | 站点没给默认值 → App **不得**自造默认分类（原则 A）。必须"用户显式选择 + 发布前校验"，或允许不选 |
| **D** | `getCircleTopCats` 返回 **8 个**热门圈子（不是 4 个）；`circle_square: 0` | chip 数量应取 8（或分组 6），不是 4 |
| **E** | 两个接口**匿名可读** | 发帖页无需登录即可渲染分类，登录只在提交时校验 → 首屏更快，也符合"登录门槛只挡写操作" |

---

## 1. 全量名单（25 个圈子 / 6 个分组）

复现命令：

```bash
curl -s -X POST "https://www.talkghost.com/wp-json/b2/v1/getAllCircleData" \
  -H "Content-Type: application/json" -d '{"paged":1}'
```

| 分组（`tag_name`） | 圈子 id | 圈子名（`name`） | 备注 |
| --- | --- | --- | --- |
| ≡网站事务≡（4） | 219 | 人文艺术 | |
| | 53 | 网站事务 | |
| | 54 | 作者认证 | |
| | 55 | 预测师管理 | |
| ≡灵异周边≡（5） | 92 | 恐怖映相馆 | **灵异主题，发帖首选** |
| | 440 | 灵异求助 | **灵异主题，发帖首选** |
| | 64 | 民俗文化 | **灵异主题，发帖首选** |
| | 91 | 诡事档案馆 | **灵异主题，发帖首选** |
| | 205 | 倒斗 | **灵异主题，发帖首选** |
| ≡東方玄学≡（3） | 93 | 解梦 | |
| | 56 | 风水命理 | |
| | 418 | 丹道 | |
| ≡西方神秘學≡（2） | 87 | 预测交流 | |
| | 89 | 魔法学 | |
| ≡宗教国学≡（5） | 60 | 道教觅踪 | |
| | 59 | 佛教殿堂 | |
| | 62 | 史海钩沉 | |
| | 61 | 基督教会 | |
| | 63 | 诸子百家 | |
| ≡娱乐生活≡（6） | 204 | 黑灰配 | |
| | 354 | 闲聊圈 | |
| | 96 | 趣闻妙事 | |
| | 97 | 秘密花园 | |
| | 495 | 随笔收录 | 实测首条动态即在此圈 |
| | 90 | 侦探事务所 | |

**分组 tags 原文（含全角符号，可直接用于 UI 分组标题）**

```
≡网站事务≡  ≡灵异周边≡  ≡東方玄學≡  ≡西方神秘學≡  ≡宗教国学≡  ≡娱乐生活≡
```

> 注意 `≡`（U+2261）与「東方玄學」「西方神秘學」用的是**繁体字**，是站点原值，**不得简化成简体**（否则"站点即真源"不成立）。

---

## 2. `getCircleTopCats` 返回的 8 个热门圈子（建议作为 chip 数据源）

```bash
curl -s -X POST "https://www.talkghost.com/wp-json/b2/v1/getCircleTopCats" \
  -H "Content-Type: application/json" -d '{}'
```

| 序号 | id | 名称 | default | in_circle |
| --- | --- | --- | --- | --- |
| 1 | 53 | 网站事务 | false | false |
| 2 | 54 | 作者认证 | false | false |
| 3 | 64 | 民俗文化 | false | false |
| 4 | 91 | 诡事档案馆 | false | false |
| 5 | 92 | 恐怖映相馆 | false | false |
| 6 | 440 | 灵异求助 | false | false |
| 7 | 93 | 解梦 | false | false |
| 8 | 354 | 闲聊圈 | false | false |

`circle_square: 0`（非圈子广场模式）；`desc` / `icon` / `icon_webp` / `admin` 字段齐全，可直接取用于 UI。

---

## 3. 发帖页 chip 的落地方案（替代原型的 4 个硬编码）

### 数据源（二选一，我推荐 ①）

| 方案 | 数据源 | chip 数 | 优点 | 缺点 |
| --- | --- | --- | --- | --- |
| **① 热门圈子（推荐）** | `getCircleTopCats().data` | 8 | 站点自己排的"热门"，语义就是"发到哪"；id 直接可提交 | 8 个 chip 在 375px 宽下要换行 3 行（`.cp-chips` 是 `flex-wrap:wrap`，原型 CSS 已支持） |
| ② 分组 + 组内默认 | `getAllCircleData().list[].tag_name` | 6 | 分组更短、更像"分类" | 提交需要 `circle` **id**，分组只有名字没有 id → 还得定组内默认圈，而站点**没有默认圈**（结论 C）→ 只能 App 造，违反原则 A |

**决策：方案 ①** —— chip 文案与数量取站点 `getCircleTopCats` 真实值，**不硬编码、不翻译、不简化**。

```js
// js/compose.js
let CIRCLES = [];                       // 从 getCircleTopCats 拉，8 项
function loadCircles() {
  return TG.api.call('getCircleTopCats', {}).then(function (env) {
    const list = (env && env.ok && Array.isArray(env.data)) ? env.data : [];
    CIRCLES = list.map(function (c) {
      return { id: Number(c.id) || 0, name: String(c.name || '') };
    }).filter(function (c) { return c.id > 0 && c.name; });
    return CIRCLES;
  });
}
```

### 默认选中策略（**站点无默认值 → 必须处理**）

站点 `default` 全为 `false`，所以：

| 做法 | 判定 |
| --- | --- |
| App 自动选中 `data[0]`（网站事务） | ❌ 网站事务是"投诉/审核"圈，把灵异故事发这里语义错；且是 App 自造默认值 |
| App 自动选中"灵异周边"组第一个（民俗文化 id=64） | ❌ 同样是 App 自造默认 |
| **默认不选，发布前校验「请选择分类」** | ✅ **采用**。与站点一致（站点也不给默认），用户显式选择，零自造值 |

**校验顺序（与 PRD §3.3#5 对齐）**

```
点「发布故事」
  → 标题空?     → toast「请先填写主题」  + focus #cpTitle
  → 正文空?     → toast「写点正文再发布吧」 + focus #cpBody
  → 未选分类?   → toast「请选择分类」    + 高亮 .cp-chips
  → 三者齐备    → prependTopic(乐观) → insertCircleTopic({type:'say', circle:<id>, title, content})
```

### 提交参数（与 `js/circle.js:1165-1169` 现有 `submitPost` 对齐）

```js
TG.api.call('insertCircleTopic', {
  type: 'say',
  circle: selectedCircleId,   // 数字 id，来自 getCircleTopCats
  title: title,               // 主题
  content: body               // 正文
});
```

> 现网 `circle.js` 的 `submitPost()` 已是这三个字段（`type/circle/title/content`），所以 T03 **直接复用该接口契约**，不需要改代理、不需要改 Kotlin。

### 失败与降级

| 情形 | 表现 |
| --- | --- |
| `getCircleTopCats` 失败（离线/代理不可用） | chip 区显示「分类加载失败，点击重试」（`data-action="compose-circles-retry"`），**不显示任何硬编码兜底分类**；发布按钮仍可点，但未选分类会拦下 |
| 圈名单为空（站点返回 `[]`） | 同上，且 `.cp-note` 说明「当前无法获取分类，暂不能发布」 |
| `insertCircleTopic` 返回圈不存在 / 无权限 | toast「未发布成功，已存为本地草稿（仅本机可见）」（PRD 指定原文）+ 不保留乐观项 |

---

## 4. 与"灵异圈"三段的关系（避免两处口径打架）

信息流三段（PRD §3.2#5）里第二段叫「灵异圈」，其数据源是 `topCats` 逐分类拼接。**这里的"灵异圈"是分段名，不是某个圈子名**，不要与上面的 25 个圈子混淆：

| 位置 | 数据源 | 说明 |
| --- | --- | --- |
| 信息流分段「灵异圈」 | `getCircleTopCats` 的前若干个圈，逐圈拉 `getTopicList` 后合并去重 | 分段名沿用原型 `data-e="circle"` 的语义 |
| 发帖页 chip | `getCircleTopCats` 同一份数据 | **同一接口、同一份名单**，两处天然一致；建议抽一个小模块 `TG.circleList` 缓存 10 分钟，供信息流与发帖页共用 |
| 圈子切换（旧 `tg-circle__bar`） | `getAllCircleData` 25 个 | 旧 UI 已废弃；若将来恢复"选圈子"，用全量 25 个 |

> 实现建议：`TG.circleList.peek()` 在 `js/circle.js` 内暴露（`loadCircles()` 已有 `circles` 变量），发帖页直接读 `TG.circle.circles()`，**避免发帖页再发一次请求**（P1-4「不新增请求次数」）。

---

## 5. 需要产品侧确认的一点

| # | 问题 | 建议 |
| --- | --- | --- |
| **E-1** | PRD §3.3#3 仍写「4 个分类 chip」。实测站点是 **8 个热门圈子**（且无默认），chip 数量与文案都已变 | 改 PRD 为「chip 数量与文案取自 `getCircleTopCats`（实测 8 个），默认无选中，发布前校验必选」。若产品侧坚持"只显示 4 个"，则必须明确截取规则（取前 4？只取灵异周边组？）——否则 4 这个数字无真源可依 |
| **E-2** | 「网站事务 / 作者认证 / 预测师管理 / 闲聊圈」这类非内容圈出现在 chip 里不合适 | 建议 chip 做**展示层过滤**：只保留内容型圈子；但过滤规则必须写在 PRD 里并标注「这是 App 的展示策略，不是站点分类」。**我默认不过滤**（原样 8 个），过滤需产品侧明确规则 |
