"""Shell工具 —— 纯管道，AI写什么就执行什么

Windows 用 PowerShell 执行（优先 pwsh 7，回退系统自带 Windows PowerShell 5.1），
Linux/macOS 用 bash -c。命令原样交给 shell 自己解释，框架不做任何语法改写；
超时/ESC 杀整棵进程树；报错原样返回；workdir 决定本次命令的起始目录。
"""

import os
import subprocess
import sys
import threading
import time
from typing import Optional

from . import truncate_store
from .. import safety
from ..exec_signal import rc_line, error_line, tag_error, safe_cut_points, strip_tags
from ..tool_context import AWAIT_CONFIRM
from ..param_utils import to_bool


class BashRuntime:
    """Shell 工具全部模块级状态与参数（原散落的模块级全局收敛于此）。

    - active_proc/interrupted: 跨调用共享的可变状态（ESC 打断路径）
    - utf8_env: 子进程环境（导入时构建一次）
    - 正则/平台常量: 仅本模块使用
    """
    # 删除命令正则 / git 命令正则：共享定义源 tools/safety.py（安全判定语义恒等）
    RE_DELETE = safety.RE_DELETE
    RE_GIT = safety.RE_GIT

    # 子进程环境变量：强制 UTF-8 编码，解决 Windows 下 Python print emoji 等
    # Unicode 字符在 GBK 代码页下报 UnicodeEncodeError 的问题。
    # NO_COLOR=1：pwsh 7 默认给报错/表格输出加 ANSI 色码（\x1b[31;1m…），
    # 管道里也不去掉，AI 看到的就是 [31;1mGet-Item: \x1b… 这类噪音；
    # 环境变量关掉它（与 dsh pwsh-local 的 ENV_OVERRIDES 同款），
    # 不改命令文本——$PSStyle.OutputRendering 属于往命令里加语句。
    utf8_env = os.environ.copy()
    utf8_env["PYTHONIOENCODING"] = "utf-8"
    utf8_env["PYTHONUTF8"] = "1"
    utf8_env["NO_COLOR"] = "1"

    # 当前运行的前台进程（agent层ESC打断后可调用kill_active杀掉）
    active_proc: Optional[subprocess.Popen] = None
    active_proc_lock = threading.Lock()

    # ESC打断标记，kill_active()设置，execute()检查后清除
    interrupted = False

    # 读线程收尾宽限（秒），供 _drain_readers 共享一个截止（详见该函数）
    DRAIN_GRACE = 0.3

    PLATFORM_LABEL = "Windows(PowerShell)" if sys.platform == "win32" else "Linux/macOS(bash)"

    # Windows 子进程使用独立（无窗口）控制台：否则子进程内 chcp/cls 等直写
    # 控制台的命令会清掉用户终端屏幕（WT 清可见区、conhost 清全缓冲）；
    # 独立后这类直写只落在子进程自己的隐藏缓冲区。非 Windows 恒为 0
    # （CREATE_NO_WINDOW 属性 Unix 的 subprocess 模块不存在；creationflags
    # 传非 0 亦会 ValueError）
    WIN_NO_WINDOW = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0


# （以上模块级状态已收敛为 BashRuntime 类成员）

