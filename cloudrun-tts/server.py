"""TalkGhost cloud TTS service.

A tiny HTTP service that turns a short Chinese text into a 64 kbps mono MP3
using sherpa-onnx (Piper VITS, ``zh_CN-xiao_ya-medium``).

Model lifecycle (this is the important part)
--------------------------------------------
The 63 MB model is **never** loaded on the request path.  A daemon thread
started at import time builds the engine in the background; requests only
observe the ready flag and fail fast with 503 while the engine is still
booting.  This prevents the failure mode where a request waits ~55 s for a
download plus ONNX graph construction and then times out.

Fault isolation (equally important)
-----------------------------------
sherpa-onnx is a native library that does not report problems by raising: on a
malformed asset it calls ``exit(-1)`` straight from C++.  That killed the whole
container mid-boot, the platform logged ``Back-off restarting failed container``
and no Python ``except``/``finally`` ever ran, so ``/health`` looked frozen at
``ready:false`` with ``model_error:null``.  The engine therefore lives in a
**child process**: the HTTP process never loads onnxruntime, keeps answering
200 no matter what happens to the engine, and captures the child's stderr so a
native error message ends up in ``model_error`` instead of dying with the pod.

Two model sources are supported, in priority order:

1. ``EMBEDDED_MODEL_DIR`` (default ``/opt/tts-model``) - files baked into the
   image at build time.  Preferred: instance restarts never re-download, and
   the ephemeral ``/tmp`` volume is not involved.
2. ``MODEL_DIR`` (default ``/tmp/tts-model``) - runtime download from
   ``MODEL_BASE_URL``.  Every completed download is recorded with a ``.size``
   sidecar so a truncated leftover file from an interrupted download is never
   mistaken for a complete one.

Endpoints
---------
GET  /health  -> {"ok": true, "ready": bool, "model_loaded": bool, ...}
GET  /info    -> detailed engine status (diagnostics only)
POST /warmup  -> force a (re)bootstrap attempt, e.g. after a transient failure
POST /tts     -> {"text": str, "voice": str, "rate": float} -> audio/mpeg
"""

from __future__ import annotations

import io
import logging
import multiprocessing
import os
import shutil
import subprocess
import threading
import time
import wave
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeout
from typing import Any, Dict, Optional, Tuple

import numpy as np
import requests
from flask import Flask, Response, jsonify, request
from werkzeug.exceptions import HTTPException

try:
    # uvicorn can serve WSGI apps through its middleware; this gives us a
    # production grade HTTP server while keeping the simple Flask API.
    from uvicorn.middleware.wsgi import WSGIMiddleware
except ImportError:  # pragma: no cover - only on very old uvicorn builds
    WSGIMiddleware = None  # type: ignore[assignment]


# --------------------------------------------------------------------------- #
# Configuration (all overridable through environment variables)
# --------------------------------------------------------------------------- #
PORT: int = int(os.getenv("PORT", "3000") or "3000")
MODEL_BASE_URL: str = os.getenv("MODEL_BASE_URL", "").strip()
MODEL_DIR: str = os.getenv("MODEL_DIR", "/tmp/tts-model").strip()
# Writable locations to benchmark at boot, fastest first-used.  Measured on
# CloudRun: network reads from storage run at ~18 MB/s but writes to /tmp were
# ~0.1 MB/s, so picking the directory blindly is what made the 63 MB model take
# nine minutes.  Any candidate without enough free space is skipped.
MODEL_DIR_CANDIDATES: str = os.getenv(
    "MODEL_DIR_CANDIDATES",
    "/dev/shm/tts-model,/tmp/tts-model,/var/tmp/tts-model,/app/.model",
).strip()
MODEL_DIR_AUTOTUNE: bool = (
    os.getenv("MODEL_DIR_AUTOTUNE", "1").strip().lower() not in ("0", "false", "no")
)
MIN_FREE_BYTES: int = 150 * 1024 * 1024
_BOOT_DISK_REPORT: list = []
EMBEDDED_MODEL_DIR: str = os.getenv("EMBEDDED_MODEL_DIR", "/opt/tts-model").strip()
MAX_TEXT_CHARS: int = int(os.getenv("MAX_TEXT_CHARS", "600") or "600")
# One core per instance: extra ONNX threads only fight for the same core.
NUM_THREADS: int = int(os.getenv("NUM_THREADS", "1") or "1")
SYNTHESIS_TIMEOUT: float = float(os.getenv("SYNTHESIS_TIMEOUT", "55") or "55")
DOWNLOAD_TIMEOUT: float = float(os.getenv("DOWNLOAD_TIMEOUT", "300") or "300")
FFMPEG_TIMEOUT: float = float(os.getenv("FFMPEG_TIMEOUT", "30") or "30")
# Engine worker (see "Fault isolation" above).
BOOT_TIMEOUT: float = float(os.getenv("BOOT_TIMEOUT", "300") or "300")
BOOT_MAX_ATTEMPTS: int = int(os.getenv("BOOT_MAX_ATTEMPTS", "3") or "3")
BOOT_RETRY_DELAY: float = float(os.getenv("BOOT_RETRY_DELAY", "15") or "15")
WORKER_LOG: str = os.getenv("WORKER_LOG", "/tmp/tts-worker.log").strip()
# Default to spawn, not fork: at boot time the HTTP server is already
# multithreaded (uvicorn + WSGI workers), and forking a multithreaded
# interpreter can inherit a lock held by a vanished thread.  Spawning costs a
# re-import of this module (~0.1 s) and gives the engine a clean interpreter.
WORKER_START_METHOD: str = (
    os.getenv("WORKER_START_METHOD", "spawn").strip() or "spawn"
)

