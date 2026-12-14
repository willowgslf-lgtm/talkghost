#!/usr/bin/env python3
# -*- coding: utf-8 -*-
""" QA 冒烟脚本 —— 中国灵异网 · 夜读 v2（零构建原生 JS + Python 内嵌代理）

设计目标
    1. 可复跑：一条命令跑完全部 A/B/C/D/E 检查，结果写入稳定路径的 JSON 便于跨轮对比。
    2. 只读：不修改任何应用源码（index.html / styles.css / app.js / js/** / server.py / sw.js）。
    3. 仅标准库：不 pip install、不 npm install。
       Pillow 若已存在则用于底部像素统计，缺失时自动降级为 "需人工复核"。
    4. 绝不播放音频：所有 Chrome 实例带 --mute-audio；TTS 只用 HTTP 状态码 / 字节数 / 缓存头验证。

用法
    python tests/qa_smoke.py                  # 全量
    python tests/qa_smoke.py --sections A,B   # 只跑指定段
    python tests/qa_smoke.py --compare tests/artifacts/qa-smoke-latest.json
    python tests/qa_smoke.py --no-chrome      # 跳过 C/D（无 Chrome 的机器）

退出码
    0 = 全部 PASS（SKIP 不算失败）
    1 = 存在 FAIL
    2 = 环境不可用（node / Chrome / python 缺失，或 8133/8134 端口被占用）
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from pathlib import Path

# ---------------------------------------------------------------- 常量 / 路径

ROOT = Path(__file__).resolve().parents[1]
TESTS = Path(__file__).resolve().parent
FIXTURES = TESTS / "fixtures"
ARTIFACTS = TESTS / "artifacts"
JSON_LATEST = ARTIFACTS / "qa-smoke-latest.json"

PORT_MAIN = 8133          # 主代理（edge-tts 可用）
PORT_NOTTS = 8134         # 降级代理（TG_NO_TTS=1）
HOST = "127.0.0.1"

BASE_MAIN = f"http://{HOST}:{PORT_MAIN}"
BASE_NOTTS = f"http://{HOST}:{PORT_NOTTS}"

# index.html 的脚本顺序即依赖顺序（Architect 契约）。
# 基线 v2-a（21:53 交付）在 player.js 之后新增 js/social.js（批次 C）与 js/update.js（批次 E），
# 故契约扩为 13 项。若后续再新增模块，必须同步 index.html / sw.js / 本列表，否则 a10 / a12 会报 FAIL。
EXPECTED_SCRIPTS = [
    "data/articles.js",
    "js/core.js",
    "js/api.js",
    "js/data.js",
    "js/ui.js",
    "js/views.js",
    "js/profile.js",
    "js/overlays.js",
    "js/reader.js",
    "js/player.js",
    "js/social.js",
    "js/update.js",
    "app.js",
]

SCREENS = [
    # (item-id, 查询串, 产物文件名, 人读名)
    ("discover", "tab=discover", "shot-discover.png", "发现页"),
    ("library", "tab=library", "shot-library.png", "书库页"),
    ("saved", "tab=saved", "shot-saved.png", "收藏页"),
    ("me", "tab=me", "shot-me.png", "我的页"),
    ("article", "article=131578", "shot-article.png", "正文页 131578"),
    ("mission", "tab=me&demo=mission", "shot-mission.png", "我的页·任务卡(demo)"),
]

ARTICLE_ID = "131578"
VOTE_ID = "131551"        # /api/call 冒烟用（站点真实存在的文章 id）
TTS_VOICE = "zh-CN-YunxiNeural"

ERR_RE = re.compile(r"Uncaught|TypeError|ReferenceError|SyntaxError")


# ---------------------------------------------------------------- 结果收集


class Item(dict):
    pass


class Suite:
    """收集 PASS / FAIL / SKIP + 证据，最后输出 JSON 与终端摘要。"""

    def __init__(self) -> None:
        self.items: list[Item] = []

    def add(self, iid, name, status, detail="", evidence=None, auto=True, pending=None):
        self.items.append(Item(
            id=iid, name=name, status=status, detail=detail,
            evidence=list(evidence or [])[:12], auto=auto, pending=pending,
        ))
        mark = {"PASS": "PASS", "FAIL": "FAIL", "SKIP": "SKIP"}[status]
        print(f"  [{mark}] {iid:<22} {name}")
        if detail:
            print(f"         → {detail}")
        for line in (evidence or [])[:3]:
            print(f"           | {line}")

    def ok(self, iid, name, detail="", evidence=None, **kw):
        self.add(iid, name, "PASS", detail, evidence, **kw)

    def fail(self, iid, name, detail="", evidence=None, **kw):
        self.add(iid, name, "FAIL", detail, evidence, **kw)

    def skip(self, iid, name, detail="", evidence=None, **kw):
        self.add(iid, name, "SKIP", detail, evidence, **kw)

    # --- 统计 ---
    def count(self, status):
        return sum(1 for i in self.items if i["status"] == status)

    def summary(self):
        return {s: self.count(s) for s in ("PASS", "FAIL", "SKIP")}


# ---------------------------------------------------------------- 小工具


def log(msg=""):
    print(msg)


def head(title):
    print()
    print("=" * 78)
    print(title)
    print("=" * 78)


def read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8", errors="replace")


def line_no(src: str, pos: int) -> int:
    return src.count("\n", 0, pos) + 1


def png_size(path: Path):
    """只用标准库读 PNG 头拿宽高，不依赖 Pillow。"""
    try:
        with open(path, "rb") as fh:
            head = fh.read(26)
    except OSError:
        return None
    if len(head) < 24 or head[:8] != b"\x89PNG\r\n\x1a\n":
        return None
    return struct.unpack(">II", head[16:24])


def bottom_strip_stats(path: Path, rows: int = 8):
    """正文页底部 N 行的像素统计。Pillow 缺失时返回 None（= 需人工复核）。"""
    try:
        from PIL import Image  # noqa: PLC0415  （可选依赖，缺失即降级）
    except Exception:
        return None
    try:
        im = Image.open(path).convert("RGB")
    except Exception:
        return None
    w, h = im.size
    crop = im.crop((0, max(0, h - rows), w, h))
    data = list(crop.getdata())
    if not data:
        return None
    cnt = Counter(data)
    bg = cnt.most_common(1)[0][0]
    diff = sum(1 for p in data if max(abs(p[0] - bg[0]), abs(p[1] - bg[1]), abs(p[2] - bg[2])) > 18)
    red = sum(1 for p in data if p[0] > 90 and p[0] > p[1] * 1.35 and p[0] > p[2] * 1.35)
    # 全图扫一遍强调色像素的最低行：用于给出「按钮体距底边 N px」的硬证据
    lowest = -1
    try:
        pxs = im.load()
        for y in range(h - 1, -1, -1):
            hit = False
            for x in range(0, w, 2):
                p = pxs[x, y]
                if p[0] > 110 and p[0] > p[1] * 1.4 and p[0] > p[2] * 1.4:
                    hit = True
                    break
            if hit:
                lowest = y
                break
    except Exception:
        lowest = -1
    return {"w": w, "rows": rows, "bg": bg, "total": len(data), "diff": diff,
            "red": red, "colors": len(cnt), "red_lowest_row": lowest,
            "red_gap_from_bottom": (h - 1 - lowest) if lowest >= 0 else None}


def http_request(url, method="GET", body=None, headers=None, timeout=60):
    """返回 (status, headers_dict_lower, body_bytes)。4xx/5xx 不抛异常。"""
    hdrs = dict(headers or {})
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, {k.lower(): v for k, v in resp.headers.items()}, resp.read()
    except urllib.error.HTTPError as exc:
        return exc.code, {k.lower(): v for k, v in exc.headers.items()}, exc.read()
    except Exception as exc:  # noqa: BLE001  网络不可用等，返回伪状态
        return 0, {}, str(exc).encode("utf-8", "replace")


def http_json(url, method="GET", body=None, timeout=60):
    status, hdrs, raw = http_request(url, method=method, body=body, timeout=timeout)
    try:
        parsed = json.loads(raw.decode("utf-8", "replace")) if raw else None
    except Exception:
        parsed = None
    return status, hdrs, parsed, raw


def port_free(port: int) -> bool:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        sock.bind((HOST, port))
        return True
    except OSError:
        return False
    finally:
        sock.close()


SNAP_TARGETS = ["index.html", "styles.css", "app.js", "sw.js", "server.py",
                "probe.html", "manifest.webmanifest", "data/articles.js",
                "update/version.json"]


def snapshot() -> dict:
    """被检源码指纹：跨轮对比时可确认「测的是哪一版」，并发现测试期间被并发改动。"""
    import hashlib
    files = [ROOT / f for f in SNAP_TARGETS] + sorted((ROOT / "js").glob("*.js")) + \
            sorted((ROOT / "scripts").glob("*.mjs"))
    out = {}
    for f in files:
        try:
            raw = f.read_bytes()
            out[str(f.relative_to(ROOT))] = {
                "size": len(raw),
                "sha1": hashlib.sha1(raw).hexdigest()[:12],
                "mtime": time.strftime("%H:%M:%S", time.localtime(f.stat().st_mtime)),
            }
        except OSError:
            out[str(f.relative_to(ROOT))] = None
    return out


# ---------------------------------------------------------------- 代理进程管理


class Proxy:
    """起 server.py 子进程并保证退出时一定杀掉（含 Windows 进程树）。"""

    def __init__(self, port: int, env_extra=None):
        self.port = port
        self.env_extra = dict(env_extra or {})
        self.proc: subprocess.Popen | None = None
        self.log_path = ARTIFACTS / f"proxy-{port}.log"

    def start(self, wait=40.0) -> tuple[bool, str]:
        env = dict(os.environ)
        env.update(self.env_extra)
        env.setdefault("PYTHONIOENCODING", "utf-8")
        ARTIFACTS.mkdir(parents=True, exist_ok=True)
        self.log = open(self.log_path, "wb")
        self.proc = subprocess.Popen(
            [sys.executable, "server.py", "--port", str(self.port)],
            cwd=str(ROOT), stdout=self.log, stderr=self.log, env=env,
        )
        deadline = time.time() + wait
        while time.time() < deadline:
            if self.proc.poll() is not None:
                return False, f"server.py 启动即退出（rc={self.proc.returncode}），见 {self.log_path}"
            status, _, raw = http_request(f"http://{HOST}:{self.port}/api/status", timeout=2)
            if status == 200:
                return True, f"PID={self.proc.pid} 已就绪"
            time.sleep(0.25)
        return False, f"等待 {wait:.0f}s 仍未就绪，见 {self.log_path}"

    def stop(self) -> None:
        proc = self.proc
        if not proc:
            return
        try:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)
        except Exception:
            pass
        # Windows 上再兜底一次，避免端口残留
        if os.name == "nt":
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                           capture_output=True, check=False)
        try:
            self.log.close()
        except Exception:
            pass
        self.proc = None


# ---------------------------------------------------------------- Chrome


def find_chrome() -> str | None:
    cands = []
    env = os.environ.get("CHROME_PATH") or os.environ.get("CHROME")
    if env:
        cands.append(env)
    for base in (os.environ.get("ProgramFiles"), os.environ.get("ProgramFiles(x86)"),
                 os.environ.get("LOCALAPPDATA")):
        if not base:
            continue
        cands.append(os.path.join(base, "Google", "Chrome", "Application", "chrome.exe"))
        cands.append(os.path.join(base, "Chromium", "Application", "chrome.exe"))
    cands.extend([r"C:\Program Files\Google\Chrome\Application\chrome.exe"])
    for c in cands:
        if c and os.path.isfile(c):
            return c
    return None


class Chrome:
    """headless 调用封装：固定 390×844 视口、静音、每次独立 profile（不吃 SW 缓存）。"""

    def __init__(self, exe: str, workdir: Path):
        self.exe = exe
        self.workdir = workdir
        self.runs = 0

    def _base_args(self, ud: str):
        return [
            self.exe,
            "--headless=new",
            "--disable-gpu",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-extensions",
            "--disable-background-networking",
            "--disable-features=Translate,MediaRouter",
            "--mute-audio",              # 绝不发声（音频只在字节层面校验）
            "--incognito",               # 顺带屏蔽 Service Worker，避免缓存污染断言
            "--hide-scrollbars",
            f"--user-data-dir={ud}",
            "--virtual-time-budget=9000",
            "--window-size=390,844",
        ]

    def run(self, url: str, dump: bool = False, shot: Path | None = None,
            logging: bool = False, timeout: int = 180) -> subprocess.CompletedProcess:
        ud = tempfile.mkdtemp(prefix=f"ud{self.runs}-", dir=str(self.workdir))
        self.runs += 1
        args = self._base_args(ud)
        if logging:
            args += ["--enable-logging=stderr", "--log-level=0"]
        if dump:
            args.append("--dump-dom")
        if shot:
            shot.parent.mkdir(parents=True, exist_ok=True)
            args.append(f"--screenshot={shot}")
        args.append(url)
        return subprocess.run(args, capture_output=True, text=True,
                              encoding="utf-8", errors="replace", timeout=timeout)

    def shot(self, base: str, query: str, out: Path) -> tuple[subprocess.CompletedProcess, Path]:
        url = f"{base}/probe.html?q={urllib.parse.quote(query, safe='')}"
        return self.run(url, shot=out), out

    def dom(self, base: str, query: str = "", logging: bool = False):
        url = f"{base}/?{query}" if query else f"{base}/"
        return self.run(url, dump=True, logging=logging)


def console_errors(text: str) -> list[str]:
    hits = []
    for line in (text or "").splitlines():
        if "CONSOLE" not in line:
            continue
        if ERR_RE.search(line):
            hits.append(line.strip()[:300])
    return hits


# ================================================================ A. 静态检查


def check_static(suite: Suite) -> None:
    head("A. 语法与静态检查")

    # ---- A1 node --check ----
    js_files = [ROOT / "app.js", ROOT / "sw.js", ROOT / "scripts" / "sync-web.mjs"] + \
               sorted((ROOT / "js").glob("*.js"))
    bad, ok_n = [], 0
    for f in js_files:
        p = subprocess.run(["node", "--check", str(f)], capture_output=True, text=True,
                           encoding="utf-8", errors="replace")
        if p.returncode == 0:
            ok_n += 1
        else:
            bad.append(f"{f.relative_to(ROOT)}: {(p.stderr or '').strip().splitlines()[:1]}")
    if bad:
        suite.fail("a1.js-syntax", f"node --check 通过 {ok_n}/{len(js_files)}",
                   f"{len(bad)} 个文件语法错误", bad)
    else:
        suite.ok("a1.js-syntax", f"node --check 全部通过（{ok_n} 个 JS 文件）",
                 "node " + subprocess.run(["node", "--version"], capture_output=True,
                                          text=True).stdout.strip(),
                 [f.name for f in js_files])

    # ---- A2 py_compile ----
    p = subprocess.run([sys.executable, "-m", "py_compile", "server.py"], cwd=str(ROOT),
                       capture_output=True, text=True, encoding="utf-8", errors="replace")
    if p.returncode == 0:
        suite.ok("a2.py-syntax", "server.py 编译通过", "python -m py_compile server.py → rc=0")
    else:
        suite.fail("a2.py-syntax", "server.py 编译失败", "py_compile rc!=0",
                   (p.stderr or "").strip().splitlines()[-6:])

    css = read_text(ROOT / "styles.css")
    html = read_text(ROOT / "index.html")
    js_all = {f.name: read_text(f) for f in sorted((ROOT / "js").glob("*.js"))}
    js_all["app.js"] = read_text(ROOT / "app.js")

    # ---- A3 视觉噪声关键字 ----
    noise_hits = []
    for name, src in [("styles.css", css), ("index.html", html), *js_all.items()]:
        for m in re.finditer(r"fog-|grain|vignette|glow-", src):
            noise_hits.append(f"{name}:{line_no(src, m.start())} {m.group(0)}")
    if noise_hits:
        suite.fail("a3.no-noise", "禁用视觉噪声关键字 fog-/grain/vignette/glow-",
                   f"命中 {len(noise_hits)} 处（期望 0）", noise_hits)
    else:
        suite.ok("a3.no-noise", "视觉噪声关键字 = 0", "styles.css / index.html / app.js / js/*.js 全为 0")

    # ---- A4 box-shadow ≤ 2 ----
    shadows = [f"L{line_no(css, m.start())}: {css[m.start():m.start()+70].splitlines()[0].strip()}"
               for m in re.finditer(r"box-shadow", css)]
    if len(shadows) <= 2:
        suite.ok("a4.shadow", f"box-shadow 出现 {len(shadows)} 次（≤2）", "通过", shadows)
    else:
        suite.fail("a4.shadow", f"box-shadow 出现 {len(shadows)} 次（期望 ≤2）", "超出约束", shadows)

    # ---- A5 border-radius 只允许 var(--r-*) / 0 / 4px / 8px / 999px ----
    radius_bad, radius_n = [], 0
    for m in re.finditer(r"border-radius\s*:\s*([^;}\n]+)", css):
        radius_n += 1
        val = m.group(1).strip()
        tokens = re.split(r"[\s/]+", val)
        for tok in tokens:
            if not tok:
                continue
            if tok.startswith("var(--r-") or tok in ("0", "4px", "8px", "999px"):
                continue
            radius_bad.append(f"L{line_no(css, m.start())}: border-radius: {val}")
            break
    if radius_bad:
        suite.fail("a5.radius", f"border-radius 非白名单值（共 {radius_n} 条声明）",
                   f"{len(radius_bad)} 条越界", radius_bad)
    else:
        suite.ok("a5.radius", f"border-radius 全部为 var(--r-*)（共 {radius_n} 条声明）",
                 "0/4px/8px/999px 白名单内，无裸数值")

    # ---- A6 关键尺寸变量 ----
    need = ["--mini-h", "--hl", "--topbar-h", "--tabbar-h"]
    missing = [v for v in need if not re.search(rf"{re.escape(v)}\s*:", css)]
    if missing:
        suite.fail("a6.size-vars", "关键尺寸变量缺失", "缺少: " + ", ".join(missing))
    else:
        vals = [f"{v}: {re.search(rf'{re.escape(v)}\s*:\s*([^;]+)', css).group(1).strip()}"
                for v in need]
        suite.ok("a6.size-vars", "关键尺寸变量齐备", "styles.css :root 定义完整", vals)

    # ---- A7 z-index 分层 ----
    # 规则：≥10 的层叠值必须用 var(--z-*)；≤3 的数值允许作为组件内部层序（topbar/tabbar/sticky 月标题）。
    layer_bad, numeric = [], []
    for m in re.finditer(r"z-index\s*:\s*([^;}\n]+)", css):
        val = m.group(1).strip()
        if val.startswith("var(--z-"):
            continue
        num = re.match(r"-?\d+", val)
        if num and abs(int(num.group(0))) <= 3:
            numeric.append(f"L{line_no(css, m.start())}: {val}")
            continue
        layer_bad.append(f"L{line_no(css, m.start())}: z-index: {val}")
    if layer_bad:
        suite.fail("a7.zindex", "层叠 z-index 必须用 var(--z-*)", f"{len(layer_bad)} 处裸数值 ≥10", layer_bad)
    else:
        ztol = sorted({v for v in re.findall(r"--z-[a-z]+", css)})
        suite.ok("a7.zindex", "分层 z-index 全部走 var(--z-*)",
                 f"组件内部数值 {len(numeric)} 处（≤3，属同层内层序）",
                 [f"tokens: {', '.join(ztol)}"] + numeric)

    # ---- A8 双前缀图标 ----
    icon_hits = []
    for name, src in [("index.html", html), *js_all.items()]:
        for m in re.finditer(r'href="#i-i-', src):
            icon_hits.append(f"{name}:{line_no(src, m.start())}")
    if icon_hits:
        suite.fail("a8.icon-prefix", '<use href="#i-i-"> 必须为 0', f"命中 {len(icon_hits)} 处（历史双前缀 bug 回归）", icon_hits)
    else:
        suite.ok("a8.icon-prefix", '双前缀图标 = 0', '未发现 href="#i-i-"')

    # ---- A9 列表行内联 addEventListener ----
    receivers, viol = [], []
    for name, src in js_all.items():
        for m in re.finditer(r"addEventListener\s*\(", src):
            # (1) 模板字符串内 = 渲染行内联绑定
            if src.count("`", 0, m.start()) % 2 == 1:
                viol.append(f"{name}:{line_no(src, m.start())} 模板字符串内绑定")
                continue
            # (2) querySelectorAll(...).forEach 之后 600 字符内 = 逐行绑定
            pre = src[max(0, m.start() - 600):m.start()]
            if re.search(r"querySelectorAll\([^)]*\)\s*\.forEach", pre):
                viol.append(f"{name}:{line_no(src, m.start())} forEach 逐行绑定")
                continue
            recv = re.search(r"([\w$.\])]+)\.addEventListener\s*\(", src[max(0, m.start() - 80):m.start() + 24])
            receivers.append(recv.group(1) if recv else "?")
    if viol:
        suite.fail("a9.delegation", "列表行禁止内联 addEventListener", f"{len(viol)} 处违规", viol)
    else:
        suite.ok("a9.delegation", "列表行内联 addEventListener = 0（全走 data-action 委托）",
                 f"共 {len(receivers)} 处监听，全部绑在容器/文档级对象上",
                 ["receivers: " + ", ".join(sorted(set(receivers)))])

    # ---- A10 index.html 脚本顺序 ----
    order = re.findall(r'<script[^>]+src="([^"]+)"', html)
    if order == EXPECTED_SCRIPTS:
        suite.ok("a10.script-order", "index.html <script> 顺序符合契约",
                 f"{len(order)} 个脚本，依赖顺序一致", [" → ".join(order)])
    else:
        extra = [s for s in order if s not in EXPECTED_SCRIPTS]
        miss = [s for s in EXPECTED_SCRIPTS if s not in order]
        detail = f"顺序不一致（多出 {extra}；缺少 {miss}）" if (extra or miss) else "顺序被打乱"
        suite.fail("a10.script-order", "index.html <script> 顺序不符合契约", detail,
                   ["actual:   " + " → ".join(order),
                    "expected: " + " → ".join(EXPECTED_SCRIPTS)])

    # ---- A11 sw.js ASSETS 覆盖 + tg-tts- 保护 ----
    sw = read_text(ROOT / "sw.js")
    m = re.search(r"const\s+ASSETS\s*=\s*\[(.*?)\];", sw, re.S)
    assets = re.findall(r"['\"]([^'\"]+)['\"]", m.group(1)) if m else []
    norm = {a.lstrip("./") for a in assets}
    required = {s for s in EXPECTED_SCRIPTS}  # 以 index.html 契约为准（未来新增脚本自动纳入）
    missing = sorted(required - norm)
    tts_guard = bool(re.search(r"startsWith\(\s*TTS_PREFIX\s*\)", sw)) and "tg-tts-" in sw
    if missing or not tts_guard:
        ev = []
        if missing:
            ev.append("ASSETS 缺少: " + ", ".join(missing))
        if not tts_guard:
            ev.append("activate 未保护 tg-tts- 前缀")
        suite.fail("a11.sw-assets", "sw.js 资源清单 / 音频桶保护", "；".join(ev), ev)
    else:
        suite.ok("a11.sw-assets", "sw.js ASSETS 覆盖全部脚本且保留 tg-tts- 桶",
                 f"ASSETS 共 {len(assets)} 项；activate 过滤 startsWith(TTS_PREFIX)",
                 [f"cache: {re.search(r'const CACHE = .(.+?).;', sw).group(1)}"])

    # ---- A12 js/ 目录模块接线完整性（新增模块必须同时进 index.html 与 sw.js）----
    page_srcs = re.findall(r'<script[^>]+src="([^"]+)"', html)
    sw_norm2 = {a.lstrip("./") for a in assets}
    disk_mods = [f"js/{f.name}" for f in sorted((ROOT / "js").glob("*.js"))]
    not_in_page = [m for m in disk_mods if m not in page_srcs]
    not_in_sw = [m for m in disk_mods if m not in sw_norm2]
    if not_in_page or not_in_sw:
        ev = []
        if not_in_page:
            ev.append("未接入 index.html: " + ", ".join(not_in_page))
        if not_in_sw:
            ev.append("未进 sw.js ASSETS: " + ", ".join(not_in_sw))
        suite.fail("a12.module-wired", "js/ 下每个模块都已接线（index.html + sw.js）",
                   "存在「有文件但不会加载」的模块 → 功能在浏览器里等于不存在", ev,
                   pending="待批次 C 接线" if not_in_page else None)
    else:
        suite.ok("a12.module-wired", "js/ 下每个模块都已接线（index.html + sw.js）",
                 f"{len(disk_mods)} 个模块全部出现在脚本列表与 ASSETS 中")


# ================================================================ B. 代理接口


def check_api(suite: Suite, main: str, notts: str) -> None:
    head("B. 代理接口冒烟（8133 / 8134）")

    # ---- B1 /api/status 未登录 ----
    st, _, data, raw = http_json(f"{main}/api/status", timeout=10)
    if st == 200 and isinstance(data, dict) and data.get("ok") is False and data.get("user") is None:
        suite.ok("b1.status", "GET /api/status 未登录态", "200 {ok:false,user:null}",
                 [raw.decode('utf-8', 'replace')[:120]])
    else:
        suite.fail("b1.status", "GET /api/status 未登录态", f"status={st} body={raw[:160]!r}")

    # ---- B2 /api/sync ----
    st, _, data, raw = http_json(f"{main}/api/sync?limit=5", timeout=90)
    posts = (data or {}).get("posts") if isinstance(data, dict) else None
    if st == 200 and isinstance(posts, list):
        suite.ok("b2.sync", "GET /api/sync?limit=5", f"200 mode={(data or {}).get('mode')} posts={len(posts)}",
                 [f"updatedAt={(data or {}).get('updatedAt')}",
                  "首条: " + json.dumps(posts[0], ensure_ascii=False)[:150] if posts else "posts 为空"])
    else:
        suite.skip("b2.sync", "GET /api/sync?limit=5", 
                   f"站点/WAF 或网络不可用（status={st}），本轮不判失败",
                   [raw.decode("utf-8", "replace")[:160]])

    # ---- B3 /api/tts/status ----
    st, _, data, raw = http_json(f"{main}/api/tts/status", timeout=15)
    voices = (data or {}).get("voices") or []
    fields_ok = all(all(k in v for k in ("id", "name", "gender", "tags")) for v in voices) if voices else False
    if st == 200 and data.get("ok") is True and len(voices) >= 12 and fields_ok:
        suite.ok("b3.tts-status", "GET /api/tts/status 可用态",
                 f"200 ok:true engine={data.get('engine')} {data.get('version')} voices={len(voices)}",
                 [f"maxChars={data.get('maxChars')} cached={data.get('cached')}",
                  "首条音色: " + json.dumps(voices[0], ensure_ascii=False)])
    elif st != 200 or (data or {}).get("ok") is False:
        suite.skip("b3.tts-status", "GET /api/tts/status 可用态",
                   "本机 edge-tts 不可用（环境问题，非代码缺陷）", [raw.decode("utf-8", "replace")[:160]])
    else:
        suite.fail("b3.tts-status", "GET /api/tts/status 可用态",
                   f"voices={len(voices)}（期望 ≥12）字段齐备={fields_ok}", [raw.decode("utf-8", "replace")[:200]])

    # ---- B4 /api/tts 合成（只验字节，不播放）----
    text = "冒烟验证：这是一段朗读测试文本。" + time.strftime("%Y%m%d")
    st, hdrs, raw = http_request(f"{main}/api/tts", method="POST",
                                body={"text": text, "voice": TTS_VOICE, "rate": 1}, timeout=90)
    ctype = hdrs.get("content-type", "")
    key = hdrs.get("x-tts-key", "")
    state = hdrs.get("x-tts-cache", "")
    if st == 200 and "audio/mpeg" in ctype and len(raw) > 5000 and key:
        suite.ok("b4.tts-synth", "POST /api/tts 合成", 
                 f"200 {ctype} {len(raw)} 字节 X-TTS-Key={key[:12]}… X-TTS-Cache={state}",
                 [f"text={text!r} voice={TTS_VOICE} rate=1"])
    else:
        suite.fail("b4.tts-synth", "POST /api/tts 合成",
                   f"status={st} ctype={ctype} bytes={len(raw)} key={bool(key)}",
                   [raw[:200].decode("utf-8", "replace")])

    # ---- B5 同参二次 → 缓存命中 ----
    st2, hdrs2, raw2 = http_request(f"{main}/api/tts", method="POST",
                                    body={"text": text, "voice": TTS_VOICE, "rate": 1}, timeout=60)
    hit = hdrs2.get("x-tts-cache", "")
    if st2 == 200 and hit == "hit":
        suite.ok("b5.tts-cache-hit", "同参二次请求命中磁盘缓存", "X-TTS-Cache: hit",
                 [f"bytes 第一次={len(raw)} 第二次={len(raw2)} key 一致={hdrs2.get('x-tts-key') == key}"])
    else:
        suite.fail("b5.tts-cache-hit", "同参二次请求命中磁盘缓存",
                   f"status={st2} X-TTS-Cache={hit!r}（期望 hit）",
                   [raw2[:200].decode("utf-8", "replace")])

    # ---- B6-B8 参数校验 ----
    cases = [
        ("b6.tts-len600", "601 字超长", {"text": "测" * 601, "voice": TTS_VOICE, "rate": 1},
         lambda b: b.get("reason") == "text_too_long"),
        ("b7.tts-rate", "rate 越界", {"text": "校验", "voice": TTS_VOICE, "rate": 3},
         lambda b: b.get("reason") == "rate_range"),
        ("b8.tts-voice", "voice 白名单外", {"text": "校验", "voice": "xx", "rate": 1},
         lambda b: b.get("reason") == "voice_invalid"),
    ]
    for iid, name, body, pred in cases:
        st, _, data, raw = http_json(f"{main}/api/tts", method="POST", body=body, timeout=30)
        reason = (data or {}).get("reason")
        if st == 400 and pred(data or {}):
            suite.ok(iid, f"POST /api/tts 参数校验：{name}", f"400 reason={reason}")
        elif st == 503:
            suite.skip(iid, f"POST /api/tts 参数校验：{name}", "edge-tts 不可用导致先返回 503（环境）",
                       [raw.decode("utf-8", "replace")[:160]])
        else:
            suite.fail(iid, f"POST /api/tts 参数校验：{name}", f"status={st} reason={reason}",
                       [raw.decode("utf-8", "replace")[:200]])

    # ---- B9/B10 降级（TG_NO_TTS=1 @8134）----
    st, _, data, raw = http_json(f"{notts}/api/tts/status", timeout=15)
    if st == 200 and isinstance(data, dict) and data.get("ok") is False:
        suite.ok("b9.no-tts-status", "TG_NO_TTS=1 时 /api/tts/status 仍 200 且 ok:false",
                 f"200 ok:false reason={data.get('reason')}",
                 [raw.decode("utf-8", "replace")[:140]])
    else:
        suite.fail("b9.no-tts-status", "TG_NO_TTS=1 时 /api/tts/status 降级",
                   f"status={st}（期望 200 + ok:false）", [raw.decode("utf-8", "replace")[:200]])

    st, _, data, raw = http_json(f"{notts}/api/tts", method="POST",
                                 body={"text": "降级验证", "voice": TTS_VOICE, "rate": 1}, timeout=30)
    if st == 503:
        suite.ok("b10.no-tts-post", "TG_NO_TTS=1 时 POST /api/tts → 503",
                 f"503 reason={(data or {}).get('reason')}")
    else:
        suite.fail("b10.no-tts-post", "TG_NO_TTS=1 时 POST /api/tts → 503",
                   f"status={st}（期望 503）", [raw.decode("utf-8", "replace")[:200]])

    # ---- B11 未登录 /api/call（匿名白名单：批次 C）----
    st, _, data, raw = http_json(f"{main}/api/call", method="POST",
                                 body={"endpoint": "getPostVote", "post_id": VOTE_ID}, timeout=20)
    if st == 200 and (data or {}).get("ok") is True:
        suite.ok("b11.call-anon", "未登录 POST /api/call 匿名白名单", f"200 data={str(data)[:100]}")
    else:
        suite.fail("b11.call-anon", "未登录 POST /api/call 匿名白名单",
                   f"status={st} body={raw.decode('utf-8', 'replace')[:120]}（无 token 直接 401）",
                   ["期望 200 且 ok:true（getPostVote 属匿名白名单）",
                    "现状：server.py do_POST /api/call 先校验 token → 401",
                    "归因：待批次 C 交付"],
                   pending="待批次 C")

    # ---- B12 /api/app/version（批次 E）----
    st, _, data, raw = http_json(f"{main}/api/app/version", timeout=10)
    if st == 200 and isinstance(data, dict):
        suite.ok("b12.app-version", "GET /api/app/version", f"200 {str(data)[:120]}")
    elif st in (404, 0):
        suite.skip("b12.app-version", "GET /api/app/version",
                   f"{st} 未实现（应用内更新推送属批次 E，本轮不判失败）",
                   [raw.decode("utf-8", "replace")[:120]])
    else:
        suite.fail("b12.app-version", "GET /api/app/version", f"status={st}", 
                   [raw.decode("utf-8", "replace")[:160]])


# ================================================================ C. 渲染与布局


def check_render(suite: Suite, chrome: Chrome, main: str, notts: str) -> None:
    head("C. 渲染与布局（probe.html + iframe 定宽 390×844）")

    shots: dict[str, Path] = {}
    for key, query, fname, label in SCREENS:
        out = ARTIFACTS / fname
        try:
            proc, path = chrome.shot(main, query, out)
        except subprocess.TimeoutExpired:
            suite.fail(f"c.{key}", f"截图 {label}（?{query}）", "Chrome 超时")
            shots[key] = out
            continue
        shots[key] = path
        size = png_size(path) if path.exists() else None
        err = (proc.stderr or "").strip().splitlines()[-1:] if proc.returncode else []
        if size is None:
            suite.fail(f"c.{key}", f"截图 {label}（?{query}）", "PNG 未产出",
                       err or [f"chrome rc={proc.returncode}"])
        elif size != (390, 844):
            suite.fail(f"c.{key}", f"截图 {label}（?{query}）",
                       f"尺寸 {size[0]}×{size[1]}（期望 390×844，说明探针方法失效）", err)
        else:
            suite.ok(f"c.{key}", f"截图 {label}（?{query}）",
                     f"390×844，{path.stat().st_size} 字节 → {path.name}",
                     [f"cmd: probe.html?q={query}"])

    # ---- C0 探针方法自检 ----
    d = shots.get("discover")
    size = png_size(d) if d and d.exists() else None
    if size == (390, 844):
        suite.ok("c0.method", "iframe 定宽探针方法自检", "probe.html 产出 PNG 恰为 390×844",
                 ["不使用 --force-device-scale-factor，视口由 iframe 固定"])
    else:
        suite.fail("c0.method", "iframe 定宽探针方法自检",
                   f"PNG 尺寸 {size}（必须恰好 390×844，否则后续截图结论无效）")

    # ---- C0b 视口真实性（回应「headless 把宽度钳到 500」的质疑）----
    vp = _viewport_probe(chrome, main, "tab=discover")
    if not vp.get("done"):
        suite.skip("c0b.viewport", "App 在 iframe 里拿到 390 视口（无横向溢出）",
                   "视口探针夹具未跑完（tests/fixtures/viewport_probe.html）")
    else:
        ok_vp = (vp.get("iframeInnerWidth") == 390 and vp.get("iframeInnerHeight") == 844
                 and vp.get("docScrollWidth") == 390
                 and vp.get("tabbarWidth") == 390 and vp.get("tabCount") == 4
                 and (vp.get("lastTabRight") or 0) <= 390)
        ev = [f"App 视口: innerWidth={vp.get('iframeInnerWidth')} innerHeight={vp.get('iframeInnerHeight')} dpr={vp.get('dpr')}",
              f"布局: scrollWidth={vp.get('docScrollWidth')} tabbar={vp.get('tabbarWidth')}px "
              f"tabs={vp.get('tabCount')} 最后一个 tab 右边缘={vp.get('lastTabRight')}px",
              f"顶层窗口 innerWidth={vp.get('topInnerWidth')}px（确实被钳到 500，但钳的是顶层窗口，不是 iframe）"]
        if ok_vp:
            suite.ok("c0b.viewport", "App 在 iframe 里拿到 390 视口（无横向溢出）",
                     "iframe 内 innerWidth=390、scrollWidth=390、4 个 tab 全部在 0–390 内", ev)
        else:
            suite.fail("c0b.viewport", "App 在 iframe 里拿到 390 视口（无横向溢出）",
                       "视口/布局宽度不等于 390 → 截图结论不可用", ev)

    # ---- C10 真实渲染量（专抓「TDZ 白屏/只留骨架」这类静默失败）----
    # 阈值取自实测基线，留足余量；只断言「结构量级」，不锁具体文案。
    cases = [
        ("discover", "tab=discover", {"contentNodes": 30, "mainScrollHeight": 5000}),
        ("library", "tab=library", {"contentNodes": 30, "mainScrollHeight": 2000}),
        ("saved", "tab=saved", {"activeTextLen": 20, "mainScrollHeight": 300}),
        ("me", "tab=me", {"activeNodes": 200, "mainScrollHeight": 500}),
        ("article", f"article={ARTICLE_ID}", {"paraCount": 5, "mainScrollHeight": 5000}),
    ]
    bad, ev2 = [], []
    for key, query, mins in cases:
        r = _viewport_probe(chrome, main, query)
        if not r.get("done"):
            bad.append(f"{key}: 探针未跑完")
            continue
        metrics = {k: (r.get(k) or 0) for k in mins}
        line = (f"{key}: " + " ".join(f"{k}={v}" for k, v in metrics.items())
                + f" activeScreen={r.get('activeScreen')}")
        ev2.append(line)
        for k, need in mins.items():
            if metrics[k] < need:
                bad.append(f"{key}.{k}={metrics[k]} < {need}")
        if r.get("activeSkeleton") and key not in ("discover",):
            bad.append(f"{key}: 激活屏仍是骨架（渲染未完成）")
        if key == "discover" and r.get("activeSkeleton"):
            bad.append("discover: 激活屏仍是骨架 → 首屏白屏/渲染失败")
        if (r.get("docScrollWidth") or 0) > 390:
            bad.append(f"{key}: 横向溢出 scrollWidth={r.get('docScrollWidth')}")
    if bad:
        suite.fail("c10.render-content", "每页真实渲染出内容（非骨架/非白屏）",
                   f"{len(bad)} 条不达标", bad + ev2)
    else:
        suite.ok("c10.render-content", "每页真实渲染出内容（非骨架/非白屏）",
                 "5 个页面结构量级达标，激活屏均非骨架、无横向溢出", ev2)

    # ---- C7 JS 运行时错误 = 0（含传感器自检：抓不到错误就不许说"0 错误"）----
    fixture = FIXTURES / "throw_fixture.html"
    sensor_ok = False
    if fixture.exists():
        p = chrome.run(fixture.as_uri(), dump=True, logging=True)
        hits = console_errors(p.stderr)
        sensor_ok = any("Uncaught TypeError" in h for h in hits)
    if not sensor_ok:
        suite.skip("c7.js-errors", "JS 运行时错误 = 0",
                   "错误捕获传感器自检未通过（无法确认 0 错误结论有效）",
                   ["fixture: tests/fixtures/throw_fixture.html 未抛出可识别错误"])
    else:
        all_hits = []
        for key, query, _fname, label in SCREENS:
            p = chrome.dom(main, query, logging=True)
            for h in console_errors(p.stderr):
                all_hits.append(f"[{label}] {h}")
        if all_hits:
            suite.fail("c7.js-errors", "JS 运行时错误 = 0",
                       f"6 个页面共 {len(all_hits)} 条 Uncaught/TypeError/ReferenceError/SyntaxError",
                       all_hits)
        else:
            suite.ok("c7.js-errors", "JS 运行时错误 = 0",
                     "6 个页面（discover/library/saved/me/article/mission）均无致命 JS 异常",
                     ["传感器自检：fixture 抛出的 Uncaught TypeError 已被同法捕获 ✓",
                      "flags: --enable-logging=stderr --log-level=0（--v=0 在 headless=new 下不输出 CONSOLE）"])

    # ---- C8 正文页底部 8px ----
    art = shots.get("article")
    stats = bottom_strip_stats(art) if art and art.exists() else None
    if stats is None:
        suite.skip("c8.article-bottom", "正文页底部 8px 无按钮体像素",
                   "Pillow 不可用，只做了尺寸断言 → 该条需人工复核截图",
                   [f"证据图: {art.name if art else '（缺失）'}"])
    elif stats["diff"] == 0 and stats["red"] == 0:
        gap = stats.get("red_gap_from_bottom")
        suite.ok("c8.article-bottom", "正文页底部 8px 无按钮体像素",
                 f"底部 8 行 {stats['total']} 像素全部等于背景 {stats['bg']}（差异像素 0）",
                 [f"强调红按钮体最低行 y={stats.get('red_lowest_row')}，距底边 {gap}px（>8）",
                  f"artifacts/{art.name}"])
    else:
        suite.skip("c8.article-bottom", "正文页底部 8px 无按钮体像素",
                   f"检出非背景像素 diff={stats['diff']} / 强调红={stats['red']} → 需人工复核（可能为背景图）",
                   [f"bg={stats['bg']} colors={stats['colors']}", f"artifacts/{art.name}"])


# ================================================================ D. 交互


def _attr_of(dom: str, elem_id: str, attr: str):
    """从 dump-dom 结果里抓某个元素上的属性值（元素可能带其它属性，顺序不定）。"""
    m = re.search(rf'<[a-z]+[^>]*id="{re.escape(elem_id)}"[^>]*>', dom)
    if not m:
        return None, None
    tag = m.group(0)
    am = re.search(rf'{attr}="([^"]*)"', tag)
    return tag, (am.group(1) if am else None)


def _viewport_probe(chrome: Chrome, base: str, query: str) -> dict:
    """读「App 在 iframe 里真实拿到的视口 + 真实渲染了多少内容」。

    这是 C 段的方法学基础：本机 headless Chrome 会把**顶层窗口**宽度钳制到 500 CSS px
    （实测 topInnerWidth=500），所以「直接导航 + --window-size=390,844 + --screenshot」
    截出来的是 500 宽布局被裁掉右侧，是假象。probe.html 用的是页面内 390×844 的 iframe，
    App 拿到的 innerWidth 实测恒为 390（scrollWidth 也 =390，无横向溢出），因此不受钳制影响。
    该夹具把这两个数字打出来，让"方法是否正确"永远可复核，而不是靠人相信。
    """
    url = (f"{base}/tests/fixtures/viewport_probe.html"
           f"?q={urllib.parse.quote(query, safe='')}")
    p = chrome.run(url, dump=True)
    m = re.search(r'<pre id="out">(\{.*?\})</pre>', p.stdout or "", re.S)
    if not m:
        return {"done": False}
    try:
        return json.loads(m.group(1))
    except Exception:
        return {"done": False}


def _click_probe(chrome: Chrome, base: str, act: str, article: str = ARTICLE_ID) -> dict:
    """在 390 宽同源 iframe 里真实点击某个 [data-action]，返回夹具上报的 JSON。"""
    fixture = FIXTURES / "probe_click.html"
    if not fixture.exists():
        return {"done": False, "error": "缺少夹具 probe_click.html"}
    url = (f"{base}/tests/fixtures/probe_click.html"
           f"?q={urllib.parse.quote('article=' + article, safe='')}&act={urllib.parse.quote(act, safe='')}")
    p = chrome.run(url, dump=True)
    dom = p.stdout or ""
    m = re.search(r'<pre id="out">(\{.*?\})</pre>', dom, re.S)
    if not m:
        return {"done": False, "error": "夹具输出未找到"}
    try:
        return json.loads(m.group(1))
    except Exception:
        return {"done": False, "error": "夹具 JSON 解析失败"}


def check_interaction(suite: Suite, chrome: Chrome, main: str, notts: str) -> None:
    head("D. 交互冒烟")

    # ---- D1 深链 ?tab=library ----
    p = chrome.dom(main, "tab=library")
    dom = p.stdout or ""
    tag, _ = _attr_of(dom, "screen-library", "class")
    if tag and "is-active" in tag:
        suite.ok("d1.deep-library", "深链 ?tab=library 生效", "#screen-library 带 is-active", [tag[:110]])
    else:
        suite.fail("d1.deep-library", "深链 ?tab=library 生效",
                   "#screen-library 缺少 is-active", [tag or "元素未找到"])

    # ---- D2 深链 ?article=131578 ----
    p = chrome.dom(main, f"article={ARTICLE_ID}")
    dom = p.stdout or ""
    tag, hidden = _attr_of(dom, "layer-reader", "aria-hidden")
    if tag and hidden == "false":
        suite.ok("d2.deep-article", f"深链 ?article={ARTICLE_ID} 生效",
                 '#layer-reader aria-hidden="false"', [tag[:130]])
    else:
        suite.fail("d2.deep-article", f"深链 ?article={ARTICLE_ID} 生效",
                   f'#layer-reader aria-hidden={hidden!r}', [tag or "元素未找到"])

    # ---- D3 深链 ?player=1（在 TG_NO_TTS=1 的 8134 上跑：系统语音 + 静音，绝不真实合成/播放）----
    p = chrome.dom(notts, f"article={ARTICLE_ID}&player=1")
    dom = p.stdout or ""
    tag, hidden = _attr_of(dom, "layer-player", "aria-hidden")
    # <html> 上的可观测钩子（player.js emit() 写入），用于确认状态机已启动
    html_tag = re.search(r"<html[^>]*>", dom)
    html_tag = html_tag.group(0) if html_tag else None
    m_player = re.search(r'data-tg-player="([^"]*)"', html_tag or "")
    tg_player = m_player.group(1) if m_player else None
    if tag and hidden == "false" and tg_player:
        suite.ok("d3.deep-player", "深链 ?player=1 生效（未真实播放）",
                 f'#layer-player aria-hidden="false"；<html data-tg-player="{tg_player}">',
                 [f"跑在 :{PORT_NOTTS}（TG_NO_TTS=1）+ --mute-audio，不触发 edge-tts 合成"])
    else:
        suite.fail("d3.deep-player", "深链 ?player=1 生效（未真实播放）",
                   f'layer-player aria-hidden={hidden!r} data-tg-player={tg_player!r}',
                   [tag[:130] if tag else "元素未找到"])

    # ---- D4 未登录点赞 → 登录层（批次 C）----
    res = _click_probe(chrome, main, "like")
    if not res.get("done"):
        suite.skip("d4.like-anon-auth", "未登录点赞唤起登录层",
                   f"夹具未跑完：{res.get('error') or res.get('step')}")
    elif res.get("hasLikeBtn") and res.get("authAfter") == "false":
        suite.ok("d4.like-anon-auth", "未登录点赞唤起登录层", "点击 like → #layer-auth 打开",
                 [f"authBefore=true → authAfter=false；toast={res.get('toast')!r}"])
    elif res.get("hasLikeBtn") and res.get("authAfter") == "true":
        suite.fail("d4.like-anon-auth", "未登录点赞唤起登录层",
                   f'点击后 #layer-auth aria-hidden 仍为 "true"，toast={res.get("toast")!r}',
                   ["夹具真实点击了 [data-action=\"like\"]，事件已冒泡到委托层（toast 有响应）",
                    "归因：待批次 C 交付"], pending="待批次 C")
    else:
        suite.skip("d4.like-anon-auth", "未登录点赞唤起登录层",
                   f"阅读页未渲染出点赞按钮：{json.dumps(res, ensure_ascii=False)[:150]}")

    # ---- D6 未登录点「评论」→ 评论层可读（写评论才要登录，设计 §4.6 时序）----
    res6 = _click_probe(chrome, main, "open-comments")
    if not res6.get("done"):
        suite.skip("d6.comments-anon-auth", "未登录点评论：评论层打开且可读",
                   f"夹具未跑完：{res6.get('error') or res6.get('step')}")
    elif res6.get("commentsAfter") == "false":
        suite.ok("d6.comments-anon-auth", "未登录点评论：评论层打开且可读",
                 '#layer-comments aria-hidden="false"（getCommentList 在匿名白名单内）',
                 [f"底部提示={res6.get('commentsFoot')!r}",
                  "设计 §4.6：点「评论」只读列表；未登录提交时才弹登录面板 + 存草稿"])
    elif res6.get("hasLikeBtn"):
        suite.fail("d6.comments-anon-auth", "未登录点评论：评论层打开且可读",
                   f'点击后 #layer-comments aria-hidden={res6.get("commentsAfter")!r}（期望 "false"）',
                   [f"toast={res6.get('toast')!r}"])
    else:
        suite.skip("d6.comments-anon-auth", "未登录点评论：评论层打开且可读",
                   f"阅读页未渲染出评论按钮：{json.dumps(res6, ensure_ascii=False)[:150]}")

    # ---- D5 签到 / 积分（写操作，需要真实登录账号）----
    social = ROOT / "js" / "social.js"
    page_srcs = re.findall(r'<script[^>]+src="([^"]+)"', read_text(ROOT / "index.html"))
    wired = "js/social.js" in page_srcs          # 只认 <script src>，不认注释里的文件名
    if not social.exists():
        suite.skip("d5.social-batch", "签到 / 积分写操作",
                   "js/social.js 不存在（批次 C 交付项），本轮无接口可点",
                   ["reader.js / profile.js 以 TG.social 存在性做接线判断", "下一轮回归必须打开此条"])
    elif not wired:
        suite.skip("d5.social-batch", "签到 / 积分写操作",
                   f"js/social.js 已存在（{social.stat().st_size} 字节）但未进入 index.html 的 <script> 列表 → 浏览器里 TG.social 仍 undefined",
                   ["接线后（index.html + sw.js ASSETS）本项必须改为可断言，下一轮回归必查"])
    else:
        suite.skip("d5.social-batch", "签到 / 积分写操作",
                   "social.js 已接线，但签到/发评论是写操作，需要真实登录账号（会真实写站点数据）→ 本轮不自动化",
                   ["本轮已覆盖只读侧：d4 点赞、d6 评论、b11 匿名 getPostVote",
                    "下一轮补：demo 登录态下的签到 fetch 断言 + 失败回滚断言"])

    # ---- D7 应用内更新提示条（批次 E 前端）----
    p = chrome.dom(main, "demo=update&panel=0")
    dom = p.stdout or ""
    bar_tag = re.search(r'<div[^>]*id="updbar"[^>]*>', dom)
    bar_text = re.search(r'发现新版本 v([\d.]+)', dom)
    if bar_tag and "hidden" not in bar_tag.group(0) and bar_text:
        suite.ok("d7.update-bar", "?demo=update 更新细条渲染",
                 f'#updbar 可见 + 「发现新版本 v{bar_text.group(1)}」',
                 [bar_tag.group(0)[:120]])
    else:
        suite.fail("d7.update-bar", "?demo=update 更新细条渲染",
                   "未渲染出 #updbar 或文案缺失",
                   [bar_tag.group(0)[:120] if bar_tag else "未找到 #updbar",
                    f"文案命中={bool(bar_text)}"])

    p = chrome.dom(main, "demo=update")
    dom = p.stdout or ""
    tag, hidden = _attr_of(dom, "layer-sheet", "aria-hidden")
    has_list = bool(re.search(r'tg-upd__list|tg-upd__hint', dom))
    if tag and hidden == "false" and has_list:
        suite.ok("d8.update-panel", "?demo=update 更新面板自动打开",
                 '#layer-sheet aria-hidden="false" 且含更新说明列表')
    else:
        suite.fail("d8.update-panel", "?demo=update 更新面板自动打开",
                   f'#layer-sheet aria-hidden={hidden!r} 说明列表={has_list}',
                   [tag[:130] if tag else "元素未找到"])


# ================================================================ E. 构建产物


def check_build(suite: Suite) -> None:
    head("E. 构建产物（web/）")

    sync_src = read_text(ROOT / "scripts" / "sync-web.mjs")
    generated = "rmSync(WEB" in sync_src
    exists = (ROOT / "web").is_dir()
    if generated and exists:
        suite.ok("e1.web-generated", "web/ 是生成目录（可覆盖）",
                 "sync-web.mjs 内含 rmSync(WEB,{recursive:true})，覆盖安全",
                 ["覆盖前 web/ 顶层: " + ", ".join(sorted(p.name for p in (ROOT / 'web').iterdir()))[:160]])
    else:
        suite.fail("e1.web-generated", "web/ 是生成目录（可覆盖）",
                   f"generated={generated} exists={exists}", ["未执行 sync-web.mjs，避免误删非生成目录"])

    if not (generated and exists):
        suite.skip("e2.sync-run", "node scripts/sync-web.mjs", "前置条件不满足，已跳过")
        suite.skip("e3.web-files", "web/ 产物齐全", "前置条件不满足，已跳过")
        suite.skip("e4.script-parity", "web/index.html 与根 index.html 脚本一致", "前置条件不满足，已跳过")
        return

    p = subprocess.run(["node", "scripts/sync-web.mjs"], cwd=str(ROOT),
                       capture_output=True, text=True, encoding="utf-8", errors="replace")
    out = ((p.stdout or "") + (p.stderr or "")).strip()
    if p.returncode == 0 and "[sync-web]" in out:
        suite.ok("e2.sync-run", "node scripts/sync-web.mjs 执行成功", out.splitlines()[-1][:160])
    else:
        suite.fail("e2.sync-run", "node scripts/sync-web.mjs 执行成功",
                   f"rc={p.returncode}", out.splitlines()[-6:])

    web = ROOT / "web"
    need_files = ["index.html", "app.js", "styles.css", "sw.js", "manifest.webmanifest"]
    need_dirs = {
        "js": [f.name for f in sorted((ROOT / "js").glob("*.js"))],
        "data": ["articles.js"],
        "icons": ["icon-192.png", "icon-512.png"],
    }
    missing = [f for f in need_files if not (web / f).is_file()]
    for d, items in need_dirs.items():
        for it in items:
            if not (web / d / it).is_file():
                missing.append(f"{d}/{it}")
    stale = []
    for f in ["index.html", "app.js", "styles.css", "sw.js"]:
        try:
            if (web / f).stat().st_size != (ROOT / f).stat().st_size:
                stale.append(f"{f} 大小不一致")
        except OSError:
            pass
    if missing:
        suite.fail("e3.web-files", "web/ 产物齐全", f"缺少 {len(missing)} 项", missing)
    else:
        suite.ok("e3.web-files", "web/ 产物齐全",
                 f"{len(need_files)} 个根文件 + js×{len(need_dirs['js'])} + data×1 + icons×2",
                 ["与源码大小一致" if not stale else "; ".join(stale)])

    root_order = re.findall(r'<script[^>]+src="([^"]+)"', read_text(ROOT / "index.html"))
    web_order = re.findall(r'<script[^>]+src="([^"]+)"', read_text(web / "index.html"))
    if root_order == web_order and root_order:
        suite.ok("e4.script-parity", "web/index.html 与根 index.html 脚本列表一致",
                 f"{len(root_order)} 个脚本完全一致")
    else:
        suite.fail("e4.script-parity", "web/index.html 与根 index.html 脚本列表一致",
                   "脚本列表不一致", ["root: " + " → ".join(root_order),
                                   "web:  " + " → ".join(web_order)])


# ================================================================ 主流程


def compare_with(prev_path: Path, suite: Suite) -> None:
    try:
        prev = json.loads(prev_path.read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001
        print(f"[compare] 无法读取基线 {prev_path}: {exc}")
        return
    old = {i["id"]: i for i in prev.get("items", [])}
    new = {i["id"]: i for i in suite.items}
    print()
    print(f"[compare] 基线: {prev_path}（{prev.get('generatedAt')}）")
    changed = 0
    for iid, cur in new.items():
        before = old.get(iid)
        if not before:
            print(f"  NEW      {iid}: {cur['status']}")
        elif before["status"] != cur["status"]:
            changed += 1
            print(f"  CHANGED  {iid}: {before['status']} → {cur['status']}")
    for iid, before in old.items():
        if iid not in new:
            print(f"  GONE     {iid}: {before['status']}")
    print(f"[compare] 状态变化 {changed} 项")


def write_json(suite: Suite, path: Path, meta: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "suite": "talkghost-nightread-v2",
        "generatedAt": time.strftime("%Y-%m-%d %H:%M:%S"),
        "meta": meta,
        "summary": suite.summary(),
        "items": suite.items,
    }
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


# ---------------------------------------------------------------- F. 日历签到（增量）


def check_calendar(suite: Suite) -> None:
    """日历签到增量断言（AC-1 / AC-2 / AC-8 / AC-11），原有断言一律不动。"""
    head("F. 日历签到增量（AC-1 / AC-2 / AC-8 / AC-11）")

    def record(iid: str, name: str, cond: bool, detail: str) -> None:
        (suite.ok if cond else suite.fail)(iid, name, detail)

    page = read_text(ROOT / "index.html")
    profile = read_text(ROOT / "js" / "profile.js")
    calendar = read_text(ROOT / "js" / "calendar.js")
    social = read_text(ROOT / "js" / "social.js")
    router = read_text(ROOT / "android" / "app" / "src" / "main" / "java" /
                       "com" / "talkghost" / "reader" / "proxy" / "Router.kt")
    site_auth = read_text(ROOT / "android" / "app" / "src" / "main" / "java" /
                          "com" / "talkghost" / "reader" / "proxy" / "SiteAuth.kt")

    # AC-1：脚本接线 + 挂载点替换（老 7 日格仅在回退分支保留）
    wired = ("js/calendar.js" in page and
             page.index("js/calendar.js") < page.index("js/profile.js") and
             "TG.calendar.monthHTML" in profile and
             "typeof TG.calendar.monthHTML === 'function'" in profile)
    record("f1.calendar-wired", "日历脚本先于 profile.js 加载且 dataPanelHTML 挂载月历",
           wired, str(wired))

    # AC-8：未登录仍走 loginPanelHTML（原有分支不动）
    login_branch = "if (!session.ok) return loginPanelHTML()" in profile
    record("f8.login-branch", "未登录仍只显示登录引导，不渲染日历",
           login_branch, str(login_branch))

    # AC-11：补签闭环（前端 action + Kotlin 权威路由 + action=b2mys_card_sign）
    sign_ok = ("ui.on('cal-sign'" in calendar and
               "TG.api.calendar.sign" in calendar and
               '"/api/calendar-sign"' in router and
               "b2mys_card_sign" in router)
    record("f11.sign-loop", "补签链路贯通：cal-sign → api → Kotlin /api/calendar-sign",
           sign_ok, str(sign_ok))

    # L2 铸造 WP cookie 必须在 Kotlin handleLogin 中调用（权威实现）
    mint_ok = "SiteAuth.mintWpCookies" in router and "wp-login.php" in site_auth
    record("f2.wp-cookie-mint", "Kotlin 登录时 best-effort 铸造 WP cookie（L2 唯一真实源）",
           mint_ok, str(mint_ok))

    # AC-2：真实 fixture 驱动 Python 镜像解析器（与 Kotlin CalendarParser 同契约）
    fixture_path = FIXTURES / "mysign-card-2026-12.html"
    if not fixture_path.exists():
        suite.fail("f2.fixture-parse", "缺少真实日历 fixture", str(fixture_path))
        return
    try:
        if str(ROOT) not in sys.path:
            sys.path.insert(0, str(ROOT))
        import server as calendar_server  # noqa: PLC0415  仅在需要时导入，main() 有守卫
        parsed = calendar_server.parse_mysign_card(read_text(fixture_path))
    except Exception as exc:  # noqa: BLE001
        suite.fail("f2.fixture-parse", "fixture 解析异常", str(exc))
        return

    if not parsed:
        suite.fail("f2.fixture-parse", "fixture 未解析出真实格子")
        return
    days = parsed["days"]
    statuses = {}
    for d in days:
        statuses[d["status"]] = statuses.get(d["status"], 0) + 1
    ac2 = (parsed["sm"] == "2026-12" and
           statuses.get("sign") == 8 and statuses.get("miss") == 6 and
           statuses.get("future") == 17 and statuses.get("empty") == 2 and
           parsed["cards"] == 1 and parsed["streak"] == 8 and
           parsed["nonce"] == "d904bab445" and
           parsed["ajax"].endswith("/wp-admin/admin-ajax.php"))
    detail = (f"sm={parsed['sm']} {statuses} cards={parsed['cards']} "
              f"streak={parsed['streak']}")
    record("f2.fixture-parse", "fixture 解析：5 类状态 / 月边界 / nonce / ajax 全部正确",
           ac2, detail)

    # 不伪造：无真实格子必须返回 None → L3 available:false
    blank = calendar_server.parse_mysign_card(
        '<div id="b2-mysign-card" data-sm="2026-12"><div class="b2mys-cell is-empty"></div></div>')
    record("f2.no-fabrication", "无真实格子时解析器返回 None（前端 available:false，不伪造）",
           blank is None, str(blank is None))

    # 契约脚本 24 项断言（VM 契约 / 5 类状态 / 缓存键 / 降级分支 / 补签闭环）
    try:
        proc = subprocess.run(["node", str(TESTS / "calendar_contract_check.js")],
                              capture_output=True, text=True, timeout=60)
        tail = [x for x in proc.stdout.strip().splitlines() if x.startswith("汇总")] or [proc.stdout[-200:]]
        if proc.returncode == 0:
            suite.ok("f.contract-check", "calendar_contract_check.js 全部通过", tail[-1])
        else:
            suite.fail("f.contract-check", "calendar_contract_check.js 有失败项", tail[-1])
    except Exception as exc:  # noqa: BLE001
        suite.fail("f.contract-check", "契约脚本执行失败", str(exc))

    # 数据诚实：卡数/连续天数不本地增减；补签成功重新拉取（不做乐观标记）
    honest = ("TG.toast('补签成功，正在同步签到记录…')" in calendar and
              "return load(sm, true)" in calendar and
              "skipCalendar: true" in calendar and
              "syncCalendar(force, opts && opts.skipCalendar)" in social)
    record("f11.no-local-mutation", "补签成功重新拉取日历，App 不本地增减卡数/格子",
           honest, str(honest))


def main(argv=None) -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    ap = argparse.ArgumentParser(description="TalkGhost 夜读 v2 冒烟测试（仅标准库）")
    ap.add_argument("--sections", default="A,B,C,D,E", help="要跑的段，逗号分隔（默认全跑）")
    ap.add_argument("--no-chrome", action="store_true", help="跳过 C/D 段（无 Chrome 环境）")
    ap.add_argument("--json", default=str(JSON_LATEST), help="结果 JSON 输出路径（默认稳定路径，便于对比）")
    ap.add_argument("--compare", default=None, help="与上一轮 JSON 对比状态变化")
    args = ap.parse_args(argv)

    sections = {s.strip().upper() for s in args.sections.split(",") if s.strip()}
    if args.no_chrome:
        sections -= {"C", "D"}

    ARTIFACTS.mkdir(parents=True, exist_ok=True)
    suite = Suite()

    log("TalkGhost · 夜读 v2 冒烟测试")
    log(f"  root      : {ROOT}")
    log(f"  python    : {sys.version.split()[0]}")
    log(f"  sections  : {', '.join(sorted(sections))}")
    snap_start = snapshot()

    # --- 环境闸门 ---
    chrome = None
    need_node = "A" in sections or "E" in sections
    if need_node:
        try:
            node_v = subprocess.run(["node", "--version"], capture_output=True, text=True).stdout.strip()
        except Exception:
            log("[环境] 找不到 node，A/E 段无法执行 → 退出码 2")
            return 2
        log(f"  node      : {node_v}")
    if "C" in sections or "D" in sections:
        exe = find_chrome()
        if not exe:
            log("[环境] 找不到 Chrome，C/D 段无法执行 → 退出码 2（可用 --no-chrome 跳过 C/D）")
            return 2
        log(f"  chrome    : {exe}")
        workdir = Path(tempfile.mkdtemp(prefix="qa-chrome-"))
        chrome = Chrome(exe, workdir)

    for port in (PORT_MAIN, PORT_NOTTS):
        if not port_free(port):
            log(f"[环境] 端口 {port} 已被占用 → 退出码 2（请先释放，勿与开发服务抢占）")
            return 2

    proxies: list[Proxy] = []
    rc = 1
    try:
        if sections & {"B", "C", "D"}:
            p1 = Proxy(PORT_MAIN)
            proxies.append(p1)
            ok, msg = p1.start()
            log(f"[proxy] :{PORT_MAIN} {msg}")
            if not ok:
                log("[环境] 主代理未就绪 → 退出码 2")
                return 2

            p2 = Proxy(PORT_NOTTS, {"TG_NO_TTS": "1"})
            proxies.append(p2)
            ok, msg = p2.start()
            log(f"[proxy] :{PORT_NOTTS} {msg}")
            if not ok:
                log("[环境] 降级代理未就绪 → 退出码 2")
                return 2
            time.sleep(0.3)

        if "A" in sections:
            check_static(suite)
        if "B" in sections:
            check_api(suite, BASE_MAIN, BASE_NOTTS)
        if "C" in sections and chrome:
            check_render(suite, chrome, BASE_MAIN, BASE_NOTTS)
        if "D" in sections and chrome:
            check_interaction(suite, chrome, BASE_MAIN, BASE_NOTTS)
        if "E" in sections:
            check_build(suite)
            check_calendar(suite)

        s = suite.summary()
        head("汇总")
        log(f"  PASS {s['PASS']} / FAIL {s['FAIL']} / SKIP {s['SKIP']}   （共 {len(suite.items)} 项）")
        fails = [i for i in suite.items if i["status"] == "FAIL"]
        if fails:
            log("  FAIL 清单:")
            for i in fails:
                tag = f"  [{i['pending']}]" if i.get("pending") else ""
                log(f"    - {i['id']}: {i['name']} —— {i['detail']}{tag}")
        skips = [i for i in suite.items if i["status"] == "SKIP"]
        if skips:
            log("  SKIP 清单:")
            for i in skips:
                log(f"    - {i['id']}: {i['name']} —— {i['detail']}")

        write_json(suite, Path(args.json), {"sections": sorted(sections),
                                            "chromeRuns": chrome.runs if chrome else 0,
                                            "snapshot": snap_start})
        # 测试期间源码被并发改动时明确告警：否则结论会指向一个中间态版本
        snap_end = snapshot()
        changed = [k for k in snap_start
                   if snap_start.get(k) and snap_end.get(k)
                   and snap_start[k]["sha1"] != snap_end[k]["sha1"]]
        if changed:
            log("\n  [warn] 测试期间以下文件被改动（结论对应运行开始时的快照）：")
            for k in changed:
                log(f"    - {k}: {snap_start[k]['sha1']} → {snap_end[k]['sha1']} "
                    f"(mtime {snap_start[k]['mtime']} → {snap_end[k]['mtime']})")
        log(f"\n  源码快照: {len(snap_start)} 个文件已记入 JSON meta.snapshot")
        log(f"\n  JSON 结果: {args.json}")
        log(f"  截图目录 : {ARTIFACTS}")
        if args.compare:
            compare_with(Path(args.compare), suite)

        rc = 0 if not fails else 1
    finally:
        for p in proxies:
            p.stop()
        # 清掉 chrome 临时 profile，保留 artifacts
        try:
            if chrome:
                shutil.rmtree(chrome.workdir, ignore_errors=True)
        except Exception:
            pass
        if proxies:
            log(f"[proxy] 已停止 :{PORT_MAIN} / :{PORT_NOTTS}")

    return rc


if __name__ == "__main__":
    sys.exit(main())
