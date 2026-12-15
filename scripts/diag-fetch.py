#!/usr/bin/env python3
"""诊断日志取回工具（COS v5 签名，只读）。

用户点 App 内「一键上报」后，日志经 POST /api/diag 落到私有目录
``talkghost/diag/<traceId>.json``，回执短哈希 = ``sha256(objectKey)[:10]``。
本脚本按回执/ traceId 把日志取回并格式化打印，不依赖任何服务端索引表。

凭据只从环境变量或命令行参数读取，绝不写入本文件：

    COS_DIAG_SID / COS_DIAG_SKEY   （优先，开发侧只读子账号）
    COS_SID / COS_SKEY             （兼容 cos-upload.py / server.py）
    --sid / --skey                 （临时传参，注意 shell 历史）

用法：
    python scripts/diag-fetch.py --receipt a1b2c3d4e5
    python scripts/diag-fetch.py --trace tg31-20260107143012-30100-9f3c
    python scripts/diag-fetch.py --list 20
    python scripts/diag-fetch.py --receipt a1b2c3d4e5 --out /tmp/diag.json

可选：把环境变量写进 scripts/diag-fetch.env（已 .gitignore），本脚本会自动加载。
"""
from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import os
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Tuple

BUCKET = os.environ.get("COS_BUCKET", "willow-1540374946")
REGION = os.environ.get("COS_REGION", "ap-nanjing")
HOST = f"{BUCKET}.cos.{REGION}.myqcloud.com"
DEFAULT_PREFIX = "talkghost/diag/"
ENV_FILE = Path(__file__).resolve().parent / "diag-fetch.env"


def load_env_file(path: Path = ENV_FILE) -> None:
    """加载本地 KEY=VALUE 环境变量文件（只填未设置的变量，不覆盖真实环境）。"""
    if not path.is_file():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


def credentials(args: argparse.Namespace) -> Tuple[str, str]:
    """按命令行 > 专用环境变量 > 通用环境变量的顺序取凭据。"""
    sid = args.sid or os.environ.get("COS_DIAG_SID") or os.environ.get("COS_SID") or ""
    skey = args.skey or os.environ.get("COS_DIAG_SKEY") or os.environ.get("COS_SKEY") or ""
    if not sid or not skey:
        raise SystemExit(
            "缺少取回凭据：请设置 COS_DIAG_SID / COS_DIAG_SKEY "
            "（或 COS_SID / COS_SKEY），也可用 --sid/--skey 传入。"
        )
    return sid, skey


def quote_path(key: str) -> str:
    """对象 path：保留 '/' 分隔符，其余按 RFC3986 编码。"""
    return "/" + "/".join(urllib.parse.quote(seg, safe="") for seg in key.split("/"))


def cos_sign(
    method: str,
    sid: str,
    skey: str,
    key: str,
    params: Optional[Dict[str, str]] = None,
) -> Tuple[str, str]:
    """生成 COS v5 签名，返回 (Authorization, 完整请求 URL)。

    与 scripts/cos-upload.py:38-72 同一套算法，额外支持 GET ListObjects 的
    query string（q-url-param-list），host 是唯一参与签名的头部。
    """
    start = int(time.time()) - 60
    end = start + 3600
    key_time = f"{start};{end}"
    sign_key = hmac.new(skey.encode(), key_time.encode(), hashlib.sha1).hexdigest()

    path = quote_path(key)
    pairs: List[Tuple[str, str]] = sorted(
        (str(k).lower(), str(v)) for k, v in (params or {}).items()
    )
    param_list = ";".join(k for k, _ in pairs)
    http_parameters = "&".join(
        f"{urllib.parse.quote(k, safe='')}={urllib.parse.quote(v, safe='')}"
        for k, v in pairs
    )
    header_str = "host=" + urllib.parse.quote(HOST, safe="")
    http_string = f"{method.lower()}\n{path}\n{http_parameters}\n{header_str}\n"
    string_to_sign = (
        f"sha1\n{key_time}\n{hashlib.sha1(http_string.encode()).hexdigest()}\n"
    )
    signature = hmac.new(
        sign_key.encode(), string_to_sign.encode(), hashlib.sha1
    ).hexdigest()
    authorization = (
        f"q-sign-algorithm=sha1&q-ak={sid}&q-sign-time={key_time}"
        f"&q-key-time={key_time}&q-header-list=host"
        f"&q-url-param-list={param_list}&q-signature={signature}"
    )
    query = urllib.parse.urlencode(pairs)
    url = f"https://{HOST}{path}" + (f"?{query}" if query else "")
    return authorization, url


def request(
    method: str,
    sid: str,
    skey: str,
    key: str,
    params: Optional[Dict[str, str]] = None,
) -> bytes:
    """发起一次已签名的 COS 请求，失败时输出精简错误（不回显凭据）。"""
    authorization, url = cos_sign(method, sid, skey, key, params)
    req = urllib.request.Request(url, method=method)
    req.add_header("Authorization", authorization)
    req.add_header("Host", HOST)
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return resp.read()
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")[:300]
        raise SystemExit(f"COS HTTP {exc.code}: {detail}") from exc
    except urllib.error.URLError as exc:
        raise SystemExit(f"网络错误：{exc.reason}") from exc


