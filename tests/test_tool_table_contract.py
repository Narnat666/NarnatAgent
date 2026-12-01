"""工具表契约 —— 发给 LLM 的工具表必须等于 registry 此刻的派生表。

本文件存在的理由（真实缺陷）：`tools/registry.get_tool_definitions()` 是「发给
LLM 的工具表」的唯一派生点，但 `LLMClient` 曾把它的返回值当静态列表存进
`self._tool_defs`，那份表因此成了启动快照。用户在插件面板勾选「多终端持久 SSH
（Terminal）」「多终端持久串口（Serial）」后，界面显示 4/5 开启，AI 自报却只有
9 个工具（Terminal/Serial 不在其中）—— 因为真正发给模型的表从构造那一刻起
再没变过。

所以这里的断言对象一律是**请求 payload 里真的会发出去的那份列表**：
  · OpenAI 后端：跑一遍真实 `chat_stream`（`create` 换成记录 kwargs 的桩，
    返回能被现有解析循环消费的空流，取到 payload 后立刻关闭生成器）
  · Anthropic 后端：捕获 `build_request` 的 `json` 请求体（tools 字段）
直接读 `registry.get_tool_definitions()` 的返回值**不能**当证据 —— 那样即使
bug 还在（LLM 侧是旧快照）也会通过，测不出任何东西。
"""

import ast
import json
import pathlib
from types import SimpleNamespace

import pytest

from narnat_agent.config.loader import AIConfig
from narnat_agent.core import llm as llm_mod
from narnat_agent.tools import registry

# 常驻工具（不可开关）：插件全部关闭时，表里剩下的就是这几个
BASE_TOOLS = frozenset({"Read", "Glob", "Grep", "Edit", "Write", "Shell", "TodoWrite"})

# 插件名 → 它控制的工具定义名（名字相同是常态，只有 Goal 例外）
PLUGIN_DEFINITION = {
    "Terminal": "Terminal",
    "WebSearch": "WebSearch",
    "Serial": "Serial",
    "MCP": "MCP",
    "Goal": "GoalComplete",
}

ALL_OFF = {name: False for name in PLUGIN_DEFINITION}

MESSAGES = [{"role": "user", "content": "ping"}]

# 请求级覆盖用的替身表（goal_verifier 依赖这条通路）
OVERRIDE_DEFS = [{
    "type": "function",
    "function": {
        "name": "OnlyOverride",
        "description": "override table",
        "parameters": {"type": "object", "properties": {}},
    },
}]


def _names(defs):
    """工具定义列表 → 工具名集合"""
    return {d.get("function", {}).get("name") for d in (defs or [])}


# ═══════════════════════════════════════════════════════════════
# OpenAI 后端：真实 chat_stream + payload 捕获
# ═══════════════════════════════════════════════════════════════

class _EmptyOpenAIStream:
    """最小可消费流：没有任何 chunk，解析循环拿到哨兵即收敛。"""

    def __init__(self):
        self.closed = False

    def __iter__(self):
        return iter(())

    def close(self):
        self.closed = True


class _RecordingCompletions:
    def __init__(self, payloads):
        self._payloads = payloads

    def create(self, **kwargs):
        # 这里拿到的 kwargs 就是真实会发给服务端的请求体（含 tools）
        self._payloads.append(kwargs)
        return _EmptyOpenAIStream()


class _FakeOpenAIClient:
    """替身 SDK 客户端：不联网，只记录 create 的 kwargs。"""

    def __init__(self, payloads):
        self.chat = SimpleNamespace(completions=_RecordingCompletions(payloads))

    def close(self):
        pass


@pytest.fixture
def openai_payloads(monkeypatch):
    """把 OpenAI 后端的客户端换成记录 payload 的替身（须在构造客户端前生效）。"""
    payloads = []
    monkeypatch.setattr(llm_mod._OpenAIBackend, "_build_client",
                        lambda self: _FakeOpenAIClient(payloads))
    return payloads


def _make_client(protocol="openai"):
    """构造 LLM 客户端，注入与 assembly 同款的取表函数（生产路径）。"""
    return llm_mod.LLMClient(
        AIConfig(protocol=protocol),
        None,
        tool_definitions=lambda: registry.get_tool_definitions(),
    )


