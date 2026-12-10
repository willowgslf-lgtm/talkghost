"""抓取 talkghost.com 公开文章内容，生成 App 使用的本地 JSON 数据。"""
from __future__ import annotations

import json
import re
import time
from datetime import datetime
from pathlib import Path

import requests
from bs4 import BeautifulSoup

BASE = "https://www.talkghost.com"
HEADERS = {
    "User-Agent": "Mozilla/5.0 (compatible; TalkGhostReader/1.0; +https://talkghost.com)",
    "Accept-Language": "zh-CN,zh;q=0.9",
}
OUT = Path(__file__).resolve().parents[1] / "data" / "articles.json"
CATEGORIES = [
    ("lingyishijian", "灵异事件"),
    ("minjianqitan", "民间奇谈"),
    ("qinshenjingli", "亲身经历"),
    ("weijiezhimi", "未解之谜"),
]
PAGES_PER_CATEGORY = 2
PER_CATEGORY = 25
MAX_ARTICLES = 100


def get(url: str, retries: int = 2) -> str | None:
    for attempt in range(retries + 1):
        try:
            resp = requests.get(url, headers=HEADERS, timeout=25)
            if resp.status_code == 200:
                return resp.text
            print(f"  HTTP {resp.status_code}: {url}")
        except Exception as exc:  # noqa: BLE001
            print(f"  请求失败 {url}: {exc}")
        if attempt < retries:
            time.sleep(1.2)
    return None


def clean(text: str) -> str:
    return re.sub(r"\s+", " ", text or "").strip()


def parse_list(html: str, fallback_cat: str) -> list[dict]:
    soup = BeautifulSoup(html, "html.parser")
    out = []
    for li in soup.select("li.post-list-item"):
        title_el = li.select_one("h2 a")
        if not title_el:
            continue
        href = title_el.get("href", "")
        if not re.search(r"/\d+\.html$", href):
            continue
        img_el = li.select_one("picture source[data-srcset]") or li.select_one("img[data-src]")
        image = ""
        if img_el:
            image = img_el.get("data-srcset") or img_el.get("data-src") or ""
            image = image.split(" ")[0]
        if image and "default-img" in image:
            image = ""
        time_el = li.select_one("time[datetime]")
        comments_el = li.select_one(".post-list-meta-comment span")
        cats = [clean(a.get_text(" ", strip=True)) for a in li.select(".post-list-cat-item a")] or [fallback_cat]
        excerpt_el = li.select_one(".post-excerpt")
        out.append({
            "id": re.search(r"/(\d+)\.html", href).group(1),
            "title": clean(title_el.get_text(" ", strip=True)),
            "url": href,
            "categories": list(dict.fromkeys(cats)),
            "excerpt": clean(excerpt_el.get_text(" ", strip=True)) if excerpt_el else "",
            "date": time_el.get("datetime", "") if time_el else "",
            "comments": clean(comments_el.get_text(strip=True)) if comments_el else "0",
            "image": image,
        })
    return out


def parse_author(soup: BeautifulSoup) -> dict:
    """解析作者信息（B2 Pro 主题：详情页 .post-user-info 区域）。

    旧选择器 .post-author-name a, .author-name a, .post-meta a 会误抓到分类链接
    （例如把「灵异事件」当成作者名），因此改为可靠解析作者区域：
    1. 优先取 .post-user-info / .post-meta-left（含作者名 <b>、头像 img、/users/<key> 链接）；
    2. 回退到通用作者容器（.post-author / .b2-author-box），再回退 /author/ 归档链接。
    """
    out = {"author": "", "author_id": "", "author_avatar": "", "author_url": "", "author_bio": ""}
    box = (
        soup.select_one(".post-user-info")
        or soup.select_one(".post-meta-left")
        or soup.select_one(".post-author")
        or soup.select_one(".b2-author-box")
        or soup.select_one(".author-box")
    )
    name_el = None
    avatar_img = None
    link_a = None
    if box:
        name_el = box.select_one(".post-user-name b, .b2-author-name a, .post-author-name a, .author-name a")
        link_a = box.select_one("a.link-block, a[href*='/users/'], a[href*='/author/']")
        avatar_img = box.select_one("img.avatar, .b2-author-avatar img, img[data-src], img[src]")
    else:
        link_a = soup.select_one(".post-meta a[href*='/users/'], .post-meta a[href*='/author/'], .post-meta a[href*='author=']")

    if name_el:
        out["author"] = clean(name_el.get_text(" ", strip=True))
    if link_a:
        href = link_a.get("href", "")
        if href:
            if not out["author"]:
                out["author"] = clean(link_a.get_text(" ", strip=True))
            m = re.search(r"/(?:users|author)/([^/?#]+)", href)
            if m:
                out["author_url"] = href
                out["author_id"] = m.group(1)
            else:
                m2 = re.search(r"[?&]author=(\d+)", href)
                if m2:
                    out["author_url"] = href
                    out["author_id"] = m2.group(1)
                elif href.startswith("/") or href.startswith(BASE):
                    out["author_url"] = href

    if avatar_img:
        src = avatar_img.get("data-src") or avatar_img.get("src") or ""
        if src and "default-img" not in src:
            if src.startswith("//"):
                src = "https:" + src  # 协议相对 URL 补全
            out["author_avatar"] = src

    return out


