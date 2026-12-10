# talkghost 主题 UI 视觉规范 ·「深夜卷宗」

> 版本 v1.0 ｜ 适用：中国灵异网 PWA（390–470px 手机视口，暗夜 / 日间双主题）
> 原则：**在现有实现上深化，不推倒重来**。本文所有 token 均沿用 `styles.css` 现有变量名，新增项以「新增」标注，修正项以「修正」标注。
> 落地优先级：P0 对比度修正 → P0 变量落地 → P1 专属细节强化 → P2 可选增强。

---

## 1. 设计概念与情绪关键词

**一句话定位**
> 把手机变成一盏床头灯下翻开的民间故事卷宗——深黑是夜，朱红是印，雾气是翻页时扬起的灰。

**情绪关键词（5 个）**

| 关键词 | 视觉落点 | 现有对应 |
|---|---|---|
| **夜读** | 低照度、高对比、无纯白大面积；所有光都来自「一盏灯」 | `--bg #0b0c10`、雾气渐变 |
| **卷宗** | 编号感、字距拉开的元信息、方角档案章、虚线骑缝 | `.date-line`、`.reader-end` dashed |
| **朱印** | 全场唯一高饱和色；印章微旋转 + 双层发光 | `.brand-mark`、`.auth-seal` |
| **雾隐** | 层次靠渐隐不靠硬边；信息「浮出黑暗」而非「摆在纸上」 | `.app::before` 三层 radial |
| **旧纸** | 日间不是纯白，是泛黄宣纸；夜间是宣纸的负片 | `.app.light` 暖灰底 |

**与通用阅读器的分界线（辨识度三条铁律）**
1. **朱红是唯一的实色**。青玉（accent-2）只做次级导航信息，永不与朱红争夺主视觉。其他一切颜色都是黑、灰、暖白。
2. **形状有语义**：`3px 方角` = 档案印章 / 静态分类；`999px 药丸` = 可交互筛选 / 状态提示；`16–22px 圆角` = 内容容器。不可混用。
3. **所有氛围靠光，不靠边框**。层级由雾气、内发光、阴影建立；边框只是 1px 的低对比收边（`#262832`），不是主角。

---

## 2. 完整配色 Token 表

### 2.1 暗夜主题（`.app.dark` / `:root`）

| 语义 | 变量名 | HEX / 值 | 说明 |
|---|---|---|---|
| 机身外画布 | `--outside` | `#050608` | 保留 · 桌面预览时手机外的黑 |
| 页面底 | `--bg` | `#0b0c10` | 保留 · 品牌底色（theme-color 同步） |
| 表面 1 | `--surface` | `#14161d` | 保留 · 卡片 / 设置组 / 弹窗 |
| 表面 2 | `--surface-2` | `#1c1f28` | 保留 · 缩略图底 / 按压态 |
| 表面 3 | `--surface-3` | `#23262f` | 新增 · 嵌套层 / hover 抬升 |
| 主文字 | `--text` | `#ece9e4` | 保留 · 暖白，不用纯白 |
| 次文字 | `--text-2` | `#9b99a2` | 保留 · 摘要 / 副信息 |
| 弱文字 | `--text-3` | `#8a8892` | **修正**（原 `#6d6b75`，3.73:1 不达标） |
| 分隔线 | `--line` | `#262832` | 保留 · 1px 收边 |
| 强分隔线 | `--line-strong` | `#363945` | 新增 · 分组标题下 / 强调分界 |
| 主色·朱印 | `--accent` | `#c94842` | 保留 · 品牌猩红，填充与发光专用 |
| 印章深红 | `--accent-deep` | `#6d1d1d` | 新增 · 印章渐变终点（现为硬编码） |
| **朱砂文字色** | `--accent-ink` | `#e8706a` | **新增·关键** · 小字/图标用朱红时改用它（见 §8） |
| 强调色·青玉 | `--accent-2` | `#63a7a0` | 保留 · 日期行 / 文字按钮 / 链接 |
| 柔红底 | `--accent-soft` | `#3a1f22` | 保留 · 分类徽章底 / 卡片光晕 |
| 朱红上文字 | `--accent-text` | `#fffaf8` | **修正**（原 `#fff8f5`，4.45:1 差一点） |
| 危险色 | `--danger` | `#e26b62` | 保留 · 错误提示 / 清除 |
| 成功色 | `--success` | `#63a7a0` | 新增 · 映射 accent-2 |
| 警告色 | `--warning` | `#c9a15a` | 新增 · 待同步 / 低频提示 |
| 遮罩 | `--overlay` | `rgba(5,6,8,.86)` | 新增 · 登录弹窗（现为硬编码） |
| 焦点环 | `--focus` | `#e8706a` | 新增 · `:focus-visible` |

### 2.2 日间主题（`.app.light`）

