"""本机代理服务：静态 App + talkghost.com REST 转发。

用法：
    python server.py --port 8124
    python server.py --host 0.0.0.0 --port 8124   # 手机同 Wi-Fi 访问

安全说明：
- 账号密码只在本次请求中转发给站点，不写入日志、不落盘。
- 登录成功后 JWT 只保存在本进程内存，服务重启即失效。
- 会话 ID 通过 HttpOnly Cookie 返回给浏览器。
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import hmac
import importlib.util
import json
import mimetypes
import os
import re
import secrets
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from html.parser import HTMLParser
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

try:  # 可选依赖：未安装时服务照常启动，TTS 接口返回 ok:false
    import edge_tts  # type: ignore
except Exception:  # noqa: BLE001  # ImportError 及包内导入错误都视为不可用
    edge_tts = None  # type: ignore

BASE_DIR = Path(__file__).resolve().parent
SITE = "https://www.talkghost.com"
REST = SITE + "/wp-json/"
UA = "Mozilla/5.0 (compatible; TalkGhostLocalClient/1.0)"

# 诊断上报抓终端公网 IP：由本地代理出网（WebView 无外部出口），短超时失败即降级。
# 与 Router.kt 的 MY_IP_URL / MY_IP_TIMEOUT_MS / handleMyIp() 一一镜像。
MY_IP_URL = "https://api.ipify.org?format=json"
MY_IP_TIMEOUT = 4

# 增量同步回退 HTML 列表页时抓取的分类（与 scripts/fetch_data.py 保持一致）
SYNC_CATEGORIES = ("lingyishijian", "minjianqitan", "qinshenjingli", "weijiezhimi")

# 无 token 也允许透传的只读接口（设计 §4.7 匿名白名单）
ANON_ENDPOINTS = frozenset({
    "getPostVote",
    "getCommentList",
    "getNewComments",
    "getStreamList",
    # 站点实测匿名可读（2026-12-10），与 Router.kt ANON_ENDPOINTS 对齐
    "getTopicCommentList",
    "getTopicList",
    "getDataByTopicId",
    "getAllCircleData",
    # 匿名 POST 实测 200，返回 {"circles":[]}；进发帖页不该被本地代理拦成 401
    "getCurrentUserCircleData",
    "getCircleTopCats",
    # 快讯 tab：匿名 POST 实测 200（{data:[],pages:0}），不拦 401、不触发误登出
    "getNewsflashesList",
    # T01 鬼市只读内容：与 Router.kt ANON_ENDPOINTS 镜像。仅"看"，不碰发布/交易。
    "app/getInfomationIndex",
    "app/getInfomationCats",
    "getInfomationList",
    "getInfomationSingle",
    # FEATURES2 T01 第二梯队只读内容：文档中心 / 问答频道匿名可读（架构师实测 POST 200）。
    # getTaskData 需登录，刻意不加入本白名单（未登录时前端显示登录引导、不请求）。
    # 与 Router.kt ANON_ENDPOINTS 镜像；写操作（提问/回答/采纳）一律不加入。
    "app/documentIndex",
    "app/documentSingle",
    "getAskData",
    "getAnswerData",
    # VOTE R1/R2 只读查询：评论已赞态 / 链接投票态（架构师实测匿名 POST 200）。
    # 与 Router.kt ANON_ENDPOINTS / api.js READ_ONLY_ENDPOINTS 镜像一致。
    # 写端点 commentVote / linkVote 刻意不加入，401 仍按会话过期处理。
    "commentVoteData",
    "getLinkVote",
})

# 站点用这些文案表达「未登录」，统一归一成 401 auth
_AUTH_PAT = re.compile(r"请先登录|未登录|user_error|rest_forbidden|需要登录|登录后")
# 「会话已过期」类文案：站点在 token 过期时回 comment_error +「登录已过期，请重新登录」，
# 该句不含「请先登录/未登录」，旧 _AUTH_PAT 匹配不到 → 真过期会被误判成 forbidden。
# 与 _AUTH_PAT 同等参与 auth 文案判定，但**仍只在本次带了 token 时才判 auth**
# （匿名请求拿到这句话只是站点通用提示，绝不能触发登出）。
_EXPIRED_PAT = re.compile(
    r"登录已过期|登录过期|会话已过期|请重新登录|重新登录|登录失效|登录状态.{0,4}失效"
    r"|token.{0,6}(?:失效|过期|无效)",
    re.IGNORECASE,
)
# 「明确表示会话失效」的站点 code 白名单：只有这些 code 可单独判 auth。
# 刻意不含 user_error / circle_error / rest_forbidden —— 站点在参数丢失、
# 无权访问某条动态时也会返回它们，据此登出会把已登录用户踢下线。
_AUTH_CODES = frozenset({"need_login", "not_logged_in", "login_required", "session_expired"})
# 这些是业务提示（审核/频率），不能误判成登录问题
_MODERATED_PAT = re.compile(r"审核|待审|敏感|禁止|频率|太快|间隔|重复|请勿")

WP_COMMENT_PATH_RE = re.compile(
    r"^wp/v2/(comments(/[\w-]+)?|categories|search|users|pages(/\d+)?|links)$"
)
# 文章分类是公开只读数据，未登录也能取；评论等写操作仍需登录
# wp/v2/comments 是公开只读评论数据（curl 匿名 GET 200，post=130907 返回 18 条），
# 也是 getCommentList HTML 解析失败时 social.js 的唯一兜底通道；匿名不能拦。
# T01：搜索升级匿名 GET 实测 200（search / users），关于正文 pages/<id> 同为公开只读。
WP_PUBLIC_GET_PATHS = frozenset({
    "wp/v2/categories", "wp/v2/comments", "wp/v2/search", "wp/v2/users",
    # FEATURES2 T01 友情链接：匿名 GET wp/v2/links?per_page=100&_embed 实测 200。
    "wp/v2/links",
})
WP_PUBLIC_GET_PAGE_RE = re.compile(r"^wp/v2/pages/\d+$")
# 实测 POST wp/v2/search→404、POST wp/v2/users→400：这两条只放行 GET。
WP_GET_ONLY_PATHS = frozenset({"wp/v2/search", "wp/v2/users"})
DIAG_UPLOADS = 0  # 每进程最多 20 次日志上报（防滥用）

UPDATE_DIR = BASE_DIR / "update"
UPDATE_LOCAL_JSON = UPDATE_DIR / "version.json"

# TODOS T03：灰度配置同源转发（与 Router.kt 镜像；COS features.json 公开读、零新增成本）
FEATURE_TTL_MS = 5 * 60 * 1000
_features_cache: dict | None = None
_features_cache_at = 0
APK_MIME = "application/vnd.android.package-archive"

# ---- 登录记忆：会话 30 天有效，并落盘到 .cache/sessions.json ----
SESSION_TTL = 30 * 86400                     # 30 天（秒）
SESSION_COOKIE_MAX_AGE = 2592000             # 30 天（Cookie Max-Age，与 SESSION_TTL 对齐）
SESSIONS_FILE = BASE_DIR / ".cache" / "sessions.json"

sessions: dict[str, dict] = {}
_sessions_lock = threading.Lock()


def _session_expires_at(ts: float) -> str:
    """本地时区的 ISO8601（不带时区后缀），前端直接显示。"""
    return datetime.fromtimestamp(ts + SESSION_TTL).strftime("%Y-%m-%dT%H:%M:%S")


def save_sessions() -> None:
    """原子落盘（写 .tmp 再 os.replace）；任何 IO 异常静默忽略，绝不影响请求。"""
    tmp = SESSIONS_FILE.with_suffix(".json.tmp")
    try:
        SESSIONS_FILE.parent.mkdir(parents=True, exist_ok=True)
        payload = json.dumps(sessions, ensure_ascii=False)
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.write(payload)
        os.replace(tmp, SESSIONS_FILE)
    except Exception as exc:  # noqa: BLE001  只读目录 / 隐私模式 / 磁盘满
        sys.stderr.write(f"[session] 落盘失败（忽略）：{exc}\n")
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass


def load_sessions() -> int:
    """启动时装载并丢弃过期项，返回有效条数。"""
    try:
        with open(SESSIONS_FILE, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
    except FileNotFoundError:
        return 0
    except Exception as exc:  # noqa: BLE001
        sys.stderr.write(f"[session] 读取失败（按空处理）：{exc}\n")
        return 0
    if not isinstance(raw, dict):
        return 0
    now = time.time()
    with _sessions_lock:
        sessions.clear()
        for sid, item in raw.items():
            if not isinstance(item, dict) or not item.get("token"):
                continue
            ts = item.get("ts")
            if not isinstance(ts, (int, float)) or now - ts > SESSION_TTL:
                continue
            sessions[sid] = {
                "token": item.get("token"),
                "user": item.get("user") or {},
                "ts": float(ts),
                # 日历签到：登录时铸造的 WordPress cookie（老会话缺失时为空串，走 L3 降级）
                "wpCookies": item.get("wpCookies") or "",
            }
        count = len(sessions)
    if count != len(raw):
        save_sessions()
    return count


def cleanup_sessions() -> None:
    """清掉超过 SESSION_TTL 的会话；有变化才落盘。"""
    now = time.time()
    with _sessions_lock:
        expired = [k for k, v in sessions.items() if now - v.get("ts", 0) > SESSION_TTL]
        for sid in expired:
            sessions.pop(sid, None)
    if expired:
        save_sessions()


# ============ TTS（edge-tts 可选依赖，缺失即降级） ============

TTS_MAX_CHARS = 600
TTS_PRUNE_KEEP = 500
TTS_SYNTH_TIMEOUT = 15.0      # 单次合成上限（秒）
TTS_SLOT_TIMEOUT = 5.0        # 拿并发槽位的上限（秒）
TTS_RATE_MIN = 0.5
TTS_RATE_MAX = 2.0
TTS_CACHE_DIR = BASE_DIR / ".cache" / "tts"

# 12 个中文音色（均已实测存在于 edge-tts 7.4.2）
TTS_VOICES: tuple[dict, ...] = (
    {"id": "zh-CN-XiaoxiaoNeural", "name": "晓晓", "gender": "女", "tags": ["女声"]},
    {"id": "zh-CN-XiaoyiNeural", "name": "晓伊", "gender": "女", "tags": ["女声"]},
    {"id": "zh-CN-YunxiNeural", "name": "云希", "gender": "男", "tags": ["男声"]},
    {"id": "zh-CN-YunjianNeural", "name": "云间", "gender": "男", "tags": ["男声"]},
    {"id": "zh-CN-YunxiaNeural", "name": "云夏", "gender": "男", "tags": ["男声"]},
    {"id": "zh-CN-YunyangNeural", "name": "云扬", "gender": "男", "tags": ["男声"]},
    {"id": "zh-CN-liaoning-XiaobeiNeural", "name": "小北", "gender": "女", "tags": ["女声", "方言"]},
    {"id": "zh-CN-shaanxi-XiaoniNeural", "name": "小妮", "gender": "女", "tags": ["女声", "方言"]},
    {"id": "zh-HK-HiuMaanNeural", "name": "晓曼", "gender": "女", "tags": ["女声", "粤语"]},
    {"id": "zh-HK-WanLungNeural", "name": "云龙", "gender": "男", "tags": ["男声", "粤语"]},
    {"id": "zh-TW-HsiaoChenNeural", "name": "晓臻", "gender": "女", "tags": ["女声", "台湾"]},
    {"id": "zh-TW-YunJheNeural", "name": "云哲", "gender": "男", "tags": ["男声", "台湾"]},
)
_TTS_VOICE_IDS = {v["id"] for v in TTS_VOICES}
_TTS_CTRL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")

_tts_slots = threading.BoundedSemaphore(2)
_tts_locks_guard = threading.Lock()
_tts_key_locks: dict[str, threading.Lock] = {}


def tts_available() -> bool:
    """edge-tts 是否可用（TG_NO_TTS=1 强制视为缺失，供降级验收）。"""
    if os.environ.get("TG_NO_TTS", "") not in ("", "0"):
        return False
    return edge_tts is not None


def tts_engine_version() -> str:
    return str(getattr(edge_tts, "__version__", "") or "")


def tts_prune(keep: int = TTS_PRUNE_KEEP) -> int:
    """按 mtime 保留最新 keep 个缓存文件，返回删除数量。"""
    try:
        TTS_CACHE_DIR.mkdir(parents=True, exist_ok=True)
        files = [p for p in TTS_CACHE_DIR.glob("*.mp3") if p.is_file()]
    except OSError:
        return 0
    if len(files) <= keep:
        return 0
    files.sort(key=lambda p: p.stat().st_mtime, reverse=True)
    removed = 0
    for old in files[keep:]:
        try:
            old.unlink()
            removed += 1
        except OSError:
            pass
    return removed


def tts_cache_count() -> int:
    try:
        return sum(1 for _ in TTS_CACHE_DIR.glob("*.mp3"))
    except OSError:
        return 0


def tts_cache_key(text: str, voice: str, rate: float) -> str:
    raw = f"{voice}|{rate:.2f}|{text}".encode("utf-8")
    return hashlib.sha1(raw).hexdigest()


def tts_pct(rate: float) -> str:
    """语速倍率 → edge-tts 的百分比串（"-25%" / "+0%" / "+50%"）。"""
    pct = int(round((rate - 1.0) * 100))
    return f"{pct:+d}%"


def _tts_key_lock(key: str) -> threading.Lock:
    with _tts_locks_guard:
        lock = _tts_key_locks.get(key)
        if lock is None:
            lock = threading.Lock()
            _tts_key_locks[key] = lock
        return lock


async def _tts_synth(text: str, voice: str, pct: str) -> bytes:
    """调用 edge-tts 合成，返回 mp3 字节；engine 异常向上抛。"""
    communicate = edge_tts.Communicate(text, voice, rate=pct)
    buf = bytearray()
    async for chunk in communicate.stream():
        if chunk.get("type") == "audio" and chunk.get("data"):
            buf.extend(chunk["data"])
    return bytes(buf)


def tts_validate(payload: dict) -> tuple[str, str, float] | tuple[None, str, str]:
    """校验参数。成功返回 (text, voice, rate)，失败返回 (None, reason, message)。"""
    text = str(payload.get("text", "") if payload else "").strip()
    voice = str(payload.get("voice", "") if payload else "").strip()
    raw_rate = payload.get("rate", 1) if payload else 1
    if not text:
        return None, "text_empty", "文本不能为空"
    if len(text) > TTS_MAX_CHARS:
        return None, "text_too_long", f"文本超过 {TTS_MAX_CHARS} 字上限"
    if _TTS_CTRL_RE.search(text):
        return None, "text_control", "文本包含不可见控制字符"
    if not voice:
        return None, "voice_missing", "缺少 voice 参数"
    if voice not in _TTS_VOICE_IDS:
        return None, "voice_invalid", f"voice 不在白名单（共 {len(TTS_VOICES)} 个）"
    try:
        rate = float(raw_rate)
    except (TypeError, ValueError):
        return None, "rate_invalid", "rate 必须是数字"
    if not (TTS_RATE_MIN <= rate <= TTS_RATE_MAX):
        return None, "rate_range", f"rate 必须在 {TTS_RATE_MIN}–{TTS_RATE_MAX} 之间"
    return text, voice, rate


# 头像字段候选（B2 主题 / WordPress 常见命名，按优先级）
_AVATAR_KEYS = (
    "avatar", "avatar_url", "user_avatar", "userAvatar", "avator",
    "headimg", "head_img", "headimgurl", "face", "face_url", "photo",
    "user_img", "thumb", "profile_image", "custom_avatar", "b2_avatar",
    "avatar_small", "avatar_medium", "avatar_full",
)


def _looks_like_url(value: object) -> bool:
    if not isinstance(value, str):
        return False
    v = value.strip()
    return v.startswith(("http://", "https://", "//", "/wp-content/", "data:image/"))


def find_avatar(node: object, depth: int = 0) -> str:
    """在 getUserInfo 返回结构中递归探测头像 URL，找不到返回空串。"""
    if depth > 4:
        return ""
    if isinstance(node, dict):
        # 先按优先级精确匹配
        for key in _AVATAR_KEYS:
            if key in node:
                val = node[key]
                if _looks_like_url(val):
                    return str(val).strip()
                # 值可能是嵌套对象 {'url': ...} / {'src': ...}
                if isinstance(val, dict):
                    for sub in ("url", "src", "srcset", "original", "full"):
                        if _looks_like_url(val.get(sub)):
                            return str(val[sub]).strip()
        # 再递归一层子结构
        for val in node.values():
            found = find_avatar(val, depth + 1)
            if found:
                return found
    elif isinstance(node, list):
        for item in node[:10]:
            found = find_avatar(item, depth + 1)
            if found:
                return found
    return ""


# 登录同步的用户资料字段：字符串类（缺失/为 null 时给空串）
# 每个目标字段支持多组候选键名，覆盖 B2 主题（WordPress）不同版本的字段命名差异。
# signature（签名）与 desc（简介）分开提取、分开展示。
_PROFILE_FIELD_CANDIDATES = {
    # 背景图
    "cover": ("cover", "cover_image", "user_cover", "background", "bg_image", "user_bg"),
    # 签名
    "signature": ("signature", "user_signature", "sign_text"),
    # 简介
    "desc": ("desc", "description", "bio", "intro", "user_desc", "user_description",
             "user_bio", "user_intro"),
    # 头衔
    "user_title": ("user_title", "title", "rank_title", "user_rank_title", "group_title"),
}


def _first_str(merged: dict, candidates: tuple) -> str:
    """从 merged 中按候选键顺序取第一个非空字符串值。"""
    for key in candidates:
        val = merged.get(key)
        if val is not None:
            s = str(val).strip()
            if s:
                return s
    return ""


def _pick_profile_fields(info: object) -> dict:
    """从 getUserInfo 响应中提取登录展示用资料字段。

    提取 cover（背景图）、desc（简介/签名）、user_title（头衔）、verify（认证状态）、
    b2zy_badges（认证徽章数组）、lv（等级）。字段可能缺失或为 null/空数组，
    做空值兼容：字符串给空串，徽章给空数组，verify/lv 原样透传（缺失为 None）。

    结构按 data.user_data 优先、data 层回退的合并方式探测，保证不同 B2 版本的
    字段位置差异下都能取到值。每个字段支持多组候选键名（见 _PROFILE_FIELD_CANDIDATES），
    覆盖 B2 主题常见的字段命名变体（signature/description/cover_image 等）。
    """
    if not isinstance(info, dict):
        return {"cover": "", "signature": "", "desc": "", "user_title": "", "verify": None, "b2zy_badges": [], "lv": None}
    data = info.get("data")
    merged: dict = {}
    if isinstance(data, dict):
        merged.update(data)
    user_data = merged.get("user_data")
    if isinstance(user_data, dict):
        merged.update(user_data)
    fields: dict = {"cover": "", "signature": "", "desc": "", "user_title": "", "verify": None, "b2zy_badges": [], "lv": None}
    # 字符串类字段：多候选键
    for target, candidates in _PROFILE_FIELD_CANDIDATES.items():
        fields[target] = _first_str(merged, candidates)
    # 认证状态：多候选键，取第一个非 None
    for key in ("verify", "verified", "is_verify", "is_verified", "auth_status"):
        if merged.get(key) is not None:
            fields["verify"] = merged.get(key)
            break
    # 徽章：多候选键
    for key in ("b2zy_badges", "badges", "user_badges", "user_b2zy_badges"):
        badges = merged.get(key)
        if isinstance(badges, list) and badges:
            fields["b2zy_badges"] = list(badges)
            break
    # 等级：多候选键
    for key in ("lv", "level", "user_level", "user_lv"):
        if merged.get(key) is not None:
            fields["lv"] = merged.get(key)
            break
    return fields


def request_remote(
    path: str,
    data: dict | None = None,
    token: str | None = None,
    method: str | None = None,
    cookie: str | None = None,
    timeout: float = 25,
):
    """转发到站点 REST API，返回 (status, parsed_body)。无请求体时用 GET，否则 POST。

    cookie 仅给日历签到链路用（站点 SSR 认 WordPress cookie，不认 Bearer）。
    timeout 只给 /api/myip 缩短（4s），既有调用用默认值 25s、零改动。
    """
    url = path if path.startswith("http") else REST + path.lstrip("/")
    body = None
    headers = {"User-Agent": UA, "Accept": "application/json"}
    if data is not None:
        body = urllib.parse.urlencode(data, doseq=True).encode("utf-8")
        headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8"
        method = method or "POST"
    if token:
        headers["Authorization"] = "Bearer " + token
    if cookie:
        headers["Cookie"] = cookie
    req = urllib.request.Request(url, data=body, headers=headers, method=method or "GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, parse_json(raw)
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        return e.code, parse_json(raw)
    except Exception as e:  # noqa: BLE001
        return 502, {"code": "local_proxy_error", "message": str(e)}


def parse_json(raw: str):
    try:
        return json.loads(raw)
    except Exception:  # noqa: BLE001
        return {"raw": raw[:200000]}


def my_ip_payload() -> dict:
    """GET /api/myip：诊断主动上报时抓一次公网 IP；失败降级 {ok:false}，不抛异常。

    镜像 Kotlin Router.handleMyIp()：同一回显服务、同一 4s 超时、同一 IP 白名单。
    """
    status, parsed = request_remote(MY_IP_URL, timeout=MY_IP_TIMEOUT)
    ip = ""
    if 200 <= status < 300 and isinstance(parsed, dict):
        candidate = str(parsed.get("ip") or "").strip()
        if re.fullmatch(r"[0-9A-Fa-f:.]{1,45}", candidate):
            ip = candidate
    if ip:
        return {"ok": True, "data": {"ip": ip}}
    return {"ok": False, "data": {"ip": ""}, "message": "unavailable"}


def classify_site_error(status: int, payload: object, has_token: bool = True) -> str:
    """把站点错误归一成 auth / moderated / param / forbidden / ''（唯一判定点）。

    与 `Router.classifySiteError`（Android 本地代理）保持同一套判定，否则桌面/PWA
    调试通道与 App 的登录语义会不一致。

    auth（会话过期）判定被**刻意收窄**（真机反馈「点个赞就被踢下线」）：
      - HTTP 401 → 一定是会话失效，判 auth；
      - 站点 403 / 文案含「请先登录 / 登录已过期 / 请重新登录」→ **只有本次带了 token**
        才判 auth；匿名请求被要求登录属于正常业务失败，判 forbidden，绝不触发登出；
      - user_error / circle_error / rest_forbidden 不单独作为 auth 依据。
    """
    msg = ""
    code = ""
    if isinstance(payload, dict):
        msg = str(payload.get("message") or payload.get("error") or "")
        code = str(payload.get("code") or "")
        inner = payload.get("data")
        if isinstance(inner, dict):
            msg = msg or str(inner.get("message") or inner.get("error") or "")
    text = msg + " " + code
    # 只有登录失败状态码（401/403）或明确的失效 code 才把文案当会话过期。
    # 站点成功的圈子列表里可能带「登录后…」这类说明文字，曾导致已登录用户
    # 拉取 getAllCircleData 被误判 auth → 代理回 401 → 发帖页红框。
    authish = code in _AUTH_CODES or (
        status in (401, 403) and bool(_AUTH_PAT.search(msg) or _EXPIRED_PAT.search(msg))
    )
    if _MODERATED_PAT.search(text):
        return "moderated"
    # comment_error / invitation_error 常带 403，实际是参数/频率问题；
    # 但文案明确要求（重新）登录时仍走 auth 分支（token 过期就是这个 code）。
    if code == "comment_error" and not authish:
        return "param"
    if code == "invitation_error" and not authish:
        return "param"
    if status == 401:
        return "auth"
    if authish:
        return "auth" if has_token else "forbidden"
    if status == 403:
        return "forbidden"
    if status in (400, 422):
        return "param"
    return ""


# 站点业务体 status 字段：只有数字错误码 / 明确的错误态字符串才算失败。
# getDataByTopicId 实测返回 status:"publish"（帖子发布状态），旧逻辑把它当接口错误。
_SITE_NUMERIC_STATUS_RE = re.compile(r"[+-]?\d+(?:\.\d+)?")
_SITE_ERROR_STATUS_WORDS = frozenset({"error", "fail", "failed", "failure"})


def site_status_is_failure(value: object) -> bool:
    """站点业务体的 status 字段是否表达「接口失败」。

    与 `Router.siteStatusIsFailure` 镜像：
      1. None / 空白字符串 → 不是状态码，不判失败；
      2. 数字或纯数字字符串 → 0 / 200 成功，其余（500、"403"）失败，保留旧判定；
      3. 明确的错误态字符串（error / fail / failed / failure）→ 失败；
      4. 其它字符串（publish / draft / future / private / normal …）是业务状态字段，
         不参与成败判定；真正的失败由 HTTP 状态、errors 与 classify_site_error 负责。
    """
    if value is None or isinstance(value, bool):
        return False
    if isinstance(value, (int, float)):
        return value not in (0, 200)
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return False
        if _SITE_NUMERIC_STATUS_RE.fullmatch(text):
            number = float(text)
            return number != 0.0 and number != 200.0
        return text.lower() in _SITE_ERROR_STATUS_WORDS
    # 列表 / 字典 / 其它类型都不是状态码
    return False


def normalize_call_result(status: int, payload: object, has_token: bool = True, endpoint: str = "") -> dict:
    """`/api/call` 响应归一：站点 b2/v1 正常时直接返回业务体，错误时返回 {code,message}。

    登录类错误统一成 401 + 「请先登录」；业务体原样放进 data（前端只关心 data）。
    has_token 决定「站点要求登录」是否算会话过期（匿名请求不得触发前端登出）。
    """
    body = payload
    reason = classify_site_error(status, body, has_token)
    if reason == "auth":
        return {"ok": False, "status": 401, "message": "请先登录", "reason": "auth"}

    ok = status == 200 and reason != "moderated"
    if ok and isinstance(body, dict) and site_status_is_failure(body.get("status")):
        # 站点用数字错误码 / 明确错误字符串表达失败（HTTP 仍是 200）。
        # status:"publish" 这类业务状态串不参与判定（详情接口实测场景）。
        ok = False
    if ok and isinstance(body, dict) and body.get("errors"):
        ok = False

    if isinstance(body, dict) and "data" in body:
        data = body.get("data")
    else:
        data = body

    out = {
        "ok": bool(ok),
        "status": int(status),
        "data": data,
    }
    # 站点 getTopicList(实测 curl) 返回 {"pages":50, "data":[11条]}。
    # 统一解包 data 后 pages 丢失 → 前端 feed.pages 恒为 1 →「加载更多」消失，
    # 真机体感就是帖子数量没抓全（只能看到第一页）。只对该接口把 pages 包回 data，
    # circle.js 同时兼容数组与 {pages,data} 两种形状，不影响其他透传接口。
    if ok and endpoint == "getTopicList" and isinstance(body, dict) and isinstance(data, list):
        out["data"] = {"pages": body.get("pages", 1), "data": data}
    # 2026-12-15：getDataByTopicId 的站点体就是完整话题对象（topic_id/title/content），
    # 其内部 data 只是业务字段 {type:'say',data:[]}。通用解包只剩空壳，前端 api.js
    # 再解一层 body.data 后 pickDetail 拿到 [] → 详情仍加载不出来。与 Router.kt 同款特判：
    # 完整话题包一层 data，前端两次解包后正好拿到话题对象；裸 []（id 不存在）不进此分支。
    if ok and endpoint == "getDataByTopicId" and isinstance(body, dict) and "topic_id" in body:
        out["data"] = {"data": body}
    if not ok:
        msg = ""
        if isinstance(body, dict):
            msg = str(body.get("message") or body.get("error") or "")
            inner = body.get("data")
            if not msg and isinstance(inner, dict):
                msg = str(inner.get("message") or inner.get("error") or "")
        # 匿名请求被站点要求登录（reason=forbidden）时，原文「请先登录 / 登录已过期」
        # 会让已登录用户以为账号掉了；换成中性文案（status / reason 语义不变）。
        if reason == "forbidden" and msg and (_AUTH_PAT.search(msg) or _EXPIRED_PAT.search(msg)):
            msg = "操作没有成功，请稍后重试"
        out["message"] = msg or "请求失败"
        if reason:
            out["reason"] = reason
    return out


def load_update_meta() -> dict:
    """读更新元数据：TG_UPDATE_URL 远端优先，失败回落工程内 update/version.json。"""
    remote = os.environ.get("TG_UPDATE_URL", "").strip()
    if remote:
        try:
            req = urllib.request.Request(remote, headers={"User-Agent": UA, "Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=6) as resp:
                data = json.loads(resp.read().decode("utf-8", errors="replace"))
            if isinstance(data, dict):
                return data
        except Exception as exc:  # noqa: BLE001
            sys.stderr.write(f"[update] 远端读取失败，回落本地：{exc}\n")
    try:
        with open(UPDATE_LOCAL_JSON, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict):
            return data
    except Exception:  # noqa: BLE001
        pass
    return {}


def app_version_payload() -> dict:
    meta = load_update_meta()
    apk = UPDATE_DIR / "app.apk"
    has_apk = apk.is_file()
    size = int(meta.get("size") or 0)
    if not size and has_apk:
        try:
            size = apk.stat().st_size
        except OSError:
            size = 0
    apk_url = str(meta.get("apkUrl") or "")
    if not apk_url and has_apk:
        apk_url = "/update/app.apk"
    if meta.get("apkUrl") and not has_apk and str(meta.get("apkUrl")).startswith("/"):
        # 声明的本地相对路径但文件不存在 → 不给 404 链接
        apk_url = ""
    changelog = meta.get("changelog")
    return {
        "ok": True,
        "version": str(meta.get("version") or ""),
        "versionCode": int(meta.get("versionCode") or 0),
        "releasedAt": str(meta.get("releasedAt") or ""),
        "size": size,
        "changelog": changelog if isinstance(changelog, list) else [],
        "apkUrl": apk_url,
        # GitHub 主源失败时的一次性 COS 兜底源（缺省为空则不兜底）。
        "fallbackApkUrl": str(meta.get("fallbackApkUrl") or ""),
        "force": bool(meta.get("force")),
        "minVersion": str(meta.get("minVersion") or ""),
        # 云端应急开关：只有显式 false 才让前端回退旧 save-apk 流式；
        # 缺省 / true / 非布尔值一律保持原后台下载行为。
        "bgDownloadEnabled": meta.get("bgDownloadEnabled", True) is not False,
    }


def features_url_from_remote(meta: dict) -> str:
    """由 version.json 的 remoteUrl 派生 features.json（同桶同目录，仅末尾文件名不同）。"""
    url = str((meta or {}).get("remoteUrl") or "").strip()
    if not re.search(r"version\.json\s*$", url):
        return ""
    return re.sub(r"version\.json\s*$", "features.json", url)


def load_features_meta(meta: dict | None = None) -> tuple[dict | None, str]:
    """读灰度配置：远端 features.json（公开读）优先 → 内置 update/features.json → None。

    与 Router.kt 的 resolveFeatures() 逐字镜像：优先级、schema 校验、source 取值一致。
    @returns {(data, source)} source ∈ {'remote','local','none'}
    """
    remote = features_url_from_remote(meta if meta is not None else load_update_meta())
    if remote.startswith("http"):
        try:
            req = urllib.request.Request(remote, headers={"User-Agent": UA, "Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=6) as resp:
                data = json.loads(resp.read().decode("utf-8", errors="replace"))
            if (isinstance(data, dict) and not isinstance(data.get("schema"), bool)
                    and data.get("schema") == 1):
                return data, "remote"
        except Exception as exc:  # noqa: BLE001
            sys.stderr.write(f"[features] 远端读取失败，回落内置：{exc}\n")
    try:
        local = UPDATE_DIR / "features.json"
        if local.is_file():
            with open(local, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            if (isinstance(data, dict) and not isinstance(data.get("schema"), bool)
                    and data.get("schema") == 1):
                return data, "local"
    except Exception:  # noqa: BLE001
        pass
    return None, "none"


def app_features_payload() -> dict:
    """GET /api/app/features：软失败信封，永远 HTTP 200 + data:null，前端静默默认关。"""
    global _features_cache, _features_cache_at
    now_ms = int(time.time() * 1000)
    if _features_cache is not None and now_ms - _features_cache_at < FEATURE_TTL_MS:
        return _features_cache
    data, source = load_features_meta()
    out = {
        "ok": True,
        "data": data,
        "source": source,
        "fetchedAt": now_ms if data is not None else 0,
    }
    _features_cache = out
    _features_cache_at = now_ms
    return out


# ============ 在线增量同步（公开接口，无需登录） ============

_TAG_RE = re.compile(r"<[^>]+>")


def strip_tags(s: object) -> str:
    return re.sub(r"\s+", " ", _TAG_RE.sub(" ", str(s or ""))).strip()


def http_get(url: str, timeout: int = 25) -> tuple[int, str]:
    """GET 一个页面，返回 (status, text)。"""
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": UA,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "zh-CN,zh;q=0.9",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", errors="replace")
    except Exception as e:  # noqa: BLE001
        return 502, str(e)


# ============ 日历签到（镜像 Kotlin：SiteAuth / CalendarParser / Router） ============
# Python server.py 仅开发镜像，真机跑 Kotlin Router.kt；两侧行为必须一致。
# 站点 SSR 只认 WordPress cookie（b2_token 实测 0 格子），故登录时铸造 WP cookie。

CAL_DEFAULT_AJAX = SITE + "/wp-admin/admin-ajax.php"
CAL_SM_RE = re.compile(r"^\d{4}-\d{2}$")
CAL_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
CAL_CARD_OPEN_RE = re.compile(r"""<div\b[^>]*\bid\s*=\s*["']b2-mysign-card["'][^>]*>""", re.I)
CAL_DIV_OPEN_RE = re.compile(r"<div\b[^>]*>", re.I)
CAL_DIV_CLOSE_RE = re.compile(r"</div\s*>", re.I)
CAL_CLASS_RE = re.compile(r"""(?:^|\s)class\s*=\s*(["'])(.*?)\1""", re.I | re.S)
CAL_D_RE = re.compile(r"""\bdata-d\s*=\s*["']([^"']*)["']""", re.I)
CAL_NONCE_RE = re.compile(r"""\bdata-nonce\s*=\s*["']([^"']*)["']""", re.I)
CAL_AJAX_RE = re.compile(r"""\bdata-ajax\s*=\s*["']([^"']*)["']""", re.I)
CAL_DATA_SM_RE = re.compile(r"""\bdata-sm\s*=\s*["']([^"']*)["']""", re.I)
CAL_CARDS_RE = re.compile(r"补签卡\s*(?:<[^>]+>\s*)*(\d+)")
CAL_STREAK_RE = re.compile(r"(?:已)?连续签到\s*(?:<[^>]+>\s*)*(\d+)")
CAL_NO_CARD_RE = re.compile(r"卡|不足|次数|没有|not\s*enough", re.I)
CAL_EXPIRED_RE = re.compile(r"过期|有效期|90\s*天|超过|expired", re.I)


def _unescape_attr(raw: str) -> str:
    return (raw.replace("&amp;", "&").replace("&quot;", '"')
               .replace("&#39;", "'").replace("&lt;", "<").replace("&gt;", ">"))


def _attr(tag: str, name: str) -> str:
    m = re.search(r"\b" + re.escape(name) + r"""\s*=\s*["']([^"']*)["']""", tag, re.I)
    return _unescape_attr(m.group(1)) if m else ""


def _card_fragment(html: str) -> str:
    """截取 #b2-mysign-card 开标签 + 内部（按 div 深度配对，避免截到别的区块）。"""
    m = CAL_CARD_OPEN_RE.search(html or "")
    if not m:
        return ""
    start, pos, depth = m.start(), m.end(), 0
    limit = min(len(html), start + 500000)
    while pos < limit:
        nxt_open = CAL_DIV_OPEN_RE.search(html, pos)
        nxt_close = CAL_DIV_CLOSE_RE.search(html, pos)
        if not nxt_open or not nxt_close:
            break
        if nxt_open.start() < nxt_close.start():
            depth += 1
            pos = nxt_open.end()
        else:
            if depth == 0:
                return html[start:nxt_close.end()]
            depth -= 1
            pos = nxt_close.end()
    return html[start:limit]


def _cell_status(class_attr: str) -> str:
    c = " " + (class_attr or "").lower() + " "
    if " is-sign " in c:
        return "sign"
    if " is-miss " in c:
        return "miss"
    if " is-future " in c:
        return "future"
    return "empty"


def _has_class(class_attr: str, name: str) -> bool:
    return (" " + name + " ") in (" " + (class_attr or "").lower() + " ")


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """禁止 urllib 自动跟随 3xx：wp-login.php 成功是 302 + Set-Cookie。

    HTTPErrorProcessor 会把未处理的 3xx 抛成 HTTPError，调用方从 e.headers 取 Set-Cookie
    （与 Kotlin postFormPage 关闭 instanceFollowRedirects 行为一致，QA BUG-3）。
    """

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: N802
        return None


_NO_REDIRECT_OPENER = urllib.request.build_opener(_NoRedirectHandler)


def _http_with_cookie(
    url: str,
    cookie: str | None,
    fields: dict | None = None,
    follow_redirects: bool = True,
) -> tuple[int, str, list[str]]:
    """GET/POST 页面，返回 (status, text, set_cookie_headers)。凭证只走 Cookie 头。"""
    body = None
    headers = {
        "User-Agent": UA,
        "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9",
    }
    if cookie:
        headers["Cookie"] = cookie
    if fields is not None:
        body = urllib.parse.urlencode(fields).encode("utf-8")
        headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8"
    req = urllib.request.Request(url, data=body, headers=headers, method="POST" if fields is not None else "GET")
    opener = urllib.request.build_opener() if follow_redirects else _NO_REDIRECT_OPENER
    try:
        with opener.open(req, timeout=25) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, raw, list(resp.headers.get_all("Set-Cookie") or [])
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        return e.code, raw, list(e.headers.get_all("Set-Cookie") or [])
    except Exception as e:  # noqa: BLE001
        return 502, str(e), []


def fetch_text(url: str, cookie: str | None = None) -> tuple[int, str, list[str]]:
    return _http_with_cookie(url, cookie, None)


def post_form(url: str, fields: dict, cookie: str | None = None) -> tuple[int, str, list[str]]:
    # 关闭重定向：wp-login.php 成功的 302 + Set-Cookie 必须原样拿到（QA BUG-3）。
    return _http_with_cookie(url, cookie, fields, follow_redirects=False)


def mint_wp_cookies(username: str, password: str) -> str:
    """镜像 SiteAuth.mintWpCookies()：wp-login.php 两步铸造，失败返回空串（不影响登录）。"""
    if not username or not password:
        return ""
    try:
        login_url = SITE + "/wp-login.php"
        _, _, first_cookies = fetch_text(login_url)
        jar = []
        for header in first_cookies:
            pair = header.split(";", 1)[0].strip()
            if pair and "=" in pair:
                jar.append(pair)
        jar_header = "; ".join(jar) if jar else "wordpress_test_cookie=WP Cookie check"
        _, _, second_cookies = post_form(login_url, {
            "log": username,
            "pwd": password,
            "wp-submit": "Log In",
            "redirect_to": SITE + "/wp-admin/",
            "testcookie": "1",
        }, jar_header)
        result = []
        for header in second_cookies:
            pair = header.split(";", 1)[0].strip()
            name = pair.split("=", 1)[0].strip() if "=" in pair else ""
            if not name:
                continue
            if name == "wordpress_test_cookie":
                continue
            if not (name.startswith("wordpress_logged_in_") or name.startswith("wordpress_")):
                continue
            result = [x for x in result if x.split("=", 1)[0].strip() != name]
            result.append(pair)
        # 成功判据按 cookie 名（必须有 wordpress_logged_in_*），不按 HTTP 状态码（302 是成功）。
        if not any(x.split("=", 1)[0].strip().startswith("wordpress_logged_in_") for x in result):
            return ""
        return "; ".join(result)
    except Exception:  # noqa: BLE001  best-effort：任何异常都不影响登录
        return ""


def parse_mysign_card(html: str) -> dict | None:
    """镜像 CalendarParser.parseCard()：解析 #b2-mysign-card；无真实格子返回 None。"""
    frag = _card_fragment(html or "")
    if not frag:
        return None
    cells = []
    for tag in CAL_DIV_OPEN_RE.findall(frag):
        cm = CAL_CLASS_RE.search(tag)
        if not cm or not _has_class(cm.group(2), "b2mys-cell"):
            continue
        class_attr = cm.group(2)
        d = _attr(tag, "data-d")
        status = _cell_status(class_attr)
        if not d:
            cells.append({"date": "", "status": "empty", "cardable": False, "today": False})
        else:
            cells.append({
                "date": d,
                "status": status,
                "cardable": _has_class(class_attr, "is-cardable"),
                "today": _has_class(class_attr, "is-today"),
            })
    real = [c for c in cells if c["date"] and c["status"] in ("sign", "miss")]
    if not real:
        return None

    sm_m = CAL_DATA_SM_RE.search(frag)
    sm_raw = _unescape_attr(sm_m.group(1)) if sm_m else ""
    if not CAL_SM_RE.match(sm_raw):
        first_m = CAL_DATE_RE.match(real[0]["date"])
        sm = first_m.group(1) + "-" + first_m.group(2) if first_m else ""
    else:
        sm = sm_raw
    if not sm:
        return None

    year, month = int(sm[:4]), int(sm[5:7])
    lead = (datetime(year, month, 1).weekday() + 1) % 7  # 周日=0
    # 站点本身已渲染月初 is-empty 占位（fixture 已验证），只补差额，避免重复占位。
    existing_lead = 0
    for c in cells:
        if c["status"] == "empty" and not c["date"]:
            existing_lead += 1
        else:
            break
    days = [{"date": "", "status": "empty", "cardable": False, "today": False}
            for _ in range(max(0, lead - existing_lead))]
    days.extend(sorted(cells, key=lambda c: c["date"]))

    cards_m = CAL_CARDS_RE.search(frag)
    streak_m = CAL_STREAK_RE.search(frag)
    nonce_m = CAL_NONCE_RE.search(frag)
    ajax_m = CAL_AJAX_RE.search(frag)
    return {
        "sm": sm,
        "days": days,
        "cards": int(cards_m.group(1)) if cards_m else 0,
        "streak": int(streak_m.group(1)) if streak_m else 0,
        "nonce": _unescape_attr(nonce_m.group(1)) if nonce_m else "",
        "ajax": _unescape_attr(ajax_m.group(1)) if ajax_m else CAL_DEFAULT_AJAX,
    }


def calendar_vm(entry: dict, sm: str) -> dict:
    """镜像 Router.calendarWithCookies()：L2 WP cookie → L1 兜底 → L3 诚实降级。"""
    blank = {
        "sm": sm, "available": False, "reason": "no_site_cookie", "days": [],
        "cards": 0, "streak": 0, "nonce": "", "ajax": "",
        "fetchedAt": "", "stale": False, "expired": False,
    }
    candidates = []
    wp = str(entry.get("wpCookies") or "")
    token = str(entry.get("token") or "")
    if wp:
        candidates.append(wp)
    if token:
        candidates.append("b2_token=" + token)  # L1 已实测 0 格子，仅作防御兜底
    page_url = SITE + "/mission/today?sm=" + urllib.parse.quote(sm, safe="")
    for cookie in candidates:
        status, html, _ = fetch_text(page_url, cookie)
        if not (200 <= status < 300) or not html:
            continue
        data = parse_mysign_card(html)
        if not data:
            continue
        return {
            "sm": sm,
            "available": True,
            "reason": "",
            "days": data["days"],
            "cards": data["cards"],
            "streak": data["streak"],
            "nonce": data["nonce"],
            "ajax": data["ajax"],
            "fetchedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "stale": False,
            "expired": False,
        }
    return blank


def _classes(attrs) -> set:
    return set(dict(attrs).get("class", "").split())


class _ListPageParser(HTMLParser):
    """解析 B2 主题列表页（li.post-list-item），HTML 回退路径使用（stdlib 无 bs4）。"""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.items: list[dict] = []
        self._cur: dict | None = None
        self._li_depth = 0
        self._target: str | None = None
        self._region_depth = 0
        self._buf: list[str] = []
        self._skip = 0
        self._in_h2 = False

    def _flush(self, field: str) -> None:
        text = re.sub(r"\s+", " ", "".join(self._buf)).strip()
        cur = self._cur
        if cur is None:
            self._target = None
            self._buf = []
            return
        if field == "title":
            cur["title"] = text
        elif field == "excerpt":
            cur["excerpt"] = text
        elif field == "comments":
            cur["comments"] = text
        elif field == "cat":
            if text and text not in cur["cats"]:
                cur["cats"].append(text)
        self._target = None
        self._buf = []

    def handle_starttag(self, tag, attrs):
        if self._skip:
            if tag in ("script", "style"):
                self._skip += 1
            return
        if self._target and tag not in ("img", "br", "input", "meta", "hr", "source", "link", "wbr"):
            self._region_depth += 1
        if tag == "li" and "post-list-item" in _classes(attrs):
            self._cur = {"id": "", "title": "", "url": "", "date": "", "image": "", "comments": "", "excerpt": "", "cats": []}
            self._li_depth = 1
            return
        if self._cur is None:
            return
        if tag == "li":
            self._li_depth += 1
            return
        if tag in ("script", "style"):
            self._skip = 1
            return
        d = dict(attrs)
        if tag == "img":
            src = d.get("data-srcset") or d.get("data-src") or ""
            if src and not self._cur["image"]:
                src = src.split(" ")[0]
                if "default-img" not in src:
                    self._cur["image"] = src
            return
        if tag == "time" and d.get("datetime"):
            if not self._cur["date"]:
                self._cur["date"] = d["datetime"]
            return
        if tag == "h2":
            self._in_h2 = True
            return
        if tag == "a":
            href = d.get("href", "")
            if self._in_h2 and href and re.search(r"/\d+\.html$", href):
                self._cur["url"] = href
                m = re.search(r"/(\d+)\.html", href)
                if m:
                    self._cur["id"] = m.group(1)
                self._target = "title"
                self._region_depth = 1
                self._buf = []
                return
            if "post-list-cat-item" in _classes(attrs):
                self._target = "cat"
                self._region_depth = 1
                self._buf = []
            return
        if "post-excerpt" in _classes(attrs):
            self._target = "excerpt"
            self._region_depth = 1
            self._buf = []
            return
        if "post-list-meta-comment" in _classes(attrs):
            self._target = "comments"
            self._region_depth = 1
            self._buf = []
            return

    def handle_endtag(self, tag):
        if self._skip:
            if tag in ("script", "style"):
                self._skip -= 1
            return
        if self._target:
            if tag not in ("img", "br", "input", "meta", "hr", "source", "link", "wbr"):
                self._region_depth -= 1
            if self._region_depth <= 0:
                self._flush(self._target)
        if tag == "li" and self._cur is not None:
            self._li_depth -= 1
            if self._li_depth <= 0:
                self._cur["categories"] = self._cur.pop("cats", [])
                if self._cur["id"]:
                    self.items.append(self._cur)
                self._cur = None
        if tag == "h2":
            self._in_h2 = False

    def handle_data(self, data):
        if self._skip:
            return
        if self._target:
            self._buf.append(data)


class _ArticleParser(HTMLParser):
    """解析详情页：h1 标题 / time 日期 / .entry-content 正文配图 / B2 作者区域。"""

    SKIP_TAGS = {"script", "style", "audio", "video", "iframe", "noscript"}

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.title = ""
        self.date = ""
        self.paragraphs: list[str] = []
        self.images: list[str] = []
        self.author = {"author": "", "author_id": "", "author_avatar": "", "author_url": "", "author_bio": ""}
        self._target: str | None = None
        self._buf: list[str] = []
        self._skip = 0
        self._in_entry = False
        self._entry_depth = 0
        self._in_author = False
        self._author_depth = 0

    def _collect(self) -> str:
        return re.sub(r"\s+", " ", "".join(self._buf)).strip()

    def handle_starttag(self, tag, attrs):
        d = dict(attrs)
        cls = _classes(attrs)
        if self._skip:
            if tag in self.SKIP_TAGS:
                self._skip += 1
            return
        if tag in self.SKIP_TAGS:
            self._skip = 1
            return
        # 作者区域（B2 Pro 主题：.post-user-info / .post-meta-left；
        # 旧主题：.post-author / .b2-author-box / .author-box）
        if tag == "div" and (cls & {"post-user-info", "post-meta-left", "post-author", "b2-author-box", "author-box"}):
            self._in_author = True
            self._author_depth = 1
            return
        if self._in_author:
            if tag == "div":
                self._author_depth += 1
                return
            if tag == "img":
                src = d.get("data-src") or d.get("src") or ""
                if src and not self.author["author_avatar"]:
                    if src.startswith("//"):
                        src = "https:" + src
                    if "default-avatar" not in src:
                        self.author["author_avatar"] = src
                return
            if tag == "a":
                href = d.get("href", "")
                if href:
                    self.author["author_url"] = href
                    m = re.search(r"/(?:users|author)/([^/?#]+)", href)
                    if m:
                        self.author["author_id"] = m.group(1)
                if not self.author["author"]:
                    self._target = "author_name"
                    self._buf = []
                return
            if tag == "b" and not self.author["author"]:
                # B2 Pro：作者名在 .post-user-name 内的 <b>
                self._target = "author_name"
                self._buf = []
                return
            if tag == "div" and (cls & {"b2-author-desc", "author-bio", "author-desc"}):
                self._target = "author_bio"
                self._buf = []
                return
        # 标题 / 日期
        if tag == "h1" and not self._in_entry:
            self._target = "title"
            self._buf = []
            return
        if tag == "time" and d.get("datetime") and not self.date:
            self.date = d["datetime"]
            return
        # 正文区域
        if tag == "div" and "entry-content" in cls:
            self._in_entry = True
            self._entry_depth = 1
            return
        if self._in_entry:
            if tag == "div":
                self._entry_depth += 1
                return
            if tag == "img":
                src = d.get("data-src") or d.get("src") or ""
                if src and "default-img" not in src and src.startswith("http"):
                    if src not in self.images:
                        self.images.append(src)
                return
            if tag in ("p", "h2", "h3", "li", "blockquote"):
                self._target = tag
                self._buf = []
                return

    def handle_endtag(self, tag):
        if self._skip:
            if tag in self.SKIP_TAGS:
                self._skip -= 1
            return
        if self._target:
            if self._target == "author_name":
                text = self._collect()
                if text and not self.author["author"]:
                    self.author["author"] = text
            elif self._target == "author_bio":
                text = self._collect()
                if text:
                    self.author["author_bio"] = text
            elif self._target == "title":
                text = self._collect()
                if text:
                    self.title = text
            else:
                text = self._collect()
                if text:
                    self.paragraphs.append(text)
            self._target = None
            self._buf = []
        if tag == "div" and self._in_entry:
            self._entry_depth -= 1
            if self._entry_depth <= 0:
                self._in_entry = False
        if tag == "div" and self._in_author:
            self._author_depth -= 1
            if self._author_depth <= 0:
                self._in_author = False

    def handle_data(self, data):
        if self._skip:
            return
        if self._target:
            self._buf.append(data)


def fetch_wp_users() -> dict[str, dict]:
    """WP REST 拉取用户表。

    索引键同时包含数字 id 与 B2 用户页 /users/<key>（或 /author/<key>）的后缀，
    便于同步时用任意一种标识查作者资料。分页拉取，最多 300 人。
    """
    out: dict[str, dict] = {}
    for page in (1, 2, 3):
        status, data = request_remote(f"wp/v2/users?per_page=100&page={page}")
        if status != 200 or not isinstance(data, list) or not data:
            break
        for u in data:
            if not isinstance(u, dict) or not u.get("id"):
                continue
            avatar = ""
            for arr in (u.get("avatar_urls") or {}).values():
                if isinstance(arr, str) and arr and "default-avatar" not in arr:
                    avatar = arr
                    break
            info = {
                "name": u.get("name") or u.get("slug") or "",
                "avatar": avatar,
                "bio": u.get("description") or "",
                "author_url": u.get("link") or "",
                "wp_id": str(u.get("id")),
            }
            out[str(u.get("id"))] = info
            m = re.search(r"/(?:users|author)/([^/?#]+)$", info["author_url"])
            if m:
                out[m.group(1)] = info
    return out


def fetch_author_rest(key: str) -> dict | None:
    """按 key（WP 数字 id 或 B2 用户页后缀）查作者资料。"""
    users = fetch_wp_users()
    info = users.get(key)
    if not info:
        return None
    return {
        "author": info["name"],
        "author_id": info["wp_id"] if key.isdigit() else key,
        "author_avatar": info["avatar"],
        "author_url": info["author_url"],
        "author_bio": info["bio"],
        "wp_id": info["wp_id"],
    }


def fetch_wp_categories() -> dict[str, str]:
    status, data = request_remote("wp/v2/categories?per_page=100")
    out: dict[str, str] = {}
    if status == 200 and isinstance(data, list):
        for c in data:
            if isinstance(c, dict) and c.get("id"):
                out[str(c.get("id"))] = c.get("name") or ""
    return out


def normalize_wp_post(raw: dict, users: dict, cats: dict) -> dict:
    author_id = str(raw.get("author", "") or "")
    u = users.get(author_id, {})
    cat_names = [cats[str(c)] for c in (raw.get("categories") or []) if str(c) in cats]
    return {
        "id": str(raw.get("id", "")),
        "title": strip_tags((raw.get("title") or {}).get("rendered", "")),
        "url": raw.get("link", "") or "",
        "date": raw.get("date", "") or "",
        "excerpt": strip_tags((raw.get("excerpt") or {}).get("rendered", "")),
        "categories": cat_names,
        "comments": "",
        "image": "",
        "author": u.get("name", ""),
        "author_id": author_id,
        "author_avatar": u.get("avatar", ""),
        "author_url": u.get("author_url", ""),
        "author_bio": u.get("bio", ""),
        "paragraphs": [],
        "images": [],
    }


def do_sync(after: str, limit: int) -> tuple[str, list[dict]]:
    """增量拉取文章列表（时间倒序）。优先 WP REST，失败回退 HTML 列表页解析。"""
    mode = "rest"
    posts: list[dict] = []
    params = {"per_page": str(limit), "orderby": "date", "order": "desc"}
    if after:
        # WP REST 的 after 接受 ISO8601；本地格式为 "YYYY-MM-DD HH:MM:SS"
        params["after"] = after.replace(" ", "T")
    status, data = request_remote("wp/v2/posts?" + urllib.parse.urlencode(params))
    if status == 200 and isinstance(data, list):
        users = {}
        cats = {}
        try:
            users = fetch_wp_users()
        except Exception:  # noqa: BLE001
            pass
        try:
            cats = fetch_wp_categories()
        except Exception:  # noqa: BLE001
            pass
        for raw in data:
            if isinstance(raw, dict) and raw.get("id"):
                posts.append(normalize_wp_post(raw, users, cats))
    else:
        mode = "html"
        for slug in SYNC_CATEGORIES:
            status, html = http_get(SITE + "/" + slug)
            if status != 200 or not html:
                continue
            parser = _ListPageParser()
            parser.feed(html)
            for item in parser.items:
                # 与 WP REST 路径保持字段契约一致（作者字段留空，App 显示占位）
                item.update({"author": "", "author_id": "", "author_avatar": "", "author_url": "", "author_bio": "", "paragraphs": [], "images": []})
                posts.append(item)
            if len(posts) >= limit * 4:
                break
        if after:
            posts = [p for p in posts if p["date"] and p["date"] >= after]
        posts.sort(key=lambda p: p["date"], reverse=True)
    seen: set[str] = set()
    out: list[dict] = []
    for p in posts:
        if not p["id"] or p["id"] in seen:
            continue
        seen.add(p["id"])
        out.append(p)
        if len(out) >= limit:
            break
    return mode, out


def fetch_author_rest(key: str) -> dict | None:
    """WP REST 拉取作者资料；key 可为数字 id 或昵称/slug。"""
    if key.isdigit():
        status, data = request_remote("wp/v2/users/" + key)
        if status != 200 or not isinstance(data, dict):
            return None
    else:
        status, data = request_remote("wp/v2/users?search=" + urllib.parse.quote(key) + "&per_page=5")
        if status != 200 or not isinstance(data, list) or not data:
            return None
        data = data[0]
    avatar = ""
    for arr in (data.get("avatar_urls") or {}).values():
        if isinstance(arr, str) and arr:
            avatar = arr
            break
    nice = data.get("nicename") or data.get("slug") or key
    return {
        "author": data.get("name") or nice,
        "author_id": str(data.get("id", "")),
        "author_avatar": avatar,
        "author_url": SITE + "/author/" + str(nice),
        "author_bio": data.get("description") or "",
        # BUGFIX 2026-12-14：本函数是模块内生效的 fetch_author_rest（后定义覆盖前者），
        # /api/author/<key> 路由用 author.get("wp_id") 拉 wp/v2/posts?author=<wp_id>。
        # 缺失 wp_id 会让"我的发布"文章源恒定为空（即使站点有文章）。
        # WP REST 的 data.id 即数字作者 id，与 author 查询参数同构，数字/搜索两分支均可用。
        "wp_id": str(data.get("id", "")),
    }


# ---------------------------------------------------------------------------
# 作者页身份资料（昵称 / 个人认证 / 称号 tag / 等级）
#
# 实测（2026-12-11，匿名 curl）站点：
#   POST /wp-json/b2/v1/getUserPublicData  user_id=<WP 数字 id>
#   → {"name":"小九术士","user_title":"小九术士","verify":1,
#      "lv":{"lv":{"name":"通灵大师","lv":"lv3",...}}}
# 本地 articles.js 只有 author（昵称）与 author_id（B2 slug），拿不到数字 id；
# 作者主页 HTML 的 `cfg.authorId` 是真实数字 id，同时带 authorBadges / authorTags，
# 因此从同一份 HTML 解析 id + 徽章/标签，再走公开 REST 拿权威字段。
# 全部字段缺失时 identity 仍返回空结构，前端按「没有数据」处理，绝不造假。
# ---------------------------------------------------------------------------

_AUTHOR_ID_RE = re.compile(r'"authorId"\s*:\s*"(\d+)"')
_AUTHOR_DISPLAY_RE = re.compile(r'id="userDisplayName"[^>]*>([^<]+)</span>')
_AUTHOR_LV_RE = re.compile(r'class="lv-icon user-lv b2-lv(\d+)"')
_AUTHOR_LV_NAME_RE = re.compile(r'class="tg-lv-title-chip"[^>]*>([^<]+)</span>')


def _json_after(text: str, marker: str):
    """从 HTML 内联脚本中取出 marker 后的 JSON 值；失败返回 None。"""
    idx = text.find(marker)
    if idx < 0:
        return None
    colon = text.find(':', idx + len(marker))
    if colon < 0:
        return None
    start = colon + 1
    while start < len(text) and text[start].isspace():
        start += 1
    try:
        return json.JSONDecoder().raw_decode(text, start)[0]
    except Exception:  # noqa: BLE001
        return None


def _primary_badge_name(raw: object) -> str:
    """作者页只显示一个认证：企业 > 职业（兴趣）> 个人，与站点脚本一致。"""
    if not isinstance(raw, dict):
        return ""
    best = None
    best_rank = 99
    for slug, badge in raw.items():
        if not isinstance(badge, dict):
            continue
        kind = str(badge.get("type") or ("personal" if slug == "personal" else "interest"))
        rank = 0 if kind == "enterprise" else (2 if kind == "personal" else 1)
        if rank < best_rank:
            best_rank = rank
            best = badge
    if not isinstance(best, dict):
        return ""
    return str(best.get("name") or best.get("display") or best.get("title") or "")


def _author_tags(raw: object) -> list:
    """authorTags → [{name,color,desc}]，只保留真实存在的 name。"""
    out: list = []
    if not isinstance(raw, list):
        return out
    for item in raw:
        if isinstance(item, dict):
            name = str(item.get("name") or "")
            if name:
                out.append({"name": name, "color": str(item.get("color") or ""), "desc": str(item.get("desc") or "")})
        elif isinstance(item, str) and item:
            out.append({"name": item, "color": "", "desc": ""})
    return out


def _author_identity(wp_id: str, html: str = "") -> dict:
    """组装作者身份资料；REST 权威字段优先，HTML 只做补充与降级。"""
    identity = {
        "name": "", "user_title": "", "verify": None, "lv": None,
        "badgeName": "", "tags": [], "desc": "",
    }
    if wp_id:
        status, data = request_remote("b2/v1/getUserPublicData", {"user_id": str(wp_id)})
        if status == 200 and isinstance(data, dict):
            identity["name"] = str(data.get("name") or "")
            title = data.get("user_title")
            identity["user_title"] = str(title) if isinstance(title, str) else ""
            identity["verify"] = data.get("verify")
            identity["lv"] = data.get("lv")
            identity["desc"] = str(data.get("desc") or "")
    if not html:
        return identity
    identity["badgeName"] = _primary_badge_name(_json_after(html, '"authorBadges"'))
    identity["tags"] = _author_tags(_json_after(html, '"authorTags"'))
    if not identity["name"]:
        m = _AUTHOR_DISPLAY_RE.search(html)
        if m:
            identity["name"] = m.group(1).strip()
    if not identity["lv"]:
        m = _AUTHOR_LV_RE.search(html)
        if m:
            nm = _AUTHOR_LV_NAME_RE.search(html)
            identity["lv"] = {"lv": {"lv": "lv" + m.group(1), "name": nm.group(1).strip() if nm else ""}}
    return identity


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        # 不打印请求体，避免泄露密码
        sys.stderr.write("[proxy] " + (fmt % args) + "\n")

    # ---------- helpers ----------
    def send_json(self, obj, status: int = 200, extra_headers: dict | None = None) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra_headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(raw)

    def send_file(self, rel: str) -> None:
        rel = rel.lstrip("/") or "index.html"
        target = (BASE_DIR / rel).resolve()
        if not str(target).startswith(str(BASE_DIR.resolve())) or not target.is_file():
            self.send_error(404, "Not found")
            return
        ctype = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        if target.suffix.lower() == ".apk":
            # Android 直接下载安装包必须给这个 MIME，否则浏览器会当成未知文件
            ctype = APK_MIME
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
            ctype += "; charset=utf-8"
        raw = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def read_body(self) -> dict:
        length = int(self.headers.get("Content-Length", 0) or 0)
        raw = self.rfile.read(length) if length else b""
        if not raw:
            return {}
        ctype = self.headers.get("Content-Type", "")
        if "application/json" in ctype:
            try:
                return json.loads(raw.decode("utf-8"))
            except Exception:  # noqa: BLE001
                return {}
        try:
            return {k: v[0] for k, v in urllib.parse.parse_qs(raw.decode("utf-8")).items()}
        except Exception:  # noqa: BLE001
            return {}

    # ---------- TTS ----------
    def send_mp3(self, audio: bytes, key: str, cache_state: str) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "audio/mpeg")
        self.send_header("Content-Length", str(len(audio)))
        self.send_header("X-TTS-Key", key)
        self.send_header("X-TTS-Cache", cache_state)
        self.send_header("Cache-Control", "public, max-age=604800, immutable")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(audio)
        self.close_connection = True

    def send_tts_error(self, status: int, reason: str, message: str) -> None:
        self.send_json(
            {"ok": False, "status": status, "message": message, "reason": reason},
            status,
            {"Connection": "close"},
        )
        self.close_connection = True

    def handle_tts_status(self) -> None:
        if not tts_available():
            self.send_json({
                "ok": False,
                "engine": None,
                "reason": "edge_tts_missing",
                "message": "本机未安装 edge-tts，已降级为系统语音",
            })
            return
        self.send_json({
            "ok": True,
            "engine": "edge-tts",
            "version": tts_engine_version(),
            "maxChars": TTS_MAX_CHARS,
            "cached": tts_cache_count(),
            "voices": [dict(v) for v in TTS_VOICES],
        })

    def handle_tts(self, payload: dict) -> None:
        """POST/GET 共用的合成入口：校验 → 磁盘缓存 → 并发限制 → 合成 → 落盘。"""
        if not tts_available():
            self.send_tts_error(503, "edge_tts_missing", "本机未安装 edge-tts")
            return
        checked = tts_validate(payload)
        text, voice, rate = checked[0], checked[1], checked[2]
        if text is None:
            self.send_tts_error(400, str(voice), str(rate))
            return

        key = tts_cache_key(str(text), str(voice), float(rate))
        cached_path = TTS_CACHE_DIR / f"{key}.mp3"
        try:
            if cached_path.is_file() and cached_path.stat().st_size > 0:
                self.send_mp3(cached_path.read_bytes(), key, "hit")
                return
        except OSError:
            pass

        acquired = _tts_slots.acquire(timeout=TTS_SLOT_TIMEOUT)
        if not acquired:
            self.send_tts_error(503, "busy", "语音合成排队超时，请重试")
            return
        try:
            with _tts_key_lock(key):
                # 双重检查：等锁期间可能已被同键请求合成并落盘
                try:
                    if cached_path.is_file() and cached_path.stat().st_size > 0:
                        self.send_mp3(cached_path.read_bytes(), key, "hit")
                        return
                except OSError:
                    pass
                try:
                    audio = asyncio.run(
                        asyncio.wait_for(
                            _tts_synth(str(text), str(voice), tts_pct(float(rate))),
                            timeout=TTS_SYNTH_TIMEOUT,
                        )
                    )
                except asyncio.TimeoutError:
                    self.send_tts_error(504, "timeout", "语音合成超时，请重试")
                    return
                except Exception as exc:  # noqa: BLE001
                    sys.stderr.write(f"[tts] synth failed: {exc}\n")
                    self.send_tts_error(500, "engine", "语音合成失败，请重试")
                    return
                if not audio:
                    self.send_tts_error(500, "engine", "语音合成返回空音频")
                    return
                try:
                    TTS_CACHE_DIR.mkdir(parents=True, exist_ok=True)
                    cached_path.write_bytes(audio)
                except OSError:
                    pass
                self.send_mp3(audio, key, "miss")
        finally:
            _tts_slots.release()

    def session_id(self) -> str | None:
        cookie = SimpleCookie()
        try:
            cookie.load(self.headers.get("Cookie", ""))
        except Exception:  # noqa: BLE001
            return None
        morsel = cookie.get("tg_session")
        return morsel.value if morsel else None

    def token(self) -> str | None:
        cleanup_sessions()
        sid = self.session_id()
        return sessions.get(sid, {}).get("token") if sid else None

    # ---------- routes ----------
    def do_GET(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        if path == "/api/status":
            token = self.token()
            entry = sessions.get(self.session_id() or "", {}) if token else {}
            out = {"ok": bool(token), "user": entry.get("user") or None}
            if token and entry.get("ts"):
                out["expiresAt"] = _session_expires_at(float(entry["ts"]))
            self.send_json(out)
            return
        if path == "/api/myip":
            self.send_json(my_ip_payload())
            return
        if path == "/api/tts/status":
            self.handle_tts_status()
            return
        if path == "/api/tts":
            # 兼容 shim：仅用于冒烟测试，前端统一走 POST
            qs = urllib.parse.parse_qs(parsed.query)
            self.handle_tts({
                "text": (qs.get("text") or [""])[0],
                "voice": (qs.get("voice") or [""])[0],
                "rate": (qs.get("rate") or ["1"])[0],
            })
            return
        if path == "/api/app/version":
            self.send_json(app_version_payload())
            return
        if path == "/api/app/features":
            self.send_json(app_features_payload())
            return
        if path == "/api/app/download-bg":
            # Python / PWA 没有 DownloadManager：只做能力声明，前端据此回退旧流式下载。
            self.send_json({
                "ok": False,
                "unsupported": True,
                "message": "当前环境不支持后台下载",
            })
            return
        if path == "/api/app/download-status":
            self.send_json({"ok": False, "state": "missing", "unsupported": True})
            return
        if path == "/api/sync":
            qs = urllib.parse.parse_qs(parsed.query)
            after = (qs.get("after") or [""])[0].strip()
            try:
                limit = int((qs.get("limit") or ["20"])[0])
            except ValueError:
                limit = 20
            limit = max(1, min(50, limit))
            mode, posts = do_sync(after, limit)
            self.send_json({
                "ok": True,
                "mode": mode,
                "updatedAt": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                "count": len(posts),
                "posts": posts,
            })
            return
        m = re.fullmatch(r"/api/article/(\d+)", path)
        if m:
            article_id = m.group(1)
            status, html = http_get(f"{SITE}/{article_id}.html")
            if status != 200 or not html:
                self.send_json({"ok": False, "message": "文章抓取失败，请稍后重试"}, 502)
                return
            p = _ArticleParser()
            p.feed(html)
            self.send_json({"ok": True, "article": {
                "id": article_id,
                "title": p.title,
                "url": f"{SITE}/{article_id}.html",
                "date": p.date,
                "paragraphs": p.paragraphs[:400],
                "images": list(dict.fromkeys(p.images))[:12],
                **p.author,
            }})
            return
        m = re.fullmatch(r"/api/author/([\w\-]+)", path)
        if m:
            key = m.group(1)
            author = fetch_author_rest(key)
            posts: list[dict] = []
            html = ""
            if not author:
                # 回退：抓取 B2 用户页的静态部分（og:title 名称、.user-bio 简介）
                status, html = http_get(SITE + "/users/" + urllib.parse.quote(key))
                if status != 200 or not html:
                    self.send_json({"ok": False, "message": "未找到该作者"}, 404)
                    return
                name = ""
                mtitle = re.search(r'<meta property="og:title" content="([^"]+)"', html)
                if mtitle:
                    name = mtitle.group(1).replace("的基本信息", "").replace(" _ 中国灵异网", "").strip()
                bio = ""
                mbio = re.search(r'<p class="user-bio"[^>]*>([\s\S]{0,2000}?)</p>', html)
                if mbio:
                    bio = strip_tags(mbio.group(1))
                author = {
                    "author": name or key,
                    "author_id": key,
                    "author_avatar": "",
                    "author_url": SITE + "/users/" + urllib.parse.quote(key),
                    "author_bio": bio,
                    "wp_id": "",
                }
            # 单一线性流程（与 Router.kt.handleAuthor 镜像）：先确定 final_wp_id 再统一拉文章。
            # slug 用户 REST search 查不到，但用户页 cfg.authorId 是真实数字 id；
            # 旧实现只用它取 identity，没回填 author["wp_id"]，posts 分支因此恒空。
            final_wp_id = str((author.get("wp_id") or "") if author else "")
            if not final_wp_id and key.isdigit():
                final_wp_id = key
            # pageHtml 最多抓一次：仅在仍缺 wp id 时补抓（数字 id 路径行为不变）。
            if not final_wp_id and not html:
                status, html = http_get(SITE + "/users/" + urllib.parse.quote(key))
            if not final_wp_id and html:
                mid = _AUTHOR_ID_RE.search(html)
                if mid:
                    final_wp_id = mid.group(1)
            author["wp_id"] = final_wp_id
            if final_wp_id:
                status, data = request_remote(
                    "wp/v2/posts?author=" + urllib.parse.quote(final_wp_id)
                    + "&per_page=20&orderby=date&order=desc"
                )
                if status == 200 and isinstance(data, list):
                    users = fetch_wp_users()
                    cats = fetch_wp_categories()
                    for raw in data:
                        if isinstance(raw, dict) and raw.get("id"):
                            posts.append(normalize_wp_post(raw, users, cats))
                # WP REST 拿不到 B2 自定义头像：用其最新文章的详情页补真实头像
                if not author["author_avatar"] and posts:
                    status, detail_html = http_get(posts[0]["url"])
                    if status == 200 and detail_html:
                        ap = _ArticleParser()
                        ap.feed(detail_html)
                        if ap.author["author_avatar"]:
                            author["author_avatar"] = ap.author["author_avatar"]
                        if not author["author"] and ap.author["author"]:
                            author["author"] = ap.author["author"]
            # identity 复用 final_wp_id，不再二次提取 / 重复抓用户页。
            identity = _author_identity(final_wp_id, html)
            self.send_json({
                "ok": True, "author": author, "posts": posts[:50], "identity": identity,
            })
            return
        if path.startswith("/api/"):
            self.send_json({"ok": False, "message": "不支持的 GET 接口"}, 404)
            return
        self.send_file(path)

    def handle_diag(self) -> None:
        """诊断日志：本地原子落盘 → COS 私有 talkghost/diag/<traceId>.json → 回执短哈希。
        不要求登录（崩的用户往往登不进），只依赖回环同源 + 512KB 上限 + 20 次/进程。"""
        global DIAG_UPLOADS
        length = int(self.headers.get("Content-Length", 0) or 0)
        if length > 524288:
            self.send_json({"ok": False, "status": 413, "message": "日志超过 512KB"}, 413)
            return
        if DIAG_UPLOADS >= 20:
            self.send_json({"ok": False, "status": 429, "message": "本会话上报次数已达上限"}, 429)
            return
        DIAG_UPLOADS += 1
        raw = self.rfile.read(length) if length else b""
        try:
            payload = json.loads(raw.decode("utf-8"))
        except Exception:  # noqa: BLE001
            self.send_json({"ok": False, "status": 400, "message": "日志格式错误"}, 400)
            return
        if not isinstance(payload, dict) or payload.get("schema") != 1:
            self.send_json({"ok": False, "status": 400, "message": "未知日志版本"}, 400)
            return
        trace = str(payload.get("traceId") or "")
        if not re.fullmatch(r"tg31-\d{14}-\d{5}-\w{4,8}", trace):
            self.send_json({"ok": False, "status": 400, "message": "traceId 不合法"}, 400)
            return
        key = f"talkghost/diag/{trace}.json"
        receipt = hashlib.sha256(key.encode("utf-8")).hexdigest()[:10]
        diag_dir = BASE_DIR / "diag"
        diag_dir.mkdir(parents=True, exist_ok=True)
        target = diag_dir / f"{trace}.json"
        tmp = target.with_suffix(".json.tmp")
        tmp.write_bytes(raw)
        os.replace(tmp, target)

        sid = os.environ.get("COS_SID", "")
        skey = os.environ.get("COS_SKEY", "")
        if not (sid and skey):
            self.send_json({
                "ok": False, "status": 503, "message": "日志已本地保存，COS 密钥未配置",
                "localSaved": True, "traceId": trace
            }, 503)
            return
        try:
            # 文件名带连字符（cos-upload.py），不能用普通 import，按路径加载
            spec = importlib.util.spec_from_file_location("cos_upload", BASE_DIR / "scripts" / "cos-upload.py")
            if spec is None or spec.loader is None:
                raise RuntimeError("COS 签名脚本不可用")
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            info = mod.sign("put", key, "application/json")
            req = urllib.request.Request(info["url"], method="PUT", data=raw)
            req.add_header("Authorization", info["authorization"])
            req.add_header("Content-Type", "application/json")
            req.add_header("Content-Length", str(len(raw)))
            with urllib.request.urlopen(req, timeout=20) as resp:
                if resp.status // 100 != 2:
                    raise RuntimeError(f"COS HTTP {resp.status}")
        except Exception as exc:  # noqa: BLE001
            self.send_json({
                "ok": False, "status": 502, "message": "日志已本地保存，COS 上传失败：" + str(exc)[:120],
                "localSaved": True, "traceId": trace
            }, 502)
            return
        self.send_json({"ok": True, "status": 200, "receipt": receipt, "key": key, "traceId": trace})

    def do_POST(self) -> None:  # noqa: N802
        path = urllib.parse.urlparse(self.path).path
        if path == "/api/diag":
            self.handle_diag()
            return
        body = self.read_body()

        if path == "/api/tts":
            self.handle_tts(body if isinstance(body, dict) else {})
            return

        if path == "/api/login":
            username = str(body.get("username", "")).strip()
            password = str(body.get("password", ""))
            if not username or not password:
                self.send_json({"ok": False, "message": "请输入账号和密码"}, 400)
                return
            status, res = request_remote("jwt-auth/v1/token", {"username": username, "password": password})
            token = res.get("token") if isinstance(res, dict) else None
            if status == 200 and token:
                sid = secrets.token_urlsafe(24)
                user = {
                    "id": res.get("user_id") or res.get("user_nicename") or "",
                    "name": res.get("user_display_name") or username,
                    "email": res.get("user_email") or "",
                    "avatar": "",
                    # 用户资料展示字段（网页版与 APK 版字段对齐，缺失时给空值）
                    "cover": "",
                    "signature": "",
                    "desc": "",
                    "user_title": "",
                    "verify": None,
                    "b2zy_badges": [],
                    "lv": None,
                }
                # 登录成功后拉取用户资料以同步头像与资料字段（失败不影响登录）
                _, info = request_remote("b2/v1/getUserInfo", {}, token)
                if isinstance(info, dict):
                    data = info.get("data")
                    avatar = find_avatar(info) or find_avatar(data)
                    if avatar:
                        user["avatar"] = avatar
                    # 顺便补全昵称/邮箱（资料里通常更准确）
                    ud = data.get("user_data") if isinstance(data, dict) else None
                    if isinstance(ud, dict):
                        user["name"] = (
                            ud.get("display_name") or ud.get("nickname")
                            or ud.get("user_nicename") or user["name"]
                        )
                        user["email"] = ud.get("user_email") or user["email"]
                    # 同步背景图/简介/头衔/认证状态/徽章/等级（空值兼容）
                    user.update(_pick_profile_fields(info))
                # 日历签到（Q1-L2）：best-effort 铸造 WP cookie，失败不影响登录
                try:
                    wp_cookies = mint_wp_cookies(username, password)
                except Exception:  # noqa: BLE001
                    wp_cookies = ""
                ts = time.time()
                sessions[sid] = {"token": token, "user": user, "ts": ts, "wpCookies": wp_cookies}
                save_sessions()
                expires = time.strftime("%a, %d-%b-%Y %H:%M:%S GMT", time.gmtime(ts + SESSION_TTL))
                self.send_json(
                    {"ok": True, "user": user, "expiresAt": _session_expires_at(ts)},
                    200,
                    {"Set-Cookie": (
                        f"tg_session={sid}; Path=/; Max-Age={SESSION_COOKIE_MAX_AGE}; "
                        f"Expires={expires}; HttpOnly; SameSite=Lax"
                    )},
                )
            else:
                msg = res.get("message", "登录失败") if isinstance(res, dict) else "登录失败"
                self.send_json({"ok": False, "message": msg}, status if 400 <= status < 500 else 401)
            return

        if path == "/api/avatar":
            token = self.token()
            if not token:
                self.send_json({"ok": False, "message": "请先登录"}, 401)
                return
            sid = self.session_id()
            _, info = request_remote("b2/v1/getUserInfo", {}, token)
            avatar = ""
            if isinstance(info, dict):
                data = info.get("data")
                avatar = find_avatar(info) or find_avatar(data)
            if sid and avatar:
                sessions[sid]["user"]["avatar"] = avatar
            self.send_json({"ok": bool(avatar), "avatar": avatar}, 200)
            return

        if path == "/api/logout":
            sid = self.session_id()
            if sid:
                sessions.pop(sid, None)
                save_sessions()
            self.send_json({"ok": True}, 200, {"Set-Cookie": "tg_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax"})
            return

        if path in ("/api/calendar", "/api/calendar-sign"):
            # 日历签到：未登录回 401，但前端 noAuthBroadcast=true 不广播 tg:auth-lost
            sid = self.session_id()
            entry = sessions.get(sid) if sid else None
            if not entry:
                self.send_json({"ok": False, "reason": "auth", "message": "请先登录"}, 401)
                return

            if path == "/api/calendar":
                sm = str(body.get("sm", "")).strip()
                if not CAL_SM_RE.match(sm):
                    self.send_json({"ok": False, "reason": "param", "message": "月份格式不正确"}, 400)
                    return
                self.send_json({"ok": True, "data": calendar_vm(entry, sm)}, 200)
                return

            # /api/calendar-sign：action=b2mys_card_sign，nonce 现取
            d = str(body.get("d", "")).strip()
            sm = str(body.get("sm", "")).strip() or d[:7]
            if not CAL_DATE_RE.match(d) or not CAL_SM_RE.match(sm):
                self.send_json({"ok": False, "reason": "param", "message": "日期格式不正确"}, 400)
                return
            wp = str(entry.get("wpCookies") or "")
            token = str(entry.get("token") or "")
            cookie = wp or (("b2_token=" + token) if token else "")
            if not cookie:
                self.send_json({"ok": False, "reason": "auth", "message": "无法连接站点，请重新登录"}, 200)
                return
            page_url = SITE + "/mission/today?sm=" + urllib.parse.quote(sm, safe="")
            page_status, html, _ = fetch_text(page_url, cookie)
            if not (200 <= page_status < 300):
                self.send_json({"ok": False, "reason": "network", "message": "网络异常，请重试"}, 200)
                return
            nonce_m = CAL_NONCE_RE.search(html)
            nonce = _unescape_attr(nonce_m.group(1)) if nonce_m else ""
            ajax_m = CAL_AJAX_RE.search(html)
            ajax = _unescape_attr(ajax_m.group(1)) if ajax_m else CAL_DEFAULT_AJAX
            if not nonce:
                self.send_json({"ok": False, "reason": "failed", "message": "补签凭证获取失败，请重试"}, 200)
                return
            current = parse_mysign_card(html)
            if current and current["cards"] <= 0:
                self.send_json({"ok": False, "reason": "no_card", "message": "补签卡不足，请到网站兑换"}, 200)
                return
            post_status, raw, _ = post_form(ajax, {
                "action": "b2mys_card_sign", "nonce": nonce, "d": d,
            }, cookie)
            if not (200 <= post_status < 300):
                self.send_json({"ok": False, "reason": "network", "message": "网络异常，请重试"}, 200)
                return
            result = parse_json(raw)
            success = bool(isinstance(result, dict) and (
                result.get("success") is True or result.get("ok") is True))
            if not success:
                msg = ""
                if isinstance(result, dict):
                    inner = result.get("data")
                    if isinstance(inner, dict):
                        msg = str(inner.get("msg") or "")
                    msg = msg or str(result.get("message") or "")
                reason = "no_card" if CAL_NO_CARD_RE.search(msg) else (
                    "expired" if CAL_EXPIRED_RE.search(msg) else "failed")
                self.send_json({"ok": False, "reason": reason, "message": msg or "补签失败"}, 200)
                return
            # 成功以站点最新值回包，不本地减卡
            fresh = calendar_vm(entry, sm)
            self.send_json({"ok": True, "message": "补签成功", "cards": fresh.get("cards", 0)}, 200)
            return

        if path == "/api/call":
            # anonymous=true：本次显式不带登录令牌。站点对公开只读接口在 token 失效时
            # 会回 403 jwt_auth_invalid_token，匿名 POST 却是 200；前端据此做兜底重试。
            force_anonymous = body.pop("anonymous", False) is True
            token = "" if force_anonymous else (self.token() or "")
            endpoint = str(body.pop("endpoint", "")).strip()
            if not endpoint or not all(c.isalnum() or c in "_/-" for c in endpoint):
                self.send_json({"ok": False, "status": 400, "message": "接口名不合法", "reason": "param"}, 400)
                return
            # 匿名白名单：只读接口无 token 也放行（设计 §4.7）
            if not token and endpoint not in ANON_ENDPOINTS:
                self.send_json({"ok": False, "status": 401, "message": "请先登录", "reason": "auth"}, 401)
                return
            status, res = request_remote("b2/v1/" + endpoint, body, token)
            # has_token：本次是否真的带了登录令牌。匿名请求被站点要求登录只是业务失败，
            # 判成 auth 会让前端广播 tg:auth-lost → 静默登出（与 Router.kt 同一套语义）。
            out = normalize_call_result(status, res, bool(token), endpoint)
            self.send_json(out, 200 if out["ok"] else (401 if out.get("reason") == "auth" else 200))
            return

        if path == "/api/wp":
            wp_path = str(body.get("path", "") or "").strip()
            wp_method = str(body.get("method", "GET") or "GET").upper()
            token = self.token()
            # 分类供发帖页「发故事」选；评论列表是 social.js 的公开只读兜底通道
            if wp_path in WP_GET_ONLY_PATHS and wp_method != "GET":
                self.send_json(
                    {"ok": False, "status": 400, "message": "该接口仅支持 GET", "reason": "param"}, 400
                )
                return
            public_get = wp_method == "GET" and (
                wp_path in WP_PUBLIC_GET_PATHS or bool(WP_PUBLIC_GET_PAGE_RE.match(wp_path))
            )
            if not token and not public_get:
                self.send_json({"ok": False, "status": 401, "message": "请先登录", "reason": "auth"}, 401)
                return
            if not WP_COMMENT_PATH_RE.match(wp_path):
                self.send_json({"ok": False, "status": 400, "message": "接口路径不合法", "reason": "param"}, 400)
                return
            method = wp_method
            payload = body.get("body") if isinstance(body.get("body"), dict) else None
            if method == "GET":
                query = urllib.parse.urlencode(payload or {})
                status, res = request_remote(wp_path + ("?" + query if query else ""), None, token, "GET")
            else:
                status, res = request_remote(wp_path, payload or {}, token, "POST")
            if status == 502:
                self.send_json({"ok": False, "status": 502, "message": "转发失败"}, 502)
                return
            reason = classify_site_error(status, res, bool(token))
            if reason == "auth":
                self.send_json({"ok": False, "status": 401, "message": "请先登录", "reason": "auth"}, 401)
                return
            msg = ""
            if isinstance(res, dict):
                msg = str(res.get("message") or res.get("error") or "")
            self.send_json({
                "ok": 200 <= status < 300,
                "status": status,
                "data": res,
                "message": msg,
            })
            return

        self.send_json({"ok": False, "status": 404, "message": "不支持的接口"}, 404)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8124)
    args = ap.parse_args()
    try:
        TTS_CACHE_DIR.mkdir(parents=True, exist_ok=True)
        removed = tts_prune(TTS_PRUNE_KEEP)
    except OSError:
        removed = 0
    restored = load_sessions()
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"TalkGhost 本地代理已启动: http://{args.host}:{args.port}")
    print(f"TTS: {'可用（edge-tts ' + tts_engine_version() + '）' if tts_available() else '不可用 → 前端降级系统语音'}")
    print(f"登录记忆：{SESSION_TTL // 86400} 天；已恢复 {restored} 条会话（{SESSIONS_FILE.name}）")
    if removed:
        print(f"TTS 缓存已清理 {removed} 个旧文件")
    print("按 Ctrl+C 停止")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")
        server.server_close()


if __name__ == "__main__":
    main()