DEFINITION = {
    "type": "function",
    "function": {
        "name": "Shell",
        "description": (
            f"本地Shell — 在{BashRuntime.PLATFORM_LABEL}执行命令，命令原样交给该 shell 解释执行。"
            "每次调用都是新进程：cd 与环境变量不作用于后续调用，需要指定目录请用 workdir。"
            "Linux/macOS 为 bash 语法；Windows 为 PowerShell 语法（路径写 C:\\...，变量写 $env:NAME）。"
            "长输出超出 max_output_chars 时保留首尾，完整输出落盘并在提示中给出路径。"
            "前台同步返回输出，支持后台任务。"
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "command": {
                    "type": "string",
                    "description": "命令。前台执行或 background=true 时必填；bg 管理操作可省略。",
                },
                "workdir": {
                    "type": "string",
                    "description": "本次命令的工作目录（绝对路径，或相对当前目录的路径）。省略则用当前目录。",
                },
                "timeout": {
                    "type": "integer",
                    "description": "前台=超时秒数，默认120。bg=wait 时=最长等待秒数。",
                },
                "max_output_chars": {
                    "type": "integer",
                    "description": "最大输出字符数，默认4000。仅前台生效。超出保留首尾，完整输出落盘并在提示中给出路径。",
                },
                "background": {
                    "type": "boolean",
                    "description": "true=后台执行，立即返回 bgN。结果写入 bgN.log（提交时返回绝对路径）。并发上限8个，会话结束自动清理。",
                },
                "bg": {
                    "type": "string",
                    "description": "status 查看状态；wait 等待完成（超时返回快照）；cancel 取消（杀进程树，已产出保留）。",
                },
                "id": {
                    "type": "integer",
                    "description": "后台任务编号。bg=cancel 时必填。",
                },
            },
            "required": [],
        },
    },
}


CAPABILITY = {
    "label": "执行命令",
    "dispatch": "serial",
    "summary": "command",
    "trusted_output": False,
}


def kill_active():
    """杀掉当前正在运行的前台子进程（ESC打断时由agent调用）

    杀进程树改在后台线程执行：ESC打断后主线程立即返回，
    输入界面马上还给用户；杀树期间用户输入新命令不受影响
    （新命令是新Popen，会覆盖BashRuntime.active_proc，后台线程持有旧proc引用）。
    """
    BashRuntime.interrupted = True
    with BashRuntime.active_proc_lock:
        proc = BashRuntime.active_proc
    if proc is not None and proc.poll() is None:
        threading.Thread(target=_kill_proc_tree, args=(proc,), daemon=True).start()


def _find_executable(*names: str) -> Optional[str]:
    """按优先级查找可执行文件，返回第一个找到的名称或路径。"""
    import shutil
    for name in names:
        if shutil.which(name):
            return name
    return None


# PowerShell 编码前导：Windows 下 PowerShell 5.1 的 [Console]::OutputEncoding 默认是
# 控制台 OEM 代码页（简中=936/GBK），输出到管道会给 GBK 字节，而本工具统一按 UTF-8
# 解码 → 中文乱码。命令前先钉死输出编码为 UTF-8（与 dsh pwsh-local 同款做法）；
# $ProgressPreference 关进度流，否则 5.1 首次加载模块会把进度记录（CLIXML）写到
# stderr，混进报错正文。两条语句用 `; ` 连在第 1 行，PS 报错的行号仍是"行:1"。
POWERSHELL_PREAMBLE = (
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; "
    "$ProgressPreference = 'SilentlyContinue'; "
)


