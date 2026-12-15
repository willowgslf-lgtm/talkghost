"""回归：/api/call 归一不得把业务状态字符串（status:"publish"）当接口失败。

背景（2026-12-15）：站点 getDataByTopicId 的真实返回体带 `status:"publish"`
（帖子发布状态），旧判定 `body.get("status") not in (None, 0, 200)` 把它误判成
HTTP 业务失败 → 前端拿不到详情，表现为「部分评论跳不动 / 回复入口异常」。

本脚本：
  1. 用 2026-12-15 curl 站点得到的真实响应体（tests/fixtures/getDataByTopicId_131687.json）
     跑 before/after 差分：旧逻辑 ok=False，修复后 ok=True；
  2. 双向断言：数字错误码 / errors / 错误态字符串 / auth 仍然 ok=False，
     其它业务字符串、无 status、空数组仍 ok=True；
  3. 同时校验 Router.kt 的镜像判定规则已落地（纯文本检查，Kotlin 单测另行执行）。

运行：python tests/circle_detail_normalization_check.py
"""
from __future__ import annotations

import importlib.util
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIXTURE = Path(__file__).resolve().parent / "fixtures" / "getDataByTopicId_131687.json"
ROUTER_KT = ROOT / "android" / "app" / "src" / "main" / "java" / "com" / "talkghost" / "reader" / "proxy" / "Router.kt"


def load_server():
    """以模块方式加载 server.py（不触发 main()）。"""
    spec = importlib.util.spec_from_file_location("tg_server_under_test", ROOT / "server.py")
    if spec is None or spec.loader is None:
        raise RuntimeError("无法加载 server.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def old_normalize_ok(payload: object) -> bool:
    """修复前的 status 判定（仅复现 bug 用，勿在产品代码中使用）。"""
    ok = True
    if isinstance(payload, dict) and payload.get("status") not in (None, 0, 200):
        ok = False
    if isinstance(payload, dict) and payload.get("errors"):
        ok = False
    return ok


def check(label: str, payload: object, expected_ok: bool, server, expected_reason: str = "") -> dict:
    """跑一次新归一并断言 ok / reason，返回输出体供打印证据。"""
    out = server.normalize_call_result(200, payload, has_token=True, endpoint="getDataByTopicId")
    assert out["ok"] is expected_ok, f"{label}: ok={out['ok']}，期望 {expected_ok}；实际 {out}"
    if expected_reason:
        assert out.get("reason") == expected_reason, f"{label}: reason={out.get('reason')}，期望 {expected_reason}"
    print(f"  {label:<26} payload={json.dumps(payload, ensure_ascii=False)[:110]} -> out={json.dumps(out, ensure_ascii=False)[:180]}")
    return out


def main() -> int:
    server = load_server()
    real = json.loads(FIXTURE.read_text(encoding="utf-8"))

    print("== 真实数据 before/after 差分（getDataByTopicId topic_id=131687）==")
    before = old_normalize_ok(real)
    after = server.normalize_call_result(200, real, has_token=True, endpoint="getDataByTopicId")
    print(f"  BEFORE(old status rule): ok={before}")
    # 代理特判：完整话题再包一层 data；前端 api.js 会再解一层 body.data，
    # 最终 pickDetail 拿到的才是含 topic_id/title/content 的话题对象。
    detail = after["data"]["data"]
    print(f"  AFTER (new normalize)  : ok={after['ok']} status={after['status']} "
          f"topic_id={detail.get('topic_id')} title={detail.get('title')} "
          f"data_keys={list(after['data'])}")
    assert before is False, "旧逻辑必须复现 ok=false（否则本用例失去差分意义）"
    assert after["ok"] is True, "修复后真实详情必须 ok=true"
    assert detail["status"] == "publish"
    assert detail["topic_id"] == 131687
    assert detail["meta"]["comment"], "完整业务字段必须原样透传"

    print("== 业务状态字符串 / 无状态码 / 空数组：应 ok=true ==")
    for value in ("publish", "draft", "future", "private", "normal", "0", "200", "  "):
        check(f"status={value!r}", {"status": value, "topic_id": "1"}, True, server)
    check("无 status 字段", {"topic_id": "1", "title": "正常业务体"}, True, server)
    check("空数组（id 不存在）", [], True, server)

    print("== 真失败仍 ok=false ==")
    check("数字 500", {"status": 500, "message": "站点异常"}, False, server)
    check("数字串 '500'", {"status": "500", "message": "站点异常"}, False, server)
    check("字符串 error", {"status": "error", "message": "站点异常"}, False, server)
    check("字符串 FAIL(大写)", {"status": "FAIL", "message": "站点异常"}, False, server)
    check("errors 字段", {"errors": {"topic": "bad"}, "message": "参数错误"}, False, server)

    print("== auth / forbidden 归一照旧（classify_site_error 不动）==")
    # 站点 token 过期典型体：外层无 status，内层 data.status=403；必须仍是 auth。
    expired = {"code": "comment_error", "message": "登录已过期，请重新登录", "data": {"status": 403}}
    out = server.normalize_call_result(403, expired, has_token=True, endpoint="getDataByTopicId")
    assert out["ok"] is False and out["reason"] == "auth", f"真过期必须仍判 auth，实际 {out}"
    print(f"  真过期(token)              -> {json.dumps(out, ensure_ascii=False)}")
    out_anon = server.normalize_call_result(403, expired, has_token=False, endpoint="getDataByTopicId")
    assert out_anon["ok"] is False and out_anon.get("reason") != "auth", f"匿名不得被登出，实际 {out_anon}"
    print(f"  真过期(匿名)              -> {json.dumps(out_anon, ensure_ascii=False)}")

    print("== Kotlin 镜像落地检查 ==")
    kt = ROUTER_KT.read_text(encoding="utf-8")
    assert "private fun siteStatusIsFailure" in kt, "Kotlin 缺少镜像判定函数"
    assert "SITE_NUMERIC_STATUS_RE" in kt and "SITE_ERROR_STATUS_WORDS" in kt, "Kotlin 缺少状态码常量"
    assert 'body.get("status") not in (None, 0, 200)' not in (ROOT / "server.py").read_text(encoding="utf-8"), \
        "server.py 旧判定仍残留"
    # 规则表与 server.py 必须一致：明确错误态字符串集合不得包含业务状态值。
    assert server._SITE_ERROR_STATUS_WORDS.isdisjoint({"publish", "draft", "future", "private", "normal"})
    assert re.fullmatch(r"[+-]?\d+(?:\.\d+)?", "500")
    print("  Kotlin/Router.kt 镜像函数与常量存在；server.py 旧判定已移除；错误态词表未误收业务状态。")

    print("\nRESULT: PASS（真实详情 before ok=false → after ok=true；真失败与鉴权语义零回归）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
