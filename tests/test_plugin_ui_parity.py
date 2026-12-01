"""界面显示的工具状态 == AI 实际拿到的工具表 —— 装配层 A/B 两源一致性守卫。

## 为什么这个文件必须存在（真实缺陷）

用户报障：界面「插件开关」面板显示「多终端持久 SSH（Terminal）」「多终端持久串口
（Serial）」为 on（4/5 开启），AI 自报只有 9 个工具，Terminal/Serial 不在其中，
实际也调不动。根因是 `LLMClient` 曾把 `get_tool_definitions()` 的返回值当静态
列表存进 `self._tool_defs`，那份表成了启动快照；运行期插件开关只改了 registry 的
过滤集合，永远流不回 LLM 侧。

`tests/test_tool_table_contract.py` 已经守住了「LLMClient + registry」这一层，但它
每一条都是**自己构造客户端、自己调 registry**，输入是 registry 和开关函数本身。
本缺陷对用户可见的那一面是「装配层」——面板显示（来源 A）和真正发出去的请求体
（来源 B）不是同一个来源。所以本文件的断言一律把两源放在一起比：

    来源 A（界面显示）  RPC 回执 / 快照里的 plugins[].enabled
                        （= rpc/server.py::RpcServer._plugins()
                           → SessionManager.plugin_states()，前端 applyPlugins 直接渲染它）
    来源 B（AI 实际）   真的发出去的请求 payload 里的工具名集合
                        （= backend 请求前的 kwargs["tools"]）

**只读其中一个源就断言是不合格的**：只读 registry 或只读 plugin_states，
即使缺陷还在（LLM 侧是旧快照）也会通过。这里两个源都从各自的生产入口取：
A 走 JSON-RPC 行的回执（`_handle_line`，与扩展同一条分发路径），B 跑真实
`chat_stream` 抓 `create(**kwargs)` 的 kwargs。

## 覆盖的三条用户真实入口

  · A1 RPC 面板开关：`config/set{key:"plugin"}` → `SessionManager.on_plugin(persist=False)`
  · A2 会话切换：`session/switch` → 会话文件「插件」字段 → `_bind_plugins`
  · A3 启动配置：narnat.json「工具.插件」→ `load_config` → `Assembly.build`

全部经 `assert_ui_matches_payload()`（A4）比对，不允许各写一套比较逻辑。

## 不联网、不开端口

`Assembly.build()` 是真实装配（真 LLMClient、真 SessionManager、真 registry），
但 OpenAI 后端的 SDK 客户端被替身替换（只记录 kwargs，不建连）；`RpcServer`
只构造、不 `serve()`，stdin/stdout 一并绕开（直接用 `_handle_line` 喂 JSON 行）。
配置写在 `tmp_path` 下的临时项目根里，**不碰仓库的 `.narnat/`**。
"""

import json
import os
from types import SimpleNamespace

import pytest

from narnat_agent.assembly import Assembly
from narnat_agent.config.loader import load_config
from narnat_agent.config.session_store import save_session
from narnat_agent.core import llm as llm_mod
from narnat_agent.rpc.server import RpcServer
from narnat_agent.tools import registry

# ── 期望表（故意独立于生产实现写死）──
# 常驻工具（不受插件开关控制）：插件全关时 payload 里剩下的就是这几个
BASE_TOOLS = frozenset({"Read", "Glob", "Grep", "Edit", "Write", "Shell", "TodoWrite"})

# 插件名 → 它控制的工具定义名。除了 Goal，名字都相同。
# 写成字面表而不是调用 registry 的映射：判据必须独立于被检验的实现，
# 否则实现把映射改错时用例会跟着一起错（自证式断言）。
PLUGIN_DEFINITION = {
    "Terminal": "Terminal",
    "WebSearch": "WebSearch",
    "Serial": "Serial",
    "MCP": "MCP",
    "Goal": "GoalComplete",
}

ALL_OFF = {name: False for name in PLUGIN_DEFINITION}
ALL_ON = {name: True for name in PLUGIN_DEFINITION}

