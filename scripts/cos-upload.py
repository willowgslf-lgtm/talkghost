#!/usr/bin/env python3
"""COS 上传助手（腾讯云对象存储，签名 v5）。

用途：把构建产物推到 App 内更新源用的 COS 路径。
密钥不落盘，从环境变量读取：

    COS_SID   SecretId
    COS_SKEY  SecretKey

用法：
    # 只打印可直接执行的 curl 命令（推荐，大文件走 curl 流式上传，不整块进内存）
    python scripts/cos-upload.py sign <本地文件> <对象key>
    python scripts/cos-upload.py sign <本地文件> <对象key> --content-type application/json

    # 直接用 python 上传（小文件方便，大文件不推荐）
    python scripts/cos-upload.py put <本地文件> <对象key> [--content-type ...]

默认桶/区域：willow-1540374946 / ap-nanjing，可用 COS_BUCKET / COS_REGION 覆盖。
"""
import hashlib
import hmac
import os
import sys
import time
import urllib.parse
import urllib.request

BUCKET = os.environ.get("COS_BUCKET", "willow-1540374946")
REGION = os.environ.get("COS_REGION", "ap-nanjing")
HOST = f"{BUCKET}.cos.{REGION}.myqcloud.com"


def _quote_path(key: str) -> str:
    """对象 path：保留分隔符 /，其余按 RFC3986 编码。"""
    return "/" + "/".join(urllib.parse.quote(seg, safe="") for seg in key.split("/"))


def sign(method: str, key: str, content_type: str = "application/octet-stream") -> dict:
    sid = os.environ.get("COS_SID") or ""
    skey = os.environ.get("COS_SKEY") or ""
    if not sid or not skey:
        raise SystemExit("缺少 COS_SID / COS_SKEY 环境变量")

    start = int(time.time()) - 60
    end = start + 3600
    key_time = f"{start};{end}"
    sign_key = hmac.new(skey.encode(), key_time.encode(), hashlib.sha1).hexdigest()

    path = _quote_path(key)
    headers = {"host": HOST}
    header_list = ";".join(sorted(headers))
    header_str = "&".join(
        f"{k}={urllib.parse.quote(headers[k], safe='')}" for k in sorted(headers)
    )
    http_string = f"{method.lower()}\n{path}\n\n{header_str}\n"
    string_to_sign = (
        f"sha1\n{key_time}\n{hashlib.sha1(http_string.encode()).hexdigest()}\n"
    )
    signature = hmac.new(
        sign_key.encode(), string_to_sign.encode(), hashlib.sha1
    ).hexdigest()
    authorization = (
        f"q-sign-algorithm=sha1&q-ak={sid}&q-sign-time={key_time}"
        f"&q-key-time={key_time}&q-header-list={header_list}"
        f"&q-url-param-list=&q-signature={signature}"
    )
    return {
        "url": f"https://{HOST}{path}",
        "authorization": authorization,
        "content_type": content_type,
    }


def main() -> int:
    if len(sys.argv) < 4:
        print(__doc__)
        return 2
    action, local, key = sys.argv[1], sys.argv[2], sys.argv[3]
    content_type = "application/octet-stream"
    if "--content-type" in sys.argv:
        content_type = sys.argv[sys.argv.index("--content-type") + 1]

    info = sign("put", key, content_type)

    if action == "sign":
        print(f"curl -sS -X PUT -T '{local}' \\")
        print(f"  -H 'Authorization: {info['authorization']}' \\")
        print(f"  -H 'Content-Type: {info['content_type']}' \\")
        print(f"  '{info['url']}' --write-out '%{{http_code}}'")
        return 0

    if action == "put":
        size = os.path.getsize(local)
        req = urllib.request.Request(info["url"], method="PUT", data=open(local, "rb"))
        req.add_header("Authorization", info["authorization"])
        req.add_header("Content-Type", info["content_type"])
        req.add_header("Content-Length", str(size))
        with urllib.request.urlopen(req, timeout=600) as resp:
            print(f"HTTP {resp.status} <- {info['url']} ({size} bytes)")
        return 0

    print(__doc__)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