# A real 63 MB VITS model; anything smaller means a broken/truncated asset.
MIN_ONNX_BYTES: int = 10 * 1024 * 1024
# Optional upstream archive (same model, different host).  CloudRun egress to
# the CloudBase storage CDN is throttled to ~116 KB/s, which makes the 63 MB
# model take ~9 minutes; another host may be far faster.  When this is set the
# boot thread tries the archive first and falls back to per-file downloads for
# anything the archive does not contain.
MODEL_TARBALL_URL: str = os.getenv("MODEL_TARBALL_URL", "").strip()
TARBALL_TIMEOUT: float = float(os.getenv("TARBALL_TIMEOUT", "600") or "600")
# Hosts /diag/net is allowed to probe (keeps the endpoint from being an
# open fetcher).
DIAG_ALLOWED_HOSTS = (
    "storage.tcloudbase.com",
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "huggingface.co",
)

# Ask for the raw bytes: the CDN gzips text assets, and a gzipped
# Content-Length cannot be compared against the decompressed file on disk.
DOWNLOAD_HEADERS = {"Accept-Encoding": "identity"}

MODEL_ONNX = "zh_CN-xiao_ya-medium.onnx"
MODEL_FILES = (
    MODEL_ONNX,
    "zh_CN-xiao_ya-medium.onnx.json",
    "tokens.txt",
    "lexicon.txt",
    "date.fst",
    "number.fst",
    "phone.fst",
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s [%(threadName)s] %(message)s",
)
LOGGER = logging.getLogger("talkghost-tts")

app = Flask(__name__)

# The engine lives in a child process; the HTTP process only holds a pipe to
# it.  Building the engine costs several seconds and ~350 MB, so it must never
# be rebuilt per request, and it must never be built here (a native failure
# would take the HTTP process down with it).
_GENERATE_LOCK = threading.Lock()
_BOOT_LOCK = threading.Lock()
_PIPE_LOCK = threading.Lock()
_WORKER: Any = None
_WORKER_CONN: Any = None
_WORKER_LOG_PATH: str = ""
_WORKER_VERSION: str = ""
_READY: bool = False
_MODEL_ERROR: str = ""
_WORKER_ERROR: str = ""
_MODEL_DIR_USED: str = ""
_BOOT_STARTED: bool = False
_BOOT_RUNNING: bool = False
_BOOT_ATTEMPTS: int = 0
_BOOT_FINISHED_AT: float = 0.0
# Boot diagnostics: exposed by /info so a stall can be located without shell
# access to the container.
_BOOT_STAGE: str = "init"
_BOOT_FILE: str = ""
_BOOT_BYTES: int = 0
_BOOT_T0: float = 0.0
_EMBEDDED_PROBE: list = []
_EXECUTOR = ThreadPoolExecutor(max_workers=1, thread_name_prefix="tts-synth")


# --------------------------------------------------------------------------- #
# HTTP endpoints
# --------------------------------------------------------------------------- #
@app.after_request
def _add_cors(response: Response) -> Response:
    """Allow the Capacitor WebView (file:// or localhost) to call this API."""
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Access-Control-Allow-Headers"] = "Content-Type"
    response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    response.headers["Cache-Control"] = "no-store"
    return response


@app.route("/health", methods=["GET"])
def health() -> Response:
    """Liveness + readiness probe.

    Always answers 200 so the platform probe never kills a booting instance,
    but ``ready`` reflects the truth so the client can decide whether to use
    the cloud engine or fall back to an on-device voice.

    ``ready``/``model_loaded`` are lowercase booleans and are the fields the
    Android client parses (``ready == true || model_loaded == true``); they must
    keep their names and types.
    """
    if not _READY and not _MODEL_ERROR:
        _start_boot()
    return jsonify(
        {
            "ok": True,
            "ready": _READY,
            "model_loaded": _READY,
            "model_error": _MODEL_ERROR or None,
            "boot_seconds": round(_BOOT_FINISHED_AT, 1) if _BOOT_FINISHED_AT else None,
        }
    )

@app.route("/info", methods=["GET"])
def info() -> Response:
    """Diagnostics endpoint; never exposes configuration secrets."""
    return jsonify(
        {
            "ok": True,
            "ready": _READY,
            "model_loaded": _READY,
            "model_dir": _MODEL_DIR_USED or MODEL_DIR,
            "embedded_model_dir": EMBEDDED_MODEL_DIR,
            "model_error": _MODEL_ERROR or None,
            "worker_error": _WORKER_ERROR or None,
            "worker_alive": bool(_WORKER is not None and _WORKER.is_alive()),
            "worker_log_tail": _worker_log_tail(_WORKER_LOG_PATH, 600) or None,
            "sherpa_version": _WORKER_VERSION or None,
            "boot_finished_at": _BOOT_FINISHED_AT or None,
            "boot_attempts": _BOOT_ATTEMPTS,
            "boot_stage": _BOOT_STAGE,
            "boot_file": _BOOT_FILE or None,
            "boot_bytes": _BOOT_BYTES,
            "boot_elapsed": round(time.monotonic() - _BOOT_T0, 1) if _BOOT_T0 and not _READY else None,
            "embedded_probe": _EMBEDDED_PROBE,
            "disk_benchmark": _BOOT_DISK_REPORT,
            "max_text_chars": MAX_TEXT_CHARS,
            "num_threads": NUM_THREADS,
            "synthesis_timeout": SYNTHESIS_TIMEOUT,
            "sample_rate": 22050,
            "output_format": "mp3",
        }
    )


@app.route("/warmup", methods=["POST", "GET"])
def warmup() -> Response:
    """Force a bootstrap attempt (used after a transient download failure)."""
    started = _start_boot(force=True)
    return jsonify({"ok": True, "started": started, "ready": _READY})


