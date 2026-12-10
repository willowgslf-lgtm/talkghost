#!/usr/bin/env python3
"""云端出包完成后，把 APK 与 version.json 同步到 COS 更新源。

用法（在本机执行，密钥从环境变量或 ~/.workbuddy/cos-diag.env 读取）：
    python scripts/publish-release.py

不打印任何密钥。只写 talkghost/update/* 两个对象。
"""
from __future__ import annotations

import json
import os
import sys
import urllib.request
from pathlib import Path

BASE = Path(__file__).resolve().parents[1]
ENV = Path.home() / ".workbuddy" / "cos-diag.env"
if ENV.exists():
    for line in ENV.read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.strip().startswith("#"):
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip())

sys.path.insert(0, str(BASE / "scripts"))
import cos_upload  # type: ignore  # noqa: E402

VERSION = "3.1.0"
CODE = 30100
APK = BASE / "dist" / "apk" / f"talkghost-{VERSION}.apk"
VERSION_JSON = BASE / "update" / "version.json"


def put(local: Path, key: str) -> None:
    info = cos_upload.sign("put", key, "application/octet-stream")
    data = local.read_bytes()
    req = urllib.request.Request(info["url"], method="PUT", data=data)
    req.add_header("Authorization", info["authorization"])
    req.add_header("Content-Type", info["content_type"])
    req.add_header("Content-Length", str(len(data)))
    with urllib.request.urlopen(req, timeout=600) as resp:
        if resp.status // 100 != 2:
            raise RuntimeError(f"HTTP {resp.status} for {key}")
    print(f"OK {key} ({len(data)} bytes)")


def main() -> int:
    if not APK.exists():
        print(f"APK 不存在：{APK} —— 请先等 GitHub Actions 出包并下载到该路径")
        return 1
    payload = json.loads(VERSION_JSON.read_text(encoding="utf-8"))
    payload["version"] = VERSION
    payload["versionCode"] = CODE
    payload["size"] = APK.stat().st_size
    payload["apkUrl"] = (
        "https://willow-1540374946.cos.ap-nanjing.myqcloud.com/"
        "talkghost/update/app-3.1.0.bin"
    )
    payload.setdefault("changelog", []).insert(0, "3.1.0：FB 信息流 / 统一发帖 / 评论补全 / 徽章逐色 / 诊断日志 / 新开屏动画")
    VERSION_JSON.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline=""
    )

    put(APK, "talkghost/update/app-3.1.0.bin")
    put(APK, f"talkghost/update/talkghost-{VERSION}.apk")
    put(VERSION_JSON, "talkghost/update/version.json")
    print("RELEASE SYNC OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