| 语义 | 变量名 | HEX / 值 | 说明 |
|---|---|---|---|
| 机身外画布 | `--outside` | `#d8d4cc` | 保留 |
| 页面底 | `--bg` | `#f2efe9` | 保留 · 泛黄宣纸（theme-color 同步） |
| 表面 1 | `--surface` | `#fffdf8` | 保留 |
| 表面 2 | `--surface-2` | `#eae6dd` | 保留 |
| 表面 3 | `--surface-3` | `#e1dbd0` | 新增 |
| 主文字 | `--text` | `#221f1c` | 保留 |
| 次文字 | `--text-2` | `#6a645d` | 修正（原 `#6d6760`，在 `--surface-2` 上 4.49:1） |
| 弱文字 | `--text-3` | `#69635b` | **修正**（原 `#9b958d`，仅 2.59:1 严重不达标） |
| 分隔线 | `--line` | `#ddd8ce` | 保留 |
| 强分隔线 | `--line-strong` | `#cbc4b8` | 新增 |
| 主色·朱印 | `--accent` | `#a8322c` | 保留 · 日间压深以在浅底上达标 |
| 印章深红 | `--accent-deep` | `#6d1d1d` | 新增 |
| 朱砂文字色 | `--accent-ink` | `#a8322c` | 新增 · 日间与 `--accent` 同值（已达标） |
| 强调色·青玉 | `--accent-2` | `#2f6b66` | 修正（原 `#3e7d77`，4.15:1 不达标） |
| 柔红底 | `--accent-soft` | `#f6e4e1` | 保留 |
| 朱红上文字 | `--accent-text` | `#fff8f5` | 保留（6.33:1 达标） |
| 危险色 | `--danger` | `#b9453d` | 保留 |
| 成功色 | `--success` | `#2f6b66` | 新增 |
| 警告色 | `--warning` | `#8a6a2f` | 新增 |
| 遮罩 | `--overlay` | `rgba(28,24,20,.55)` | 新增 |
| 焦点环 | `--focus` | `#a8322c` | 新增 |

> **主题切换实现提醒（主程）**：`app.js:370 applyTheme()` 同时切换 `.dark` / `.light` 两个类并更新 `meta[theme-color]`。新增 token 必须同时写进 `:root`（暗）与 `.app.light`，否则日间会继承暗色值。

---

## 3. 字体层级

**字体族**
- `--serif: "Songti SC", "STSong", "SimSun", "Noto Serif CJK SC", serif` — 保留，**仅用于标题、印章、首字下沉、数字统计**。这是「卷宗感」的核心。
- `--sans: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif` — 新增变量（现硬编码在 `body`），用于正文与所有功能文字。

| 层级 | 字体族 | 字号 | 行高 | 字重 | 字距 | 对应类 |
|---|---|---|---|---|---|---|
| 氛围主标题 | serif | 33px | 1.32 | 800 | 1.5px | `.hero-title` |
| 页标题 | serif | 29px | 1.35 | 800 | 2px | `.page-intro h1` |
| 阅读页标题 | serif | 26px | 1.42 | 800 | 1px | `.reader-content h1` |
| 弹窗标题 | serif | 20px | 1.4 | 800 | 1px | `.auth-panel h2` |
| 区块标题 / 品牌名 | serif | 17px | 1.3 | 800 | 1.4px | `.section-title`, `.brand-name` |
| 分类名 | serif | 16px | 1.3 | 800 | 1px | `.cat-name` |
| 卡片标题 | serif | 15px | 1.45 | 750 | .3px | `.card-title` |
| 按钮文字 | sans | 13px | 1.4 | 700 | 1px | `.primary-btn` |
| 正文 | sans | `calc(16px * var(--font-scale, 1))` | **2.02** | 400 | .3px | `.reader-text` |
| 摘要 | sans | 11.5px | 1.55 | 400 | 0 | `.card-excerpt` |
| 筛选标签 | sans | 12px | 1.2 | 600 | 0 | `.chip` |
| 元信息 | sans | 10–10.5px | 1.4 | 600 | .5–1.2px | `.card-meta`, `.reader-meta` |
| 档案编号行 | sans | 10px | 1.4 | 700 | **2.4px** | `.date-line` |

**字号缩放**：`--font-scale` 由 `app.js` 写入（0.85–1.30，步长 0.05），只作用于 `.reader-text`，不影响 UI  chrome——保留此设计。

> **可选强化（待用户拍板）**：阅读正文是否整体改宋体？目前正文用 sans，标题用 serif，是清晰的层次分工，建议保留。若用户追求极致「旧纸卷宗」感，可试点 `font-family: var(--serif); font-size: calc(16.5px * var(--font-scale))`，但宋体小字号笔画偏细，需真机验证。**默认不启用。**

---

## 4. 间距、圆角、阴影与氛围质感

### 4.1 间距刻度（新增 token）

| token | 值 | 典型用途 |
|---|---|---|
| `--sp-1` | 4px | 徽章内间距、图标间隙 |
| `--sp-2` | 8px | chip 间距、列表 gap |
| `--sp-3` | 12px | 卡片 padding、卡片内 gap |
| `--sp-4` | 16px | 搜索/数据页 padding |
| `--sp-5` | 20px | 主滚动区左右 gutter（现 18px，见下） |
| `--sp-6` | 24px | 区块间距 |
| `--sp-7` | 32px | 大段落分隔 |
| `--sp-8` | 40px | 空状态留白 |