MESSAGES = [{"role": "user", "content": "ping"}]


# ═══════════════════════════════════════════════════════════════
# A4 判据：唯一的一致性断言函数
# ═══════════════════════════════════════════════════════════════

def _ui_states(plugins) -> dict:
    """界面侧快照 → {插件名: enabled}。

    接受生产里出现的两种形态：
      · RPC "plugins" 数组  [{"name","label","enabled"}]  ← 前端真正渲染的那份
      · SessionManager.plugin_states()  {name: bool}
    """
    if isinstance(plugins, dict):
        return {name: bool(value) for name, value in plugins.items()}
    states = {}
    for item in plugins or []:
        if isinstance(item, dict) and item.get("name"):
            states[item["name"]] = bool(item.get("enabled"))
    return states


def assert_ui_matches_payload(ui_plugins, payload_names, context="") -> None:
    """A4 总判据：逐插件断言 `界面 enabled == (它控制的定义名 ∈ payload 工具名)`。

    ui_plugins   ：来源 A —— 界面显示（RPC plugins 数组或 plugin_states()）
    payload_names：来源 B —— 这一次请求真正携带的工具名集合
    context      ：断言消息里的场景说明（哪个入口、哪一步）

    除了逐插件比对，还兜住两个方向：payload 少发了本该有的工具、payload 多出
    界面解释不了的工具。后者正是本缺陷的另一副面孔（界面说关，AI 却能调）。
    动态注册的 MCP 工具（mcp__*）不参与本判据：conftest 每条用例前后都清空
    动态表，MCP 插件在测试里只对应 "MCP" 这一个定义名。
    """
    ui = _ui_states(ui_plugins)
    payload_names = set(payload_names or ())

    missing_ui = [name for name in registry.PLUGIN_TOOL_NAMES if name not in ui]
    assert not missing_ui, f"[{context}] 界面快照缺插件项: {missing_ui}（界面源不完整）"

    problems = []
    for name in registry.PLUGIN_TOOL_NAMES:
        definition = PLUGIN_DEFINITION.get(name, name)
        in_payload = definition in payload_names
        if ui[name] != in_payload:
            problems.append(
                f"{name}: 界面={'on' if ui[name] else 'off'}"
                f" / payload={'有' if in_payload else '无'} {definition}")

    explained = set(BASE_TOOLS) | {
        PLUGIN_DEFINITION.get(name, name)
        for name in registry.PLUGIN_TOOL_NAMES if ui.get(name)
    }
    extra = payload_names - explained
    if extra:
        problems.append(f"payload 多出界面未解释的工具: {sorted(extra)}")
    lost = (set(BASE_TOOLS) | {PLUGIN_DEFINITION.get(n, n)
                               for n in registry.PLUGIN_TOOL_NAMES if ui.get(n)}) - payload_names
    if lost:
        problems.append(f"payload 缺少界面已开启的工具: {sorted(lost)}")

    assert not problems, (
        f"[{context}] 界面显示与请求 payload 不一致 —— " + "；".join(problems)
        + f"\n  界面源={ui}\n  payload 工具名={sorted(payload_names)}")


# ═══════════════════════════════════════════════════════════════
# payload 捕获：真跑 chat_stream，取 create(**kwargs) 的 kwargs
# ═══════════════════════════════════════════════════════════════

class _EmptyOpenAIStream:
    """最小可消费流：没有 chunk，解析循环拿到哨兵即收敛（不联网、不解析响应）。"""

    def __iter__(self):
        return iter(())

    def close(self):
        pass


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
def payloads(monkeypatch):
    """把 OpenAI 后端的 SDK 客户端换成记录 payload 的替身（须在装配前生效）。"""
    recorded = []
    monkeypatch.setattr(llm_mod._OpenAIBackend, "_build_client",
                        lambda self: _FakeOpenAIClient(recorded))
    return recorded


