"""
会话管理命令 ── /save /ls /cd /rm /skill /clear

命令可用性由当前会话状态决定：
  NoSession:   /save /cd /rm /ls /exit
  RootSession: /save /cd /rm(仅儿子) /explore /ls /exit
  ChildSession: /cd /done /ls /exit

Tab 补全只显示当前状态拥有的命令。

命令注册：用 @_register("name") 装饰器替代 if/elif 链，
新增命令只需添加一个装饰函数，无需修改 _dispatch_command。
"""

from enum import IntEnum
from typing import Callable, Dict, Optional

from prompt_toolkit.completion import Completer, Completion

from .colors import (R,
    CMD_SUCCESS, CMD_ERROR, CMD_HINT, CMD_HIGHLIGHT, CMD_MUTED,
    _stdout_write)


class CommandResult(IntEnum):
    """命令分发返回值。继承 int，与旧代码完全兼容。"""
    UNKNOWN = 0  # 未知命令
    HANDLED = 1  # 已处理，继续主循环
    EXIT = 2     # 退出 agent 进程
    FAILED = 3   # 已处理但失败了（参数缺失、状态不可用、业务返回错误）；RPC 层据此判成败


# ═══════════════════════════════════════════════════════════════
# Tab 补全
# ═══════════════════════════════════════════════════════════════

class _CommandCompleter(Completer):
    """命令补全：从当前状态获取可用命令，/cd /rm 动态补全会话名"""

    _NAME_COMMANDS = {
        "/cd":       "on_list_names_tree",
        "/rm":       "on_list_rm_names",
        "/thinking": "on_list_thinking_options",
        "/mode":     "on_list_model_names",
        "/plugin":   "on_list_plugin_names",
    }

    _STATIC_OPTIONS = {
        "/ls":   ["--all"],
        "/goal": ["on", "off"],
    }

    # 二级固定值（_NAME_COMMANDS 内命令的第二个参数）
    _VALUE_OPTIONS = {
        "/plugin": ["on", "off"],
    }

    def __init__(self, mgr):
        self._mgr = mgr

    def get_completions(self, document, complete_event):
        text = document.text_before_cursor.lstrip()
        if not text.startswith("/"):
            return

        commands = self._mgr.available_commands()
        parts = text.split()
        num_parts = len(parts)

        if num_parts == 1 and not text.endswith(" "):
            word = parts[0].lower()
            for cmd, meta in commands.items():
                if cmd.startswith(word):
                    yield Completion(
                        cmd[len(word):],
                        start_position=0,
                        display_meta=meta,
                    )
            return

        if num_parts >= 1:
            cmd = parts[0].lower()
            if cmd == "/skill" and cmd in commands:
                yield from self._skill_completions(text[len(parts[0]):].lstrip())
                return
            if cmd in self._NAME_COMMANDS:
                names = getattr(self._mgr, self._NAME_COMMANDS[cmd])()
                if num_parts == 1 and text.endswith(" "):
                    for name in names:
                        yield Completion(name, start_position=0)
                elif num_parts == 2 and not text.endswith(" "):
                    prefix = parts[1]
                    if "/" in prefix:
                        slash_pos = prefix.rfind("/")
                        parent_part = prefix[:slash_pos + 1]
                        child_prefix = prefix[slash_pos + 1:]
                        for name in names:
                            if name.startswith(prefix) and "/" in name:
                                child_name = name[len(parent_part):]
                                if child_name.startswith(child_prefix):
                                    yield Completion(
                                        child_name,
                                        start_position=-len(child_prefix),
                                    )
                    else:
                        for name in names:
                            if name.startswith(prefix):
                                yield Completion(
                                    name[len(prefix):],
                                    start_position=0,
                                )
                elif num_parts == 2 and text.endswith(" "):
                    # 第二参数为固定值（如 /plugin <名称> <on|off>）
                    for opt in self._VALUE_OPTIONS.get(cmd, []):
                        yield Completion(opt, start_position=0)
                elif num_parts == 3 and not text.endswith(" "):
                    prefix = parts[2]
                    for opt in self._VALUE_OPTIONS.get(cmd, []):
                        if opt.startswith(prefix):
                            yield Completion(opt[len(prefix):], start_position=0)
            elif num_parts == 1 and text.endswith(" "):
                for opt in self._STATIC_OPTIONS.get(cmd, []):
                    yield Completion(opt, start_position=0)

    def _skill_completions(self, word: str):
        """技能层级补全：目录逐层进入（显示为 目录/ ），叶子（.md 文件或单技能目录）裸名显示。

        word: /skill 后面的参数部分（可能为空或含空格）。层级用 / 分隔（兼容 \\）。
        补全顺序：按当前层级逐步给出，而非一次性列出全部技能。
        """
        tree = self._mgr.on_list_skill_tree()
        word = word.replace("\\", "/")
        segs = word.split("/")
        if segs and segs[-1] == "":
            prefix = ""
            segs = segs[:-1]
        else:
            prefix = segs[-1] if segs else ""
            segs = segs[:-1] if segs else []
        nodes = tree
        for seg in segs:
            nxt = None
            for node in nodes:
                if node.get("type") == "dir" and node["name"] == seg:
                    nxt = node["children"]
                    break
            if nxt is None:
                return
            nodes = nxt
        for node in nodes:
            name = node["name"]
            if not name.startswith(prefix):
                continue
            if name == prefix:
                # 名字已完整输入：目录 → 补 "/" 进入下一层（单技能目录也允许进入查看）；
                # 文件 → 无更多层级，不产出空补全（避免 Tab 后无任何可见反馈）
                if node.get("type") == "dir":
                    yield Completion("/", start_position=0, display_meta="进入目录")
                continue
            if node.get("type") == "dir" and not node.get("single"):
                yield Completion(name[len(prefix):] + "/", start_position=0,
                                 display_meta="目录")
            else:
                meta = "系统技能" if node.get("origin") == "system" else "项目技能"
                yield Completion(name[len(prefix):], start_position=0,
                                 display_meta=meta)


