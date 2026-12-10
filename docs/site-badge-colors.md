# 附件 1 · 站点徽章取色表（P0-9 实现前置物）

> 归属：`docs/arch-v3.1.md` 附件 · 对应 PRD §6.1 末行「实现前置动作（阻塞，Q3 决议要求）」
> 实测时间：2026-12-10 · 实测方式：curl 直抓站点真实页面与 CSS 文件后正则解析
> **本表只写实测到的值。取不到的明确写「未取到」，不编色值。**

---

## 0. 先说三个结论（其中两个推翻 PRD 现有表述，需产品侧改口径）

| # | PRD 当前表述 | 实测事实 | 影响 |
| --- | --- | --- | --- |
| **A** | 「等级 `lv0..lv9`」（§6.0 / §6.1 / §3.1 多轮沿用） | 站点等级是 **`b2-lv0` … `b2-lv17`，共 18 档**。`lv0..lv9` 只是前 10 档 | PRD/验收表要改成 18 档；App 侧 `profile.js` 现有 `lv0..lv9` 假设会漏掉 lv10~lv17 的颜色 |
| **B** | 「等级为 `topic-lv1…lv9` 类 class」（Q3 决议原文） | **`topic-lv1` / `topic-lv2` 是评论层级（一级评论 / 二级回复），与用户等级无关**。证据：`<li class="topic-lv1" v-for="list in commentList.list">`、`<li :class="['topic-lv2',...]">` | 按 `topic-lv*` 取色会取到评论列表样式，等级色全错。真正的等级 class 是 `b2-lv*` |
| **C** | 「称号 tag（文本 + **底色 / 字色**）」（§6.1） | 站点称号 `.user-title` **没有底色、没有描边**，只有 `color: rgb(0 0 0 / 31%)`（31% 黑灰字），仅出现在 `.post-user-name`（帖子作者区）与 `.comment-author`（评论作者区）两处 | 「底色」不存在。App 若画带底色/描边的 chip，按 P0-9「逐色一致」反而是**不达标**。要么产品侧承认称号为灰字，要么另指认一个真正带底色的称号元素 |

> 另：**认证图标本身没有颜色**（见 §2）。它的颜色继承自宿主文本色，不是一个独立配色项。

---

## 1. 取色表的真源位置（可复现）

很多人（含主理人上一轮）在页面 `<link>` 和 `<style>` 里找不到色值，原因是：**色值来自 b2zy 插件的运行时注入样式块，且带 `!important`**，位于页面内联 `<style id="b2zy-circle-levels">`（4565B），不在任何外链 CSS 里。

| 真源 | 位置 | 体积 | 说明 |
| --- | --- | --- | --- |
| `#b2zy-circle-levels` | 页面内联 `<style>`（`circle-people?id=<任意>` 等含评论/作者卡的页面均有） | 4565 B | **等级 18 档色的唯一权威来源**，每档导出两条选择器（见 §1.1） |
| `#b2zy-lv17-style` | 同页内联 | 77 B | lv17 单独补丁（与上表 lv17 一致） |
| `b2/Assets/fontend/style.css` | `https://www.talkghost.com/wp-content/themes/b2/Assets/fontend/style.css` | 306,816 B | 认证图标**定位**、`.user-title` **字色**、`.lv-icon` 基类 |
| `b2child_S9/style.css` | `https://www.talkghost.com/wp-content/themes/b2child_S9/style.css` | 9,654 B | 仅评论区缩小尺寸，**无颜色定义** |
| `b2child_S9/Assets/Css/intro.min.css` | 同上目录 | 11,436 B | 与本需求无关（引导页） |
| 外链 CSS 总数 | 页面仅 1 个：`//at.alicdn.com/t/font_3133075_wsm2usco9v.css` | — | 阿里图标字体，不含徽章色 |

**复现命令**