def request_tool_names(llm, payloads) -> set:
    """真跑一次 chat_stream，返回这次请求实际携带的工具名集合。

    只取第一次迭代（请求已发出）就关闭生成器：断言对象是**发出去的那份表**，
    不是 registry 的返回值 —— 后者即使缺陷还在也会通过。
    """
    payloads.clear()
    gen = llm.chat_stream(MESSAGES)
    try:
        next(gen, None)
    finally:
        gen.close()
    assert len(payloads) == 1, f"预期恰好一次请求，实际 {len(payloads)} 次"
    return {(d.get("function") or {}).get("name")
            for d in (payloads[0].get("tools") or [])}


# ═══════════════════════════════════════════════════════════════
# 装配环境：真实 Assembly + 不监听 socket 的真实 RpcServer
# ═══════════════════════════════════════════════════════════════

def write_plugin_config(project_root: str, plugins: dict, protocol: str = "openai") -> str:
    """改写 narnat.json「工具.插件」与协议（等价于用户手改配置后重启后端）。

    协议改写与插件开关无关，只是为了让 payload 能从 OpenAI 后端的
    `create(**kwargs)` 里取到（Anthropic 后端的等价契约由契约文件覆盖）。
    """
    path = os.path.join(project_root, ".narnat", "config", "narnat.json")
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    data.setdefault("智能体", {})["协议"] = protocol
    data.setdefault("工具", {})["插件"] = {
        name: ("on" if enabled else "off") for name, enabled in plugins.items()}
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    return path


@pytest.fixture
def project(tmp_path):
    """临时项目根：narnat.json 由真实 loader 按首次运行模板落盘。"""
    root = str(tmp_path)
    load_config(root)
    return root


class Stack:
    """一次真实装配 + 一个不 serve() 的 RpcServer，合起来就是「后端进程内」的入口。

    rpc() 走的是真正的 JSON-RPC 行解析与分发（`_handle_line`），与 VSCode 扩展
    发过来的请求同一条路径；只是把写出通道换成内存列表 —— 不开 socket、
    不接管 stdin/stdout。
    """

    def __init__(self, project_root: str, recorded_payloads, headless: bool = False):
        self.result = Assembly.build(project_root=project_root, headless=headless, rpc=True)
        self.payloads = recorded_payloads
        self._lines = []
        self.server = RpcServer(SimpleNamespace(_parts=self.result, _ui=self.result.ui))
        self.server._transport = SimpleNamespace(write_line=self._lines.append)

    # ── 生产对象 ──
    @property
    def mgr(self):
        return self.result.session_mgr

    @property
    def llm(self):
        return self.result.llm

    # ── 两源 ──
    def ui_plugins(self):
        """来源 A：界面面板的数据来源（唯一产出点 _session_config_payload）。"""
        return self.server._session_config_payload()["plugins"]

    def panel_plugins(self):
        """来源 A（更靠近界面）：面板列表本身（RpcServer._plugins）。"""
        return self.server._plugins()

    def tool_names(self) -> set:
        """来源 B：下一次请求真正携带的工具名集合。"""
        return request_tool_names(self.llm, self.payloads)

    # ── RPC ──
    def rpc(self, method: str, params: dict, msg_id: int = 1) -> dict:
        """发一条 JSON-RPC 请求，返回 result（出错则带原始 error 断言失败）。"""
        self._lines.clear()
        self.server._handle_line(json.dumps(
            {"jsonrpc": "2.0", "id": msg_id, "method": method, "params": params},
            ensure_ascii=False))
        assert len(self._lines) == 1, f"预期一条回执，实际 {self._lines}"
        reply = json.loads(self._lines[0])
        assert "error" not in reply, f"{method} 失败: {reply['error']}"
        return reply["result"]


@pytest.fixture(autouse=True)
def _restore_rpc_module_hooks():
    """还原 rpc=True 装配时注册到 core/ 的模块级钩子。

    `Assembly.build(rpc=True)` 会把提示通道、会话另存通道、复核结果通道注册到
    core 模块上（生产里一个进程只注册一次）。用例之间不还原的话，下一个用例
    的事件会被推到上一个用例的 RpcUI（那块 transport 已经是内存列表）。
    """
    from narnat_agent.core import agent_loop as _loop
    from narnat_agent.core import session_callbacks as _scb

    snapshot = (_scb._NOTIFY_HOOK, _scb._RESAVED_HOOK,
                getattr(_loop, "_ui_verify_result", None),
                getattr(_loop, "_ui_verify_skip", None))
    try:
        yield
    finally:
        _scb._NOTIFY_HOOK, _scb._RESAVED_HOOK = snapshot[0], snapshot[1]
        _loop._ui_verify_result = snapshot[2]
        _loop._ui_verify_skip = snapshot[3]