@app.route("/diag/net", methods=["GET"])
def diag_net() -> Response:
    """Measure container-side download throughput for an allow-listed URL.

    Exists because the platform mounts no shell: this is the only way to learn
    what egress bandwidth a CloudRun instance really gets.  Read-only, capped at
    8 MB and restricted to a small host allow-list.
    """
    url = (request.args.get("url") or "").strip()
    try:
        limit = min(int(request.args.get("bytes") or "2000000"), 8 * 1024 * 1024)
    except ValueError:
        limit = 2000000
    if not url.startswith("https://"):
        return jsonify({"ok": False, "error": "https URL required"}), 400
    host = url.split("/")[2].split(":")[0].lower()
    if not any(host == allowed or host.endswith("." + allowed) for allowed in DIAG_ALLOWED_HOSTS):
        return jsonify({"ok": False, "error": "host not allowed", "host": host}), 400

    started = time.monotonic()
    transferred = 0
    try:
        with requests.get(
            url, stream=True, timeout=(10, 30), headers=DOWNLOAD_HEADERS
        ) as response:
            status = response.status_code
            for chunk in response.iter_content(chunk_size=64 * 1024):
                transferred += len(chunk)
                if transferred >= limit:
                    break
    except Exception as exc:  # noqa: BLE001 - diagnostics endpoint
        return jsonify({"ok": False, "error": "%s: %s" % (type(exc).__name__, str(exc)[:200])}), 502

    elapsed = max(time.monotonic() - started, 0.0001)
    return jsonify(
        {
            "ok": True,
            "host": host,
            "status": status,
            "bytes": transferred,
            "seconds": round(elapsed, 2),
            "bytes_per_second": int(transferred / elapsed),
            "kilobytes_per_second": round(transferred / elapsed / 1024, 1),
        }
    )


@app.route("/tts", methods=["OPTIONS"])
def tts_options() -> Response:
    """CORS preflight."""
    return Response(status=204)


@app.route("/tts", methods=["POST"])
def tts() -> Response:
    """Synthesize speech for the supplied text.

    Request JSON: ``{"text": "...", "voice": "xiaoya", "rate": 1.0}``.
    ``voice`` is accepted for forward compatibility: this model is a single
    female speaker, so every value maps to speaker id 0.  ``rate`` is clamped
    to [0.5, 2.0] and forwarded as the synthesis speed.

    While the engine is still booting this returns 503 within milliseconds
    instead of blocking; that is what makes cold starts harmless.
    """
    payload: Optional[Dict[str, Any]] = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify({"ok": False, "error": "JSON object body required"}), 400

    text = payload.get("text", "")
    if not isinstance(text, str):
        return jsonify({"ok": False, "error": "text must be a string"}), 400
    text = text.strip()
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

    # Fast-fail path: the engine is not ready yet.  Never block the caller.
    # Milliseconds, not seconds: the client uses 503 to fall back to its
    # on-device voice, so this must never turn into a 55 s gateway timeout.
    if not _READY:
        if _MODEL_ERROR:
            return (
                jsonify(
                    {
                        "ok": False,
                        "error": "model_failed",
                        "detail": _MODEL_ERROR,
                    }
                ),
                500,
            )
        _start_boot()
        return (
            jsonify({"ok": False, "error": "model_loading"}),
            503,
        )

    # Compatibility mapping: one speaker (id 0).  Unknown voices are accepted
    # rather than rejected so older clients keep working.
    voice = payload.get("voice", "default")
    if not isinstance(voice, str):
        voice = str(voice)
    sid = 0

    try:
        rate = float(payload.get("rate", 1.0))
        if not np.isfinite(rate):
            rate = 1.0
    except (TypeError, ValueError):
        rate = 1.0
    speed = float(min(2.0, max(0.5, rate)))

    started = time.monotonic()
    try:
        mp3 = _EXECUTOR.submit(_synthesize, text, sid, speed).result(
            timeout=SYNTHESIS_TIMEOUT
        )
    except FutureTimeout:
        LOGGER.error("synthesis timed out after %.1fs", SYNTHESIS_TIMEOUT)
        return jsonify({"ok": False, "error": "synthesis timed out"}), 504
    except EngineUnavailable as exc:
        # The engine process died mid-request.  Report the same shape the
        # client already understands for "not usable right now" so it falls
        # back to the on-device voice instead of retrying a hard failure.
        _mark_engine_gone(str(exc))
        return jsonify({"ok": False, "error": "model_loading"}), 503
    except Exception as exc:  # noqa: BLE001 - report, never crash the worker
        LOGGER.exception("synthesis failed: %s", exc)
        return jsonify({"ok": False, "error": "synthesis failed"}), 500

    elapsed = time.monotonic() - started
    LOGGER.info(
        "tts done: chars=%d voice=%s mp3_bytes=%d elapsed=%.2fs",
        len(text),
        voice[:24],
        len(mp3),
        elapsed,
    )
    return Response(
        mp3,
        status=200,
        mimetype="audio/mpeg",
        headers={"Content-Length": str(len(mp3))},
    )


@app.errorhandler(Exception)
def _unhandled(exc: Exception) -> Response:
    """Convert any unhandled error into JSON (HTTP exceptions keep their code)."""
    if isinstance(exc, HTTPException):
        return jsonify({"ok": False, "error": exc.description}), exc.code or 500
    LOGGER.exception("unhandled error: %s", exc)
    return jsonify({"ok": False, "error": "internal server error"}), 500


# --------------------------------------------------------------------------- #
# Model acquisition
# --------------------------------------------------------------------------- #
def _size_marker(directory: str, name: str) -> str:
    return os.path.join(directory, name + ".size")


def _remove(path: str) -> None:
    try:
        if os.path.exists(path):
            os.remove(path)
    except OSError as exc:  # pragma: no cover - best effort cleanup
        LOGGER.warning("could not remove %s: %s", path, exc)