def _request_tool_names(client, payloads, tool_defs=None):
    """真跑一次 chat_stream，返回这次请求实际携带的工具名集合。

    只取第一次迭代（请求已发出）就关闭生成器：用例不需要解析响应，
    但绝不能绕开 chat_stream —— 那才是「真的会发出去的那份表」。
    """
    payloads.clear()
    gen = client.chat_stream(MESSAGES, tool_defs=tool_defs)
    try:
        next(gen, None)
    finally:
        gen.close()
    assert len(payloads) == 1, f"预期恰好一次请求，实际 {len(payloads)} 次"
    return _names(payloads[0].get("tools"))


# ═══════════════════════════════════════════════════════════════
# A1 运行期开关生效
# ═══════════════════════════════════════════════════════════════

def test_a1_runtime_switch_reaches_request_payload(openai_payloads):
    """启动时 Terminal/Serial 关 → 构造客户端 → 运行期打开 → 下一次请求就带上。"""
    registry.apply_plugin_config({"Terminal": False, "Serial": False})
    client = _make_client()

    names = _request_tool_names(client, openai_payloads)
    assert "Terminal" not in names and "Serial" not in names, (
        f"启动态本不该带 Terminal/Serial，实际 {sorted(names)}")

    # 用户在插件面板打开（RPC → SessionManager._apply_plugins → registry）
    registry.apply_plugin_config({"Terminal": True, "Serial": True})
    names = _request_tool_names(client, openai_payloads)
    assert {"Terminal", "Serial"} <= names, (
        f"运行期打开后请求仍没带这两个工具，payload 工具表={sorted(names)}")

    # 再关掉：下一次请求立刻消失（不需要重启、不需要重建客户端）
    registry.apply_plugin_config({"Terminal": False, "Serial": False})
    names = _request_tool_names(client, openai_payloads)
    assert "Terminal" not in names and "Serial" not in names, (
        f"运行期关闭后请求仍带着这两个工具，payload 工具表={sorted(names)}")


# ═══════════════════════════════════════════════════════════════
# A2 Goal 注入归 registry
# ═══════════════════════════════════════════════════════════════

def test_a2_goal_definition_injected_by_registry(openai_payloads):
    """Goal 插件 on → payload 含 GoalComplete；off → 不含。

    同一个客户端实例来回切：证明增删由 registry 派生，不靠外部往 LLM 侧推表。
    """
    registry.apply_plugin_config({"Goal": False})
    client = _make_client()
    assert "GoalComplete" not in _request_tool_names(client, openai_payloads)

    registry.apply_plugin_config({"Goal": True})
    assert "GoalComplete" in _request_tool_names(client, openai_payloads)

    registry.apply_plugin_config({"Goal": False})
    assert "GoalComplete" not in _request_tool_names(client, openai_payloads)


# ═══════════════════════════════════════════════════════════════
# A3 会话/默认值路径：全关只剩常驻工具
# ═══════════════════════════════════════════════════════════════

def test_a3_all_plugins_off_leaves_only_resident_tools(openai_payloads):
    """插件全关：表只剩 Read/Glob/Grep/Edit/Write/Shell/TodoWrite。"""
    registry.apply_plugin_config(ALL_OFF)
    names = _request_tool_names(_make_client(), openai_payloads)
    assert names == set(BASE_TOOLS), (
        f"期望只有常驻工具 {sorted(BASE_TOOLS)}，实际 {sorted(names)}")
    assert "GoalComplete" not in names


# ═══════════════════════════════════════════════════════════════
# A4 请求级覆盖优先
# ═══════════════════════════════════════════════════════════════

def test_a4_request_level_override_wins(openai_payloads):
    """chat_stream(tool_defs=...) 用覆盖表，与 registry 状态无关且只影响本次请求。"""
    registry.apply_plugin_config(ALL_OFF)
    client = _make_client()

    names = _request_tool_names(client, openai_payloads, tool_defs=OVERRIDE_DEFS)
    assert names == {"OnlyOverride"}, f"覆盖表未生效，payload 工具表={sorted(names)}"

    # 覆盖只影响那一次请求：下一次回到 registry 当前派生表
    names = _request_tool_names(client, openai_payloads)
    assert names == set(BASE_TOOLS), f"覆盖污染了默认表，实际 {sorted(names)}"

    # registry 状态变化时，覆盖表依旧原样（验证器/压缩请求不被插件开关干扰）
    registry.apply_plugin_config({"Terminal": True, "Goal": True})
    names = _request_tool_names(client, openai_payloads, tool_defs=OVERRIDE_DEFS)
    assert names == {"OnlyOverride"}