# ═══════════════════════════════════════════════════════════════
# A1 RPC 面板开关路径（用户报障时真实走的那条）
# ═══════════════════════════════════════════════════════════════

def test_a1_rpc_panel_switch_reaches_next_request(project, payloads):
    """A1：面板勾选 Terminal/Serial → 界面 true **且** 下一次 payload 带它们；关掉则相反。

    入口是用户真实走的那条：RPC `config/set{key:"plugin"}` →
    `SessionManager.on_plugin(persist=False)` → registry 过滤集合 → LLM 侧取表。
    每一步都用 assert_ui_matches_payload 比对两源，任一侧单独看都不算数。
    """
    write_plugin_config(project, ALL_OFF)          # 启动配置：五个插件全关
    stack = Stack(project, payloads)

    # 改插件的前置条件：会话未开始工作（游离态才可调，见 plugin_locked 的语义）
    assert stack.mgr.plugin_locked() is False, "用例前提：必须在游离态改插件"

    ui = _ui_states(stack.ui_plugins())
    assert ui == ALL_OFF, f"启动态界面不该有开着的插件: {ui}"
    assert_ui_matches_payload(ui, stack.tool_names(), context="A1 装配后初始态")

    # ── 第 1 步：面板打开 Terminal（一次点击 = 一条 config/set）──
    reply = stack.rpc("config/set", {"key": "plugin",
                                     "value": {"name": "Terminal", "enabled": True}})
    assert reply.get("ok") is True, reply
    ui = _ui_states(reply["plugins"])
    assert ui["Terminal"] is True, f"回执里的界面快照没跟着变: {ui}"
    assert ui == _ui_states(stack.ui_plugins()), "回执与快照不是同一口径"
    assert ui == stack.mgr.plugin_states(), "界面显示与会话生效值不一致"
    names = stack.tool_names()
    assert_ui_matches_payload(ui, names, context="A1 打开 Terminal 后")
    assert "Terminal" in names, f"界面已打开 Terminal，payload 里却没有: {sorted(names)}"

    # ── 第 2 步：再打开 Serial（用户报障时面板是 Terminal+Serial 都开）──
    reply = stack.rpc("config/set", {"key": "plugin",
                                     "value": {"name": "Serial", "enabled": True}})
    ui = _ui_states(reply["plugins"])
    assert ui["Terminal"] is True and ui["Serial"] is True, ui
    names = stack.tool_names()
    assert_ui_matches_payload(ui, names, context="A1 打开 Terminal+Serial 后")
    assert {"Terminal", "Serial"} <= names, (
        f"界面 2/5 已开，payload 工具表={sorted(names)}")

    # ── 第 3 步：关掉 Terminal，Serial 保持 —— 只动一个不影响另一个 ──
    reply = stack.rpc("config/set", {"key": "plugin",
                                     "value": {"name": "Terminal", "enabled": False}})
    ui = _ui_states(reply["plugins"])
    assert ui["Terminal"] is False and ui["Serial"] is True, ui
    names = stack.tool_names()
    assert_ui_matches_payload(ui, names, context="A1 关掉 Terminal 后")
    assert "Terminal" not in names and "Serial" in names, sorted(names)

    # ── 第 4 步：全关 → 两源都回到「没有插件工具」──
    for name in ("Serial", "WebSearch", "MCP", "Goal"):
        reply = stack.rpc("config/set", {"key": "plugin",
                                         "value": {"name": name, "enabled": False}})
    ui = _ui_states(reply["plugins"])
    assert ui == ALL_OFF, ui
    names = stack.tool_names()
    assert_ui_matches_payload(ui, names, context="A1 全部关闭后")
    assert names == set(BASE_TOOLS), (
        f"插件全关后 payload 应只剩常驻工具 {sorted(BASE_TOOLS)}，实际 {sorted(names)}")


