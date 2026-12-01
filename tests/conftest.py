"""pytest 基础配置：导入路径 + 跨用例的全局状态复位 + 「缺陷复现」变异开关。

registry 的插件开关是**进程级**全局状态（真实运行期由 SessionManager 按会话写入），
用例之间必须复位——否则一条用例打开的 Terminal 会泄漏到下一条，契约用例就变成
「看谁先跑」的随机结果。
"""

import os
import sys

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

# 导入必须在 sys.path 调整之后（tests/ 不在包内）
from narnat_agent.tools import registry

# ═══════════════════════════════════════════════════════════════
# 变异开关：把「工具表快照」这个缺陷原样放回去（默认关闭）
#
# 它不是给日常回归用的，是给新用例做**反向有效性自证**用的：
# 设 NARNAT_TEST_REINTRODUCE_TOOL_TABLE_SNAPSHOT=1 后，LLMClient 的取表函数退回
# 缺陷发生时那份语义 —— 构造客户端时把表取一次冻住，之后永不再取。此时
# test_plugin_ui_parity.py 的 A1/A2 必须变红（实测见任务报告）。
# 若哪天它们仍然全绿，说明那些用例其实测不出本缺陷，守卫是假的。
#
# 只改内存里的函数引用（monkeypatch 自动还原），不动任何生产文件。
# ═══════════════════════════════════════════════════════════════
REINTRODUCE_SNAPSHOT_ENV = "NARNAT_TEST_REINTRODUCE_TOOL_TABLE_SNAPSHOT"
_TRUTHY = ("1", "true", "yes", "on")


@pytest.fixture(autouse=True)
def _maybe_reintroduce_tool_table_snapshot(monkeypatch):
    """按环境变量把 LLMClient 的 provider 退回「启动快照」语义（默认不生效）。"""
    if os.environ.get(REINTRODUCE_SNAPSHOT_ENV, "").strip().lower() not in _TRUTHY:
        yield
        return

    from narnat_agent.core import llm as _llm

    real_as_tool_provider = _llm._as_tool_provider

    def _snapshot_provider(tool_definitions):
        """缺陷语义：构造那一刻取一次表，之后永远返回这份冻结的列表。"""
        provider = real_as_tool_provider(tool_definitions)
        frozen = list(provider())
        return lambda: frozen

    monkeypatch.setattr(_llm, "_as_tool_provider", _snapshot_provider)
    yield


@pytest.fixture(autouse=True)
def _isolate_registry_state():
    """每个用例前后复位「插件开关」与「运行时动态工具表」。

    动态工具表在真实运行期由 MCP 注册（当前无调用点，见测试报告的披露项），
    这里一并清空，保证用例看到的表只由本用例的开关组合决定。
    """
    plugin_snapshot = registry.get_plugin_states()
    impl_snapshot = dict(registry._DYNAMIC_IMPLEMENTATIONS)
    defs_snapshot = list(registry._DYNAMIC_DEFINITIONS)
    # 起点固定：不继承上一条用例留下的动态工具
    registry._DYNAMIC_IMPLEMENTATIONS.clear()
    registry._DYNAMIC_DEFINITIONS.clear()
    try:
        yield
    finally:
        registry.apply_plugin_config(plugin_snapshot)
        registry._DYNAMIC_IMPLEMENTATIONS.clear()
        registry._DYNAMIC_IMPLEMENTATIONS.update(impl_snapshot)
        registry._DYNAMIC_DEFINITIONS[:] = defs_snapshot