- 新增 `--gutter: 18px`，统一现有 `.scroll`/`.topbar-inner` 的左右 18px，**不改视觉**。
- 新增 `--max-app-w: 480px`（现 `.app` 硬编码）。
- 保留 `--top-h: 58px`、`--tab-h: 66px`，均已含 safe-area 处理。

### 4.2 圆角语义（新增 token）

| token | 值 | 语义 | 应用 |
|---|---|---|---|
| `--r-stamp` | 3px | 档案章 / 静态分类 | `.hero-tag`, `.reader-cats span` |
| `--r-sm` | 10px | 控件 | `.thumb`, `.primary-btn`, `.field input` |
| `--r-md` | 16px | 内容块 | `.card`, `.remote-box` |
| `--r-lg` | 20px | 大容器 | `.hero-card`, `.profile-card`, `.stat-row` |
| `--r-xl` | 22px | 浮层 | `.auth-panel` |
| `--r-pill` | 999px | 交互筛选 / 状态 | `.chip`, `.toast`, `.source-btn` |

### 4.3 阴影与发光（新增 token）

| token | 暗夜 | 日间 | 用途 |
|---|---|---|---|
| `--shadow` | `0 14px 36px rgba(0,0,0,.48)` | `0 12px 30px rgba(60,40,30,.12)` | 保留 · 卡片浮起 |
| `--shadow-sm` | `0 4px 14px rgba(0,0,0,.32)` | `0 4px 12px rgba(60,40,30,.08)` | 按压态、小控件 |
| `--shadow-panel` | `0 20px 60px rgba(0,0,0,.5)` | `0 20px 60px rgba(60,40,30,.18)` | 弹窗 |
| `--glow-accent` | `0 0 16px rgba(201,72,66,.28)` | `0 0 16px rgba(168,50,44,.16)` | chip 激活、按钮 |
| `--glow-jade` | `0 0 12px rgba(99,167,160,.28)` | `0 0 12px rgba(47,107,102,.16)` | 次要强调 |
| `--glow-seal` | `0 0 18px rgba(201,72,66,.32), inset 0 0 10px rgba(0,0,0,.22)` | `0 0 18px rgba(168,50,44,.24), inset 0 0 10px rgba(255,255,255,.18)` | 印章双层光 |

**印章三要素（不可省略）**：`linear-gradient(145deg, var(--accent), var(--accent-deep))` + `transform: rotate(-3deg)` + `--glow-seal`。当前 `.brand-mark` / `.auth-seal` 已具备，仅把硬编码色替换为 token。

### 4.4 氛围质感量化参数

**雾气（`.app::before`，三层 radial，保留并 token 化）**

| 层 | 位置 | 形状 | 暗夜色 | 日间色 |
|---|---|---|---|---|
| 1 朱砂雾 | `18% -8%` | `ellipse 90% 42%` | `rgba(120,36,40,.24)` | `rgba(150,70,66,.12)` |
| 2 青玉雾 | `96% 8%` | `ellipse 75% 38%` | `rgba(52,96,96,.16)` | `rgba(60,120,114,.10)` |
| 3 地气 | `50% 108%` | `ellipse 120% 55%` | `rgba(70,22,28,.18)` | `rgba(120,70,60,.10)` |

- token：`--fog-1` / `--fog-2` / `--fog-3` / `--fog-opacity`（暗 `1`，日间 `.35`）。
- 每层 `transparent` 停靠点保持原值 62% / 60% / 68%——**不要收紧**，渐隐要"散"。

**颗粒（`.app::after`，保留并 token 化）**
- SVG `feTurbulence type="fractalNoise" baseFrequency=".85" numOctaves="3" stitchTiles="stitch"`，tile `160×160`。
- 不透明度：`--grain-opacity` = 暗 `.028` / 日间 `.015`。**上限 `.04`**，超过会变成噪点贴图而非纸感。

**可选暗角（P2）**：`.app::before` 追加 `inset 0 0 90px rgba(0,0,0,.28)`（日间 `transparent`），token `--vignette`。让视线自然落向中央文字。

---

## 5. 核心组件视觉规格