def test_a1b_panel_list_and_snapshot_agree(project, payloads):
    """A1 附：面板列表（_plugins）与快照（_session_config_payload）必须是同一份口径。

    界面真正渲染的是 `_plugins()` 的数组（前端 applyPlugins），而
    `_session_config_payload()` 是 initialize/回执的分发载体。两者若各算一套，
    「界面说开着」这件事本身就不可信了 —— 那样后面的 A/B 比对也失去意义。
    """
    write_plugin_config(project, {**ALL_OFF, "MCP": True})
    stack = Stack(project, payloads)

    panel = {item["name"]: item["enabled"] for item in stack.panel_plugins()}
    snapshot = _ui_states(stack.ui_plugins())
    states = stack.mgr.plugin_states()
    assert panel == snapshot == states, (
        f"面板={panel}\n快照={snapshot}\n会话生效值={states}")
    # 第三个持有者：registry 的进程级过滤集合（payload 的真正来源）。
    # 两处状态（会话级 _plugin_states / 进程级 _disabled_plugins）只要有一处漏写，
    # 就会出现「界面说 A、payload 是 B」—— 这里一次性把三者钉在一起。
    assert registry.get_plugin_states() == panel, (
        f"registry 过滤集合与会话状态不一致: {registry.get_plugin_states()} != {panel}")
    assert list(panel) == list(registry.PLUGIN_TOOL_NAMES), (
        f"面板项目顺序/来源漂移: {list(panel)}")
    assert panel["MCP"] is True

    assert_ui_matches_payload(panel, stack.tool_names(), context="A1b 面板与快照同源")


# ═══════════════════════════════════════════════════════════════
# A2 会话切换路径
# ═══════════════════════════════════════════════════════════════

def test_a2_session_switch_rebinds_tool_table(project, payloads):
    """A2：会话文件里的「插件」不同 → 切过去后 UI 与 payload 必须一起跟着换。

    这是面板之外的第二条真实入口：插件是**会话级**的，`session/switch` →
    `_bind_plugins` 按会话元数据重绑 registry。「界面说 A 会话没终端」而
    payload 里带着 Terminal（或反过来）就是这个链路的断点。
    """
    write_plugin_config(project, ALL_OFF)          # 游离态默认值：全关
    stack = Stack(project, payloads)
    narnat_dir = stack.mgr.narnat_dir
    system_prompt = stack.result.config.system_prompt

    def _save(name: str, plugins: dict, text: str) -> None:
        err = save_session(
            narnat_dir, name,
            [{"role": "system", "content": system_prompt},
             {"role": "user", "content": text}],
            plugins=plugins)
        assert err == "", f"写会话文件失败: {err}"

    # 会话 A：Terminal 关；会话 B：Terminal 开（会话文件是生产的写入路径）
    _save("只读会话", {**ALL_OFF, "WebSearch": True}, "A 里问过的问题")
    _save("带终端会话", {**ALL_OFF, "Terminal": True}, "B 里问过的问题")

    # ── 切到 A ──
    reply = stack.rpc("session/switch", {"name": "只读会话"})
    ui = _ui_states(reply["plugins"])
    assert ui["Terminal"] is False, f"切到 A 后界面仍显示 Terminal on: {ui}"
    assert ui == stack.mgr.plugin_states(), "界面显示与会话生效值不一致"
    assert ui == _ui_states(stack.ui_plugins()), "回执与快照不是同一口径"
    names = stack.tool_names()
    assert_ui_matches_payload(ui, names, context="A2 切到「只读会话」")
    assert "Terminal" not in names, (
        f"A 会话插件里 Terminal=off，payload 却带着: {sorted(names)}")
    assert "WebSearch" in names, f"A 会话 WebSearch=on，payload 却没有: {sorted(names)}"

    # ── 切到 B ──
    reply = stack.rpc("session/switch", {"name": "带终端会话"})
    ui = _ui_states(reply["plugins"])
    assert ui["Terminal"] is True, f"切到 B 后界面仍显示 Terminal off: {ui}"
    assert ui == stack.mgr.plugin_states(), "界面显示与会话生效值不一致"
    names = stack.tool_names()
    assert_ui_matches_payload(ui, names, context="A2 切到「带终端会话」")
    assert "Terminal" in names, (
        f"B 会话插件里 Terminal=on，payload 却没有: {sorted(names)}")
    assert "WebSearch" not in names, (
        f"B 会话 WebSearch=off，payload 却带着: {sorted(names)}")

    # ── 再切回 A：来回切必须每次都重绑（不能残留 B 的表）──
    reply = stack.rpc("session/switch", {"name": "只读会话"})
    ui = _ui_states(reply["plugins"])
    names = stack.tool_names()
    assert_ui_matches_payload(ui, names, context="A2 切回「只读会话」")
    assert "Terminal" not in names, sorted(names)
    assert ui["Terminal"] is False