def _powershell_exe() -> Optional[str]:
    """解析 PowerShell 可执行文件：pwsh 7 优先，回退系统自带 Windows PowerShell 5.1。

    顺序对齐 dsh pwsh-local：固定安装位（%ProgramFiles%\\PowerShell\\7）→ PATH 里的
    pwsh（含 Microsoft Store 安装）→ 系统自带 5.1（%SystemRoot%\\System32\\WindowsPowerShell\\v1.0）。
    """
    import shutil
    program_files = os.environ.get("ProgramFiles", r"C:\Program Files")
    system_root = os.environ.get("SystemRoot", r"C:\Windows")
    candidates = [
        os.path.join(program_files, "PowerShell", "7", "pwsh.exe"),
        shutil.which("pwsh"),
        os.path.join(system_root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        shutil.which("powershell"),
    ]
    for candidate in candidates:
        if candidate and os.path.isfile(candidate):
            return candidate
    return None


def _shell_argv(command: str) -> Optional[list]:
    """当前平台的 shell 启动 argv：命令原样作为最后一项传入，不做任何改写。

    找不到可用 shell 返回 None（调用方据此给出错误文案）。
    """
    if sys.platform == "win32":
        exe = _powershell_exe()
        if exe is None:
            return None
        return [
            exe, "-NoLogo", "-NoProfile", "-NonInteractive",
            "-Command", POWERSHELL_PREAMBLE + command,
        ]
    shell = _find_executable("bash", "sh")
    if shell is None:
        return None
    return [shell, "-c", command]


def _shell_missing_message() -> str:
    """shell 不可用时的报错文案。"""
    if sys.platform == "win32":
        return "未找到 PowerShell"
    return "未找到 bash/sh"


def _decode_line(line: bytes) -> str:
    """单行解码：utf-8 严格 → gbk 严格 → utf-8 replace 兜底。"""
    if not line:
        return ""
    try:
        return line.decode("utf-8")
    except UnicodeDecodeError:
        pass
    try:
        return line.decode("gbk")
    except UnicodeDecodeError:
        pass
    return line.decode("utf-8", errors="replace")


def _decode_mixed_lines(raw: bytes) -> str:
    """逐行解码混合编码流（行分隔保留原样）。

    整段严格解码只适用于"单一编码"输出；同一 stdout 里 GBK 段（cmd 内建命令）
    与 UTF-8 段（python 等）混排时两级严格解码必然全失败，replace 兜底会把
    GBK 段整段变成乱码。此处按行各自判定编码，两段都能还原。
    性能：线性扫描（按 \\n 切分 + 每行两次严格解码尝试），仅在整段解码已失败
    时才走到这里，常规单编码输出不受影响。
    """
    out = []
    for i, line in enumerate(raw.split(b"\n")):
        if i:
            out.append("\n")
        out.append(_decode_line(line))
    return "".join(out)


def _decode_output(raw: bytes) -> str:
    """安全解码子进程输出。Windows下回退GBK，Unix下仅UTF-8。"""
    if not raw:
        return ""
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        pass
    if sys.platform == "win32":
        try:
            return raw.decode("gbk")
        except UnicodeDecodeError:
            pass
        # GBK 与 UTF-8 段混排（如 `echo 中文 & python -c "print('中文')"`）：
        # 整段两级严格解码全失败 → 逐行判定，避免 GBK 段被 replace 打烂
        return _decode_mixed_lines(raw)
    return raw.decode("utf-8", errors="replace")


def _kill_proc_tree(proc: subprocess.Popen):
    """杀掉进程树（Unix用killpg，Windows用taskkill）"""
    if proc.poll() is not None:
        return
    pid = proc.pid
    if sys.platform == "win32":
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(pid)],
                capture_output=True,
                timeout=5,
            )
        except Exception:
            pass
    else:
        import signal
        try:
            os.killpg(os.getpgid(pid), signal.SIGKILL)
        except (ProcessLookupError, OSError):
            pass


def _drain_readers(*threads) -> None:
    """读线程收尾：共享一个宽限，而非逐个 join 各自的超时。

    `start /b` 分离出的孙进程会继承管道写端，cmd.exe 退出后管道仍不 EOF，
    读线程一直阻塞在 read()；逐个 join(timeout=5) 会串成 10 秒天花板，
    命令早已结束却仍要等满。管道背压使 cmd 退出时缓冲留存有界（毫秒级可
    读完），故共享宽限只对"永不 EOF"的分离场景生效，正常命令零影响。
    """
    deadline = time.time() + BashRuntime.DRAIN_GRACE
    for t in threads:
        remain = deadline - time.time()
        if remain > 0:
            t.join(timeout=remain)


