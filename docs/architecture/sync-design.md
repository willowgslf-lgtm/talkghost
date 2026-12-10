# 在线增量同步与作者主页 · 设计文档

> 归属：TASK-B1 · 作者头像/主页功能 + 在线增量同步机制
> 引擎/实现：程基岩 · 适用项目：talkghost-app（PWA 阅读器，本机代理 server.py + 静态 App）
> 版本：v1.0

## 1. 目标与范围

在现有「静态预抓取 + 本机代理」架构上新增两条能力，均不引入新依赖（代理保持 Python 标准库实现）：

1. **作者展示与作者主页**：文章卡片与阅读页展示作者头像 + 昵称，点击进入作者主页（新 screen），展示头像、昵称、简介、该作者文章列表。
2. **在线增量同步**：App 经本机代理实时拉取站点内容，启动时静默检查 + 「我的」页手动检查更新；增量数据与本地静态数据合并（id 去重、按时间倒序），失败时优雅降级为本地数据。

## 2. 站点实况（实现依据，重要）

实现前对 talkghost.com 做了实测，得到以下事实（影响选择器与接口设计）：

- 站点为 **B2 Pro（Vue 主题）**：作者信息在详情页 `.post-user-info` 区域，结构为
  `a.link-block`（`/users/<key>` 作者主页链接）+ `img.avatar`（CDN 头像）+ `.post-user-name b`（昵称）。
  **不存在** `.post-author` / `.b2-author-box` 这类旧主题容器；`/author/<key>` 归档页 **404**，真实作者页是 `/users/<key>`。
- 旧抓取脚本的作者选择器 `.post-author-name a, .author-name a, .post-meta a` 会命中 `.post-meta` 里的
  **分类链接**（`.post-list-cat-item`），导致 author 字段被抓成分类名（如「灵异事件」）——本次已修复。
- **WordPress REST 可用**：`/wp-json/wp/v2/posts`、`/wp-json/wp/v2/users`、`/wp-json/wp/v2/categories` 均返回 200。
  `wp/v2/posts` 支持 `after`（ISO8601）、`per_page`、`orderby/order` 做增量；`wp/v2/users` 的 `link` 字段即 B2
  用户页 `/users/<key>`，`description` 即作者简介。
- WP REST 的 `avatar_urls` 只有默认头像，**B2 自定义头像只存在于文章详情页 HTML**；用户页（`/users/<key>`）的
  昵称/头像是 Vue 渲染的（服务端 HTML 为空），仅简介（`.user-bio`）与 og:title 是服务端渲染。

## 3. 总体数据流

```
┌─────────────┐  增量元信息    ┌──────────────┐  JSON    ┌──────────────┐
│ talkghost.com│ ────────────► │ server.py    │ ───────► │ App (app.js) │
│ WP REST / HTML│                │ /api/sync    │          │ 合并本地数据  │
└─────────────┘                └──────────────┘          └──────┬───────┘
        ▲                                                          │
        │ 单篇正文/作者                                            │ 按需
        │                ┌──────────────┐                         │
        └────────────── │ /api/article │ ◄─── 打开新文章时拉正文 ─┘
                         │ /api/author  │ ◄─── 作者资料补全
                         └──────────────┘
```

- **离线基线**：`scripts/fetch_data.py` 预抓取 100 篇写入 `data/articles.json` / `data/articles.js`
  （`window.TALKGHOST_DATA`），随 App 静态分发，无网络也能阅读。
- **在线增量**：App 启动时与手动「检查更新」时调 `GET /api/sync?after=<最新时间>&limit=20`，
  代理优先走 WP REST，失败回退 HTML 列表页解析；结果与本地数据合并后写入 `localStorage`。
- **正文按需**：增量同步只拉元信息（控制请求量）；打开没有正文的新文章时，App 调
  `GET /api/article/<id>` 由代理抓详情页解析正文、配图与作者信息，并回写缓存。

## 4. 接口契约（全部公开，无需登录）

### 4.1 `GET /api/sync` — 文章列表增量