# ═══════════════════════════════════════════════════════════════
# A4 附：两条不该被本次改动碰坏的既有语义
# ═══════════════════════════════════════════════════════════════

def test_no_tools_still_sends_no_tools_field(openai_payloads):
    """no_tools=True 依旧完全不带 tools 字段（压缩/命名等内部请求依赖它）。"""
    registry.apply_plugin_config({"Terminal": True, "Goal": True})
    client = _make_client()
    openai_payloads.clear()
    gen = client.chat_stream(MESSAGES, no_tools=True)
    try:
        next(gen, None)
    finally:
        gen.close()
    assert len(openai_payloads) == 1
    assert "tools" not in openai_payloads[0], (
        f"no_tools=True 仍带上了工具表: {_names(openai_payloads[0].get('tools'))}")


def test_static_list_fallback_accepted(openai_payloads):
    """构造参数仍接受静态列表（单测/历史脚本的替身表），按原样发出去。"""
    client = llm_mod.LLMClient(AIConfig(protocol="openai"), None,
                               tool_definitions=OVERRIDE_DEFS)
    assert _request_tool_names(client, openai_payloads) == {"OnlyOverride"}


# ═══════════════════════════════════════════════════════════════
# A5 守卫：任意开关组合下 payload == 期望集合（期望名单写死，不用 registry 自证）
# ═══════════════════════════════════════════════════════════════
PLUGIN_CASES = [
    # (用例id, 该组合下打开的插件)
    ("all_off", {}),
    ("all_on", {"Terminal": True, "WebSearch": True, "Serial": True,
                "MCP": True, "Goal": True}),
    # 用户报障时的组合：面板 4/5 开启，Terminal/Serial 在其中
    ("user_report_terminal_serial", {"Terminal": True, "Serial": True}),
    ("only_terminal", {"Terminal": True}),
    ("only_serial", {"Serial": True}),
    ("websearch_and_mcp", {"WebSearch": True, "MCP": True}),
    ("goal_only", {"Goal": True}),
    ("mcp_and_goal", {"MCP": True, "Goal": True}),
    ("terminal_goal", {"Terminal": True, "Goal": True}),
]


@pytest.mark.parametrize("case_id,enabled", PLUGIN_CASES,
                         ids=[case[0] for case in PLUGIN_CASES])
def test_a5_payload_matches_expected_table(case_id, enabled, openai_payloads):
    """表格驱动的守卫：每种组合下，请求 payload 的工具名集合必须等于期望集合。"""
    expected = set(BASE_TOOLS)
    expected.update(PLUGIN_DEFINITION[p] for p in enabled)

    # 起点全关 → 构造客户端（此时表里没有插件工具）→ 运行期施加本组合
    registry.apply_plugin_config(ALL_OFF)
    client = _make_client()
    registry.apply_plugin_config(enabled)

    names = _request_tool_names(client, openai_payloads)
    assert names == expected, (
        f"[{case_id}] 期望 {sorted(expected)}，实际 payload 工具表 {sorted(names)}")


# ═══════════════════════════════════════════════════════════════
# 附：Anthropic 后端走同一份 getter（payload 捕获口径不同，等价契约）
# ═══════════════════════════════════════════════════════════════

class _FakeAnthropicResponse:
    """最小 httpx 流式响应：状态 200、没有 SSE 行。"""

    status_code = 200
    text = ""

    def iter_lines(self):
        return iter(())

    def read(self):
        return b""

    def close(self):
        pass


class _FakeHttpxClient:
    """替身 httpx.Client：记录 build_request 的 json 请求体。"""

    def __init__(self, bodies, **_kwargs):
        self._bodies = bodies

    def build_request(self, method, url, headers=None, json=None):
        self._bodies.append(json)
        return SimpleNamespace(method=method, url=url, headers=headers)

    def send(self, request, stream=True):
        return _FakeAnthropicResponse()

    def close(self):
        pass