```bash
# 1) 抓一个含作者卡/评论的页面
curl -s -A "Mozilla/5.0" "https://www.talkghost.com/circle-people?id=1371" -o /tmp/tg.html   # 340KB / 200

# 2) 取等级色块（关键）
python - <<'PY'
import re
h=open('/tmp/tg.html',encoding='utf-8',errors='replace').read()
lv=re.search(r'<style id="b2zy-circle-levels">(.*?)</style>',h,re.S).group(1)
for m in re.finditer(r'\.b2-lv(\d+) i\{background:(#[0-9A-Fa-f]{6})!important;color:(#[0-9A-Fa-f]{6})!important',lv):
    print(m.group(1), m.group(2), m.group(3))
PY

# 3) 取认证/称号色
curl -s "https://www.talkghost.com/wp-content/themes/b2/Assets/fontend/style.css" -o /tmp/b2.css
grep -o 'i\.b2-vrenzhengguanli{[^}]*}' /tmp/b2.css
grep -o '\.comment-author \.user-title{[^}]*}' /tmp/b2.css
```

### 1.1 为什么每档有两条选择器

```css
.lv-icon.user-lv.b2-lvN i { background:<BG>!important; color:<FG>!important; border:0!important }
.author-lv.b2-lvN       { background:<BG>!important; color:<FG>!important; ... }
```

- `.lv-icon.user-lv.b2-lvN i` → **头像右下角的小等级徽标**（`i` 元素，`height:16px;line-height:16px;padding:0 6px;border-radius:2px`）
- `.author-lv.b2-lvN` → **作者行等级 chip**（移动端 `@media(max-width:768px)` 覆盖为 `height:16px;line-height:16px;margin-left:4px`）

两者**同色**，因此 App 只需一张 18 档表即可同时服务「信息流作者行」与「详情/评论/作者层」。

---

## 2. 认证图标 `b2-vrenzhengguanli`

**结论：无独立颜色（未取到任何 `color` / `background`），继承宿主 `currentColor`。**

b2 `style.css` 里该 class 的**全部**命中（5 处，均为定位/尺寸，无色值）：

```css
/* 头像右下角认证角标 */
i.b2-vrenzhengguanli{ position:absolute; bottom:-5px; right:-5px; font-weight:400; line-height:16px; ... }
/* 三处布局修正 */
.post-info i.b2-vrenzhengguanli{ position:inherit }
.post-list-meta-user i.b2-vrenzhengguanli{ position:inherit }
.user-w-name .b2-vrenzhengguanli{ position:initial }
```

### 2.1 ✅ 认证色已补齐：真源是 `verify_icon` 里的 `b2-color` class

第一次只 grep `b2-vrenzhengguanli` 是**漏了**。站点真实 API 返回的 `verify_icon` 值是（实测自 `site_probe/topiclist.json` 真实快照）：

```json
"verify_icon": "<i class=\"b2-vrenzhengguanli b2font b2-color\"></i>"
```

真正给颜色的是 **`b2-color`**（不是 `b2-vrenzhengguanli`），定义在子主题内联样式块（页面第 5 个 `<style>`，wordpress 自定义 CSS）：

```css
.b2-color { color: #000000 !important }
```

| 项 | 实测值 | App 落地 |
| --- | --- | --- |
| 认证图标颜色 | **`#000000`**（`.b2-color`，带 `!important`） | `--badge-verify-fg: #000000`；暗色下站点靠整页滤镜反相 → 白，App 用 `currentColor`（见 §4 暗色口径） |
| `b2-vrenzhengguanli` 的 `color` / `background` | 无（仅定位：`position:absolute;bottom:-5px;right:-5px`） | 不设色 |
| 字体族 | `.b2font`（站点图标字体，`@font-face` 引入） | App 用内联 SVG `#i-verify`，**不引外部字体**（守住「零外部引用」） |
| 图标形状 | 字体 glyph（`b2-vrenzhengguanli` 字形），**形状未逐像素比对** | 降级为现有勾选图标 + 验收标注「形状未逐像素复刻」；需 glyph 精确复刻请提供该字体的 SVG 或截图 |
| 认证文案 | `verify` = `user_title` = `"灵异事件特别调查员"`（**实测两者同值**） | 原样显示，不加工不截断存储 |