def _embedded_model_ready() -> str:
    """Return the directory holding a complete baked/mounted model, else "".

    Several layouts are probed because a COS volume mount may expose the
    configured ``SrcPath`` either flattened into ``DstPath`` or nested one level
    below it.  Every probed location is recorded in ``_EMBEDDED_PROBE`` so the
    actual layout is visible from ``/info`` without container shell access.
    """
    global _EMBEDDED_PROBE
    probed = []
    if not EMBEDDED_MODEL_DIR:
        _EMBEDDED_PROBE = probed
        return ""

    candidates = [
        EMBEDDED_MODEL_DIR,
        os.path.join(EMBEDDED_MODEL_DIR, "vits-piper-zh_CN-xiao_ya-medium"),
        os.path.join(EMBEDDED_MODEL_DIR, "tts-model", "vits-piper-zh_CN-xiao_ya-medium"),
    ]
    for candidate in candidates:
        if not os.path.isdir(candidate):
            probed.append({"dir": candidate, "state": "absent"})
            continue
        missing = [
            name
            for name in MODEL_FILES
            if not os.path.isfile(os.path.join(candidate, name))
            or os.path.getsize(os.path.join(candidate, name)) <= 0
        ]
        if missing:
            probed.append(
                {"dir": candidate, "state": "incomplete", "missing": missing[:3]}
            )
            continue
        onnx_size = os.path.getsize(os.path.join(candidate, MODEL_ONNX))
        if onnx_size < MIN_ONNX_BYTES:
            probed.append(
                {
                    "dir": candidate,
                    "state": "truncated",
                    "onnx_bytes": onnx_size,
                }
            )
            continue
        probed.append({"dir": candidate, "state": "ok", "onnx_bytes": onnx_size})
        _EMBEDDED_PROBE = probed
        LOGGER.info("using embedded model directory %s", candidate)
        return candidate

    _EMBEDDED_PROBE = probed
    LOGGER.info("no usable embedded model directory; probe=%s", probed)
    return ""


def _local_file_valid(directory: str, name: str) -> bool:
    """A cached file counts as valid only when its recorded size matches.

    ``os.path.exists`` alone is not enough: an interrupted download leaves a
    truncated file behind, and loading a truncated ``.onnx`` crashes the
    engine.  Every successful download writes a ``.size`` sidecar, so files
    without a matching sidecar are treated as untrusted and re-downloaded.
    """
    path = os.path.join(directory, name)
    marker = _size_marker(directory, name)
    if not (os.path.isfile(path) and os.path.isfile(marker)):
        return False
    try:
        actual = os.path.getsize(path)
        with open(marker, "r", encoding="utf-8") as handle:
            expected = int((handle.read() or "0").strip())
    except (OSError, ValueError):
        return False
    if expected <= 0 or actual != expected:
        LOGGER.warning(
            "cached %s rejected (on disk %d bytes, recorded %d bytes)",
            name,
            actual,
            expected,
        )
        return False
    return True


def _write_marker(directory: str, name: str, size: int) -> None:
    """Record the expected size of a verified file (see _local_file_valid)."""
    with open(_size_marker(directory, name), "w", encoding="utf-8") as handle:
        handle.write(str(size))


def _fetch_tarball(directory: str) -> bool:
    """Fetch the upstream .tar.bz2 and extract the model files it contains.

    Best effort by design: whatever the archive provides is written with a size
    marker, and the caller then downloads anything still missing from
    ``MODEL_BASE_URL``.  That keeps this an optimisation rather than a
    dependency.  Returns True when at least the main .onnx was extracted.
    """
    global _BOOT_STAGE, _BOOT_FILE, _BOOT_BYTES
    if not MODEL_TARBALL_URL:
        return False

    archive = os.path.join(directory, "_model.archive")
    _BOOT_STAGE = "downloading_tarball"
    _BOOT_FILE = os.path.basename(MODEL_TARBALL_URL)[:80]
    _BOOT_BYTES = 0
    LOGGER.info("fetching model archive: %s", MODEL_TARBALL_URL)
    started = time.monotonic()
    try:
        written = 0
        last_report = started
        with requests.get(
            MODEL_TARBALL_URL,
            stream=True,
            timeout=(15, TARBALL_TIMEOUT),
            headers=DOWNLOAD_HEADERS,
        ) as response:
            response.raise_for_status()
            with open(archive, "wb") as handle:
                for chunk in response.iter_content(chunk_size=256 * 1024):
                    if chunk:
                        handle.write(chunk)
                        written += len(chunk)
                        _BOOT_BYTES = written
                        now = time.monotonic()
                        if now - last_report >= 5.0:
                            last_report = now
                            LOGGER.info(
                                "archive progress: %d bytes in %.1fs (%.0f B/s)",
                                written,
                                now - started,
                                written / max(0.001, now - started),
                            )
        if written <= 0:
            raise RuntimeError("archive download was empty")

        _BOOT_STAGE = "extracting"
        extracted = {}
        import tarfile

        with tarfile.open(archive, "r:bz2") as tar:
            for member in tar.getmembers():
                if not member.isfile():
                    continue
                base = os.path.basename(member.name)
                if base not in MODEL_FILES or base in extracted:
                    continue
                source = tar.extractfile(member)
                if source is None:
                    continue
                target = os.path.join(directory, base)
                temp = target + ".part"
                with open(temp, "wb") as handle:
                    while True:
                        block = source.read(1024 * 1024)
                        if not block:
                            break
                        handle.write(block)
                os.replace(temp, target)
                size = os.path.getsize(target)
                if size <= 0:
                    _remove(target)
                    continue
                _write_marker(directory, base, size)
                extracted[base] = size
        LOGGER.info("archive extracted %d/%d model files in %.1fs: %s",
                    len(extracted), len(MODEL_FILES), time.monotonic() - started,
                    sorted(extracted.keys()))
        return MODEL_ONNX in extracted
    except Exception as exc:  # noqa: BLE001 - optimisation only, never fatal
        LOGGER.warning("model archive unusable (%s: %s); falling back to per-file download",
                       type(exc).__name__, str(exc)[:200])
        return False
    finally:
        _remove(archive)