def _truncate_output(text: str, max_chars: int) -> str:
    """截断输出：保留头部和尾部（尾部常含命令最后输出，对AI判断执行结果至关重要），中段提示。

    切点先做标签吸附（safe_cut_points）：框架标签不允许被切开——残缺
    片段无法被 strip_tags 匹配，会泄漏给AI并让失败判定失效。
    截断发生时完整输出落盘（truncate_store，进程专属临时目录），提示中
    给出文件路径供AI用 Read/Grep 查询完整内容；落盘失败退回原提示文案。
    """
    if max_chars <= 0:
        return error_line("max_output_chars需为正整数")
    if len(text) <= max_chars:
        return text
    head = max_chars * 2 // 3
    head_end, tail_start = safe_cut_points(text, head, len(text) - (max_chars - head))
    # 落盘前剥离进程级随机标签：标签是防伪协议的一部分，不得经落盘文件
    # 泄漏（AI 已知标签后可伪造 has_error 判定；AI 视图本来也不含标签）
    full_path = truncate_store.store_output(strip_tags(text))
    tip = f"完整输出: {full_path}" if full_path else "完整输出未能落盘"
    return (
        text[:head_end]
        + f"\n...[中间截断: 原输出{len(text)}字符，中段已丢弃。"
          f"已保留首{head_end}字符、尾{len(text) - tail_start}字符。{tip}]\n"
        + text[tail_start:]
    )


def execute(
    command: str = None,
    workdir: str = None,
    timeout: int = 120,
    max_output_chars: int = 4000,
    max_output_tokens: int = None,
    background: bool = False,
    bg: str = None,
    id: int = None,
    _tool_context=None,
) -> str:
    """
    执行shell命令。AI写什么就执行什么，不做任何改写。

    Windows: PowerShell（优先 pwsh 7，回退 Windows PowerShell 5.1）；
    Linux/macOS: bash -c。每次调用都是新进程，cd/变量不跨调用。

    前台（默认）: command 同步执行，返回 stdout + stderr + 退出码。
    后台: background=true 提交后台任务（立即返回 bgN，结果落盘会话专属临时目录，
    绝对路径随提交返回）；bg=status/wait/cancel 管理后台任务（见 tools/background 模块）。

    Args:
        command: shell命令（前台必填；background=true 提交时必填；bg 操作可省略）
        workdir: 本次命令的工作目录（绝对路径或相对当前目录；省略=当前目录）
        timeout: 超时秒数（前台=命令超时；bg=wait 时=最长等待秒数）
        max_output_chars: 返回内容最大字符数，正整数，默认4000（仅前台生效）
        max_output_tokens: max_output_chars 的别名（字符数语义），两者同传以本参数为准
        background: true=命令后台执行
        bg: 后台任务管理操作: status / wait / cancel
        id: 后台任务编号（bg=cancel 时必填）
        _tool_context: 工具运行时上下文（内部参数，由registry注入）

    Returns:
        前台: stdout + stderr + 退出码；后台: 提交/状态/等待/取消结果
    """
    # 函数内多分支读写该标志（BashRuntime.interrupted）
    # AI可能传字符串类型的数值参数，统一转int（与Grep/Read容错风格一致）
    # OverflowError：JSON 里的 1e999 → float('inf')，int(inf) 抛 OverflowError
    try:
        timeout = int(timeout) if timeout is not None else 120
        if max_output_tokens is not None:
            max_output_chars = max_output_tokens  # 别名：归一化后统一走字符语义
        max_output_chars = int(max_output_chars) if max_output_chars is not None else 4000
    except (TypeError, ValueError, OverflowError):
        return error_line("timeout/max_output_chars需为整数")
    # LLM 偶发把布尔值写成字符串（background="false"）：bool("false") 恒为 True，
    # 会把前台命令意外转入后台（前台拿不到输出），必须按字符串语义解析
    background = to_bool(background)
    # 参数校验前置：max_output_chars<=0 时若放到 _truncate_output 才报错，
    # 命令已执行、输出却被替换成参数错误（副作用已发生但结果不可见）——与
    # Terminal/Read 的"执行前拦截"保持一致
    if max_output_chars <= 0:
        return error_line("max_output_chars需为正整数")
    # 与全局输出上限（"工具"."输出上限KB"）提前融合：registry 层的全局截断
    # 对超限结果做首尾拼接（不落盘），若本层截断产物（正文+"完整输出已落盘"
    # 提示行）总长仍超全局上限，位于中段的落盘路径提示会被二次截断吞掉，
    # AI 拿不到路径、无法按 README 承诺用 Read/Grep 读回全文。此处按全局
    # 上限收口并预留提示行空间（截断提示+hint 约几百字符），产出整体不超上限。
    if _tool_context and _tool_context.max_tool_output_chars > 0:
        max_output_chars = min(max_output_chars,
                               max(300, _tool_context.max_tool_output_chars - 500))
    # ── 安全检查：删除命令和git命令根据配置决定是否需要确认 ──
    # 后台提交与前台同一套确认（bg 管理操作无 command 自然跳过）
    # 判定走 safety.match_*（含 cmd 等价写法归一化：d^el、del.\x、del\x、!VAR! 拼接）
    # 只有这两类：覆盖类（> 重定向 / copy /y / xcopy /Y / robocopy /MIR）不再拦截——
    # 终端形态的 narnat agent 从不拦它们，`cmd > log.txt` 是日常写法，
    # 每写一次弹一次确认属过度设计（实测：`eza -1 > eza_test.txt 2>&1` 被拦）。
    need_confirm = False
    tc = _tool_context
    if command and tc and not tc.rm_skip_confirm and safety.match_delete(command):
        need_confirm = True
    elif command and tc and not tc.git_skip_confirm and safety.match_git(command):
        need_confirm = True

    if need_confirm:
        # 暂存命令由 agent 主循环在 # 提示符下等用户确认后重放；
        # headless 下读不到输入 → 取消执行（fail-closed）
        if tc and tc._delete_confirmed:
            tc._delete_confirmed = False
        else:
            if tc is not None:
                tc.pending_delete.append(("Shell", {
                    "command": command,
                    "workdir": workdir,
                    "timeout": timeout,
                    "max_output_chars": max_output_chars,
                    "background": background,
                    "bg": bg,
                    "id": id,
                }))
            return AWAIT_CONFIRM

    # ── 后台任务分发（bg 参数）：独立模块实现，前台逻辑不变 ──
    if background or bg:
        from ..background import bg_execute
        return bg_execute(command, timeout, background, bg, id, _tool_context,
                          workdir=workdir)

    if not command:
        return error_line("command为空")

    if timeout <= 0:
        return error_line("timeout需为正整数（秒）")

    if _tool_context and _tool_context.max_timeout_seconds > 0:
        timeout = min(timeout, _tool_context.max_timeout_seconds)

    cwd = _resolve_workdir(workdir)
    if cwd is None:
        return error_line(f"workdir不存在或不是目录: {workdir}")

    # ═════════════════════════════════════════════════════════════
    # 本地执行：命令原样交给当前平台的 shell（Windows=PowerShell，其他=bash）
    # ═════════════════════════════════════════════════════════════
    return _execute_local(command, timeout, max_output_chars, cwd)