| 组件 | 关键规格 | 专属细节 / 变更 |
|---|---|---|
| **精选卡** `.hero-card` | 196px 高，radius `--r-lg`，1px `rgba(255,255,255,.07)` 边，`--shadow` | 图 `opacity:.5; saturate(.6)`；双层遮罩（底部压黑 `.94` + 右上朱砂 `.3`）。**新增**：`inset 0 1px 0 rgba(255,180,170,.18)` 顶部朱砂高光；`.hero-tag` 前加 `::before` 4px 方点强化「印」感 |
| **分类标签** `.chip` | padding `8px 15px`，radius `--r-pill`，12px/600，`--surface` + `--line` | 激活：`--accent` 填充 + `--glow-accent`。**规则**：药丸=可筛选；方角徽章=静态分类，分工不变 |
| **文章列表项** `.card` | padding 12px，gap 12px，radius `--r-md`，`--surface` 92% | `:active` `scale(.982)` + `border-color rgba(201,72,66,.5)` + `--shadow`。thumb 88px / compact 74px，渐变由 `app.js palettes` 注入（保留，见 §9 风险） |
| **底部导航** `.tabbar` | 66px + safe-area，`--surface` 90% + `blur(20px)`，顶 1px `--line` | 激活：图标 `--accent`（**改 `--accent-ink` 以满足对比度**）+ 底部 4px 圆点 `--glow-accent`。**新增**：激活图标 `translateY(-1px)`，1px 克制抬升 |
| **主按钮** `.primary-btn` | radius `--r-sm`，padding `11px 18px`，13px/700，`--glow-accent` | **修正**：加 `min-height:44px` 满足触控目标；`:active scale(.97)` 保持 |
| **幽灵按钮** `.ghost-btn` | 1px `--line`，radius 10px，12px，`--text-2` | 按压填充 `--surface-2` |
| **输入框** `.field input` | radius `--r-sm`，padding `12px 13px`，14px，`--bg` + `--line` | **新增**：`:focus` 除改边框外加 `box-shadow: 0 0 0 3px rgba(201,72,66,.16)`（当前 `outline:none` 无焦点反馈，属可访问性缺口） |
| **登录弹窗** `.auth-overlay` / `.auth-panel` | 遮罩 `--overlay` + `blur(12px)`；面板 max 380px，radius `--r-xl`，padding `30px 22px 22px`，`--shadow-panel` | 印章 46px / `rotate(-3deg)` / `--glow-seal`；面板顶部加 `inset 0 1px 0 rgba(255,180,170,.14)` |
| **标签徽章** `.reader-cats span` | radius `--r-stamp`，10px/700，padding `5px 10px` | 文字 `--accent` → **改 `--accent-ink`**（暗夜 3.21:1 → 4.97:1）；底 `--accent-soft`，1px `rgba(201,72,66,.18)` |
| **分类卡** `.cat-card` | min-height 108px，radius 17px，2 列 grid，gap 10px | 右上角 92px 模糊光斑 `--cat-soft`；数字用 serif 18px `--cat-color`（JS 注入，见风险） |
| **设置行** `.setting-row` | min-height 53px，1px `--line` 分隔 | 图标 `--accent`（≥19px 属大图形，3:1 即达标，可保留）；文字保持 `--text` |
| **Toast** `.toast` | radius `--r-pill`，12px，底部浮于 tabbar 上 24px | 暗底 `rgba(28,16,18,.95)` + 1px `rgba(201,72,66,.36)`，16.8:1 达标，保留 |

---

## 6. 阅读页专项

### 6.1 首字下沉（真·drop cap 强化）

现有 `::first-letter` 只放大不浮动，行高会被撑开。建议改为：

```css
.reader-text p:first-child::first-letter {
  float: left;                 /* 关键：真正下沉 */
  color: var(--accent-ink);    /* 暗夜用亮朱砂，4.97:1 */
  font-family: var(--serif);
  font-size: 2.9em;
  line-height: .86;
  margin: .08em .12em 0 0;
  text-shadow: 0 0 18px rgba(201, 72, 66, .35);
}
```

- 只在**第一段**生效，全文其余段落保持干净——这是本产品最强的记忆点。
- 日间 `--accent-ink` 自动切到 `#a8322c`。

### 6.2 正文排版

```
font-family: var(--sans);
font-size: calc(16px * var(--font-scale, 1));
line-height: 2.02;
letter-spacing: .3px;
color: color-mix(in srgb, var(--text) 88%, transparent);
text-align: justify;              /* 新增：中文两端对齐，边缘齐整 */
text-justify: inter-ideograph;
```
- 段间距 `margin-bottom: 21px`，空段落隐藏（保留）。
- 正文图：`border-radius: 12px; filter: saturate(.8)`，最多 3 张（保留）。

### 6.3 阅读进度条

- 顶部 3px，`--accent` 填充 + `0 0 10px var(--accent)` 发光，`width` 过渡 `.1s`（保留）。
- **新增轨道**：`.reader-progress { background: rgba(201,72,66,.12); }` — 否则 0% 时无参照，用户不知道有进度条。

### 6.4 引用与注释（新增，当前缺失）

```css
.reader-text blockquote {
  margin: 8px 0 22px;
  padding: 12px 14px;
  border-left: 2px solid var(--accent);
  border-radius: 0 var(--r-sm) var(--r-sm) 0;
  background: color-mix(in srgb, var(--accent-soft) 55%, transparent);
  color: var(--text-2);
  font-family: var(--serif);
  font-size: calc(15px * var(--font-scale, 1));
  line-height: 1.9;
}
.reader-text .reader-note {
  font-size: 11px; color: var(--text-2); letter-spacing: .4px;
  border-top: 1px dashed var(--line-strong); padding-top: 10px; margin-top: 24px;
}
```