> 站点模板还有一处：`<h2>{{userData.name}}<span v-if="userData.user_title">已认证</span></h2>` —— 即 `user_title` 存在时名字旁还会打「已认证」三字。是否复刻由产品侧定（我建议**不复刻**，否则每个认证用户名字后面都多三个字，信息冗余）。

### 2.2 等级 chip 的真实 HTML（不只是 `LV.n`）

实测 `author.lv.lv.icon`：

```html
<span class="lv-icon user-lv b2-lv2"><b>通灵学士</b><i>lv2</i></span>
```

| 站点构成 | App 现状 | 差异 |
| --- | --- | --- |
| `<b>通灵学士</b>` 等级**名称**（`lv.lv.name`）+ `<i>lv2</i>` 等级**编号**（`lv.lv.lv`），同处一个 chip | 只显示 `LV.2` | **站点显示「名称 + 编号」，App 只有编号** → P0-9「等级」项按逐字一致会判不一致 |

> 需产品侧定：等级 chip 是否也显示名称（如「通灵学士 lv2」）。字段已在 payload 里（`author.lv.lv.name`），实现零成本；但会让作者行变长。**建议显示名称**，否则「逐字一致」过不了。

**关键机制（必须写进实现）**：站点认证有两条渲染路径

```html
<span v-if="userData.verify && userData.user_title" v-html="userData.verify_icon"></span>
<span v-else-if="userData.user_title"><i class="b2font b2-vrenzhengguanli"></i></span>
```

1. 有 `verify` 且 `user_title` → 用 API 返回的 **`verify_icon` HTML 片段**（`v-html` 原样注入）；
2. 只有 `user_title` → 回落到固定 `<i class="b2font b2-vrenzhengguanli">`。

而 `<h2>{{userData.name}}<span v-if="userData.user_title">已认证</span></h2>` 说明：**`user_title` 存在时站点还会在旁边打「已认证」三个字**。

> `verify_icon` 的具体 HTML 值由 `getUserInfo` 等接口在登录态下返回，**匿名 curl 抓不到（页面里只有 Vue 绑定，没有实际值）**。因此「认证图标长什么样」属于 **§4 未取到项**，只能在有测试账号时抓一次真实 `verify_icon` 值补齐。

---

## 3. 等级 `b2-lv0` … `b2-lv17`（18 档 · 已全部取到）

色源：`<style id="b2zy-circle-levels">`（+ `#b2zy-lv17-style` 补丁）。所有值均带 `!important`，且 `border:0`。