# ═══════════════════════════════════════════════════════════════
# A3 启动配置路径
# ═══════════════════════════════════════════════════════════════

def test_a3_startup_config_controls_first_payload(project, payloads):
    """A3：narnat.json 里 Termination/Serial=off → 装配后第一次请求就不含；
    改成 on 后重新装配 → 含。

    走的是 `load_config` 的真实路径（真模板 + 真解析），不是手工塞
    `tools.plugin_tools`。这条防的是「配置读进来了但没落到 registry / 落了但
    LLM 侧拿的还是别的表」。
    """
    write_plugin_config(project, ALL_OFF)
    off_stack = Stack(project, payloads)
    ui = _ui_states(off_stack.ui_plugins())
    names = off_stack.tool_names()
    assert_ui_matches_payload(ui, names, context="A3 启动配置 off")
    assert "Terminal" not in names and "Serial" not in names, (
        f"启动配置 off，第一次请求却带上了: {sorted(names)}")
    assert ui == ALL_OFF, ui

    # 用户改配置后重启后端 = 重新装配（同一个项目根，重新走 load_config）
    write_plugin_config(project, {**ALL_OFF, "Terminal": True, "Serial": True})
    on_stack = Stack(project, payloads)
    ui = _ui_states(on_stack.ui_plugins())
    names = on_stack.tool_names()
    assert_ui_matches_payload(ui, names, context="A3 启动配置 on")
    assert {"Terminal", "Serial"} <= names, (
        f"启动配置 on，第一次请求却没带上: {sorted(names)}")
    assert ui["Terminal"] is True and ui["Serial"] is True, ui

    # 两次装配是同一个进程里的两次 apply_plugin_config：第二次必须覆盖第一次的
    # 过滤集合（否则会残留成「第一次装配的状态」）
    assert registry.get_plugin_states() == {**ALL_OFF, "Terminal": True, "Serial": True}


# ═══════════════════════════════════════════════════════════════
# A4 自检：判据函数不是恒真
# ═══════════════════════════════════════════════════════════════

def test_a4_parity_helper_is_not_vacuous():
    """A4 自检：一致性判据必须能同时抓住两个方向的错配。

    如果 assert_ui_matches_payload 恒真，A1~A3 就只是「读了一个源然后断言
    它自己」—— 那正是本缺陷躲过既有 17 条用例的原因。
    """
    ui_off = {**ALL_OFF, "WebSearch": True}
    assert_ui_matches_payload(ui_off, set(BASE_TOOLS) | {"WebSearch"}, context="自检-一致")

    # 方向 1：界面说关，payload 却有（= 用户报障的形态：界面说谎的反面）
    with pytest.raises(AssertionError) as err:
        assert_ui_matches_payload(ui_off, set(BASE_TOOLS) | {"Terminal"}, context="自检-多")
    assert "Terminal" in str(err.value), str(err.value)

    # 方向 2：界面说开，payload 没有（= 本缺陷的原始形态：AI 拿不到）
    with pytest.raises(AssertionError) as err:
        assert_ui_matches_payload(ui_off, set(BASE_TOOLS), context="自检-少")
    assert "WebSearch" in str(err.value), str(err.value)

    # 方向 3：界面源本身不完整（少一项）不能被当成一致
    partial = {name: True for name in PLUGIN_DEFINITION if name != "Goal"}
    with pytest.raises(AssertionError):
        assert_ui_matches_payload(partial, set(BASE_TOOLS), context="自检-缺项")