def parse_detail(html: str) -> dict:
    soup = BeautifulSoup(html, "html.parser")
    content = soup.select_one(".entry-content")
    paragraphs: list[str] = []
    images: list[str] = []
    if content:
        for bad in content.select(".b2-audio-content, .post-note, script, style"):
            bad.decompose()
        for node in content.find_all(["p", "h2", "h3", "li", "blockquote"], recursive=True):
            text = clean(node.get_text(" ", strip=True))
            if text:
                paragraphs.append(text)
            for img in node.find_all("img"):
                src = img.get("data-src") or img.get("src") or ""
                if src and "default-img" not in src and src.startswith("http"):
                    images.append(src)
    if not paragraphs and content:
        text = clean(content.get_text(" ", strip=True))
        if text:
            paragraphs = [text]
    title_el = soup.select_one("h1")
    author = parse_author(soup)
    return {
        "title": clean(title_el.get_text(" ", strip=True)) if title_el else "",
        "paragraphs": paragraphs[:400],
        "images": list(dict.fromkeys(images))[:12],
        **author,
    }


def main() -> None:
    items: dict[str, dict] = {}
    per_category: dict[str, list[dict]] = {}
    for slug, cat_name in CATEGORIES:
        for page in range(1, PAGES_PER_CATEGORY + 1):
            url = f"{BASE}/{slug}" if page == 1 else f"{BASE}/{slug}/page/{page}"
            print("列表:", url)
            html = get(url)
            if not html:
                continue
            for item in parse_list(html, cat_name):
                items.setdefault(item["id"], item)
                per_category.setdefault(cat_name, []).append(item)
            time.sleep(0.25)

    selected: list[dict] = []
    seen: set[str] = set()
    for _, cat_name in CATEGORIES:
        group = sorted(per_category.get(cat_name, []), key=lambda x: x.get("date", ""), reverse=True)
        picked = 0
        for item in group:
            if item["id"] in seen:
                continue
            seen.add(item["id"])
            selected.append(item)
            picked += 1
            if picked >= PER_CATEGORY:
                break
    selected.sort(key=lambda x: x.get("date", ""), reverse=True)
    articles = selected[:MAX_ARTICLES]
    print(f"共 {len(articles)} 篇，开始抓取正文…")

    for idx, article in enumerate(articles, 1):
        html = get(article["url"])
        if html:
            detail = parse_detail(html)
            article["title"] = detail["title"] or article["title"]
            article["paragraphs"] = detail["paragraphs"]
            article["images"] = detail["images"]
            article["author"] = detail["author"]
            article["author_id"] = detail["author_id"]
            article["author_avatar"] = detail["author_avatar"]
            article["author_url"] = detail["author_url"]
            article["author_bio"] = detail["author_bio"]
        else:
            article["paragraphs"] = [article["excerpt"]] if article["excerpt"] else []
            article["images"] = []
            for key in ("author", "author_id", "author_avatar", "author_url", "author_bio"):
                article[key] = ""
        words = sum(len(p) for p in article["paragraphs"])
        article["readMinutes"] = max(1, round(words / 400))
        if idx % 10 == 0:
            print(f"  已处理 {idx}/{len(articles)}")
        time.sleep(0.15)

    payload = {
        "source": BASE,
        "fetchedAt": datetime.now().strftime("%Y-%m-%d %H:%M"),
        "categories": [name for _, name in CATEGORIES],
        "articles": articles,
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    js_out = OUT.with_suffix(".js")
    js_out.write_text(
        "window.TALKGHOST_DATA = " + json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + ";\n",
        encoding="utf-8",
    )
    print("已写入:", OUT, "大小:", OUT.stat().st_size)
    print("已写入:", js_out, "大小:", js_out.stat().st_size)


if __name__ == "__main__":
    main()
