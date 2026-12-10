# BugFix · 灵异圈评论打不开（v3.0.17）

- 报告：用户在灵异圈动态卡片点击评论进入详情，评论区一直停在骨架屏，无列表、无错误提示。
- 定位人：齐活林（主理人）
- 定位方式：curl 直连站点 `POST https://www.talkghost.com/wp-json/b2/v1/getTopicCommentList` 实测 + 读站点主题源码 `wp-content/themes/b2/Assets/fontend/circle.js`

## 根因（三处叠加）

### A. orderBy 传了非法值（致命）

站点主题源码里的排序切换只有两种合法值：

```js
if (this.opt.orderBy === 'DESC') { this.opt.orderBy = 'ASC' } else { this.opt.orderBy = 'DESC' }
```

实测（topicId=131015）：

| 请求体 | 结果 |
|---|---|
| `{"topicId":131015,"paged":1,"orderBy":"new"}` | 403 `{"code":"circle_error","message":"参数错误","data":{"status":403}}` |
| `{"topicId":131015,"paged":1}`（不传） | 403 `{"code":"circle_error","message":"错误的参数"}` |
| `{"topicId":131015,"paged":1,"orderBy":"DESC"}` | 200 `{"list":[],"pages":0}` |

前端 `js/circle.js` 的 `loadComments()` 传的是 `orderBy: 'new'` → 恒 403 → 评论永远拿不到。
这与 v3.0.14 修的 `getTopicList` 的 `order_by` 403 属同一类根因（站点对参数白名单校验极严）。

### B. 字段映射全错

站点真实返回（topicId=131334，`orderBy=DESC`）：

```json
{"list":[{
  "floor":3,
  "comment_ID":"101602",
  "comment_content":"上下车那段路可有监控",
  "comment_author":{"id":"1774","name":"止卿尘","avatar":"https://cdn.talkghost.com/uploads/2026/09/2026092805471089.webp","avatar_webp":"...","link":"..."},
  "parent":"0",
  "__date":"2026-12-06 08:55:37",
  "_date":"12月6日",
  "date":"<time class=\"b2timeago\" datetime=\"2026-12-06 08:55:37\">12月6日</time>",
  "child_comments":{"list":[],"count":0,"paged":1,"pages":1,"locked":false},
  "status":"approved","can_edit":false,"vote":0
}],"pages":1}
```

`normalizeComment()` 读的是 `comment_id / content / author / date(时间戳) / comment_parent`，全部取不到：
内容变空串、作者变"匿名"、时间为 0。注意 `date` 是 HTML 片段，不能直接当时间戳。

### C. 失败静默

```js
}).then(function (res) {
  comments.locked = false;
  if (!res || !res.ok) return;   // 403 时直接返回，骨架屏永不消失
```

用户看到的就是"打不开"，没有任何反馈。

## 修复要点

1. `loadComments()` 的 `orderBy` 固定 `'DESC'`；若将来做排序切换，必须白名单 `ASC|DESC`。
2. `normalizeComment()` 适配 `comment_ID / comment_content / comment_author / __date / parent / child_comments`，旧字段作兜底。
3. `renderComments()` 渲染二级回复（`child_comments.list`，仅一层），页面 `pages=0` 时不显示"加载更多"。
4. 失败与异常分支统一收敛为错误态（清掉骨架屏 + 中文可读文案），不再静默 return。

## 未改动项（已验证无需动）

- `commentSubmit` 参数 `{comment_post_ID, comment, comment_parent}` 与站点主题一致；JSON 与 form-urlencoded 站点都能解析（未登录均返回"请先登录之后再参与讨论"）。
- `topicVote` 参数 `{topic_id, index}` 与主题一致。
- 事件委托绑在 `document`（`ui.on` → `onClick`），覆盖层 `layer-circle` 内的"发送评论""加载更多"按钮有效。
- `index.html` 存在 `id="layer-circle"`，`ui.layer('circle')` 可正常取到。
- 代理链路 `requestRemoteJson`（POST + JSON + Bearer）对 `getTopicCommentList` 实测可用，无需改 Kotlin。
