"""模型 / 思考强度会话级持久化 —— 与插件同构、但**不锁定**的守卫。

## 为什么需要（真实需求）

用户要求：模型与思考强度像插件一样写进每个会话文件，每个对话记住自己用的
哪个模型、哪档思考；切回历史会话时界面与真实请求都用**那个会话自己存的值**，
而不是 narnat.json 的全局值（否则「这个对话用 pro 调好了，切走再回来被换成 flash」）。

与插件的唯一区别：模型/思考强度**不锁定**（AI 没在跑就能改），改完写回本会话文件。

## 与插件同构的三个行为

  1. 会话文件有「模型」/「思考强度」字段 → 以它为准；
  2. 旧会话没有该字段 → 用 narnat.json 默认值**回填一次**，此后以实际对话为准；
  3. 游离态（新建对话、还没保存）→ 用 narnat.json 默认值。

## 明确不做：切模型不重建 system prompt

模型名虽然出现在 system prompt 里，但 system 是缓存前缀的一部分，动它会让整段
缓存失效（用户多掏钱）。所以切模型只改会话文件的「模型」字段，system 保持首次
构建时的名字不动；用户靠真实模型行为区分，不靠 system 里的名字文字。

不联网、不开端口、不碰仓库 .narnat：全部在 tmp_path 下，SessionManager 直接构造。
"""

import tempfile

from narnat_agent.config import session_store as ss
from narnat_agent.core.message_list import MessageList
from narnat_agent.core.session_callbacks import SessionManager


def _make_mgr(narnat_dir):
    """构造最小 SessionManager：模型/思考用 dict 承载，system 用固定首建名。"""
    state = {"model": "deepseek-v4-flash", "thinking": "high"}

    # system prompt 首次构建时的模型名（启动那一刻），切模型后**不变**
    ml = MessageList("你是 deepseek-v4-flash 智能体。")
    mgr = SessionManager(
        narnat_dir, ml,
        config_dir="",
        model_getter=lambda: state["model"],
        model_setter=lambda v: state.__setitem__("model", v),
        thinking_effort_getter=lambda: state["thinking"],
        thinking_effort_setter=lambda v: state.__setitem__("thinking", v),
        thinking_options={"low": "快速", "high": "高", "max": "全开"},
        model_options=["deepseek-v4-pro", "deepseek-v4-flash"],
    )
    return mgr, state, ml


def _save(d, name, model=None, thinking=None):
    ss.save_session(d, name, [{"role": "user", "content": "hi"}],
                    plugins={}, model=model, thinking_effort=thinking,
                    expected_signature="")


def test_游离态用_json_默认值():
    d = tempfile.mkdtemp()
    _mgr, state, _ml = _make_mgr(d)
    assert state["model"] == "deepseek-v4-flash"
    assert state["thinking"] == "high"


def test_旧会话无字段_回填_json默认值():
    d = tempfile.mkdtemp()
    mgr, state, _ml = _make_mgr(d)
    _save(d, "s1")  # 不带模型/思考字段
    mgr.on_enter("s1")
    assert state["model"] == "deepseek-v4-flash"
    assert state["thinking"] == "high"
    meta = ss.load_session_meta(d, "s1")
    # 回填：文件里出现了 json 默认值，此后以文件为准
    assert meta.get("模型") == "deepseek-v4-flash"
    assert meta.get("思考强度") == "high"


def test_会话有字段_以字段为准():
    d = tempfile.mkdtemp()
    mgr, state, _ml = _make_mgr(d)
    _save(d, "s2", model="deepseek-v4-pro", thinking="max")
    mgr.on_enter("s2")
    assert state["model"] == "deepseek-v4-pro"
    assert state["thinking"] == "max"


def test_切模型_写回文件但不重建system():
    d = tempfile.mkdtemp()
    mgr, state, ml = _make_mgr(d)
    _save(d, "s3")
    mgr.on_enter("s3")
    assert state["model"] == "deepseek-v4-flash"

    text = mgr.on_mode("deepseek-v4-pro", persist=False)
    assert "deepseek-v4-pro" in text
    # 写回会话文件
    assert ss.load_session_meta(d, "s3").get("模型") == "deepseek-v4-pro"
    # 关键：system prompt 保持首次构建时的名字不动（不破坏缓存前缀）
    assert ml.system_prompt == "你是 deepseek-v4-flash 智能体。"


def test_切会话_模型跟随目标会话_system不动():
    d = tempfile.mkdtemp()
    mgr, state, ml = _make_mgr(d)
    _save(d, "a", model="deepseek-v4-pro", thinking="max")
    _save(d, "b", model="deepseek-v4-flash", thinking="low")

    mgr.on_enter("a")
    assert state["model"] == "deepseek-v4-pro"
    mgr.on_enter("b")
    assert state["model"] == "deepseek-v4-flash"
    assert state["thinking"] == "low"
    # 切回 a：模型回到 pro，不被「掉包」；system 始终是首建名
    mgr.on_enter("a")
    assert state["model"] == "deepseek-v4-pro"
    assert ml.system_prompt == "你是 deepseek-v4-flash 智能体。"


def test_切思考强度_写回文件():
    d = tempfile.mkdtemp()
    mgr, state, _ml = _make_mgr(d)
    _save(d, "s4")
    mgr.on_enter("s4")
    assert state["thinking"] == "high"

    text = mgr.on_thinking("max", persist=False)
    assert "全开" in text
    assert ss.load_session_meta(d, "s4").get("思考强度") == "max"


def test_游离态切模型不写文件():
    d = tempfile.mkdtemp()
    mgr, state, _ml = _make_mgr(d)
    # 游离态（无会话）切模型：只改内存，无文件可写，不报错
    text = mgr.on_mode("deepseek-v4-pro", persist=False)
    assert "deepseek-v4-pro" in text
    assert state["model"] == "deepseek-v4-pro"