def test_anthropic_backend_uses_same_provider(monkeypatch):
    """Anthropic 后端同样每次请求现取表：运行期打开后 body["tools"] 立刻出现。"""
    bodies = []
    # 后端自己构造 httpx.Client(...)：用工厂包一层，把记录器带进去
    monkeypatch.setattr(llm_mod.httpx, "Client",
                        lambda **kwargs: _FakeHttpxClient(bodies, **kwargs))
    monkeypatch.setattr(llm_mod, "_get_ssl_context", lambda: None)

    registry.apply_plugin_config({"Terminal": False, "Serial": False})
    client = _make_client(protocol="anthropic")

    def _request():
        bodies.clear()
        gen = client.chat_stream(MESSAGES)
        try:
            next(gen, None)
        finally:
            gen.close()
        assert len(bodies) == 1, f"预期一次请求，实际 {len(bodies)}"
        return {t.get("name") for t in (bodies[0] or {}).get("tools", [])}

    names = _request()
    assert "Terminal" not in names and "Serial" not in names

    registry.apply_plugin_config({"Terminal": True, "Serial": True})
    names = _request()
    assert {"Terminal", "Serial"} <= names, (
        f"Anthropic 请求体里的工具表没跟上开关，实际 {sorted(names)}")


# ═══════════════════════════════════════════════════════════════
# 附：静态守卫（AST）—— 不许把工具表再存成副本 / 补推送入口
#
# 为什么必须用 ast 而不是文本子串：子串会把注释与文档字符串算成命中
# （llm.py 里就有一句「曾经把表复制进 self._tool_defs」的历史说明；将来谁写一句
# 「不要再引入 set_goal_tool 这种推送入口」同样会误报），而
# `self._tool_defs=[1,2]`（无空格）、`setattr(self, "_tool_defs", ...)`、
# 换个名字存快照（`self._tool_table_snapshot = list(defs)`）全都不匹配。
# AST 只认真正的语法结构：赋值目标、setattr 的字面量参数、函数定义名、关键字
# 参数名 —— 注释和字符串永远不是这些节点。
#
# ── 扫描边界及其理由（重要：为什么不是「全仓扫属性名」）──
# `core/goal_verifier.py` 里有 `self._tool_defs = [_READ_DEF, _GLOB_DEF, ...]`，
# 那是验证器**自己的只读工具集**，经 `chat_stream(tool_defs=self._tool_defs)`
# 作为请求级覆盖发出去，与「主会话工具表」是两件不同的事；纯语法上它和「快照」
# 长得一模一样，无法区分。所以取可判定的最小边界：
#   · 「工具表名族」属性赋值 —— 只查 core/llm.py。LLM 侧唯一允许持有的同类属性
#     是 provider 本身（`_tool_defs_provider`，存的是 getter 不是表）；同族其它
#     名字（`_tool_defs` / `_tool_defs_provider_v2` / `_tool_table_snapshot` …）
#     一律视为第二份状态。
#   · 推送入口 set_goal_tool / goal_tool_setter —— 全仓 narnat_agent/ 扫，因为
#     它们一旦出现就只能是「从外部往 LLM 塞表」的入口，没有合法形态。
# 已知代价（如实记录）：别的模块（如 core/session_callbacks.py）若存一份工具表
# 副本，本守卫抓不住 —— 这需要语义级分析或评审约定，静态扫描兜不了；对应的行为
# 守卫见文件末尾的 provider 新鲜度用例。
# ═══════════════════════════════════════════════════════════════

NARNAT_ROOT = pathlib.Path(__file__).resolve().parent.parent / "narnat_agent"

# 只允许持有 provider 的 LLM 侧文件（相对 narnat_agent/）
PROVIDER_ONLY_FILE = "core/llm.py"

# 工具表名族：前缀匹配（`_tool_defs_provider_v2` 这类改名也逃不掉）
TOOL_TABLE_NAME_PREFIXES = ("_tool_defs", "_default_tool_defs", "_tool_table")