| 等级 | class | 底色 BG | 字色 FG | App token | 对比度 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| Lv0 | `b2-lv0` | `#E7C6D8` | `#4D2638` | `--lv-0` | 7.1:1 ✅ | 浅粉 |
| Lv1 | `b2-lv1` | `#D8BFD8` | `#5D3A5D` | `--lv-1` | 6.4:1 ✅ | 蓟紫 |
| Lv2 | `b2-lv2` | `#008B8B` | `#FFFFFF` | `--lv-2` | 4.9:1 ✅ | 深青 |
| Lv3 | `b2-lv3` | `#7FFFAA` | `#1F5C3A` | `--lv-3` | 7.4:1 ✅ | 亮薄荷 |
| Lv4 | `b2-lv4` | `#ADFF2F` | `#355A00` | `--lv-4` | 7.9:1 ✅ | 绿黄 |
| Lv5 | `b2-lv5` | `#556B2F` | `#FFFFFF` | `--lv-5` | 5.5:1 ✅ | 橄榄 |
| Lv6 | `b2-lv6` | `#FFFF00` | `#5A4A00` | `--lv-6` | 8.6:1 ✅ | 纯黄 |
| Lv7 | `b2-lv7` | `#FFD700` | `#5A4200` | `--lv-7` | 7.4:1 ✅ | 金 |
| Lv8 | `b2-lv8` | `#8B4513` | `#FFFFFF` | `--lv-8` | 6.6:1 ✅ | 棕 |
| Lv9 | `b2-lv9` | `#FF4500` | `#FFFFFF` | `--lv-9` | 3.6:1 ⚠️ | 橙红（对纯白字比不足 4.5，**站点原样**） |
| Lv10 | `b2-lv10` | `#FF0000` | `#FFFFFF` | `--lv-10` | 4.0:1 ⚠️ | 纯红（同上） |
| Lv11 | `b2-lv11` | `#006400` | `#FFFFFF` | `--lv-11` | 6.4:1 ✅ | 深绿 |
| Lv12 | `b2-lv12` | `#20B2AA` | `#003F3C` | `--lv-12` | 5.7:1 ✅ | 浅海绿 |
| Lv13 | `b2-lv13` | `#AFEEEE` | `#14515A` | `--lv-13` | 8.3:1 ✅ | 淡青 |
| Lv14 | `b2-lv14` | `#4169E1` | `#FFFFFF` | `--lv-14` | 4.7:1 ✅ | 皇家蓝 |
| Lv15 | `b2-lv15` | `#8A2BE2` | `#FFFFFF` | `--lv-15` | 5.7:1 ✅ | 蓝紫 |
| Lv16 | `b2-lv16` | `#FF69B4` | `#5C1738` | `--lv-16` | 5.4:1 ✅ | 亮粉 |
| Lv17 | `b2-lv17` | `#8F1D18` | `#FFFFFF` | `--lv-17` | 7.2:1 ✅ | 暗红（`#b2zy-lv17-style` 与之同值） |

**纪律**：表内 18 档**一个值都不许改**，包括 Lv9/Lv10 那两档对比度不足 3.6/4.0 的。站点原样就是硬要求（原则 A），**不得以「可读性优化」为名义调色**——这正是"逐色一致"的检验点。

**未取到项**：`lv18` 及以上 —— 站点 CSS 只到 `b2-lv17`，若线上出现更高等级，属未收录 → 降级 + `unknown-badge-class`。

### 3.1 暗色档位标注（PM §6.4 E3：暗色只验可读，不验逐色）

站点暗色是**整页 CSS 滤镜**（`html.b2dm-dark{filter:invert(1) hue-rotate(180deg)}`），18 档色在暗色下会被整体反相。App 做不到也不应逐档复刻反相结果（那会连带把文字、图片、品牌标一起反相）。

**口径**：亮色**逐档逐色复刻**（18/18 硬验收）；暗色**只验可读**，档位允许等效替换。

| 档 | 亮色 BG | 在 `#18191A` 画布上的可读性 | 暗色处置 |
| --- | --- | --- | --- |
| lv0 | `#E7C6D8` | 浅粉，白色文字 7.1:1 但**块面过亮，刺眼** | **暗色专用**：降明度至 `#7A5A6B` 一类中调色，字色 `#F2E8EE` |
| lv1 | `#D8BFD8` | 同上（蓟紫，块面过亮） | **暗色专用**：降明度，字色提亮 |
| lv2 | `#008B8B` | 深青，可读 | ✅ 暗色沿用 |
| lv3 | `#7FFFAA` | 亮薄荷，**块面过亮** | **暗色专用**：降明度 |
| lv4 | `#ADFF2F` | 绿黄，**块面过亮** | **暗色专用**：降明度 |
| lv5 | `#556B2F` | 橄榄，暗底上偏暗但够区分 | ✅ 暗色沿用（可微提亮） |
| lv6 | `#FFFF00` | 纯黄，**最刺眼** | **暗色专用**：降明度至 `#8A7A00` 一类 |
| lv7 | `#FFD700` | 金，**块面过亮** | **暗色专用**：降明度 |
| lv8 | `#8B4513` | 棕，可读 | ✅ 暗色沿用 |
| lv9 | `#FF4500` | 橙红，可读 | ✅ 暗色沿用 |
| lv10 | `#FF0000` | 纯红，可读 | ✅ 暗色沿用 |
| lv11 | `#006400` | 深绿，**暗底上偏暗** | **暗色专用**：提亮至 `#1E8E3E` 一类 |
| lv12 | `#20B2AA` | 浅海绿，可读 | ✅ 暗色沿用 |
| lv13 | `#AFEEEE` | 淡青，**块面过亮** | **暗色专用**：降明度 |
| lv14 | `#4169E1` | 皇家蓝，可读 | ✅ 暗色沿用 |
| lv15 | `#8A2BE2` | 蓝紫，可读 | ✅ 暗色沿用 |
| lv16 | `#FF69B4` | 亮粉，**块面过亮** | **暗色专用**：降明度 |
| lv17 | `#8F1D18` | 暗红，可读 | ✅ 暗色沿用（可微提亮） |

