"""独立验证返工指令的过滤契约。

背景（用户报障）：审核 AI（独立验证器）打回工作 AI 的返工指令
`continue_prompt` 以 user 角色写进消息列表，但它不以任何已知内部前缀开头，
于是历史渲染时漏过所有过滤，被画成一条「用户从没说过」的用户气泡。

修复后的契约：
  1. `_build_result` 对 fail 的两种情况（缺口不在原文 / 缺口已在原文）都保证
     `continue_prompt` 以「[独立验证未通过]」开头。
  2. `is_internal_notice` 把「[独立验证未通过]」前缀登记为内部注入。
  3. `_history_payload`（界面历史裁剪）据此整条过滤掉返工指令。
"""

import pytest

from narnat_agent.config.defaults import is_internal_notice
from narnat_agent.core.goal_verifier import _build_result
from narnat_agent.rpc.server import _history_payload


# ── 1. is_internal_notice 识别 ──

def test_internal_notice_recognizes_verify_prompt():
    assert is_internal_notice("[独立验证未通过]以下要求缺少可核实证据：\n- a.py 未改")


def test_internal_notice_recognizes_verify_prompt_with_space():
    # 补前缀的那一支是「[独立验证未通过] + 空格 + 原文」
    assert is_internal_notice("[独立验证未通过] a.py 未修改，请立即修改。")


def test_internal_notice_still_rejects_ordinary_message():
    # 用户消息只是「包含」该短语、而非「以它开头」时不能误杀
    assert not is_internal_notice("请帮我看看 [独立验证未通过] 这个标记是什么意思")


def test_internal_notice_still_rejects_other_markers():
    assert is_internal_notice("[系统提醒] 请简洁")
    assert is_internal_notice("[]对话历史过长已自动压缩")


# ── 2. _build_result 前缀契约 ──

def test_build_result_fail_gaps_missing_gets_head_prefix():
    parsed = {
        "verdict": "fail",
        "gaps": ["a.py 未修改"],
        "continue_prompt": "请修改 a.py 并重新验证。",
        "summary": "未通过：1 项证据不足",
    }
    r = _build_result(parsed)
    assert r.verdict == "fail"
    assert r.continue_prompt.startswith("[独立验证未通过]")
    assert "GoalComplete" in r.continue_prompt
    assert "a.py 未修改" in r.continue_prompt


def test_build_result_fail_gaps_present_gets_prefix_added():
    # 缺口文本已在验证器原文里 → 不补 head，但必须补上前缀
    parsed = {
        "verdict": "fail",
        "gaps": ["a.py 未修改"],
        "continue_prompt": "a.py 未修改，请立即修改。",
        "summary": "未通过：1 项证据不足",
    }
    r = _build_result(parsed)
    assert r.verdict == "fail"
    assert r.continue_prompt.startswith("[独立验证未通过]")
    assert "GoalComplete" in r.continue_prompt


def test_build_result_fail_empty_prompt_still_prefixed():
    parsed = {
        "verdict": "fail",
        "gaps": ["b.txt 缺失"],
        "continue_prompt": "",
        "summary": "未通过",
    }
    r = _build_result(parsed)
    assert r.verdict == "fail"
    assert r.continue_prompt.startswith("[独立验证未通过]")
    assert "GoalComplete" in r.continue_prompt


def test_build_result_pass_unchanged():
    # pass 不受影响：continue_prompt 保持空
    parsed = {"verdict": "pass", "gaps": [], "continue_prompt": "", "summary": "通过"}
    r = _build_result(parsed)
    assert r.verdict == "pass"
    assert r.continue_prompt == ""


# ── 3. _history_payload 过滤 ──

def test_history_payload_filters_verify_prompt():
    msgs = [
        {"role": "user", "content": "帮我改 a.py"},
        {"role": "assistant", "content": "好的"},
        # 返工指令：审核 AI 打回工作 AI，必须整条不进界面历史
        {"role": "user", "content": "[独立验证未通过] a.py 未改，请修改并调用 GoalComplete。"},
        {"role": "assistant", "content": "已修改"},
    ]
    out = _history_payload(msgs)
    texts = [m.get("text", "") for m in out if m.get("role") == "user"]
    assert texts == ["帮我改 a.py"]
    # 助手正文不受影响
    assert any(m.get("text") == "已修改" for m in out if m.get("role") == "assistant")


def test_history_payload_keeps_ordinary_message_with_inner_phrase():
    # 「包含但非开头」的用户消息不能丢
    msgs = [
        {"role": "user", "content": "请解释 [独立验证未通过] 这个报错"},
        {"role": "assistant", "content": "这是验证器打回的标记"},
    ]
    out = _history_payload(msgs)
    texts = [m.get("text", "") for m in out if m.get("role") == "user"]
    assert texts == ["请解释 [独立验证未通过] 这个报错"]
