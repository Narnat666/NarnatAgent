"""「/ 开头的输入」分流：先当命令、再当技能名，两者都没有就是普通提问。

## 用户报障（本文件的来源）

输入 `/* 注释内容 */` 被当成命令 → 「技能不存在: *」的报错；期望：没有匹配技能时
把这句原文当普通提问发出去，一个字都不该报错。

## 三层判据（各自独立入口，不共用比较逻辑）

  · dispatch_*  命令层：`_dispatch_command` 的返回值与它写出的文本
  · classify_*  分类函数：`is_command_or_skill`（供 chat/insert 守卫用）
  · implicit_*  隐式技能加载：`/技能名` ≡ `/skill 技能名`，且技能探测失败不写任何报错

`/skill 名称`（显式命令）的行为必须一字不改（回归项回归在 dispatch_skill_explicit_*）。

## 不碰真实技能目录

全部用假 mgr（只实现 available_commands / on_skill / has_skill），不读
`.narnat/config/skills/`：用例的输入是「名字 → 是不是技能」这张小表。
"""

import re
import threading
import types

import pytest

from narnat_agent.rpc.server import RpcServer
from narnat_agent.ui import session_commands as sc
from narnat_agent.ui.session_commands import (
    CommandResult,
    _dispatch_command,
    is_command_or_skill,
)

# ── 假会话管理器 ──
# SKILLS 里的名字「能加载」，其余一律返回「技能不存在」——与真实 load_skill 的
# 返回值形状一致（"" 成功 / 非空错误文案）。
SKILLS = {"工具-禅道", "docs/api.md"}


class FakeMgr:
    def __init__(self, state="root"):
        self.state = state
        self.loaded = []

    def available_commands(self):
        root = ["/clear", "/compact", "/save", "/ls", "/cd", "/rm", "/skill",
                "/thinking", "/thinkback", "/mode", "/goal", "/plugin",
                "/explore", "/exit"]
        child = [c for c in root if c not in ("/save", "/rm", "/explore")]
        return {c: "" for c in (child if self.state == "child" else root)}

    def on_skill(self, name):
        if name in SKILLS:
            self.loaded.append(name)
            return ""
        return f"技能不存在: {name}"

    def has_skill(self, name):
        return name in SKILLS


@pytest.fixture(autouse=True)
def captured(monkeypatch):
    """把命令层的文本输出收集起来（真实运行期由 transport capture 收走）。"""
    lines = []
    monkeypatch.setattr(sc, "_stdout_write", lambda s: lines.append(s))
    return lines


_ANSI = re.compile(r"\x1b\[[0-9;]*m")


def plain(captured):
    """去掉颜色转义：文案里颜色码会把一句完整的话切开，断言前必须剥掉。"""
    return _ANSI.sub("", "".join(captured))


def run(argv, mgr):
    """按 core/agent.py 的切分规则调命令层，返回 CommandResult。"""
    parts = argv.split(None, 1)
    cmd = parts[0]
    args = parts[1] if len(parts) > 1 else ""
    return _dispatch_command(cmd, args, mgr)


# ═══════════════════════════════════════════════════════════════
# 命令层：没匹配技能 → UNKNOWN（调用方据此当提问发出），且不写报错
# ═══════════════════════════════════════════════════════════════

@pytest.mark.parametrize("argv", [
    "/* 注释内容 */",
    "/nosuchcmd",
    "/usr/local/bin",
    "/随便一句话",
    "//",
])
def test_dispatch_unmatched_slash_text_is_not_a_command(argv, captured):
    mgr = FakeMgr()
    result = run(argv, mgr)
    out = plain(captured)
    assert result == CommandResult.UNKNOWN, f"{argv!r} 应返回 UNKNOWN，实际 {result}"
    assert mgr.loaded == [], "UNKNOWN 路径不该加载任何技能"
    assert "技能不存在" not in out, f"{argv!r} 不该把技能探测失败当报错打印: {out!r}"
    assert "没有这个命令" not in out, f"{argv!r} 不该报「没有这个命令」: {out!r}"


def test_dispatch_implicit_skill_loads_and_reports(captured):
    mgr = FakeMgr()
    result = run("/工具-禅道", mgr)
    out = plain(captured)
    assert result == CommandResult.HANDLED
    assert mgr.loaded == ["工具-禅道"], "应真的加载了该技能"
    assert "已加载技能: 工具-禅道" in out, f"回执行缺失: {out!r}"


def test_dispatch_implicit_skill_ignores_trailing_args(captured):
    """`/docs/api.md 补充说明`：技能名只取命令名部分，参数不参与加载。"""
    mgr = FakeMgr()
    result = run("/docs/api.md 补充说明", mgr)
    out = plain(captured)
    assert result == CommandResult.HANDLED
    assert mgr.loaded == ["docs/api.md"], f"实际加载: {mgr.loaded}"
    assert "已加载技能: docs/api.md" in out


def test_dispatch_implicit_skill_case_is_preserved(captured):
    """技能名区分大小写：大写名没有对应技能时不能命中（也不能报错）。"""
    mgr = FakeMgr()
    result = run("/工具-禅道X", mgr)
    out = plain(captured)
    assert result == CommandResult.UNKNOWN
    assert mgr.loaded == []
    assert "技能不存在" not in out


def test_dispatch_implicit_skill_exception_is_swallowed_to_unknown(captured):
    """技能探测抛异常（名字带通配符等）不得让命令层崩，按普通文本处理。"""
    class Boom(FakeMgr):
        def on_skill(self, name):
            raise OSError("bad name")

    result = run("/* 注释 */", Boom())
    out = plain(captured)
    assert result == CommandResult.UNKNOWN
    assert "技能不存在" not in out


