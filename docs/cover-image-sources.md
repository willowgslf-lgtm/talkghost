# TalkGhost 封面图片来源与授权记录

> 记录日期：2026-12-11。用户声明为个人非商用使用；以下素材即便商用也均在授权范围内。

## 1. 文章真实封面（站点自有）

- 文章 `id=130709`《干活杂事2 花盘送鬼/送纸衣类》
- 站点 og:image / featured image：`https://cdn.talkghost.com/uploads/2026/11/2026111800580147.mp4`（视频，不是静态图）
- 同名 `.jpg/.png/.webp/-poster.jpg` 均实测 CDN 404，站点未提供静态 poster。
- 改用该文章正文第一张静态图：`https://cdn.talkghost.com/uploads/2026/11/2026111800590436.webp`（764×1200）
- 实测：HTTP 200、`image/webp`、52,020 字节。属于站点自身内容，随站点 CDN 分发。
- 实现位置：`js/ui.js` 的 `SITE_COVER_FIX` 映射（渲染层补全，不改 `data/articles.js`）。

## 2. 无封面文章的通用兜底底图（免费 / CC0）

| 项目 | 内容 |
| --- | --- |
| 图片标题 | Fog and Forest |
| 作者 | Andrew Neel（Unsplash: @andrewtneel） |
| 原始页面 | https://unsplash.com/photos/nKpgDEB4tRA |
| 授权核验页 | https://commons.wikimedia.org/wiki/File:Fog_and_Forest_(Unsplash).jpg |
| 授权 | **CC0 1.0 Universal Public Domain Dedication**（该图于 2017-06-05 之前在 Unsplash 发布，当时站方采用 CC0；Wikimedia Commons 已核验） |
| 授权链接 | https://creativecommons.org/publicdomain/zero/1.0/ |
| 下载直链 | https://images.unsplash.com/photo-1490676174569-1fa40080e712?w=480&h=720&fit=crop&q=68&fm=webp |
| 下载日期 | 2026-12-11 |
| 本地文件 | `assets/cover-fallback.webp`（480×720，113,720 字节，WebP） |
| SHA-256 | `85797fdef9098f84a66e961635ceb437aefd932ddd8f5b99997ca2884c4c9635` |
| 三处副本 | `assets/`、`web/assets/`、`android/app/src/main/assets/public/assets/` 内容一致 |

**本地化说明：** 图片已下载并随包分发，**没有外链图库**，因此不受 Pixabay/Unsplash 国内可达性或稳定性影响，离线也可用；未使用 COS（本地随包已满足稳定性要求，且避免额外流量与依赖）。图片仅作为兜底封面的底图，在其上叠加暗色蒙层、分类色光晕、月亮图标和分类文字，保持信息流深色视觉一致。

**署名：** CC0 不强制署名，此处仍保留作者与来源以示谢意。