# 该族里唯一合法的成员：存的是 getter，不是表
ALLOWED_PROVIDER_ATTRS = frozenset({"_tool_defs_provider"})

# 推送式注入入口（把表从外部塞给 LLM 的另一半缺陷）
PUSH_ENTRY_NAMES = ("set_goal_tool", "goal_tool_setter")


def _tool_table_name(name):
    """该标识符是否属于「工具表名族」且不是合法的 provider 属性"""
    if not name or name in ALLOWED_PROVIDER_ATTRS:
        return False
    return name.startswith(TOOL_TABLE_NAME_PREFIXES)


def _call_name(func):
    """调用表达式的被调名：f() → "f"，obj.f() → "f"，其余 → "" """
    if isinstance(func, ast.Name):
        return func.id
    if isinstance(func, ast.Attribute):
        return func.attr
    return ""


def _assigned_name(target):
    """赋值目标里代表属性/变量名的标识符：self._tool_defs → "_tool_defs" """
    if isinstance(target, ast.Attribute):
        return target.attr
    if isinstance(target, ast.Name):
        return target.id
    return ""


def _const_str(node):
    """字符串字面量的值（非字面量返回 ""）"""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    return ""


def _scan_source(relpath, source):
    """扫描一份源码，返回违规描述列表（空列表 = 通过）。

    relpath 形如 "core/llm.py"（相对 narnat_agent/），只用于决定扫描强度：
    只有 PROVIDER_ONLY_FILE 检查「工具表名族」赋值，其余文件只查推送入口
    （理由见本节顶部的边界说明）。
    """
    relpath = relpath.replace("\\", "/")
    check_table_attrs = relpath.endswith(PROVIDER_ONLY_FILE)
    found = {}  # (行号, 类别) → 描述；同一行同类只记一条，避免重复报

    def _record(node, category, detail):
        found.setdefault((getattr(node, "lineno", 0), category),
                         f"{relpath}:{getattr(node, 'lineno', 0)} [{category}] {detail}")

    for node in ast.walk(ast.parse(source, filename=relpath)):
        if check_table_attrs:
            # ① 工具表名族属性/变量被赋值（=、+=、注解赋值；含元组解包目标）
            if isinstance(node, ast.Assign):
                targets = node.targets
            elif isinstance(node, (ast.AnnAssign, ast.AugAssign)):
                targets = [node.target]
            else:
                targets = []
            for target in targets:
                for sub in ast.walk(target):
                    name = _assigned_name(sub)
                    if _tool_table_name(name):
                        _record(node, "工具表副本", f"赋值为 {name}")

            # ② setattr(self, "_tool_defs", ...) —— 字符串参数绕过了属性语法
            if isinstance(node, ast.Call) and _call_name(node.func) == "setattr":
                literal = ""
                if len(node.args) > 1:
                    literal = _const_str(node.args[1])
                for kw in node.keywords:
                    if kw.arg == "name":
                        literal = _const_str(kw.value) or literal
                if _tool_table_name(literal):
                    _record(node, "工具表副本", f'setattr 写入 "{literal}"')

        # ③ 推送入口：函数定义 / 调用 / 关键字参数 / 属性
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) \
                and node.name in PUSH_ENTRY_NAMES:
            _record(node, "推送入口", f"定义函数 {node.name}")
        if isinstance(node, ast.Call) and _call_name(node.func) in PUSH_ENTRY_NAMES:
            _record(node, "推送入口", f"调用 {_call_name(node.func)}")
        if isinstance(node, ast.keyword) and node.arg in PUSH_ENTRY_NAMES:
            _record(node, "推送入口", f"关键字参数 {node.arg}=")
        if isinstance(node, ast.Attribute) and node.attr in PUSH_ENTRY_NAMES:
            _record(node, "推送入口", f"属性 {node.attr}")

    return [found[key] for key in sorted(found)]