# ═══════════════════════════════════════════════════════════════
# 命令注册表 — @_register("name") 装饰器替代 if/elif 链
# ═══════════════════════════════════════════════════════════════

_commands: Dict[str, Callable] = {}


def _register(name: str):
    """装饰器：将函数注册为命令处理器。"""
    def decorator(fn: Callable) -> Callable:
        _commands[name] = fn
        return fn
    return decorator


def _require_args(args: str, hint: str) -> Optional[str]:
    """通用参数检查：无参数时打印用法提示并返回错误消息。"""
    if not args:
        _stdout_write(f"  {CMD_HINT}{hint}{R}\n")
        return "missing_args"
    return None


@_register("clear")
def _cmd_clear(args: str, mgr) -> CommandResult:
    _stdout_write("\033[2J\033[H")
    return CommandResult.HANDLED


@_register("compact")
def _cmd_compact(args: str, mgr) -> CommandResult:
    """手动压缩上下文：摘要全部历史，保留近期尾部；过程中可按 Esc 取消"""
    if args.strip():
        _stdout_write(f"  {CMD_HINT}用法: /compact（无参数）{R}\n")
        return CommandResult.FAILED
    try:
        status, text = mgr.on_compact()
    except Exception as e:
        # 命令层兜底：压缩内部异常不应把整个进程带崩。此处不宣称历史状态
        # （异常可能发生在压缩生效后的落盘阶段）
        _stdout_write(f"  {CMD_ERROR}压缩中断: 内部异常({e}){R}\n")
        return CommandResult.FAILED
    if status == "error" and "取消" in text:
        color = CMD_MUTED  # 用户主动取消属正常操作，非错误
    else:
        color = {"ok": CMD_SUCCESS, "empty": CMD_HINT}.get(status, CMD_ERROR)
    _stdout_write(f"  {color}{text}{R}\n")
    return CommandResult.FAILED if status == "error" and "取消" not in text else CommandResult.HANDLED


@_register("explore")
def _cmd_explore(args: str, mgr) -> CommandResult:
    if _require_args(args, "用法: /explore <名称>"):
        return CommandResult.FAILED
    result = mgr.on_explore(args)
    if result:
        _stdout_write(f"  {CMD_ERROR}{result}{R}\n")
    else:
        _stdout_write(f"  {CMD_SUCCESS}已进入探索分支: {CMD_HIGHLIGHT}{args}{R}  "
                      f"{CMD_MUTED}(/done 合并结论, /exit 暂离){R}\n")
    return CommandResult.FAILED if result else CommandResult.HANDLED


@_register("done")
def _cmd_done(args: str, mgr) -> CommandResult:
    result = mgr.on_done()
    if result:
        _stdout_write(f"  {CMD_ERROR}{result}{R}\n")
    else:
        _stdout_write(f"  {CMD_SUCCESS}探索分支已完成，结论已合并{R}\n")
    return CommandResult.FAILED if result else CommandResult.HANDLED


@_register("goal")
def _cmd_goal(args: str, mgr) -> CommandResult:
    """审核模式：/goal on [N] 开启（N=临时轮数上限），/goal off 关闭，/goal 查看状态

    全部判定与状态变更都在 SessionManager.on_goal（终端与 RPC 的唯一实现），
    这里只按 status 着色打印。
    """
    status, text = mgr.on_goal(args.strip() if args else "")
    color = {"ok": CMD_SUCCESS, "info": CMD_HIGHLIGHT,
             "hint": CMD_MUTED, "error": CMD_ERROR}.get(status, CMD_MUTED)
    _stdout_write(f"{color}{text}{R}\n")
    return CommandResult.FAILED if status == "error" else CommandResult.HANDLED