**「骑缝线」母题**：把 `.reader-end` 的 `border-top: 1px dashed var(--line)` 正式确立为卷宗骑缝线，并将 `--line` 换成 `--line-strong` 让它在长文末尾更可辨。

### 6.5 文末

`本文内容来自中国灵异网` + 两个 `.source-btn`（站点评论 / 阅读原文），保留现状；按钮内图标 `--accent`（19px 以下小图标建议改 `--accent-ink`）。

---

## 7. 动效规范（克制原则）

**总基调**：uses 位移 ≤ 14px、无回弹、无循环动画、无闪烁。印章**永不**持续旋转或呼吸——静态才有权威感。

| 场景 | 时长 | 缓动 | 规格 | 现状 |
|---|---|---|---|---|
| 页面切换 `.screen` | 300ms | `ease` | `opacity 0→1` + `translateY(10px)→0` | 保留 |
| 阅读页 / 数据页抽屉 | 300ms | `--ease-sheet: cubic-bezier(.32,.72,0,1)` | `translateY(100%)→0` | 保留，token 化 |
| 搜索层 | 220ms | `ease` | `translateY(-14px)→0` + fade | 保留 |
| 弹窗 | 220ms | `ease` | fade + visibility | 保留 |
| **卡片入场** | 320ms | `--ease-out` | 新增错峰：`animation: fadeUp .32s ease both; animation-delay: calc(var(--i, 0) * 30ms)`，**最多 6 项**（≤150ms），`app.js` 渲染时写 `--i` | P1 新增 |
| 按钮反馈 | 120–180ms | `--ease-out` | `:active scale(.93–.97)` | 保留，token 化 |
| 进度条 | 100ms | `linear` | width | 保留 |
| Toast | 200ms | `ease` | fade + translateY(14px) | 保留 |

新增 motion token：
```
--dur-fast: 120ms;  --dur-base: 180ms;  --dur-slow: 300ms;
--ease-out: cubic-bezier(.22,.61,.36,1);
--ease-sheet: cubic-bezier(.32,.72,0,1);
```
- `@media (prefers-reduced-motion: reduce)` 现有全局归零规则**必须保留**。
- 关闭页面时不要做退场动画（当前直接切类），避免"关不掉"的拖沓感。

---

## 8. 可访问性

### 8.1 对比度实测（WCAG 2.1，已按公式计算）

**达标项（保留）**

| 组合 | 比值 | 判定 |
|---|---|---|
| 暗 `#ece9e4` / `#0b0c10` | **16.14:1** | AAA |
| 暗 `#ece9e4` / `#14161d` | 14.92:1 | AAA |
| 暗 `#9b99a2` / `#14161d` | 6.43:1 | AA |
| 暗 `#63a7a0` / `#0b0c10` | 7.04:1 | AA |
| 暗 `#e26b62` / `#0b0c10` | 6.06:1 | AA |
| 亮 `#221f1c` / `#f2efe9` | 14.29:1 | AAA |
| 亮 `#a8322c` / `#f2efe9` | 5.80:1 | AA |
| 亮 `#fff8f5` / `#a8322c` | 6.33:1 | AA |

**不达标项（必须修正，这是本次 P0）**

| 组合 | 现状 | 问题 | 修正 |
|---|---|---|---|
| 暗 `--accent` / `--bg` | 4.18:1 | 小字不达标 | 小字改用 `--accent-ink #e8706a` → **6.48:1** |
| 暗 `--accent` / `--accent-soft` | 3.21:1 | 分类徽章不达标 | 同上 → **4.97:1** |
| 暗 `--accent` / `--surface-2` | 3.52:1 | 激活 tab 不达标 | 同上 → **5.45:1** |
| 暗 `--accent-text` / `--accent` | 4.45:1 | 差 0.05 | `--accent-text` → `#fffaf8` → **4.52:1** |
| 暗 `--text-3` / `--bg` | 3.73:1 | 元信息不达标 | → `#8a8892` → **5.24:1** |
| 亮 `--text-3` / `--bg` | 2.59:1 | 严重不达标 | → `#69635b` → **5.17:1** |
| 亮 `--text-2` / `--surface-2` | 4.49:1 | 差 0.01 | → `#6a645d` → **4.69:1** |
| 亮 `--accent-2` / `--bg` | 4.15:1 | 文字按钮不达标 | → `#2f6b66` → **5.36:1** |

> **落地规则**：`--accent` 继续用于**填充、边框、发光、≥24px 大字**；凡是 `≤14px 的朱砂文字或小图标`，一律改用 `--accent-ink`。这样既保住品牌猩红的浓度，又让文字达标。

### 8.2 触控目标

| 元素 | 现状 | 建议 |
|---|---|---|
| `.primary-btn` | 约 38px 高 | **min-height 44px** |
| `.icon-btn` | 38×38 | 视觉保留 38，加 `::after` 扩到 44×44 命中区 |
| `.icon-btn.small` | 30×30 | 命中区扩到 44（搜索关闭） |
| `.chip` | 约 32px 高 | `min-height: 36px`（横向可滚动区，可略放宽） |
| `.tab` | 66px 高 | 达标 |
| `.setting-row` | 53px | 达标 |
| `.card` / `.cat-card` | 大面积 | 达标 |