def test_no_tool_table_snapshot_in_production_code():
    """生产代码里不得再出现工具表副本与「推送式」注入入口（AST 扫描）。

    payload 用例只能证明当下行为；这条防的是将来有人「为了方便」把表存进
    LLMClient 又补一条推送路径（漏推一处就复现同一缺陷）。

    与旧实现的区别：旧版用裸文本子串，过宽（命中注释/文档字符串）且过窄
    （无空格赋值、setattr、换名快照全部放行）。AST 只认语法结构。
    """
    hits = []
    for path in sorted(NARNAT_ROOT.rglob("*.py")):
        relpath = path.relative_to(NARNAT_ROOT).as_posix()
        hits += _scan_source(relpath, path.read_text(encoding="utf-8", errors="replace"))
    assert not hits, "生产代码重新引入了工具表快照/推送入口:\n" + "\n".join(hits)


# ── C1：守卫必须抓得住这几种形态（每条一个样本）──
SNAPSHOT_SAMPLES = [
    pytest.param(
        "core/llm.py",
        "class LLMClient:\n"
        "    def __init__(self, tool_definitions=None):\n"
        "        self._tool_defs = tool_definitions or []\n",
        "_tool_defs", "工具表副本", id="attr_assign_with_spaces"),
    pytest.param(
        "core/llm.py",
        "class C:\n"
        "    def __init__(self):\n"
        "        self._tool_defs=[1,2]\n",
        "_tool_defs", "工具表副本", id="attr_assign_no_spaces"),
    pytest.param(
        "core/llm.py",
        "class C:\n"
        "    def __init__(self, provider):\n"
        "        self._tool_defs_provider_v2 = provider\n",
        "_tool_defs_provider_v2", "工具表副本", id="renamed_provider_v2"),
    pytest.param(
        "core/llm.py",
        "class C:\n"
        "    def __init__(self, defs):\n"
        "        setattr(self, \"_tool_defs\", defs)\n",
        'setattr 写入 "_tool_defs"', "工具表副本", id="via_setattr"),
    pytest.param(
        "core/llm.py",
        "class C:\n"
        "    def __init__(self, defs):\n"
        "        self._tool_table_snapshot = list(defs)\n",
        "_tool_table_snapshot", "工具表副本", id="renamed_table_snapshot"),
    pytest.param(
        "core/session_callbacks.py",
        "def set_goal_tool(setter):\n"
        "    return setter\n",
        "定义函数 set_goal_tool", "推送入口", id="def_set_goal_tool"),
    pytest.param(
        "core/session_callbacks.py",
        "def build(cb):\n"
        "    return LLMClient(goal_tool_setter=cb)\n",
        "关键字参数 goal_tool_setter=", "推送入口", id="kwarg_goal_tool_setter"),
    pytest.param(
        "core/session_callbacks.py",
        "def wire(client, cb):\n"
        "    client.set_goal_tool(cb)\n",
        "调用 set_goal_tool", "推送入口", id="call_set_goal_tool"),
]


@pytest.mark.parametrize("relpath,source,needle,category", SNAPSHOT_SAMPLES,
                         ids=[case.id for case in SNAPSHOT_SAMPLES])
def test_ast_guard_catches_snapshot_shapes(relpath, source, needle, category):
    """C1：四种（含改名/无空格）快照与推送入口形态，AST 守卫必须报出来。"""
    hits = _scan_source(relpath, source)
    assert hits, f"守卫漏报：{source!r} 未被识别"
    assert any(needle in hit and category in hit for hit in hits), (
        f"命中了但细节不对，期望包含 {needle!r}/{category!r}，实际 {hits}")
    assert all(hit.startswith(relpath) for hit in hits), f"路径前缀不对: {hits}"


# ── C2：守卫必须不误报（注释/文档字符串 + 合法的验证器工具集）──
NO_FALSE_POSITIVE_SAMPLES = [
    pytest.param(
        "core/llm.py",
        "def rebind(client, defs):\n"
        "    \"\"\"不要再引入 set_goal_tool 这种推送入口；self._tool_defs 已删除。\"\"\"\n"
        "    # 历史备注：set_goal_tool / goal_tool_setter / self._tool_defs 都不要\n"
        "    return client\n",
        id="mentions_in_docstring_and_comment"),
    pytest.param(
        "core/llm.py",
        "class _Backend:\n"
        "    def __init__(self, tool_defs_provider):\n"
        "        self._tool_defs_provider = tool_defs_provider\n",
        id="allowed_provider_attribute"),
]