def test_a4_plugin_table_covers_registry():
    """A4 附：期望表必须覆盖 registry 的全部插件项。

    registry 新增插件而本文件的映射表没跟上时，A1~A3 的逐插件比对会静默漏掉
    那一项（无断言 = 假通过）。这条把它变成显式失败。
    """
    assert set(PLUGIN_DEFINITION) == set(registry.PLUGIN_TOOL_NAMES), (
        f"插件表漂移：测试期望表={sorted(PLUGIN_DEFINITION)}，"
        f"registry={sorted(registry.PLUGIN_TOOL_NAMES)}")


# ═══════════════════════════════════════════════════════════════
# 附：每次请求「重新派生」不等于「每次请求都不一样」
# ═══════════════════════════════════════════════════════════════

def test_repeated_requests_send_identical_tool_table(project, payloads):
    """同一开关组合下连续两次请求，tools 必须逐字节相同，且不是同一个列表对象。

    这是「改成每次请求现取表」最容易踩的坑：只要派生过程带上顺序抖动或内容抖动，
    服务端的 prompt 前缀缓存就全废（旧实现宁愿用快照的一个理由正是「前缀一变
    缓存全废」）。同时钉住 registry 声明的「不做任何缓存」——两次拿到同一个
    列表对象就说明有人又把表快照/缓存回去了，本缺陷会以另一种形式回来。
    """
    write_plugin_config(project, {**ALL_OFF, "Terminal": True, "Goal": True})
    stack = Stack(project, payloads)

    payloads.clear()
    for _ in range(2):
        gen = stack.llm.chat_stream(MESSAGES)
        try:
            next(gen, None)
        finally:
            gen.close()
    assert len(payloads) == 2, f"预期两次请求，实际 {len(payloads)} 次"

    first = json.dumps(payloads[0].get("tools"), ensure_ascii=False)
    second = json.dumps(payloads[1].get("tools"), ensure_ascii=False)
    assert first == second, (
        "同一开关组合下两次请求的工具表不同 —— 前缀缓存会全部失效\n"
        f"第一次={first[:400]}\n第二次={second[:400]}")
    assert payloads[0]["tools"] is not payloads[1]["tools"], (
        "两次请求拿到了同一个列表对象 —— 工具表被缓存/快照了，"
        "运行期开关将再次流不回 LLM 侧")


# ═══════════════════════════════════════════════════════════════
# 附：headless（子代理）规格钉 —— 全开 12 个工具含 GoalComplete
# ═══════════════════════════════════════════════════════════════

def test_headless_all_plugins_on_yields_twelve_tools(project, payloads):
    """子代理模式：插件全开 → payload 恰好 12 个工具（含 GoalComplete）。

    已裁决规格 1：headless 全部插件开启是正确的，不是缺陷。这里把它钉在
    **装配层 + payload** 上（既有用例只钉到 registry/LLMClient 那一层），
    免得将来有人"顺手"把 headless 的 plugin_states 也切到配置值。
    """
    write_plugin_config(project, ALL_OFF)      # 配置全关，headless 仍然全开
    stack = Stack(project, payloads, headless=True)

    ui = stack.mgr.plugin_states()
    assert ui == ALL_ON, f"headless 下插件应全开，实际 {ui}"

    names = stack.tool_names()
    expected = set(BASE_TOOLS) | set(PLUGIN_DEFINITION.values())
    assert names == expected, f"期望 12 个工具 {sorted(expected)}，实际 {sorted(names)}"
    assert "GoalComplete" in names
    assert_ui_matches_payload(ui, names, context="headless 全开")