### 8.3 其他

- **焦点可见（新增）**：全局 `:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }`。当前输入框 `outline:none`、按钮无焦点样式，键盘/外接设备用户无法定位。
- **不依赖单一颜色**：激活态已有「颜色 + 圆点 / 填充 / 实心图标」双通道，达标；新增样式请勿破坏。
- **字号自适应**：`--font-scale` 85%–130% 已实现，保留并确认设置页滑杆可达。
- **降低动效**：`prefers-reduced-motion` 已处理，保留。
- **双主题**：暗/日间均已实现，日间不是简单反色而是独立暖色阶，保留。

---

## 9. 与现有风格的衔接

### 9.1 保留（不动）
- 深黑底 `#0b0c10`、朱红 `#c94842`、青玉 `#63a7a0` 三色关系
- 印章微旋转 + 双层发光（`.brand-mark`, `.auth-seal`）
- 三层雾气 + SVG 颗粒 + 各自日间透明度
- 宋体标题体系、字距拉开的元信息
- 首字下沉概念、3px 阅读进度条、虚线文末
- 圆角层级、safe-area 处理、双主题切换、`--font-scale`
- `prefers-reduced-motion` 全局降级
- `app.js` 的 6 组缩略图渐变 `palettes`（保持视觉多样性）

### 9.2 强化（小改，收益大）
- 形状语义化：方角（章/分类） vs 药丸（筛选/状态）明确分工
- 印章顶部朱砂高光、卡片内高光、进度条轨道
- 首字下沉改为**真浮动** drop cap
- 卡片入场错峰（最多 6 项）
- 强调 tab / 徽章的朱砂文字改用 `--accent-ink`

### 9.3 新增
- 全部 space / radius / duration / easing / shadow / fog / grain token
- `--accent-ink`, `--surface-3`, `--line-strong`, `--focus`, `--overlay`, `--success`, `--warning`, `--accent-deep`
- `blockquote` / `.reader-note` / 「骑缝线」母题
- `:focus-visible` 焦点环、触控命中区扩展

### 9.4 修正（对比度驱动，P0）
- `--text-3`（暗 `#6d6b75`→`#8a8892`，亮 `#9b958d`→`#69635b`）
- `--text-2`（亮 `#6d6760`→`#6a645d`）
- `--accent-2`（亮 `#3e7d77`→`#2f6b66`）
- `--accent-text`（暗 `#fff8f5`→`#fffaf8`）

### 9.5 CSS 变量最终清单（主程可直接粘贴）

```css
:root, .app.dark {
  /* 表面与文字 */
  --outside: #050608;        --bg: #0b0c10;
  --surface: #14161d;        --surface-2: #1c1f28;   --surface-3: #23262f; /*新增*/
  --text: #ece9e4;           --text-2: #9b99a2;       --text-3: #8a8892;   /*修正*/
  --line: #262832;           --line-strong: #363945;                      /*新增*/
  /* 品牌色 */
  --accent: #c94842;         --accent-deep: #6d1d1d;  /*新增*/
  --accent-ink: #e8706a;     /*新增·关键*/
  --accent-2: #63a7a0;       --accent-soft: #3a1f22;  --accent-text: #fffaf8; /*修正*/
  --danger: #e26b62;         --success: #63a7a0;      --warning: #c9a15a;  /*新增*/
  --overlay: rgba(5,6,8,.86);--focus: #e8706a;                            /*新增*/
  /* 氛围 */
  --fog-1: rgba(120,36,40,.24); --fog-2: rgba(52,96,96,.16); --fog-3: rgba(70,22,28,.18);
  --fog-opacity: 1;          --grain-opacity: .028;    --vignette: rgba(0,0,0,.28);
  /* 阴影发光 */
  --shadow: 0 14px 36px rgba(0,0,0,.48);
  --shadow-sm: 0 4px 14px rgba(0,0,0,.32);
  --shadow-panel: 0 20px 60px rgba(0,0,0,.5);
  --glow-accent: 0 0 16px rgba(201,72,66,.28);
  --glow-jade: 0 0 12px rgba(99,167,160,.28);
  --glow-seal: 0 0 18px rgba(201,72,66,.32), inset 0 0 10px rgba(0,0,0,.22);
  /* 字体 */
  --serif: "Songti SC","STSong","SimSun","Noto Serif CJK SC",serif;
  --sans: -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei","Segoe UI",sans-serif;
  --font-scale: 1;
  /* 布局 */
  --top-h: 58px; --tab-h: 66px; --gutter: 18px; --max-app-w: 480px;
  --sp-1:4px; --sp-2:8px; --sp-3:12px; --sp-4:16px; --sp-5:20px; --sp-6:24px; --sp-7:32px; --sp-8:40px;
  --r-stamp:3px; --r-sm:10px; --r-md:16px; --r-lg:20px; --r-xl:22px; --r-pill:999px;
  /* 动效 */
  --dur-fast:120ms; --dur-base:180ms; --dur-slow:300ms;
  --ease-out: cubic-bezier(.22,.61,.36,1);
  --ease-sheet: cubic-bezier(.32,.72,0,1);
}

.app.light {
  --outside: #d8d4cc;        --bg: #f2efe9;
  --surface: #fffdf8;        --surface-2: #eae6dd;    --surface-3: #e1dbd0;
  --text: #221f1c;           --text-2: #6a645d;       --text-3: #69635b;  /*修正*/
  --line: #ddd8ce;           --line-strong: #cbc4b8;
  --accent: #a8322c;         --accent-deep: #6d1d1d;  --accent-ink: #a8322c;
  --accent-2: #2f6b66;       /*修正*/ --accent-soft: #f6e4e1; --accent-text: #fff8f5;
  --danger: #b9453d;         --success: #2f6b66;      --warning: #8a6a2f;
  --overlay: rgba(28,24,20,.55); --focus: #a8322c;
  --fog-1: rgba(150,70,66,.12); --fog-2: rgba(60,120,114,.10); --fog-3: rgba(120,70,60,.10);
  --fog-opacity: .35;        --grain-opacity: .015;   --vignette: transparent;
  --shadow: 0 12px 30px rgba(60,40,30,.12);
  --shadow-sm: 0 4px 12px rgba(60,40,30,.08);
  --shadow-panel: 0 20px 60px rgba(60,40,30,.18);
  --glow-accent: 0 0 16px rgba(168,50,44,.16);
  --glow-jade: 0 0 12px rgba(47,107,102,.16);
  --glow-seal: 0 0 18px rgba(168,50,44,.24), inset 0 0 10px rgba(255,255,255,.18);
}
```