# ═══════════════════════════════════════════════════════════════
# 回归：已知命令的行为一字不改
# ═══════════════════════════════════════════════════════════════

def test_dispatch_skill_explicit_keeps_its_own_errors(captured):
    """/skill 不存在的名字 仍要明确报错（显式命令，不静默）。"""
    mgr = FakeMgr()
    result = run("/skill 不存在的技能", mgr)
    out = plain(captured)
    assert result == CommandResult.FAILED
    assert "技能不存在: 不存在的技能" in out, out


def test_dispatch_skill_without_args_prints_usage(captured):
    mgr = FakeMgr()
    result = run("/skill", mgr)
    out = plain(captured)
    assert result == CommandResult.FAILED
    assert "用法: /skill" in out, out


def test_dispatch_known_command_unavailable_in_state_still_reports(captured):
    """child 状态下 /save 不可用：仍要明说不可用，不能转成提问。"""
    mgr = FakeMgr(state="child")
    result = run("/save", mgr)
    out = plain(captured)
    assert result == CommandResult.FAILED
    assert "在当前状态下不可用" in out, out


def test_dispatch_unknown_is_unknown_when_mgr_is_none():
    result = _dispatch_command("/whatever", "", None)
    assert result == CommandResult.UNKNOWN


# ═══════════════════════════════════════════════════════════════
# 分类函数：命令 or 技能 → True；其余 → False（chat/insert 守卫用）
# ═══════════════════════════════════════════════════════════════

@pytest.mark.parametrize("name,expect", [
    ("mode", True),            # 已注册命令
    ("/mode", True),           # 带前导 /
    ("MODE", True),            # 命令名不区分大小写
    ("工具-禅道", True),        # 技能
    ("nosuchcmd", False),
    ("*", False),
    ("", False),
])
def test_classify(name, expect):
    assert is_command_or_skill(name, FakeMgr()) is expect


def test_classify_without_mgr_only_commands():
    assert is_command_or_skill("mode", None) is True
    assert is_command_or_skill("工具-禅道", None) is False


def test_classify_does_not_load_skill():
    """分类只能探测，不能把技能正文注入上下文（chat/insert 的后卫不能有副作用）。"""
    mgr = FakeMgr()
    assert is_command_or_skill("工具-禅道", mgr) is True
    assert mgr.loaded == [], "分类路径不该调用 on_skill"


# ═══════════════════════════════════════════════════════════════
# RPC 层：chat/send 的斜杠兜底不能把普通文本拦成「没有这个命令」
# ═══════════════════════════════════════════════════════════════

class FakeUI:
    """只留 chat/send·insert 用到的那几个回调。"""

    def __init__(self):
        self.pushed = []
        self.inserts = []

    def push_input(self, text):
        self.pushed.append(text)

    def push_insert(self, text):
        self.inserts.append(text)
        return {"id": 1, "position": 1, "text": text}

    def set_turn_active(self, active):
        self.turn_active = active


def make_server(tmp_path, mgr, handled):
    """构造只够跑 chat/send 与 chat/insert 的 RpcServer（不 serve、不建连）。

    handled 模拟命令层对同一句输入的结论（True=被当命令消费了）。
    """
    srv = object.__new__(RpcServer)
    srv._compact_lock = threading.Lock()
    srv._compacting = False
    srv._turn_lock = threading.Lock()
    srv._turn_active = False
    srv._ui = FakeUI()
    srv._mgr = mgr
    srv._config = types.SimpleNamespace(paths=types.SimpleNamespace(data_dir=str(tmp_path)))
    srv._m_command_exec = lambda params: {"handled": handled, "ok": handled,
                                          "noop": False, "lines": [],
                                          "stateChanged": []}
    return srv


def test_chat_send_slash_text_falls_through_to_conversation(tmp_path):
    """命令层说 handled=False → 原文照常进入对话轮次（accepted True，不报错）。"""
    srv = make_server(tmp_path, FakeMgr(), handled=False)
    out = srv._m_chat_send({"text": "/* 注释内容 */"})
    assert out == {"accepted": True}, out
    assert srv._ui.pushed == ["/* 注释内容 */"], srv._ui.pushed


def test_chat_send_command_is_still_short_circuited(tmp_path):
    """命令层说 handled=True → 立刻回执，绝不进入轮次（回归）。"""
    srv = make_server(tmp_path, FakeMgr(), handled=True)
    out = srv._m_chat_send({"text": "/mode"})
    assert out.get("handledAsCommand") is True and out.get("accepted") is False, out
    assert srv._ui.pushed == [], srv._ui.pushed


def test_chat_insert_accepts_plain_slash_text(tmp_path):
    """轮次中途插一句话以 / 开头但既不是命令也不是技能 → 照收为插话。"""
    srv = make_server(tmp_path, FakeMgr(), handled=False)
    srv._turn_active = True
    out = srv._m_chat_insert({"text": "/* 补充 */"})
    assert out.get("inserted") is True, out
    assert srv._ui.inserts == ["/* 补充 */"], srv._ui.inserts


@pytest.mark.parametrize("text", ["/mode", "/工具-禅道"])
def test_chat_insert_rejects_real_commands_and_skills(tmp_path, text):
    """真命令、真技能名仍拒绝插话（本轮中途执行会与工具批次交错改上下文）。"""
    srv = make_server(tmp_path, FakeMgr(), handled=True)
    srv._turn_active = True
    out = srv._m_chat_insert({"text": text})
    assert out == {"inserted": False, "reason": "command"}, out
    assert srv._ui.inserts == [], srv._ui.inserts