| 参数 | 类型 | 说明 |
|---|---|---|
| `after` | string | 本地已同步的最新文章时间 `YYYY-MM-DD HH:MM:SS`（代理内部转为 ISO8601 给 WP REST）；为空则拉最新 |
| `limit` | int | 返回条数上限，1–50，默认 20 |

响应 `200`：

```json
{
  "ok": true,
  "mode": "rest" | "html",
  "updatedAt": "2026-12-07 16:20:00",
  "count": 3,
  "posts": [
    {
      "id": "131579",
      "title": "…",
      "url": "https://www.talkghost.com/131579.html",
      "date": "2026-12-07 08:00:00",
      "excerpt": "摘要（已去 HTML 标签）",
      "categories": ["灵异事件"],
      "comments": "",
      "image": "",
      "author": "13号的小猫",
      "author_id": "5848",
      "author_avatar": "",
      "author_url": "https://www.talkghost.com/users/dxttzornr",
      "author_bio": "江湖术士、市井闲人",
      "paragraphs": [],
      "images": []
    }
  ]
}
```

- `mode=rest`：经 `wp/v2/posts`（含 `wp/v2/users`、`wp/v2/categories` 映射作者与分类名）；
  `mode=html`：WP REST 不可用时回退，解析站点分类列表页 `li.post-list-item`（stdlib HTMLParser 实现，
  作者字段为空，App 显示占位）。
- 排序：时间倒序；按 id 去重；空 id 丢弃。

### 4.2 `GET /api/article/<id>` — 单篇正文（按需）

`<id>` 为数字文章 ID。代理抓取 `https://www.talkghost.com/<id>.html`，stdlib HTMLParser 解析
`.entry-content` 正文（p/h2/h3/li/blockquote）、配图与 `.post-user-info` 作者信息。

响应 `200`：`{ "ok": true, "article": { id, title, url, date, paragraphs[], images[], author, author_id, author_avatar, author_url, author_bio } }`；失败 `502 { ok:false, message }`。

### 4.3 `GET /api/author/<key>` — 作者资料 + 文章列表

`<key>` 为 B2 用户页后缀（如 `dxttzornr`）或 WP 数字用户 id。

- 优先：`wp/v2/users` 建索引（数字 id + `/users/<key>` 后缀双键），查得作者后以
  `wp/v2/posts?author=<wp_id>` 拉其文章；WP REST 拿不到 B2 自定义头像时，抓其最新文章详情页补真实头像。
- 回退：抓 `/users/<key>` 页的静态部分（og:title 名称、`.user-bio` 简介），文章列表为空。

响应 `200`：`{ "ok": true, "author": { author, author_id, author_avatar, author_url, author_bio, wp_id }, "posts": [ …与 sync 同构的元信息… ] }`；未找到 `404`。

## 5. App 侧合并策略（app.js）

1. **基线**：`window.TALKGHOST_DATA.articles`（静态数据）为离线基线。
2. **同步缓冲**：`localStorage` 键 `tg_sync_articles`（增量元信息，上限 300 条）、
   `tg_sync_date`（已同步最新时间）、`tg_sync_at`（同步时间戳）。
3. **合并（rebuildLive）**：以 id 为键建 Map，基线数据优先写入，增量数据只补基线中不存在的 id
   （若增量文章带日期而基线缺失，则用增量字段但保留基线的正文/配图）；合并后按 `date` 倒序，
   得到渲染用的 `liveArticles`；分类集合同步并集（基线分类 + 新文章分类）。
4. **触发点**：
   - 启动：`navigator.onLine !== false` 时 `doSync(true)` 静默检查（成功无提示；失败静默降级，不打扰阅读）；
   - 「我的 → 检查更新」按钮：`doSync(false)`，带加载态（`检查中…`）与结果 Toast（`发现 N 篇新文章` / `已是最新内容` / `代理未启动，显示本地缓存`）。
5. **正文按需补全**：打开无正文的新文章时 `enrichArticle()` 调 `/api/article/<id>`，回填标题/日期/正文/配图/作者，
   并写回 `tg_sync_articles` 缓存；失败则按摘要渲染，不影响阅读。
6. **头像协议补全**：所有头像 URL 经 `fixUrl()` 处理，`//cdn...` 自动补 `location.protocol`。