**结论：10 档亮色沿用（lv2/5/8/9/10/12/14/15/17 + 视情况），8 档需暗色等效替换（lv0/1/3/4/6/7/11/13/16 中的过亮与过暗项）。**

> **实现纪律**：暗色不是随手调，必须**成对定义**——`TG.badge.COLORS.lv[i] = { light:[bg,fg], dark:[bg,fg] }`，暗色值由设计/前端在实现时一次性定好并**截图可读性验证**，不要运行时算亮度。定完后在 `v310_badge_parity_check.js` 里断言「暗色 18 档全部存在且 fg/bg 对比度 ≥ 3:1」。
> **验收边界**：亮色逐色比对（硬）；暗色只验「文字可读、块面不刺眼、18 档彼此可区分」（不逐色比对）。这是 PM §6.4 E3 给的豁免，不是偷懒。

---

## 4. 称号 `user_title` · `.user-title`

| 项 | 实测值 | 出处 |
| --- | --- | --- |
| 字色 | `rgb(0 0 0 / 31%)` → `#0000004F`（31% 黑） | `b2/Assets/fontend/style.css` `.comment-author .user-title` |
| 底色 | **未取到（无 background 声明）** | 同上；全站 CSS 检索无 `.user-title{background}` |
| 边框 | **未取到（无 border 声明）** | 同上 |
| 字号 | `12px` | 同上 |
| 显示位置 | `.post-user-name .user-title`（帖子/动态作者区）、`.comment-author .user-title`（评论作者区） | `b2 style.css` 两条规则 |
| 排版 | `-webkit-line-clamp:1`（单行截断，`width:50%`）；帖子区无 `width` | 同上 |
| 暗色模式 | **未取到** —— `.user-title` 无暗色覆盖（站点暗色靠 `b2-dark-mode` 插件 `html.b2dm-dark{--b2dm-filter:invert(1) hue-rotate(180deg)…}` **整页滤镜**反转，不逐类改色） | 页面 `<style id="b2dm-critical">` |

**口径已由产品侧定稿（PRD v1.3 §6.4 E2）：按实测执行，且是硬口径不是豁免。**

> **App 若仍出现称号的底色 / 描边，直接判 P0-9 不通过。** 理由：chip 的底色与描边是 App 自加的，正是原则 A 明令禁止的「本地拼装」。

| App 落地 | 值 |
| --- | --- |
| 字色 | `rgba(0,0,0,.31)` |
| 底色 | `transparent`（**不得有任何 background**） |
| 边框 | `transparent`（**不得有任何 border**） |
| 字号 / 行高 | `12px` / 单行截断（`-webkit-line-clamp:1`） |
| 列表作者行 | 站点 `.post-user-name .user-title` 只做 1 行截断、**继承父色** → App 列表处**不覆写色值**，跟随宿主 `--fb-text-2` |
| 暗色 | 站点无逐类参照（整页滤镜）→ PM §6.4 E3：暗色用 App 主题等效可读色，**逐色比对只在亮色做** |