def _curl_download(url: str, destination: str) -> int:
    """Download with the curl binary, returning the byte count (0 = failed).

    Deliberately a subprocess rather than an in-process loop: on a single-vCPU
    instance a Python download loop holds the GIL and starves the HTTP event
    loop, which makes the platform's health probes time out and restart the
    container mid-download.  A separate process competes for CPU normally, so
    /health keeps answering while the model arrives.
    """
    try:
        completed = subprocess.run(
            [
                "curl",
                "-fsSL",
                "--retry",
                "3",
                "--retry-delay",
                "2",
                "--connect-timeout",
                "15",
                "--max-time",
                str(int(TARBALL_TIMEOUT)),
                "--compressed",
                "-o",
                destination,
                url,
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=TARBALL_TIMEOUT + 30,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        LOGGER.warning("curl unavailable for %s: %s", url, exc)
        return 0
    if completed.returncode != 0:
        LOGGER.warning(
            "curl failed for %s (rc=%d): %s",
            url,
            completed.returncode,
            completed.stderr.decode("utf-8", errors="replace")[-300:],
        )
        return 0
    try:
        return os.path.getsize(destination)
    except OSError:
        return 0


def _download_file(directory: str, name: str) -> str:
    """Download one model file, verifying the byte count before promoting it."""
    global _BOOT_FILE, _BOOT_BYTES
    destination = os.path.join(directory, name)
    if _local_file_valid(directory, name):
        return destination

    base = MODEL_BASE_URL.rstrip("/")
    if base.endswith(".onnx"):
        base = base.rsplit("/", 1)[0]
    url = base + "/" + name
    temp = destination + ".part"
    marker = _size_marker(directory, name)

    # A rejected cache entry must not survive next to the new download.
    _remove(destination)
    _remove(marker)
    _remove(temp)

    LOGGER.info("downloading model file: %s", name)
    started = time.monotonic()
    _BOOT_FILE = name
    _BOOT_BYTES = 0

    # Preferred: out-of-process curl so /health stays responsive on 1 vCPU.
    curl_bytes = _curl_download(url, temp)
    if curl_bytes > 0:
        if name == MODEL_ONNX and curl_bytes < MIN_ONNX_BYTES:
            _remove(temp)
            raise RuntimeError(
                "model file %s is truncated (%d bytes)" % (name, curl_bytes)
            )
        os.replace(temp, destination)
        _write_marker(directory, name, curl_bytes)
        LOGGER.info(
            "downloaded model file: %s (%d bytes via curl, %.1fs)",
            name,
            curl_bytes,
            time.monotonic() - started,
        )
        return destination
    _remove(temp)

    expected = 0
    written = 0
    last_report = started
    try:
        with requests.get(
            url,
            stream=True,
            timeout=(15, DOWNLOAD_TIMEOUT),
            headers=DOWNLOAD_HEADERS,
        ) as response:
            response.raise_for_status()
            encoding = (response.headers.get("Content-Encoding") or "").strip().lower()
            header_length = (response.headers.get("Content-Length") or "").strip()
            if header_length.isdigit():
                if encoding in ("", "identity"):
                    expected = int(header_length)
                else:
                    # A compressed length says nothing about the bytes that end
                    # up on disk; fall back to the sidecar/size sanity checks.
                    LOGGER.info(
                        "%s served with Content-Encoding=%s; skipping the "
                        "Content-Length comparison",
                        name,
                        encoding,
                    )
            with open(temp, "wb") as handle:
                for chunk in response.iter_content(chunk_size=256 * 1024):
                    if chunk:
                        handle.write(chunk)
                        written += len(chunk)
                        _BOOT_BYTES = written
                        now = time.monotonic()
                        if now - last_report >= 5.0:
                            last_report = now
                            LOGGER.info(
                                "download progress %s: %d bytes in %.1fs (%.0f B/s)",
                                name,
                                written,
                                now - started,
                                written / max(0.001, now - started),
                            )
        if written <= 0:
            raise RuntimeError("downloaded file is empty: %s" % name)
        if expected and written != expected:
            raise RuntimeError(
                "incomplete download of %s: got %d of %d bytes"
                % (name, written, expected)
            )
        if name == MODEL_ONNX and written < MIN_ONNX_BYTES:
            raise RuntimeError(
                "model file %s is truncated (%d bytes)" % (name, written)
            )
        os.replace(temp, destination)
        _write_marker(directory, name, written)
        LOGGER.info(
            "downloaded model file: %s (%d bytes, %.1fs)",
            name,
            written,
            time.monotonic() - started,
        )
    except Exception:
        _remove(temp)
        _remove(destination)
        _remove(marker)
        raise
    return destination


def _benchmark_write(path: str, target_bytes: int = 4 * 1024 * 1024) -> float:
    """Return write throughput in bytes/second for ``path`` (0.0 if unusable)."""
    try:
        os.makedirs(path, exist_ok=True)
        probe = os.path.join(path, ".write_probe")
        block = b"\0" * (256 * 1024)
        written = 0
        started = time.monotonic()
        with open(probe, "wb") as handle:
            while written < target_bytes:
                handle.write(block)
                written += len(block)
            handle.flush()
            os.fsync(handle.fileno())
        elapsed = max(time.monotonic() - started, 1e-6)
        _remove(probe)
        return written / elapsed
    except OSError as exc:
        LOGGER.warning("write benchmark failed for %s: %s", path, exc)
        return 0.0


def _pick_model_dir() -> str:
    """Choose the fastest writable directory that can hold the model."""
    global _BOOT_DISK_REPORT
    if not MODEL_DIR_AUTOTUNE:
        return MODEL_DIR

    candidates = [item.strip() for item in MODEL_DIR_CANDIDATES.split(",") if item.strip()]
    report = []
    best_dir = ""
    best_speed = 0.0
    for candidate in candidates:
        try:
            os.makedirs(candidate, exist_ok=True)
            free = shutil.disk_usage(candidate).free
        except OSError as exc:
            report.append({"dir": candidate, "state": "unusable", "error": str(exc)[:80]})
            continue
        if free < MIN_FREE_BYTES:
            report.append(
                {"dir": candidate, "state": "too_small", "free_mb": round(free / 1e6)}
            )
            continue
        speed = _benchmark_write(candidate)
        report.append(
            {
                "dir": candidate,
                "state": "ok" if speed > 0 else "unwritable",
                "write_mb_s": round(speed / 1e6, 1),
            }
        )
        if speed > best_speed:
            best_speed = speed
            best_dir = candidate

    _BOOT_DISK_REPORT = report
    LOGGER.info("writable directory benchmark: %s", report)
    if best_dir:
        LOGGER.info(
            "using model directory %s (%.1f MB/s write)", best_dir, best_speed / 1e6
        )
        return best_dir
    LOGGER.warning("no candidate passed the benchmark; falling back to %s", MODEL_DIR)
    return MODEL_DIR


def _resolve_model_dir() -> str:
    """Return the directory holding a complete model, downloading if needed."""
    global _BOOT_STAGE
    _BOOT_STAGE = "checking_embedded"
    embedded = _embedded_model_ready()
    if embedded:
        return embedded
    if not MODEL_BASE_URL:
        raise RuntimeError("MODEL_BASE_URL is not configured")
    _BOOT_STAGE = "downloading"
    model_dir = _pick_model_dir()
    os.makedirs(model_dir, exist_ok=True)
    # Fast path first: one archive from a possibly much faster host.  Anything
    # missing afterwards is filled in per file from MODEL_BASE_URL.
    _fetch_tarball(model_dir)
    _BOOT_STAGE = "downloading"
    for name in MODEL_FILES:
        _download_file(model_dir, name)
    return model_dir


# --------------------------------------------------------------------------- #
# Engine worker (separate process)
# --------------------------------------------------------------------------- #
class EngineUnavailable(RuntimeError):
    """The engine process is gone or refused to start."""


def _worker_log_tail(path: str, limit: int = 400) -> str:
    """Return the tail of the worker's captured stderr, whitespace collapsed."""
    if not path:
        return ""
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            text = handle.read()
    except OSError:
        return ""
    return " ".join(text.split())[-limit:]


def _engine_generate(engine: Any, module: Any, text: str, sid: int, speed: float) -> Any:
    """Call the engine, preferring the GenerationConfig API when available."""
    if hasattr(module, "GenerationConfig"):
        try:
            generation_config = module.GenerationConfig()
            generation_config.sid = sid
            generation_config.speed = speed
            return engine.generate(text, generation_config)
        except (AttributeError, TypeError):
            pass
    return engine.generate(text, sid=sid, speed=speed)


def _worker_main(conn: Any, log_path: str, model_dir: str, num_threads: int) -> None:
    """Child process entry point: build the engine, then serve synthesis.

    Everything native happens in here.  If sherpa-onnx decides to call
    ``exit(-1)`` or the process is killed, only this child dies; its stderr has
    been redirected to ``log_path`` so the parent can quote the native error
    instead of losing it with the process.
    """
    try:
        descriptor = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
        os.dup2(descriptor, 1)
        os.dup2(descriptor, 2)
        os.close(descriptor)
    except OSError:
        pass  # keep the inherited streams; the parent still sees the exit code

    try:
        import sherpa_onnx

        conn.send({"type": "stage", "stage": "loading_engine"})
        paths = {name: os.path.join(model_dir, name) for name in MODEL_FILES}
        # NOTE: no data_dir.  sherpa-onnx >= 2.0 deprecated it (ignored, warns),
        # and 1.10 demanded espeak-ng data below it ("phontab does not exist.
        # Please check --vits-data-dir") which this image does not ship.
        # tokens/lexicon are passed explicitly instead.
        vits = sherpa_onnx.OfflineTtsVitsModelConfig(
            model=paths[MODEL_ONNX],
            tokens=paths["tokens.txt"],
            lexicon=paths["lexicon.txt"],
        )
        model_config = sherpa_onnx.OfflineTtsModelConfig(
            vits=vits,
            num_threads=num_threads,
            debug=False,
        )
        rule_fsts = ",".join(
            [paths["phone.fst"], paths["date.fst"], paths["number.fst"]]
        )
        try:
            config = sherpa_onnx.OfflineTtsConfig(
                model=model_config, rule_fsts=rule_fsts, max_num_sentences=1
            )
        except TypeError:  # pragma: no cover - older constructor signature
            config = sherpa_onnx.OfflineTtsConfig(
                model=model_config, rule_fsts=rule_fsts
            )
        engine = sherpa_onnx.OfflineTts(config)
        conn.send(
            {
                "type": "ready",
                "version": str(getattr(sherpa_onnx, "__version__", "") or ""),
            }
        )
    except BaseException as exc:  # noqa: BLE001 - report to the parent, then exit
        try:
            conn.send(
                {
                    "type": "error",
                    "detail": "%s: %s" % (type(exc).__name__, str(exc)[:300]),
                }
            )
        except Exception:  # pragma: no cover - pipe already gone
            pass
        return

    while True:
        try:
            request = conn.recv()
        except (EOFError, OSError, ValueError):
            return  # parent asked us to stop, or the pipe is gone
        if not isinstance(request, dict):
            return
        text = str(request.get("text") or "")
        sid = int(request.get("sid") or 0)
        speed = float(request.get("speed") or 1.0)
        try:
            audio = _engine_generate(engine, sherpa_onnx, text, sid, speed)
            samples = np.asarray(audio.samples, dtype=np.float32)
            samples = np.clip(samples, -1.0, 1.0)
            if samples.size == 0:
                raise RuntimeError("engine returned no audio samples")
            sample_rate = int(audio.sample_rate)
            if sample_rate <= 0:
                raise RuntimeError("engine returned an invalid sample rate")
            mp3 = _to_mp3(_to_wav(samples, sample_rate))
            conn.send({"type": "result", "ok": True, "bytes": len(mp3)})
            conn.send_bytes(mp3)
        except BaseException as exc:  # noqa: BLE001 - one bad request must not kill us
            try:
                conn.send(
                    {
                        "type": "result",
                        "ok": False,
                        "error": "%s: %s" % (type(exc).__name__, str(exc)[:200]),
                    }
                )
            except Exception:  # pragma: no cover - pipe already gone
                return


def _stop_worker() -> None:
    """Ask the worker to exit, then make sure it is really gone."""
    global _WORKER, _WORKER_CONN
    conn, process = _WORKER_CONN, _WORKER
    _WORKER_CONN = None
    _WORKER = None
    if conn is not None:
        try:
            conn.send(None)  # None == graceful shutdown for the recv loop
        except Exception:  # noqa: BLE001 - already dead
            pass
        try:
            conn.close()
        except Exception:  # noqa: BLE001 - already closed
            pass
    if process is not None:
        try:
            process.join(timeout=3.0)
            if process.is_alive():
                process.terminate()
                process.join(timeout=2.0)
        except Exception:  # noqa: BLE001 - best-effort teardown
            LOGGER.warning("could not stop the engine worker cleanly")


def _spawn_worker(model_dir: str) -> None:
    """Start a fresh engine process, replacing any previous one."""
    global _WORKER, _WORKER_CONN, _WORKER_LOG_PATH, _WORKER_VERSION, _READY
    _stop_worker()
    _READY = False
    _WORKER_VERSION = ""
    _WORKER_LOG_PATH = WORKER_LOG
    try:
        os.makedirs(os.path.dirname(_WORKER_LOG_PATH) or "/tmp", exist_ok=True)
        with open(_WORKER_LOG_PATH, "w", encoding="utf-8"):
            pass  # truncate: we only want the current attempt's stderr
    except OSError as exc:
        LOGGER.warning("cannot reset worker log %s: %s", _WORKER_LOG_PATH, exc)

    try:
        context = multiprocessing.get_context(WORKER_START_METHOD)
    except ValueError:  # pragma: no cover - e.g. "fork" has no Windows support
        context = multiprocessing.get_context()
    parent_conn, child_conn = context.Pipe(duplex=True)
    process = context.Process(
        target=_worker_main,
        args=(child_conn, _WORKER_LOG_PATH, model_dir, NUM_THREADS),
        name="tts-engine",
        daemon=True,
    )
    process.start()
    child_conn.close()
    _WORKER = process
    _WORKER_CONN = parent_conn
    LOGGER.info("engine worker started (pid=%s)", process.pid)


def _await_worker_ready(deadline: float) -> None:
    """Block until the worker reports ready; raise if it errors or dies."""
    global _WORKER_VERSION, _BOOT_STAGE
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise EngineUnavailable("engine worker did not become ready in time")
        with _PIPE_LOCK:
            conn, process = _WORKER_CONN, _WORKER
            if conn is None or process is None:
                raise EngineUnavailable("engine worker is not running")
            try:
                if not conn.poll(min(remaining, 5.0)):
                    if not process.is_alive():
                        raise EngineUnavailable("engine worker exited during boot")
                    continue
                message = conn.recv()
            except (EOFError, OSError, ValueError):
                raise EngineUnavailable("engine worker exited during boot")
        if not isinstance(message, dict):
            continue
        kind = message.get("type")
        if kind == "stage":
            _BOOT_STAGE = str(message.get("stage") or _BOOT_STAGE)
        elif kind == "ready":
            _WORKER_VERSION = str(message.get("version") or "")
            return
        elif kind == "error":
            raise RuntimeError(str(message.get("detail") or "engine worker failed"))


def _describe_failure(exc: BaseException) -> str:
    """One-line failure reason, quoting the worker's captured native stderr.

    This is what turns a silent ``exit(-1)`` from C++ into a readable
    ``ReadTokens:81 Error when reading tokens at Line zh 18`` in /info.
    """
    detail = "%s: %s" % (type(exc).__name__, str(exc)[:200])
    tail = _worker_log_tail(_WORKER_LOG_PATH, 400)
    if tail:
        detail = "%s | worker_stderr: %s" % (detail, tail)
    return detail[:900]


def _mark_engine_gone(reason: str) -> None:
    """The engine process vanished mid-request: degrade to not-ready and retry."""
    global _READY, _WORKER_ERROR, _BOOT_STAGE
    _READY = False
    _WORKER_ERROR = _describe_failure(EngineUnavailable(reason))
    _BOOT_STAGE = "worker_died"
    LOGGER.error("engine worker lost: %s", _WORKER_ERROR)
    _stop_worker()
    if _BOOT_ATTEMPTS < BOOT_MAX_ATTEMPTS:
        _schedule_retry()


def _boot() -> None:
    """Background bootstrap: download (parent), build the engine (child).

    Never raises and never leaves the state ambiguous: ``_BOOT_FINISHED_AT`` is
    written in a ``finally`` block, so a failed attempt is distinguishable from
    an attempt that is still running -- the exact distinction that was missing
    when the native library killed the whole process.
    """
    global _MODEL_ERROR, _WORKER_ERROR, _BOOT_STAGE, _BOOT_FINISHED_AT
    global _BOOT_ATTEMPTS, _MODEL_DIR_USED, _READY, _BOOT_RUNNING
    started = time.monotonic()
    try:
        _BOOT_ATTEMPTS += 1
        _BOOT_STAGE = "checking_embedded"
        model_dir = _resolve_model_dir()
        _MODEL_DIR_USED = model_dir
        _BOOT_STAGE = "starting_worker"
        _spawn_worker(model_dir)
        _await_worker_ready(started + BOOT_TIMEOUT)
        _READY = True
        _MODEL_ERROR = ""
        _WORKER_ERROR = ""
        _BOOT_STAGE = "ready"
        LOGGER.info(
            "engine ready in %.1fs (sherpa-onnx %s, attempt %d)",
            time.monotonic() - started,
            _WORKER_VERSION or "?",
            _BOOT_ATTEMPTS,
        )
    except BaseException as exc:  # noqa: BLE001 - must never escape the thread
        _READY = False
        _stop_worker()
        _MODEL_ERROR = _describe_failure(exc)
        _BOOT_STAGE = "failed"
        LOGGER.error(
            "model bootstrap failed (attempt %d/%d): %s",
            _BOOT_ATTEMPTS,
            BOOT_MAX_ATTEMPTS,
            _MODEL_ERROR,
        )
        if _BOOT_ATTEMPTS < BOOT_MAX_ATTEMPTS:
            _schedule_retry()
    finally:
        _BOOT_FINISHED_AT = time.monotonic() - started
        _BOOT_RUNNING = False


def _schedule_retry() -> None:
    """Re-run the bootstrap later, a bounded number of times."""
    global _BOOT_STARTED
    with _BOOT_LOCK:
        _BOOT_STARTED = False
    timer = threading.Timer(BOOT_RETRY_DELAY, _retry_boot)
    timer.daemon = True
    timer.start()
    LOGGER.info(
        "boot retry scheduled in %.0fs (next attempt %d/%d)",
        BOOT_RETRY_DELAY,
        _BOOT_ATTEMPTS + 1,
        BOOT_MAX_ATTEMPTS,
    )


def _retry_boot() -> None:
    """Timer callback: clear the previous error and try once more."""
    global _MODEL_ERROR
    if _READY or _BOOT_ATTEMPTS >= BOOT_MAX_ATTEMPTS:
        return
    _MODEL_ERROR = ""
    _start_boot()


def _start_boot(force: bool = False) -> bool:
    """Start the background bootstrap once (idempotent). Returns True if started."""
    global _BOOT_STARTED, _BOOT_RUNNING, _MODEL_ERROR, _BOOT_STAGE, _BOOT_T0
    global _BOOT_ATTEMPTS
    with _BOOT_LOCK:
        if _READY:
            return False
        # One attempt at a time: two concurrent bootstraps would fight over the
        # same model directory and over _MODEL_ERROR.
        if _BOOT_RUNNING:
            return False
        if _BOOT_STARTED and not force:
            return False
        if not force and _BOOT_ATTEMPTS >= BOOT_MAX_ATTEMPTS:
            return False
        if force:
            _MODEL_ERROR = ""
            _BOOT_ATTEMPTS = 0
        _BOOT_STARTED = True
        _BOOT_RUNNING = True
        _BOOT_T0 = time.monotonic()
        _BOOT_STAGE = "starting"
    threading.Thread(target=_boot, name="model-boot", daemon=True).start()
    return True


# --------------------------------------------------------------------------- #
# Synthesis
# --------------------------------------------------------------------------- #
def _worker_synthesize(text: str, sid: int, speed: float) -> bytes:
    """Ask the engine process for an MP3.

    Raises ``EngineUnavailable`` when the process is gone (so the caller can
    degrade instead of retrying a hard failure) and ``RuntimeError`` for a
    synthesis error reported by the worker.
    """
    with _GENERATE_LOCK:
        with _PIPE_LOCK:
            conn, process = _WORKER_CONN, _WORKER
            if conn is None or process is None or not process.is_alive():
                raise EngineUnavailable("engine worker is not running")
            try:
                conn.send(
                    {"op": "synth", "text": text, "sid": sid, "speed": speed}
                )
            except (EOFError, OSError, ValueError):
                raise EngineUnavailable("engine worker stopped accepting requests")
            deadline = time.monotonic() + SYNTHESIS_TIMEOUT
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise RuntimeError("engine worker timed out")
                try:
                    if not conn.poll(min(remaining, 1.0)):
                        if not process.is_alive():
                            raise EngineUnavailable(
                                "engine worker exited during synthesis"
                            )
                        continue
                    message = conn.recv()
                except (EOFError, OSError, ValueError):
                    raise EngineUnavailable("engine worker exited during synthesis")
                if not isinstance(message, dict) or message.get("type") != "result":
                    continue
                if not message.get("ok"):
                    raise RuntimeError(
                        str(message.get("error") or "synthesis failed")
                    )
                try:
                    return conn.recv_bytes()
                except (EOFError, OSError, ValueError):
                    raise EngineUnavailable("engine worker exited during synthesis")


def _to_wav(samples: Any, sample_rate: int) -> bytes:
    """Encode float32 engine output as 16-bit mono PCM WAV bytes."""
    pcm = np.asarray(samples, dtype=np.float32)
    pcm = np.clip(pcm, -1.0, 1.0)
    pcm = (pcm * 32767.0).astype("<i2")
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as wave_file:
        wave_file.setnchannels(1)
        wave_file.setsampwidth(2)
        wave_file.setframerate(int(sample_rate))
        wave_file.writeframes(pcm.tobytes())
    return buffer.getvalue()


def _to_mp3(wav_data: bytes) -> bytes:
    """Transcode WAV to 64 kbps mono MP3 with ffmpeg, without touching disk."""
    command = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "wav",
        "-i",
        "pipe:0",
        "-vn",
        "-ac",
        "1",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "64k",
        "-f",
        "mp3",
        "pipe:1",
    ]
    completed = subprocess.run(
        command,
        input=wav_data,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=FFMPEG_TIMEOUT,
        check=False,
    )
    if completed.returncode != 0:
        detail = completed.stderr.decode("utf-8", errors="replace")[-500:]
        LOGGER.error("ffmpeg failed (%d): %s", completed.returncode, detail)
        raise RuntimeError("ffmpeg transcoding failed")
    if not completed.stdout:
        raise RuntimeError("ffmpeg produced an empty MP3")
    return completed.stdout


def _synthesize(text: str, sid: int, speed: float) -> bytes:
    """Full synthesis pipeline: engine process -> WAV -> MP3."""
    return _worker_synthesize(text, sid, speed)


def main() -> None:
    """Start the HTTP server on the port injected by CloudRun."""
    LOGGER.info("starting TalkGhost TTS service on port %d", PORT)
    LOGGER.info(
        "model config: embedded=%s runtime_dir=%s base_url=%s",
        EMBEDDED_MODEL_DIR,
        MODEL_DIR,
        "set" if MODEL_BASE_URL else "missing",
    )
    # Kick the engine bootstrap immediately: the server must answer /health
    # while the model is still loading.
    _start_boot()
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