## 6. 失败降级矩阵

| 故障 | 表现 | 行为 |
|---|---|---|
| 代理未启动 / `/api/sync` 网络失败 | 手动检查 | Toast「代理未启动，显示本地缓存」，本地数据照常阅读 |
| 代理未启动 / 启动静默检查 | 启动 | 静默失败，无 Toast，本地数据照常阅读 |
| WP REST 不可用 | 代理侧 | `/api/sync` 自动回退 HTML 列表页解析（`mode=html`），App 无感 |
| 单篇正文抓取失败 | 阅读页 | 以摘要渲染，重试或等下次同步 |
| 作者信息缺失 | 卡片/阅读页/作者页 | 头像显示姓氏首字占位（与账号头像同风格）；作者页仅显示 key |
| localStorage 写入失败（隐私模式等） | 同步 | store 静默吞异常，本次会话内合并仍生效，仅不持久化 |

## 7. 作者主页（App 内实现）

- 复用现有页面切换机制：`index.html` 新增 `data-screen="author"` screen（在 main 滚动区内，带返回按钮），
  不走弹层，结构与首页/分类页一致。
- 入口：文章卡片作者行（`div.card-author`，事件委托 + `preventDefault` 避免触发卡片跳转）、
  阅读页正文头部作者行（`button.reader-author`）。
- 页面内容：作者头像（`.mini-avatar.lg`，缺图时姓氏首字）、昵称、简介（有则显示）、该作者文章列表
  （复用 `cardHtml` 渲染，卡片内作者行同样可跳转，支持嵌套浏览）。
- 作者身份键 `authorKeyOf()`：优先 `author_id`，回退 `author_url` 的 `/users/<key>` 或 `/author/<key>` 后缀。

## 8. 抓取脚本修复（scripts/fetch_data.py）

- 新增 `parse_author()`：优先解析 `.post-user-info` / `.post-meta-left`（B2 Pro 真实结构：
  `a.link-block` 链接 + `img.avatar` 头像 + `.post-user-name b` 昵称），回退旧容器与 `/users|/author` 链接；
  头像协议相对 URL 自动补 `https:`；不再可能误抓分类名。
- 每篇文章新增字段：`author_id`、`author_avatar`、`author_url`、`author_bio`，写入 `articles.json`。
- 已用修复后的脚本实际重跑抓取（网络可用），`data/articles.json` 已更新。

## 9. 缓存与 Service Worker

- `sw.js` 无需改动：`/api/*` 本就绕过缓存直走网络；静态资源 network-first，抓取脚本重新生成的
  `data/articles.js` 会自动取最新。
- 同步数据只存 `localStorage`（容量小、随站点数据量增长可控），不进 SW 缓存。

## 10. 已知限制

1. **B2 自定义头像**：WP REST 只有默认头像；`/api/sync` 返回的增量文章作者头像默认为空，
   打开该文或访问作者页时经详情页补全；纯元信息列表中的头像以占位显示。
2. **WP REST 用户分页**：用户索引最多拉 3 页（300 人）；超出后未收录用户的作者资料走 HTML 回退。
3. **HTML 回退模式**（`mode=html`）不带作者信息与分类映射，仅保证列表增量可用。
4. **时间比较**：增量 `after` 依赖文章 `date` 字段的字符串比较（`YYYY-MM-DD HH:MM:SS`），
   站点时区为站点本地时区，WP REST 的 `date` 与之一致（已实测）。
5. 作者页的文章列表来自 WP REST `posts?author=<wp_id>`，与站点用户页 Vue 渲染的列表可能存在
   排序/范围差异（如私密或置顶状态），属可接受差异。

## 11. 验证记录

- `python -m py_compile server.py scripts/fetch_data.py`：通过（Python 3.11 / 3.13 均可编译）。
- `node --check app.js` / `node --check sw.js`：通过。
- 代理实测（见交付说明）：`/api/status`、`/api/sync`、`/api/article/<id>`、`/api/author/<key>` 均验证返回。
- 抓取脚本实跑：100 篇全部重新抓取，作者字段填充率与正确性已核对。