> 注意：现 `:root` 只定义暗色、`.app.light` 覆盖。若改为 `:root, .app.dark` 并列，需确认 `.app.dark` 特异性不会在日间被误触发——`app.js` 保证两互斥，安全。若主程希望最小改动，也可保留原结构，只把新增/修正值补进两个块。

---

## 10. 可视化色板与字阶

### 10.1 色板对照

| 色阶 | 暗夜 | 日间 | 角色 |
|---|---|---|---|
| canvas | `████` `#050608` | `████` `#d8d4cc` | 机身外 |
| bg | `████` `#0b0c10` | `████` `#f2efe9` | 页面底 |
| surface | `████` `#14161d` | `████` `#fffdf8` | 卡片 |
| surface-2 | `████` `#1c1f28` | `████` `#eae6dd` | 嵌套 |
| surface-3 | `████` `#23262f` | `████` `#e1dbd0` | 抬升 |
| line | `████` `#262832` | `████` `#ddd8ce` | 收边 |
| text-3 | `████` `#8a8892` | `████` `#69635b` | 弱文字 |
| text-2 | `████` `#9b99a2` | `████` `#6a645d` | 次文字 |
| text | `████` `#ece9e4` | `████` `#221f1c` | 主文字 |
| accent-soft | `████` `#3a1f22` | `████` `#f6e4e1` | 柔红底 |
| accent-deep | `████` `#6d1d1d` | `████` `#6d1d1d` | 印章深 |
| **accent** | `████` `#c94842` | `████` `#a8322c` | **朱印** |
| **accent-ink** | `████` `#e8706a` | `████` `#a8322c` | **朱砂文字** |
| accent-2 | `████` `#63a7a0` | `████` `#2f6b66` | 青玉 |
| danger | `████` `#e26b62` | `████` `#b9453d` | 危险 |
| warning | `████` `#c9a15a` | `████` `#8a6a2f` | 警告 |

### 10.2 色相关系示意（SVG）

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 300" width="680" height="300">
  <rect width="680" height="300" fill="#0b0c10"/>
  <!-- 暗夜色阶 -->
  <g>
    <rect x="20" y="20" width="60" height="60" rx="10" fill="#14161d" stroke="#262832"/>
    <rect x="88" y="20" width="60" height="60" rx="10" fill="#1c1f28" stroke="#262832"/>
    <rect x="156" y="20" width="60" height="60" rx="10" fill="#3a1f22" stroke="#262832"/>
    <rect x="224" y="20" width="60" height="60" rx="10" fill="#c94842"/>
    <rect x="292" y="20" width="60" height="60" rx="10" fill="#e8706a"/>
    <rect x="360" y="20" width="60" height="60" rx="10" fill="#63a7a0"/>
    <rect x="428" y="20" width="60" height="60" rx="10" fill="#ece9e4"/>
    <text x="20" y="100" fill="#8a8892" font-size="10">surface → surface2 → soft → accent → ink → jade → text</text>
  </g>
  <!-- 印章 -->
  <g transform="translate(530,20) rotate(-3 35 35)">
    <rect width="70" height="70" rx="12" fill="#c94842" stroke="#ffb4aa" stroke-opacity=".3"/>
    <text x="35" y="49" text-anchor="middle" fill="#fffaf8" font-size="36" font-family="serif" font-weight="bold">灵</text>
  </g>
  <text x="530" y="106" fill="#8a8892" font-size="10">brand seal · rotate -3°</text>
  <!-- 字阶 -->
  <g fill="#ece9e4" font-family="serif">
    <text x="20" y="150" font-size="33" font-weight="bold">夜深了，听一个故事。</text>
    <text x="20" y="190" font-size="26" font-weight="bold">阅读页标题 26px / 1.42</text>
    <text x="20" y="222" font-size="17" font-weight="bold">区块标题 17px</text>
    <text x="20" y="248" font-size="15" font-weight="bold">卡片标题 15px</text>
  </g>
  <text x="20" y="276" fill="#9b99a2" font-size="12" font-family="sans-serif">正文 16px / 2.02 · 摘要 11.5px · 元信息 10px / tracking 1.2px</text>
  <!-- 雾气示意 -->
  <ellipse cx="120" cy="130" rx="90" ry="30" fill="#782428" opacity=".24"/>
  <ellipse cx="560" cy="150" rx="70" ry="26" fill="#346060" opacity=".16"/>