@pytest.mark.parametrize("relpath,source", NO_FALSE_POSITIVE_SAMPLES,
                         ids=[case.id for case in NO_FALSE_POSITIVE_SAMPLES])
def test_ast_guard_does_not_flag_legit_forms(relpath, source):
    """C2 之一：注释/文档字符串里的名字、以及唯一的合法 provider 属性，都不得误报。"""
    assert _scan_source(relpath, source) == []


def test_ast_guard_does_not_flag_goal_verifier_own_tool_set():
    """C2 之二：goal_verifier.py 的 `self._tool_defs` 是验证器自己的只读工具集。

    它是 `chat_stream(tool_defs=...)` 的**请求级覆盖表**，不是主会话工具表副本。
    边界取「工具表名族只查 core/llm.py」（理由见本节顶部）：纯语法无法区分
    「验证器私有工具集」与「快照」，而把合法代码报成缺陷的守卫会被绕过或被删。
    """
    source = (NARNAT_ROOT / "core" / "goal_verifier.py").read_text(
        encoding="utf-8", errors="replace")
    # 先确认样本没失效：这份源码里确实有该属性（否则这条用例就是空转）
    assert "self._tool_defs" in source, "样本失效：goal_verifier.py 里已没有 self._tool_defs"
    assert _scan_source("core/goal_verifier.py", source) == []


# ═══════════════════════════════════════════════════════════════
# 附：行为守卫 —— 每请求现取，且不抖动（比静态守卫更值钱）
# ═══════════════════════════════════════════════════════════════

def _assert_provider_is_fresh_and_stable(client):
    """连续两次取表：必须是不同对象（现取）、内容含顺序逐字节相同（不抖动）。"""
    first = client._tool_defs_provider()
    second = client._tool_defs_provider()

    assert isinstance(first, list) and isinstance(second, list), (
        f"provider 必须返回 list，实际 {type(first)}/{type(second)}")
    assert first is not second, (
        "两次取到同一个列表对象：说明 provider 被冻结成快照，运行期开关再也改不动"
        "真正发出去的表（本缺陷原形）")
    assert first == second, (
        f"两次派生的表内容不一致（顺序也要一致）：\n{_names(first)}\n{_names(second)}")
    assert json.dumps(first, ensure_ascii=False) == json.dumps(second, ensure_ascii=False), (
        "两次派生的表序列化后不逐字节相同（顺序/内容抖动）")


def test_provider_derives_fresh_table_per_request(openai_payloads):
    """装配后连续两次取 provider：不是同一对象、内容逐字节相同。

    这条是静态守卫的行为补充：静态只能看「有没有把表存起来」，这里直接验
    「每次调用都现派生，且派生结果稳定」——两个条件缺一，请求侧就会出现
    快照（不再现取）或抖动（表顺序随机）。
    """
    registry.apply_plugin_config({"Terminal": True, "WebSearch": True, "Serial": True,
                                  "MCP": True, "Goal": True})
    client = _make_client()
    _assert_provider_is_fresh_and_stable(client)


def test_freshness_guard_is_not_vacuous(monkeypatch, openai_payloads):
    """反向自证：把 provider 退回「构造时冻结」语义，上一条守卫必须变红。

    只替换内存里的 `_as_tool_provider`（monkeypatch 自动还原），不动任何生产
    文件；这正是缺陷发生时的形态，守卫若仍绿就说明它测不出东西。
    """
    real_as_tool_provider = llm_mod._as_tool_provider

    def _frozen_provider(tool_definitions):
        provider = real_as_tool_provider(tool_definitions)
        frozen = list(provider())   # 构造那一刻取一次，之后永远返回这份
        return lambda: frozen

    monkeypatch.setattr(llm_mod, "_as_tool_provider", _frozen_provider)
    registry.apply_plugin_config({"Goal": True})
    client = _make_client()

    # 先确认变异确实生效（否则这条自证本身是空转）
    assert client._tool_defs_provider() is client._tool_defs_provider(), (
        "变异未生效：provider 仍每次返回新对象")

    with pytest.raises(AssertionError) as excinfo:
        _assert_provider_is_fresh_and_stable(client)
    assert "同一个列表对象" in str(excinfo.value), (
        f"变红的原因不是「快照」这一条，实际报错：{excinfo.value}")