@_register("save")
def _cmd_save(args: str, mgr) -> CommandResult:
    result = mgr.on_save(args)
    if result:
        _stdout_write(f"  {CMD_ERROR}{result}{R}\n")
    else:
        if args:
            _stdout_write(f"  {CMD_SUCCESS}会话已保存: {CMD_HIGHLIGHT}{args}{R}\n")
        else:
            saved_name = mgr.state.session_name()
            label = saved_name if saved_name else ""
            _stdout_write(f"  {CMD_SUCCESS}会话已保存: {CMD_HIGHLIGHT}{label}{R}\n")
    return CommandResult.FAILED if result else CommandResult.HANDLED


@_register("ls")
def _cmd_ls(args: str, mgr) -> CommandResult:
    result = mgr.on_show(args)
    if result:
        _stdout_write(result + "\n")
    else:
        _stdout_write(f"  {CMD_MUTED}(无已保存会话){R}\n")
    return CommandResult.HANDLED


@_register("cd")
def _cmd_cd(args: str, mgr) -> CommandResult:
    if _require_args(args, "用法: /cd <名称>"):
        return CommandResult.FAILED
    result = mgr.on_enter(args)
    if result:
        _stdout_write(f"  {CMD_ERROR}{result}{R}\n")
    else:
        _stdout_write(f"  {CMD_SUCCESS}已进入会话: {CMD_HIGHLIGHT}{args}{R}\n")
    return CommandResult.FAILED if result else CommandResult.HANDLED


def known_command(name: str) -> bool:
    """是否是已注册的命令名（不论当前会话状态是否可用）。"""
    return name.lower().lstrip("/") in _commands


def is_command_or_skill(name: str, mgr) -> bool:
    """这个「/ 名字」是已注册命令，或能当成技能加载（技能只探测，不注入上下文）。

    供 chat/insert 这类「本轮中途不执行命令」的守卫用：它们只需要判断分类，
    不能真去加载技能（那会往上下文里塞内容）。
    """
    if known_command(name):
        return True
    if mgr is None or not name:
        return False
    has = getattr(mgr, "has_skill", None)
    if has is None:
        return False
    try:
        return bool(has(name))
    except Exception:
        return False


def _load_implicit_skill(name: str, mgr) -> bool:
    """把「/名称」当成技能名加载（等价 /skill 名称）。没有这个技能返回 False。

    为什么要有这条路：用户输入「/注释内容」这种纯文本时（如 /* 说明 */），
    把它当命令报「没有这个命令」纯属噪音。命令表里没有 → 按技能名再试一次；
    技能也没有 → 返回 UNKNOWN，由调用方把原文当普通提问。
    只取命令名，不带后面的参数：`/docs/api.md 补充说明` 里技能就是 docs/api.md。
    """
    if mgr is None or not name:
        return False
    try:
        err = mgr.on_skill(name)
    except Exception:
        # 名字里带通配符/换行等非法字符时，底层文件探测可能抛异常。
        # 这里只关心「能不能当技能加载」，异常一律视为不匹配，不能让命令层崩。
        return False
    if err:
        return False
    _stdout_write(f"  {CMD_SUCCESS}已加载技能: {CMD_HIGHLIGHT}{name}{R}\n")
    return True


@_register("skill")
def _cmd_skill(args: str, mgr) -> CommandResult:
    if _require_args(args, "用法: /skill <名称 | 项目目录/文件.md>"):
        return CommandResult.FAILED
    result = mgr.on_skill(args)
    if result:
        _stdout_write(f"  {CMD_ERROR}{result}{R}\n")
    else:
        _stdout_write(f"  {CMD_SUCCESS}已加载技能: {CMD_HIGHLIGHT}{args}{R}\n")
    return CommandResult.FAILED if result else CommandResult.HANDLED


@_register("rm")
def _cmd_rm(args: str, mgr) -> CommandResult:
    if _require_args(args, "用法: /rm <名称 | --all>"):
        return CommandResult.FAILED
    result = mgr.on_delete(args)
    if result:
        _stdout_write(f"  {CMD_ERROR}{result}{R}\n")
    else:
        _stdout_write(f"  {CMD_SUCCESS}已标记删除: {CMD_HIGHLIGHT}{args}{R}  "
                      f"{CMD_MUTED}(退出agent时生效){R}\n")
    return CommandResult.FAILED if result else CommandResult.HANDLED


@_register("thinking")
def _cmd_thinking(args: str, mgr) -> CommandResult:
    result = mgr.on_thinking(args.strip() if args else "")
    if result.startswith("无效值"):
        _stdout_write(f"  {CMD_ERROR}{result}{R}\n")
        return CommandResult.FAILED
    _stdout_write(f"  {CMD_HIGHLIGHT}{result}{R}\n")
    return CommandResult.HANDLED