def list_objects(sid: str, skey: str, prefix: str, limit: int = 1000) -> List[dict]:
    """列举前缀下的对象；COS ListObjects 单页上限 1000。"""
    xml = request(
        "GET", sid, skey, "", {"prefix": prefix, "max-keys": str(limit)}
    ).decode("utf-8", "replace")
    import xml.etree.ElementTree as ET

    try:
        root = ET.fromstring(xml)
    except ET.ParseError as exc:
        raise SystemExit(f"无法解析 COS 列表响应：{exc}") from exc
    results: List[dict] = []
    for item in root.findall("Contents"):
        key = item.findtext("Key") or ""
        results.append(
            {
                "key": key,
                "size": int(item.findtext("Size") or 0),
                "modified": item.findtext("LastModified") or "",
                "receipt": hashlib.sha256(key.encode("utf-8")).hexdigest()[:10],
            }
        )
    results.sort(key=lambda row: row["modified"], reverse=True)
    return results


def fetch_object(sid: str, skey: str, key: str) -> bytes:
    """下载单个私有对象。"""
    return request("GET", sid, skey, key)


def print_report(raw: bytes, key: str, out: Optional[str]) -> None:
    """按 JSON 格式化打印日志；--out 指定时另存一份。"""
    text = raw.decode("utf-8", "replace")
    try:
        pretty = json.dumps(json.loads(text), ensure_ascii=False, indent=2)
    except (ValueError, TypeError):
        pretty = text
    print(f"--- {key} ({len(raw)} bytes) ---")
    # 主动上报会带 network.publicIp；单独摘一行便于快速核对，完整 JSON 仍照常打印。
    try:
        obj = json.loads(text)
    except (ValueError, TypeError):
        obj = None
    network = obj.get("network") if isinstance(obj, dict) else None
    if isinstance(network, dict) and network.get("publicIp"):
        print(f"network.publicIp: {network.get('publicIp')}")
    print(pretty)
    if out:
        target = Path(out)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(raw)
        print(f"--- 原始内容已保存：{target} ---", file=sys.stderr)


def print_list(rows: Iterable[dict], limit: int) -> None:
    """打印对象清单：时间、回执短哈希、大小、key。"""
    shown = list(rows)[:limit]
    if not shown:
        print("该前缀下没有对象。")
        return
    print(f"{'LastModified':<22} {'Receipt':<10} {'Bytes':>8}  Key")
    for row in shown:
        print(
            f"{row['modified'][:19]:<22} {row['receipt']:<10} "
            f"{row['size']:>8}  {row['key']}"
        )


def parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="按回执短哈希/traceId 取回 COS 诊断日志")
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--receipt", help="10 位短哈希（sha256(objectKey)[:10]）")
    action.add_argument("--trace", help="完整 traceId，直接取 talkghost/diag/<traceId>.json")
    action.add_argument("--list", type=int, metavar="N", help="列出最近 N 份日志的清单")
    parser.add_argument("--prefix", default=DEFAULT_PREFIX, help="对象前缀（默认 talkghost/diag/）")
    parser.add_argument("--bucket", default=BUCKET, help="COS 桶名")
    parser.add_argument("--region", default=REGION, help="COS 区域")
    parser.add_argument("--sid", default="", help="SecretId（也可由环境变量提供）")
    parser.add_argument("--skey", default="", help="SecretKey（也可由环境变量提供）")
    parser.add_argument("--out", default="", help="额外保存原始 JSON 到本地文件")
    return parser.parse_args(argv)


def main(argv: Optional[List[str]] = None) -> int:
    load_env_file()
    args = parse_args(argv)
    global HOST
    HOST = f"{args.bucket}.cos.{args.region}.myqcloud.com"
    sid, skey = credentials(args)

    if args.list is not None:
        if args.list < 1:
            raise SystemExit("--list 必须大于 0")
        print_list(list_objects(sid, skey, args.prefix), args.list)
        return 0

    if args.trace:
        key = f"{args.prefix}{args.trace}.json"
    else:
        receipt = args.receipt.strip().lower()
        if len(receipt) != 10 or any(c not in "0123456789abcdef" for c in receipt):
            raise SystemExit("--receipt 必须是 10 位小写 hex（可大写输入，自动转小写）")
        rows = list_objects(sid, skey, args.prefix)
        matches = [row for row in rows if row["receipt"] == receipt]
        if not matches:
            print(f"未找到回执 {receipt}，当前前缀下共 {len(rows)} 份日志：", file=sys.stderr)
            print_list(rows, 20)
            return 1
        if len(matches) > 1:
            print(f"警告：回执命中 {len(matches)} 个对象，逐一打印：", file=sys.stderr)
        for row in matches:
            print_report(fetch_object(sid, skey, row["key"]), row["key"], args.out)
        return 0

    print_report(fetch_object(sid, skey, key), key, args.out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