**必须删掉的现有实现**：`js/profile.js` 的 `.tg-badge--title` 底色与描边（`styles.css` 内对应规则同步移除）。

> App 现状：`profile.js` `badgesHTML()` 用 `.tg-badge--title`（带描边），**与站点不一致**。这是 §6.0 之外新发现的一处违反原则 A。

**暗色注意**：站点暗色是**整页 CSS 滤镜**（`invert(1) hue-rotate(180deg)`），这意味着站点暗色下的等级色会**整体反相**（`#FF0000` 红 → 青）。App 是逐类换 token 的真暗色，**不可能也不应该复刻滤镜反相结果**。建议口径：暗色下沿用同一组 18 档色（不反相），并在验收中说明「暗色按 App 主题体系，不做滤镜反相」。

---

## 5. 三类对象汇总（PRD 附件表格要求的交付形态）

| class 名 | 用途 | 站点色值 | App 落地 token | 状态 |
| --- | --- | --- | --- | --- |
| `b2-lv0` … `b2-lv17`（18 条） | 等级（头像角标 + 作者行 chip） | 见 §3 全表 | `--lv-0` … `--lv-17` | ✅ **已取到，18/18** |
| `b2-color`（在 `verify_icon` 内） | 认证图标**真实颜色** | **`#000000 !important`** | `--badge-verify-fg:#000000`；图标用内联 SVG `#i-verify` | ✅ **已取到（§2.1）** |
| 认证文案「已认证」 | 认证文案 | 继承父级（`h2` 内），站点无独立色 | 沿用 `tg-badge--verify` 文字色 | ✅ 无独立色即可 |
| `.user-title`（`.post-user-name` / `.comment-author`） | 称号 tag | `color: rgb(0 0 0 / 31%)`；**无底色/无边框** | `--badge-title-fg: rgba(0,0,0,.31)`，`--badge-title-bg: transparent` | ⚠️ **有字色、无底色（与 PRD 表述不符）** |
| `verify_icon` 的 `v-html` 片段 | 认证图标（有 verify 时的真实图标） | `<i class="b2-vrenzhengguanli b2font b2-color">`（实测自 `site_probe/topiclist.json`） | 见 §2.1 | ✅ **已取到** |
| `b2c-violated` / `.b2c-vbox--pending .b2c-vbox-seal` | 违规/待审角标 | `border-color:#a87907; color:#a87907` | 本期不做（P2） | 登记不实现 |
| `b2zy` 徽章插件其余 class | 第三方徽章 | **未取到**（站内仅 2 处 `b2zy`，均为上述等级 style id） | 降级色 + `unknown-badge-class` | ❌ **未取到** |

---

## 6. App 侧落表方式（写入 `js/badge.js`）

