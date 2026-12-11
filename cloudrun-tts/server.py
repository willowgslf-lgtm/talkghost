"""TalkGhost cloud TTS gateway powered by ``edge-tts`` (Microsoft neural voices).

It serves 14 real Chinese neural voices plus 10 clearly-labelled pitch/rate
delivery presets (24 selectable options in the app's voice sheet).  Microsoft's
free Edge endpoint exposes only those 14 base voices; additional Azure-only
Chinese voices are deliberately not advertised because synthesis would fail.

The previous implementation ran a 63 MB sherpa-onnx/Piper model in a child
process.  It shipped one non-commercial voice (xiao_ya) and repeatedly hit
build timeouts.  This service is deliberately stateless: it runs on an
overseas host (Railway/Render/etc.) and proxies to Microsoft's Edge read-aloud
endpoint via the free, key-less ``edge-tts`` protocol.  There is no model to
download, no native library and no warm-up of a heavy engine, so ``/health``
is ready within milliseconds of process start.

Contract expected by the existing Android ``CloudTtsClient.kt`` (unchanged)::

    GET  /health -> 200 + {"ok": true, "ready": true, "model_loaded": true, ...}
    POST /tts     <- {"text": str, "voice": str, "rate": float, "format": "mp3"}
                  -> 200 + MP3 bytes (Content-Type: audio/mpeg)

Additional endpoints used by the multi-voice UI::

    GET  /voices -> {"ok": true, "voices": [{id,name,gender,tags}, ...]}
    GET  /info   -> diagnostics (no secrets)

Design notes
------------
* ``/voices`` calls ``edge_tts.list_voices()`` (filtered to ``zh`` locales),
  merges our friendly Chinese names into it and caches the result with a TTL.
  A built-in catalog is used only when Microsoft is temporarily unreachable,
  so the UI never collapses to zero voices on a transient network blip.
* Synthesis is CPU/IO-light but Microsoft rate-limits aggressively; a bounded
  semaphore caps concurrency, every segment is retried with backoff, and the
  whole request is bounded by ``SYNTHESIS_TIMEOUT`` through an executor.
* Long text is split on paragraph/sentence boundaries before being sent,
  because the upstream silently truncates requests above ~3000 characters.
* ``X-API-Key`` is optional.  When ``API_KEY`` is set on the server, callers
  must send the matching header (the Android client already does so).
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeout
from typing import Any, Dict, List, Optional, Tuple

import edge_tts
from flask import Flask, Response, jsonify, request
from werkzeug.exceptions import HTTPException

try:
    # Serve the WSGI Flask app through uvicorn when available.
    from uvicorn.middleware.wsgi import WSGIMiddleware
except ImportError:  # pragma: no cover - very old uvicorn
    WSGIMiddleware = None  # type: ignore[assignment]


# --------------------------------------------------------------------------- #
# Configuration (all overridable through environment variables)
# --------------------------------------------------------------------------- #
PORT: int = int(os.getenv("PORT", "3000") or "3000")
MAX_TEXT_CHARS: int = int(os.getenv("MAX_TEXT_CHARS", "3000") or "3000")
SEGMENT_CHARS: int = int(os.getenv("SEGMENT_CHARS", "1200") or "1200")
SYNTHESIS_TIMEOUT: float = float(os.getenv("SYNTHESIS_TIMEOUT", "55") or "55")
MAX_CONCURRENCY: int = max(1, int(os.getenv("MAX_CONCURRENCY", "4") or "4"))
RETRY_ATTEMPTS: int = max(0, int(os.getenv("RETRY_ATTEMPTS", "2") or "2"))
RETRY_DELAY: float = float(os.getenv("RETRY_DELAY", "0.8") or "0.8")
VOICES_TIMEOUT: float = float(os.getenv("VOICES_TIMEOUT", "10") or "10")
VOICES_CACHE_TTL: float = float(os.getenv("VOICES_CACHE_TTL", "3600") or "3600")
DEFAULT_VOICE: str = (
    os.getenv("DEFAULT_VOICE", "zh-CN-XiaoxiaoNeural").strip()
    or "zh-CN-XiaoxiaoNeural"
)
API_KEY: str = os.getenv("API_KEY", "").strip()
# Xiaomi MiMo TTS (free tier, domestic endpoint).  The key is read from the
# environment only: never log it, never return it from an endpoint.
XIAOMI_API_KEY: str = os.getenv("XIAOMI_API_KEY", "").strip()
MIMO_ENDPOINT: str = os.getenv(
    "XIAOMI_TTS_ENDPOINT", "https://api.xiaomimimo.com/v1/chat/completions"
).strip()
MIMO_MODEL: str = os.getenv("XIAOMI_TTS_MODEL", "mimo-v2.5-tts").strip()
# Keep this below the Android client's 10 s read timeout so a failed MiMo call
# still leaves room for the edge-tts fallback.
MIMO_TIMEOUT: float = float(os.getenv("XIAOMI_TIMEOUT", "8") or "8")
MIN_RATE: float = 0.5
MAX_RATE: float = 2.0
MAX_VOICES: int = 64

# Friendly names for the Chinese voices actually exposed by Microsoft's free
# Edge read-aloud endpoint.  Verified with edge-tts 7.4.2 list_voices(): 14
# zh voices (Microsoft's "Neural" catalogue also has more names, but those are
# Azure-paid-only and would fail here, so they are deliberately NOT listed).
# Tuple = (friendly name, gender, extra tags).
VOICE_CATALOG: Dict[str, Tuple[str, str, Tuple[str, ...]]] = {
    "zh-CN-XiaoxiaoNeural": ("晓晓", "女", ("普通话", "女声")),
    "zh-CN-XiaoyiNeural": ("晓伊", "女", ("普通话", "女声")),
    "zh-CN-YunjianNeural": ("云间", "男", ("普通话", "男声")),
    "zh-CN-YunxiNeural": ("云希", "男", ("普通话", "男声")),
    "zh-CN-YunxiaNeural": ("云夏", "男", ("普通话", "男声")),
    "zh-CN-YunyangNeural": ("云扬", "男", ("普通话", "男声")),
    "zh-CN-liaoning-XiaobeiNeural": ("小北", "女", ("方言", "辽宁话", "女声")),
    "zh-CN-shaanxi-XiaoniNeural": ("小妮", "女", ("方言", "陕西话", "女声")),
    "zh-HK-HiuMaanNeural": ("晓曼", "女", ("粤语", "香港", "女声")),
    "zh-HK-HiuGaaiNeural": ("晓佳", "女", ("粤语", "香港", "女声")),
    "zh-HK-WanLungNeural": ("云龙", "男", ("粤语", "香港", "男声")),
    "zh-TW-HsiaoChenNeural": ("晓臻", "女", ("台湾", "女声")),
    "zh-TW-HsiaoYuNeural": ("晓雨", "女", ("台湾", "女声")),
    "zh-TW-YunJheNeural": ("云哲", "男", ("台湾", "男声")),
}

# edge-tts exposes 14 base Chinese voices.  To give readers more choice we
# publish explicitly-labelled delivery presets (pitch/rate variants).  Each is
# a genuinely different-sounding rendering, not a fake voice id: the gateway
# resolves "<base>::<preset>" back to a real voice + edge-tts pitch/rate.
VOICE_VARIANTS: Dict[str, Dict[str, Any]] = {
    "zh-CN-XiaoxiaoNeural::gentle": {
        "base": "zh-CN-XiaoxiaoNeural", "name": "晓晓 · 温柔", "gender": "女",
        "rate": -0.10, "pitch": "-10Hz",
        "tags": ("变体", "温柔", "普通话", "女声"),
    },
    "zh-CN-XiaoxiaoNeural::lively": {
        "base": "zh-CN-XiaoxiaoNeural", "name": "晓晓 · 活力", "gender": "女",
        "rate": 0.10, "pitch": "+15Hz",
        "tags": ("变体", "活力", "普通话", "女声"),
    },
    "zh-CN-XiaoyiNeural::sweet": {
        "base": "zh-CN-XiaoyiNeural", "name": "晓伊 · 甜美", "gender": "女",
        "rate": -0.05, "pitch": "+10Hz",
        "tags": ("变体", "甜美", "普通话", "女声"),
    },
    "zh-CN-YunxiNeural::steady": {
        "base": "zh-CN-YunxiNeural", "name": "云希 · 沉稳", "gender": "男",
        "rate": -0.05, "pitch": "-12Hz",
        "tags": ("变体", "沉稳", "普通话", "男声"),
    },
    "zh-CN-YunjianNeural::deep": {
        "base": "zh-CN-YunjianNeural", "name": "云间 · 磁性", "gender": "男",
        "rate": -0.08, "pitch": "-15Hz",
        "tags": ("变体", "磁性", "普通话", "男声"),
    },
    "zh-CN-YunyangNeural::news": {
        "base": "zh-CN-YunyangNeural", "name": "云扬 · 播报", "gender": "男",
        "rate": 0.10, "pitch": "+0Hz",
        "tags": ("变体", "播报", "普通话", "男声"),
    },
    "zh-HK-HiuMaanNeural::slow": {
        "base": "zh-HK-HiuMaanNeural", "name": "晓曼 · 慢速粤语", "gender": "女",
        "rate": -0.15, "pitch": "+0Hz",
        "tags": ("变体", "慢速", "粤语", "香港", "女声"),
    },
    "zh-TW-HsiaoChenNeural::soft": {
        "base": "zh-TW-HsiaoChenNeural", "name": "晓臻 · 轻柔", "gender": "女",
        "rate": -0.10, "pitch": "-8Hz",
        "tags": ("变体", "轻柔", "台湾", "女声"),
    },
    "zh-CN-liaoning-XiaobeiNeural::slow": {
        "base": "zh-CN-liaoning-XiaobeiNeural", "name": "小北 · 慢速东北话",
        "gender": "女", "rate": -0.12, "pitch": "+0Hz",
        "tags": ("变体", "慢速", "方言", "辽宁话", "女声"),
    },
    "zh-CN-shaanxi-XiaoniNeural::soft": {
        "base": "zh-CN-shaanxi-XiaoniNeural", "name": "小妮 · 轻柔陕西话",
        "gender": "女", "rate": -0.08, "pitch": "-8Hz",
        "tags": ("变体", "轻柔", "方言", "陕西话", "女声"),
    },
}

# Xiaomi MiMo preset voices (verified against the official docs and with a
# real API key).  IDs are namespaced with "mimo:" so the gateway can route a
# /tts request back to MiMo; tags carry the source for the app's voice sheet.
MIMO_VOICES: Dict[str, Dict[str, Any]] = {
    "mimo:mimo_default": {
        "voice": "mimo_default", "name": "MiMo · 默认", "gender": "女",
        "tags": ("小米", "MiMo", "女声", "普通话"),
    },
    "mimo:冰糖": {
        "voice": "冰糖", "name": "小米 · 冰糖", "gender": "女",
        "tags": ("小米", "MiMo", "女声", "普通话"),
    },
    "mimo:茉莉": {
        "voice": "茉莉", "name": "小米 · 茉莉", "gender": "女",
        "tags": ("小米", "MiMo", "女声", "普通话"),
    },
    "mimo:苏打": {
        "voice": "苏打", "name": "小米 · 苏打", "gender": "男",
        "tags": ("小米", "MiMo", "男声", "普通话"),
    },
    "mimo:白桦": {
        "voice": "白桦", "name": "小米 · 白桦", "gender": "男",
        "tags": ("小米", "MiMo", "男声", "普通话"),
    },
    "mimo:Mia": {
        "voice": "Mia", "name": "MiMo · Mia", "gender": "女",
        "tags": ("小米", "MiMo", "女声", "英文"),
    },
    "mimo:Chloe": {
        "voice": "Chloe", "name": "MiMo · Chloe", "gender": "女",
        "tags": ("小米", "MiMo", "女声", "英文"),
    },
    "mimo:Milo": {
        "voice": "Milo", "name": "MiMo · Milo", "gender": "男",
        "tags": ("小米", "MiMo", "男声", "英文"),
    },
    "mimo:Dean": {
        "voice": "Dean", "name": "MiMo · Dean", "gender": "男",
        "tags": ("小米", "MiMo", "男声", "英文"),
    },
}


def _mimo_voice_entries() -> List[Dict[str, Any]]:
    """List MiMo voices only when a key is configured; never expose the key."""
    if not XIAOMI_API_KEY:
        return []
    return [
        {
            "id": voice_id,
            "name": preset["name"],
            "gender": preset["gender"],
            "tags": list(preset["tags"]),
            "source": "mimo",
        }
        for voice_id, preset in MIMO_VOICES.items()
    ]


logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s [%(threadName)s] %(message)s",
)
LOGGER = logging.getLogger("talkghost-edge-tts-gateway")

app = Flask(__name__)

_STARTED_AT: float = time.monotonic()
_EXECUTOR = ThreadPoolExecutor(max_workers=MAX_CONCURRENCY, thread_name_prefix="edge-tts")
_SLOTS = threading.BoundedSemaphore(MAX_CONCURRENCY)
_VOICES_LOCK = threading.Lock()
_VOICES: List[Dict[str, Any]] = []
_VOICES_AT: float = 0.0
_VOICES_SOURCE: str = "uninitialized"
_VOICES_ERROR: str = ""


# --------------------------------------------------------------------------- #
# Voice catalog helpers
# --------------------------------------------------------------------------- #
def _region_tags(voice_id: str) -> Tuple[str, ...]:
    """Return locale tags for a Microsoft voice short name."""
    if "-liaoning-" in voice_id:
        return ("方言", "辽宁话")
    if "-shaanxi-" in voice_id:
        return ("方言", "陕西话")
    if voice_id.startswith("zh-HK"):
        return ("粤语", "香港")
    if voice_id.startswith("zh-TW"):
        return ("台湾",)
    return ("普通话",)


def _voice_entry(voice_id: str, gender: str, display_name: str = "") -> Dict[str, Any]:
    """Build one UI voice object, preferring our friendly Chinese name."""
    catalog = VOICE_CATALOG.get(voice_id)
    if catalog:
        name, known_gender, extra_tags = catalog
        gender = known_gender or gender
        tags = list(extra_tags)
    else:
        name = (display_name or "").split("(")[0].strip()
        if not name:
            name = re.sub(r"Neural$", "", voice_id.rsplit("-", 1)[-1])
        # zh-CN-fooNeural / zh-CN-region-fooNeural -> last segment is the name.
        tags = ["神经语音"]
    tags.extend(_region_tags(voice_id))
    if gender not in ("女", "男"):
        gender = "女" if gender.lower().startswith("female") else "男"
    label = "女声" if gender == "女" else "男声"
    if label not in tags:
        tags.append(label)
    # De-duplicate while preserving order.
    seen: set = set()
    unique_tags = [tag for tag in tags if not (tag in seen or seen.add(tag))]
    return {"id": voice_id, "name": name, "gender": gender, "tags": unique_tags}


def _builtin_voices() -> List[Dict[str, Any]]:
    """Offline fallback catalog (only used when the live probe fails)."""
    base = [
        _voice_entry(voice_id, gender)
        for voice_id, (_, gender, _) in VOICE_CATALOG.items()
    ]
    return base + _variant_voices({entry["id"] for entry in base}) + _mimo_voice_entries()


def _variant_voices(base_ids: set) -> List[Dict[str, Any]]:
    """Expose pitch/rate presets only for base voices Microsoft really has."""
    result: List[Dict[str, Any]] = []
    for variant_id, preset in VOICE_VARIANTS.items():
        if preset["base"] not in base_ids:
            continue
        result.append(
            {
                "id": variant_id,
                "name": preset["name"],
                "gender": preset["gender"],
                "tags": list(preset["tags"]),
            }
        )
    return result


def _upstream_voices(items: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Filter/convert ``edge_tts.list_voices()`` output to UI voice objects."""
    result: List[Dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        voice_id = str(item.get("ShortName") or "").strip()
        if not voice_id.startswith("zh"):
            continue
        gender_raw = str(item.get("Gender") or "")
        display_name = str(item.get("FriendlyName") or item.get("DisplayName") or "")
        result.append(_voice_entry(voice_id, gender_raw, display_name))
    result.sort(key=lambda voice: (
        0 if voice["id"] in VOICE_CATALOG else 1,
        list(VOICE_CATALOG).index(voice["id"]) if voice["id"] in VOICE_CATALOG else 0,
        voice["id"],
    ))
    return result[:MAX_VOICES]


def load_voices(force: bool = False) -> List[Dict[str, Any]]:
    """Return the (TTL-cached) Chinese voice list; never raises."""
    global _VOICES, _VOICES_AT, _VOICES_SOURCE, _VOICES_ERROR
    now = time.monotonic()
    with _VOICES_LOCK:
        if not force and _VOICES and now - _VOICES_AT < VOICES_CACHE_TTL:
            return list(_VOICES)
        try:
            loop = asyncio.new_event_loop()
            try:
                upstream = loop.run_until_complete(
                    asyncio.wait_for(edge_tts.list_voices(), timeout=VOICES_TIMEOUT)
                )
            finally:
                loop.close()
            voices = _upstream_voices(list(upstream or []))
            if len(voices) < 8:
                raise RuntimeError("upstream returned only %d Chinese voices" % len(voices))
            voices.extend(_variant_voices({entry["id"] for entry in voices}))
            voices.extend(_mimo_voice_entries())
            _VOICES = voices
            _VOICES_SOURCE = "edge-tts"
            _VOICES_ERROR = ""
            LOGGER.info("loaded %d Chinese voices from edge-tts", len(voices))
        except Exception as exc:  # noqa: BLE001 - never break /voices
            _VOICES_ERROR = "%s: %s" % (type(exc).__name__, str(exc)[:200])
            if not _VOICES:
                _VOICES = _builtin_voices()
                _VOICES_SOURCE = "builtin-fallback"
            LOGGER.warning(
                "edge-tts voice probe failed (%s); serving %s catalog",
                _VOICES_ERROR,
                _VOICES_SOURCE,
            )
        _VOICES_AT = time.monotonic()
        return list(_VOICES)


def warm_voices_async() -> None:
    """Probe Microsoft once at boot so the first /voices call is instant."""
    def runner() -> None:
        load_voices(force=True)

    threading.Thread(target=runner, name="voices-warmup", daemon=True).start()


# --------------------------------------------------------------------------- #
# Text segmentation / synthesis
# --------------------------------------------------------------------------- #
_SENTENCE_RE = re.compile(r"(?<=[。！？!?；;])|\n+")
_CTRL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")


def split_text(text: str, limit: int = SEGMENT_CHARS) -> List[str]:
    """Split text into upstream-safe segments on natural boundaries."""
    limit = max(200, limit)
    pieces = [part.strip() for part in _SENTENCE_RE.split(text) if part and part.strip()]
    segments: List[str] = []
    buffer = ""
    for piece in pieces:
        while len(piece) > limit:
            if buffer:
                segments.append(buffer)
                buffer = ""
            segments.append(piece[:limit])
            piece = piece[limit:]
        if not piece:
            continue
        if len(buffer) + len(piece) > limit and buffer:
            segments.append(buffer)
            buffer = ""
        buffer += piece
    if buffer:
        segments.append(buffer)
    return segments or [text]


def rate_to_edge(rate: float) -> str:
    """Convert the app's 0.5..2.0 multiplier to edge-tts's ``+N%`` syntax."""
    rate = min(MAX_RATE, max(MIN_RATE, rate))
    percent = int(round((rate - 1.0) * 100.0))
    return "%+d%%" % percent


async def _stream_segment(text: str, voice: str, rate: str, pitch: str) -> bytes:
    """Stream one segment from Microsoft into an MP3 buffer."""
    communicate = edge_tts.Communicate(text, voice=voice, rate=rate, pitch=pitch)
    audio = bytearray()
    async for chunk in communicate.stream():
        if chunk.get("type") == "audio" and chunk.get("data"):
            audio.extend(chunk["data"])
    if not audio:
        raise RuntimeError("Microsoft returned no audio data")
    return bytes(audio)


def _synthesize(text: str, voice: str, rate: str, pitch: str = "+0Hz") -> bytes:
    """Synthesize all segments with bounded retries; concatenate MP3 frames."""
    segments = split_text(text)
    per_segment_timeout = max(8.0, SYNTHESIS_TIMEOUT / max(1, len(segments)) - 1.0)
    output = bytearray()
    for index, segment in enumerate(segments):
        last_error = "unknown error"
        for attempt in range(RETRY_ATTEMPTS + 1):
            loop: Optional[asyncio.AbstractEventLoop] = None
            try:
                loop = asyncio.new_event_loop()
                audio = loop.run_until_complete(
                    asyncio.wait_for(
                        _stream_segment(segment, voice, rate, pitch),
                        timeout=per_segment_timeout,
                    )
                )
                output.extend(audio)
                last_error = ""
                break
            except Exception as exc:  # noqa: BLE001 - retry any upstream failure
                last_error = "%s: %s" % (type(exc).__name__, str(exc)[:160])
                LOGGER.warning(
                    "segment %d/%d attempt %d failed: %s",
                    index + 1,
                    len(segments),
                    attempt + 1,
                    last_error,
                )
                if attempt < RETRY_ATTEMPTS:
                    time.sleep(RETRY_DELAY * (2 ** attempt))
            finally:
                if loop is not None:
                    loop.close()
        if last_error:
            raise RuntimeError("segment %d failed: %s" % (index + 1, last_error))
    if not output:
        raise RuntimeError("empty MP3 produced")
    return bytes(output)


def _mimo_synthesize(text: str, voice_id: str) -> bytes:
    """Synthesize one segment through Xiaomi MiMo; return decoded MP3 bytes.

    The MiMo key is read from the environment and never logged.  The text to
    speak MUST be in the ``assistant`` message (per official docs); the
    optional ``user`` message carries style instructions and is left empty.
    """
    preset = MIMO_VOICES[voice_id]
    body = {
        "model": MIMO_MODEL,
        "messages": [
            {"role": "user", "content": ""},
            {"role": "assistant", "content": text},
        ],
        "audio": {"format": "mp3", "voice": preset["voice"]},
        "stream": False,
    }
    request = urllib.request.Request(
        MIMO_ENDPOINT,
        data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
        headers={
            "api-key": XIAOMI_API_KEY,
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=MIMO_TIMEOUT) as upstream:
        payload = json.loads(upstream.read().decode("utf-8"))
    choices = payload.get("choices") or []
    if not choices:
        raise RuntimeError("MiMo returned no choices")
    message = choices[0].get("message") or {}
    audio = message.get("audio") or {}
    data = audio.get("data")
    if not data:
        raise RuntimeError("MiMo returned no audio data")
    mp3 = base64.b64decode(data)
    if len(mp3) < 64:
        raise RuntimeError("MiMo returned empty audio")
    return mp3


# --------------------------------------------------------------------------- #
# HTTP endpoints
# --------------------------------------------------------------------------- #
@app.after_request
def _add_cors(response: Response) -> Response:
    """Allow the Capacitor WebView (file:// or localhost) to call this API."""
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Access-Control-Allow-Headers"] = "Content-Type, X-API-Key"
    response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    response.headers["Cache-Control"] = "no-store"
    return response


def _api_key_ok() -> bool:
    """Optional shared-secret check; open when API_KEY is not configured."""
    if not API_KEY:
        return True
    return request.headers.get("X-API-Key", "").strip() == API_KEY


@app.route("/health", methods=["GET"])
def health() -> Response:
    """Readiness probe.  Always ``ready:true``: there is no local model."""
    return jsonify(
        {
            "ok": True,
            "ready": True,
            "model_loaded": True,
            "model_error": None,
            "engine": "edge-tts",
            "voices": len(_VOICES) or len(VOICE_CATALOG),
            "uptime_seconds": round(time.monotonic() - _STARTED_AT, 1),
        }
    )


@app.route("/info", methods=["GET"])
def info() -> Response:
    """Diagnostics; never exposes API_KEY."""
    return jsonify(
        {
            "ok": True,
            "engine": "edge-tts",
            "ready": True,
            "voices_count": len(_VOICES),
            "voices_source": _VOICES_SOURCE,
            "voices_error": _VOICES_ERROR or None,
            "default_voice": DEFAULT_VOICE,
            "max_text_chars": MAX_TEXT_CHARS,
            "segment_chars": SEGMENT_CHARS,
            "max_concurrency": MAX_CONCURRENCY,
            "retry_attempts": RETRY_ATTEMPTS,
            "synthesis_timeout": SYNTHESIS_TIMEOUT,
            "api_key_required": bool(API_KEY),
            "mimo_enabled": bool(XIAOMI_API_KEY),
            "mimo_model": MIMO_MODEL if XIAOMI_API_KEY else "",
            "mimo_voices": len(_mimo_voice_entries()),
            "uptime_seconds": round(time.monotonic() - _STARTED_AT, 1),
        }
    )


@app.route("/voices", methods=["GET", "OPTIONS"])
def voices() -> Response:
    """Return 24 selectable voices (14 neural + 10 labelled presets) with tags."""
    if request.method == "OPTIONS":
        return Response(status=204)
    if not _api_key_ok():
        return jsonify({"ok": False, "error": "invalid_api_key"}), 401
    force = request.args.get("refresh") == "1"
    items = load_voices(force=force)
    return jsonify(
        {
            "ok": True,
            "engine": "edge-tts",
            "count": len(items),
            "source": _VOICES_SOURCE,
            "error": _VOICES_ERROR or None,
            "voices": items,
        }
    )


@app.route("/tts", methods=["OPTIONS"])
def tts_options() -> Response:
    """CORS preflight for the Android client."""
    return Response(status=204)


@app.route("/tts", methods=["POST"])
def tts() -> Response:
    """Synthesize speech with a neural voice and return MP3 bytes."""
    if not _api_key_ok():
        return jsonify({"ok": False, "error": "invalid_api_key"}), 401

    payload: Optional[Dict[str, Any]] = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify({"ok": False, "error": "JSON object body required"}), 400

    text = payload.get("text", "")
    if not isinstance(text, str):
        return jsonify({"ok": False, "error": "text must be a string"}), 400
    text = _CTRL_RE.sub(" ", text).strip()
    if not text:
        return jsonify({"ok": False, "error": "text must not be empty"}), 400
    if len(text) > MAX_TEXT_CHARS:
        return (
            jsonify(
                {
                    "ok": False,
                    "error": "text exceeds the %d character limit" % MAX_TEXT_CHARS,
                    "max_chars": MAX_TEXT_CHARS,
                }
            ),
            400,
        )

    voice = str(payload.get("voice") or DEFAULT_VOICE).strip()
    known_ids = {entry["id"] for entry in load_voices()}
    pitch = "+0Hz"
    rate_delta = 0.0
    mimo_voice: Optional[str] = None
    if voice.startswith("mimo:") and voice in MIMO_VOICES and XIAOMI_API_KEY:
        mimo_voice = voice
    elif voice in VOICE_VARIANTS:
        preset = VOICE_VARIANTS[voice]
        if preset["base"] not in known_ids:
            LOGGER.info("variant base %s unavailable; using %s", preset["base"], DEFAULT_VOICE)
            voice = DEFAULT_VOICE
        else:
            voice = preset["base"]
            pitch = preset["pitch"]
            rate_delta = float(preset["rate"])
    elif voice not in known_ids:
        # Older clients send "default"/"xiaoya"; keep them working instead of
        # turning a harmless voice hint into a hard failure.
        LOGGER.info("unknown voice %r; falling back to %s", voice[:40], DEFAULT_VOICE)
        voice = DEFAULT_VOICE

    try:
        rate = float(payload.get("rate", 1.0))
        if rate != rate or rate in (float("inf"), float("-inf")):
            rate = 1.0
    except (TypeError, ValueError):
        rate = 1.0

    if not _SLOTS.acquire(blocking=True, timeout=3.0):
        return jsonify({"ok": False, "error": "server_busy"}), 429
    started = time.monotonic()
    try:
        mp3 = b""
        used_engine = "edge-tts"
        if mimo_voice:
            try:
                mp3 = _EXECUTOR.submit(_mimo_synthesize, text, mimo_voice).result(
                    timeout=min(MIMO_TIMEOUT + 2.0, SYNTHESIS_TIMEOUT)
                )
                used_engine = "mimo"
            except Exception as exc:  # noqa: BLE001 - fall through to edge-tts
                LOGGER.warning("MiMo 合成失败，自动回退 edge-tts: %s", exc)
                # "mimo:<name>" is not a valid edge-tts voice id; use the
                # gateway default instead so the fallback actually produces audio.
                voice = DEFAULT_VOICE
        if not mp3:
            effective_rate = min(MAX_RATE, max(MIN_RATE, rate + rate_delta))
            mp3 = _EXECUTOR.submit(
                _synthesize, text, voice, rate_to_edge(effective_rate), pitch
            ).result(timeout=SYNTHESIS_TIMEOUT)
    except FutureTimeout:
        LOGGER.error("synthesis timed out after %.1fs", SYNTHESIS_TIMEOUT)
        return jsonify({"ok": False, "error": "synthesis timed out"}), 504
    except Exception as exc:  # noqa: BLE001 - report, never crash the worker
        LOGGER.exception("synthesis failed: %s", exc)
        return jsonify({"ok": False, "error": "synthesis failed"}), 502
    finally:
        _SLOTS.release()

    LOGGER.info(
        "tts done: chars=%d voice=%s engine=%s mp3_bytes=%d elapsed=%.2fs",
        len(text),
        voice,
        used_engine,
        len(mp3),
        time.monotonic() - started,
    )
    return Response(
        mp3,
        status=200,
        mimetype="audio/mpeg",
        headers={"Content-Length": str(len(mp3))},
    )


@app.route("/warmup", methods=["GET", "POST"])
def warmup() -> Response:
    """Force a voice-list refresh (kept for parity with the old service)."""
    items = load_voices(force=True)
    return jsonify({"ok": True, "count": len(items), "ready": True})


@app.errorhandler(Exception)
def _unhandled(exc: Exception) -> Response:
    """Convert any unhandled error into JSON (HTTP exceptions keep their code)."""
    if isinstance(exc, HTTPException):
        return jsonify({"ok": False, "error": exc.description}), exc.code or 500
    LOGGER.exception("unhandled error: %s", exc)
    return jsonify({"ok": False, "error": "internal server error"}), 500


def main() -> None:
    """Start the HTTP server on the port injected by the hosting platform."""
    LOGGER.info("starting TalkGhost edge-tts gateway on port %d", PORT)
    LOGGER.info(
        "config: default_voice=%s max_chars=%d concurrency=%d api_key=%s mimo=%s",
        DEFAULT_VOICE,
        MAX_TEXT_CHARS,
        MAX_CONCURRENCY,
        "required" if API_KEY else "open",
        "enabled" if XIAOMI_API_KEY else "disabled",
    )
    warm_voices_async()
    if WSGIMiddleware is not None:
        import uvicorn

        uvicorn.run(
            WSGIMiddleware(app),
            host="0.0.0.0",
            port=PORT,
            log_level="warning",
            access_log=False,
        )
    else:  # pragma: no cover - fallback for unexpected uvicorn versions
        app.run(host="0.0.0.0", port=PORT, threaded=True)


if __name__ == "__main__":
    main()