def _resolve_workdir(workdir: Optional[str]) -> Optional[str]:
    """解析本次调用的工作目录：省略=当前目录；相对路径按当前目录解析。

    返回绝对路径；目录不存在/不是目录返回 None（调用方报错，不执行命令）。
    只作为子进程 cwd 传入，绝不改变 agent 进程自身的 cwd。
    """
    if workdir is None or (isinstance(workdir, str) and not workdir.strip()):
        return os.getcwd()
    try:
        path = os.path.expanduser(str(workdir).strip().strip('"'))
        if not os.path.isabs(path):
            path = os.path.join(os.getcwd(), path)
        path = os.path.normpath(path)
        return path if os.path.isdir(path) else None
    except (OSError, ValueError):
        return None


def _execute_local(command: str, timeout: int, max_output_chars: int, cwd: str) -> str:
    """本地执行一条命令：argv 交给 shell，输出/退出码原样回收。

    命令文本不做任何改写（除 Windows 下必需的 UTF-8 编码前导，见
    POWERSHELL_PREAMBLE）；超时/ESC 由 _collect_proc_output 杀掉整棵进程树；
    stdin 隔离为 DEVNULL（Shell 是纯管道语义，交互走 terminal/serial）。
    """
    argv = _shell_argv(command)
    if argv is None:
        return error_line(_shell_missing_message())

    # 入口清零：上轮残留的ESC中断标志不污染本轮。必须在 Popen 之前清零
    # （清零之后再没有"已设标志未被执行"的窗口）；清零放到 Popen 之后会丢打断。
    BashRuntime.interrupted = False

    try:
        proc = subprocess.Popen(
            argv,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            cwd=cwd,
            # Unix 用新进程组（killpg 杀整棵树）；Windows 忽略此参数，
            # 改由 _kill_proc_tree 走 taskkill /T /F
            start_new_session=(sys.platform != "win32"),
            creationflags=BashRuntime.WIN_NO_WINDOW,
            env=BashRuntime.utf8_env,
        )
    except FileNotFoundError as e:
        return error_line(f"Shell未找到: {e}")
    except (OSError, ValueError) as e:
        # ValueError: 命令含NUL等非法字符时 Popen 拒绝启动
        return error_line(f"启动失败: {e}")

    rc, out, err, status = _collect_proc_output(proc, timeout, max_output_chars)
    return _format_result(rc, out, err, status, timeout, max_output_chars)