@_register("thinkback")
def _cmd_thinkback(args: str, mgr) -> CommandResult:
    """思考回传开关：/thinkback 查状态，/thinkback on|off 切换"""
    result = mgr.on_thinkback(args.strip() if args else "")
    if result.startswith("无效值"):
        _stdout_write(f"  {CMD_ERROR}{result}{R}\n")
        return CommandResult.FAILED
    _stdout_write(f"  {CMD_HIGHLIGHT}{result}{R}\n")
    return CommandResult.HANDLED


@_register("plugin")
def _cmd_plugin(args: str, mgr) -> CommandResult:
    """插件开关：/plugin 查看状态，/plugin <名称> <on|off> 改配置（会话内生效）"""
    status, text = mgr.on_plugin(args.strip() if args else "")
    color = {"ok": CMD_SUCCESS, "info": CMD_HIGHLIGHT,
             "hint": CMD_MUTED, "error": CMD_ERROR}.get(status, CMD_MUTED)
    _stdout_write(f"{color}{text}{R}\n")
    return CommandResult.FAILED if status == "error" else CommandResult.HANDLED


@_register("mode")
def _cmd_mode(args: str, mgr) -> CommandResult:
    result = mgr.on_mode(args.strip() if args else "")
    if result.startswith("无效值"):
        _stdout_write(f"  {CMD_ERROR}{result}{R}\n")
        return CommandResult.FAILED
    elif result.startswith("设置成功"):
        _stdout_write(f"  {CMD_SUCCESS}{result}{R}\n")
    else:
        _stdout_write(f"  {CMD_HIGHLIGHT}{result}{R}\n")
    return CommandResult.HANDLED


@_register("exit")
def _cmd_exit(args: str, mgr) -> CommandResult:
    # 退出语义按状态机（README）：NoSession /exit=退出程序；
    # RootSession /exit=退出会话回 NoSession；ChildSession /exit=暂离分支回 RootSession。
    # 判据取"进入时是否已在 NoSession"——on_exit() 会先切换状态，不能在切换后再判。
    was_no_session = mgr.should_exit_agent()
    was_child = mgr.is_child_session()
    result = mgr.on_exit()
    if result:
        # 状态切换失败（如子会话父文件损坏）：只报错，不打印"已暂离/已退出"误导提示
        _stdout_write(f"  {CMD_ERROR}{result}{R}\n")
        return CommandResult.FAILED
    if was_no_session:
        return CommandResult.EXIT
    if was_child:
        _stdout_write(f"  {CMD_SUCCESS}已暂离探索分支{R}  "
                      f"{CMD_MUTED}(/cd 回来继续){R}\n")
    else:
        _stdout_write(f"  {CMD_MUTED}已退出会话{R}\n")
    return CommandResult.HANDLED


# ═══════════════════════════════════════════════════════════════
# _dispatch_command — 统一入口
# ═══════════════════════════════════════════════════════════════

def _dispatch_command(cmd: str, args: str, mgr) -> CommandResult:
    """分发命令。查注册表 → 可用性校验 → 调用处理器。

    /clear 始终可用（不依赖会话状态），其余命令校验 available_commands()。
    """
    # 技能名区分大小写（Linux 上文件系统如此），命令名不区分：先留一份原文
    raw = cmd.strip().lstrip("/")
    cmd = cmd.lower().lstrip("/")
    if cmd == "clear":
        return _cmd_clear(args, mgr)
    if mgr is None:
        return CommandResult.UNKNOWN
    if cmd == "goal":
        return _cmd_goal(args, mgr)
    if cmd == "plugin":
        return _cmd_plugin(args, mgr)
    available = mgr.available_commands()


    cmd_slash = f"/{cmd}"
    if cmd_slash not in available:
        # 已知命令但当前状态不可用：明确提示（README 只把"不在命令表"的
        # / 输入交给 AI；静默转对话会让用户"输入命令无任何反应"）
        if cmd in _commands:
            _stdout_write(f"  {CMD_ERROR}/{cmd} 在当前状态下不可用{R}\n")
            return CommandResult.FAILED
        # 不在命令表里 → 按技能名再试一次（/技能名 等价 /skill 技能名）。
        # 技能也没有就是一段普通文本（如 /* 注释内容 */）：返回 UNKNOWN，
        # 由调用方当提问发出，不再报「没有这个命令」。
        if _load_implicit_skill(raw, mgr):
            return CommandResult.HANDLED
        return CommandResult.UNKNOWN

    handler = _commands.get(cmd)
    if handler is None:
        return CommandResult.UNKNOWN
    return handler(args, mgr)