</svg>
```

### 10.3 字阶速查（从大到小）

`33 → 29 → 26 → 20 → 17 → 16 → 15 → 13 → 12 → 11.5 → 10.5 → 10 (px)`
主体：**serif 只上标题与数字**，sans 承担功能文字；`10px` 仅限元信息且必须配 `--text-2` 以上亮度。

---

## 附：落地检查清单（交付主程）

- [ ] P0：把 4 处对比度修正值写进 `:root` / `.app.light`（§9.4）
- [ ] P0：全局搜索 `var(--accent)` 作为**文字颜色**的位置，≤14px 的改为 `var(--accent-ink)`（重点 `.card-cat`, `.reader-cats span`, `.tab.active`, `.stat-item strong`）
- [ ] P0：补 `:focus-visible`，输入框 focus 加 ring
- [ ] P1：按钮 / icon-btn 触控命中区 ≥44px
- [ ] P1：新增 token 全量落地（§9.5），硬编码色替换为 token（印章渐变、遮罩、雾气、颗粒）
- [ ] P1：首字下沉改真浮动；进度条加轨道
- [ ] P2：卡片入场错峰（需 `app.js` 写 `--i`）；可选暗角；blockquote 样式（正文数据暂无引用，可先备好）
- [ ] 验收：真机 390px / 470px × 暗/日间 × 字号 85%/100%/130% 四象限走查

---

## 附：已知风险与实现提醒

1. **`--outside` 作用域缺陷（现存 bug）**：`styles.css` 中 `body { background: var(--outside) }`，但 `--outside` 定义在 `:root` 与 `.app.light` 上。`body` 是 `.app` 的父级，**读不到 `.app.light` 的覆盖值**，所以日间模式下机身外的画布始终保持暗色 `#050608`。手机全屏时不明显，桌面预览（≥520px）会出现"亮手机 + 黑桌面"。修法：把日间 `--outside` 提到 `html:has(.app.light)` 或由 `app.js applyTheme()` 在 `document.documentElement` 上同步写一个 `data-theme` 属性。此项需主程确认修法。
2. **JS 硬编码色未 token 化**：`app.js:39-42` 的 6 组缩略图渐变 `palettes`、`:263-264` 的分类卡 `colors`/`softs` 都是固定 HEX，不随主题变化。其中 `--cat-soft` 用的是浅色（`#ece8ff` 等），在暗夜卡上以 opacity .55 呈现为明显亮斑——若觉得过曝，可在 `.app.light` 之外单独为暗夜降低 `opacity` 到 `.35`，或改由 JS 注入主题感知色。缩略图渐变建议**保留现状**（视觉多样性是特色）。
3. **`color-mix()` 依赖**：现有 CSS 已用 `color-mix(in srgb, ...)`（`.card`, `.topbar`, `.reader-text` 等）。目标 PWA 需 iOS 16.2+ / Chrome 111+；若需兼容更老系统，须提供回退色。本文新增的 `--shadow-sm`/`--overlay` 等不额外引入新语法。
4. **印章微旋转的可访问性**：`rotate(-3deg)` 是品牌资产，不影响阅读，保留；但 `--glow-seal` 的外发光在低端 OLED 上可能有色带，真机验一下。
5. **对比度修正的视觉代价**：提亮 `--text-3` 后，元信息会比现在更清楚、"幽灵感"略降。这是刻意取舍（AA 优先）。若用户明确偏好原来更淡的观感，退路是：恢复原值但把 `--text-3` **仅用于 ≥14px 或纯装饰**，元信息一律用 `--text-2`。请用户拍板。
6. **blockquote 暂无数据支撑**：当前文章数据只有纯段落与图片，阅读页引用样式属于"预备规格"，可在 `app.js` 解析到 `<blockquote>` 时自动生效，无需改动现有渲染。