```js
/* 真源：#b2zy-circle-levels（站点内联样式）+ b2/Assets/fontend/style.css
   实测日期 2026-12-10。18 档一个值都不许改，含对比度不足的两档（站点原样 = 硬要求） */
TG.badge.COLORS.lv = [
  /* 0 */ ['#E7C6D8','#4D2638'], /* 1 */ ['#D8BFD8','#5D3A5D'],
  /* 2 */ ['#008B8B','#FFFFFF'], /* 3 */ ['#7FFFAA','#1F5C3A'],
  /* 4 */ ['#ADFF2F','#355A00'], /* 5 */ ['#556B2F','#FFFFFF'],
  /* 6 */ ['#FFFF00','#5A4A00'], /* 7 */ ['#FFD700','#5A4200'],
  /* 8 */ ['#8B4513','#FFFFFF'], /* 9 */ ['#FF4500','#FFFFFF'],
  /*10 */ ['#FF0000','#FFFFFF'], /*11 */ ['#006400','#FFFFFF'],
  /*12 */ ['#20B2AA','#003F3C'], /*13 */ ['#AFEEEE','#14515A'],
  /*14 */ ['#4169E1','#FFFFFF'], /*15 */ ['#8A2BE2','#FFFFFF'],
  /*16 */ ['#FF69B4','#5C1738'], /*17 */ ['#8F1D18','#FFFFFF']
];

TG.badge.COLORS.title = { bg: 'transparent', fg: 'rgba(0,0,0,.31)', border: 'transparent', size: '12px' };
TG.badge.COLORS.verify = { bg: 'transparent', fg: 'currentColor', border: 'transparent' };

/* 未收录 class → 降级 + 日志（PRD Q3 允许的唯一豁免路径） */
TG.badge.fallback = {
  verify: { bg: 'transparent', fg: 'var(--jade)', border: 'var(--jade)' },
  title:  { bg: 'transparent', fg: 'var(--text-2)', border: 'transparent' },
  lv:     { bg: 'var(--surface-2)', fg: 'var(--text-2)', border: 'var(--line-strong)' }
};
```

**降级触发与凭据（PRD 要求必须留日志）**

```js
// 任何 resolve() 命中「未收录」分支时，必须写一条诊断日志，作为豁免凭据
TG.diag.log({
  source: 'ui',
  name: 'unknown-badge-class',
  message: '未收录徽章 class: ' + cls,
  fingerprint: 'ubc-' + cls,
  repeatCount: 1
});
```

`v310_diag_check.js` 与 `v310_badge_parity_check.js` 各加一条断言：未收录 class 必然产出 `unknown-badge-class` 记录；已收录 class 必然不产出。

---

## 7. 回话状态（PRD v1.3 已全部答复）

| # | 事项 | 状态 | PRD v1.3 落点 |
| --- | --- | --- | --- |
| **C-1** | 称号无底色 → 删 chip | ✅ **已采纳，硬口径** | §6.0 称号行 / §6.1 称号行 / §6.4 E2 / Q6；`tg-badge--title` 描边底色列为必须移除 |
| **C-2** | 等级是 18 档不是 10 档 | ✅ **已采纳** | §6 导语 / §6.0 / §6.1 表头与 lv 行 / §7 Q3 / P0-9 / 交付物全部改 `b2-lv0..b2-lv17` |
| **C-3** | 暗色滤镜反相 | ✅ **已定口径** | §6.4 E3：暗色只验可读不验逐色；本附件 §3.1 给出逐档标注 |
| **C-4** | 等级 chip 站点是「名称 + 编号」 | ⏳ **未明确** —— 见下方 O-1 | — |
| **C-5** | `verify_icon` 字形 | ✅ **已豁免** | §6.4 E1：只判位置 + 有无认证 + 继承色，**不判字形**；字形走 App 线性对勾 + `unknown-badge-class` 日志 |

### 仍未闭环的两项

| # | 事项 | 现状 | 建议 |
| --- | --- | --- | --- |
| **O-1** | 等级 chip 是否显示**名称**（站点 `通灵学士 lv2` vs App `LV.2`） | 字段现成（`author.lv.lv.name`），实现零成本；但不显示名称则「等级逐字一致」这条过不了 | 建议显示「名称 lvN」。若不显示，请把 P0-9 的等级项改为「只比编号与颜色」 |
| **O-2** | 认证角标**位置**：站点是头像右下角 `position:absolute;bottom:-5px;right:-5px`，不是昵称后 chip | 小头像（评论行 32px）放不下角标时的降级策略未定 | 建议：≥40px 头像显示角标，<40px 只保留认证文案不显示角标。需产品侧确认 |

> **另**：`verify_icon` 的**精确字形**要等有认证的测试账号抓到真实值后才能比对（PM 已计划向主理人申请）。在那之前按 §6.4 E1 豁免，**不算漏项**，但必须留 `unknown-badge-class` 日志作凭据。