def _collect_proc_output(proc: subprocess.Popen, timeout: int, max_output_chars: int):
    """等待子进程并收集输出（读线程 + 超时/ESC中断 + 进程树杀）。

    返回 (returncode, stdout_text, stderr_text, status)，
    status: 'ok' | 'timeout' | 'interrupt'（超时/中断时已杀进程树）。
    """
    with BashRuntime.active_proc_lock:
        BashRuntime.active_proc = proc

    try:
        stdout_chunks = []
        stderr_chunks = []

        def _reader(stream, chunks):
            try:
                while True:
                    data = stream.read(4096)
                    if not data:
                        break
                    chunks.append(data)
            except Exception:
                pass

        t_out = threading.Thread(
            target=_reader, args=(proc.stdout, stdout_chunks), daemon=True
        )
        t_err = threading.Thread(
            target=_reader, args=(proc.stderr, stderr_chunks), daemon=True
        )
        for t in (t_out, t_err):
            t.start()

        deadline = time.time() + timeout
        timed_out = False
        was_interrupted = False

        while proc.poll() is None:
            if time.time() >= deadline:
                timed_out = True
                break
            if BashRuntime.interrupted:
                was_interrupted = True
                BashRuntime.interrupted = False
                break
            time.sleep(0.05)

        # 先杀进程树再收尾输出："超时/中断"的语义是命令已被终止
        if was_interrupted or timed_out:
            _kill_proc_tree(proc)
            proc.wait(timeout=5)

        _drain_readers(t_out, t_err)

        out = _decode_output(b"".join(stdout_chunks))
        err = _decode_output(b"".join(stderr_chunks))

        if was_interrupted:
            return proc.returncode, out, err, "interrupt"
        if timed_out:
            return proc.returncode, out, err, "timeout"
        return proc.returncode, out, err, "ok"
    finally:
        with BashRuntime.active_proc_lock:
            BashRuntime.active_proc = None


def _format_result(rc: int, out: str, err: str, status: str,
                   timeout: int, max_output_chars: int) -> str:
    """把 _collect_proc_output 的结果组装成统一输出（与历史格式一致）。"""
    if status == "interrupt":
        parts = []
        if out.strip():
            parts.append(out.strip())
        if err.strip():
            parts.append(f"[stderr]\n{err.strip()}")
        parts.append("[用户中断]")
    elif status == "timeout":
        parts = []
        if out.strip():
            parts.append(out.strip())
        if err.strip():
            parts.append(f"[stderr]\n{err.strip()}")
        parts.append(tag_error(f"[超时: 命令执行超过{timeout:.0f}秒，已终止]"))
    else:
        # 退出码 0 不输出：无退出码行即成功
        parts = [] if rc == 0 else [rc_line(rc)]
        if out.strip():
            parts.append(out.strip())
        if err.strip():
            parts.append(f"[stderr]\n{err.strip()}")
    return _truncate_output("\n".join(parts), max_output_chars)
