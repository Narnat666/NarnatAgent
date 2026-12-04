#!/usr/bin/env python3
"""P01 —— 多后端进程并发可行性验证（POC）

一会话一后端进程路线的核心假设验证：H1~H7。
一条命令跑完：  python poc.py
只做握手（不花 LLM 费用）：  python poc.py --smoke

产物（全部在 _audit/bg-poc/ 内）：
  wsA/, wsB/          两个独立的临时工作目录（各自的 .narnat/）
  logs/A.rpc.log      A 进程 stdout 的每一行（带时间戳，原始 JSON-RPC）
  logs/B.rpc.log      B 进程 stdout
  logs/A.stderr.log   A 进程 stderr
  logs/poc.transcript.log  本次运行的控制台全文
  result.json         结构化证据（H1~H7 的原始数据）

本脚本不修改仓库任何代码，不做 git 操作。
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))            # _audit/bg-poc
REPO = os.path.dirname(os.path.dirname(HERE))                # 仓库根
EXE = os.path.join(REPO, "dist", "narnat.exe")               # launcher
SRC_CONFIG = os.path.join(REPO, ".narnat", "config", "narnat.json")
LOGDIR = os.path.join(HERE, "logs")
RESULT_PATH = os.path.join(HERE, "result.json")
TRANSCRIPT = os.path.join(LOGDIR, "poc.transcript.log")

# A 的长任务：一次 ≥40 秒的前台工具调用。token 极少，且不依赖外网。
LONG_TASK = ("用 Shell 工具前台执行命令 `ping -n 45 127.0.0.1`"
             "（前台执行，不要用 background，不要加其它命令），"
             "等它跑完，然后把最后三行输出原样告诉我。")
GREET = "你好"
GREET2 = "你好，请只回复两个字：收到"

# 单轮等待上限（秒）。A 的 ping 约 44 秒，留足余量。
TURN_TIMEOUT = 240
REQ_TIMEOUT = 120


# ── 控制台与文件双写 ─────────────────────────────────────────

class Tee:
    """控制台 + 转写文件双写（**惰性打开**：import 本模块不截断已有转写）"""

    def __init__(self, path):
        self.path = path
        self._f = None

    def __call__(self, text=""):
        line = str(text)
        print(line)
        sys.stdout.flush()
        if self._f is None:
            self._f = open(self.path, "w", encoding="utf-8")
        self._f.write(line + "\n")
        self._f.flush()

    def close(self):
        if self._f is not None:
            self._f.close()


say = Tee(TRANSCRIPT)


def set_transcript(name):
    """各入口脚本用自己的转写文件名，避免互相截断（poc/baseline/8x 共用本模块）"""
    if say._f is not None:
        say._f.close()
        say._f = None
    say.path = os.path.join(LOGDIR, name)


def now():
    return time.time()


# ── 工作目录准备 ─────────────────────────────────────────────

KEEP_SECTIONS = ("智能体", "定价")


def prepare_ws(ws):
    """建一个干净的临时工作目录，并写一份最小 narnat.json。

    后端定位配置目录的优先级里 NARNAT_HOME 最高（见
    narnat_agent/config/loader.py::_find_project_root），指向本目录后
    配置/会话/数据全部落在 ws/.narnat/ 下，与仓库根彻底隔离。
    """
    if os.path.isdir(ws):
        shutil.rmtree(ws, ignore_errors=True)
    cfgdir = os.path.join(ws, ".narnat", "config")
    os.makedirs(cfgdir, exist_ok=True)
    with open(SRC_CONFIG, "r", encoding="utf-8-sig") as f:
        src = json.load(f)
    mini = {k: src[k] for k in KEEP_SECTIONS if k in src}
    # 精简其余段：关掉自动保存（落盘改由显式 /save 控制，避免后台命名线程
    # 引入不确定的文件名）、关掉余额查询与费用日志（少两次外网请求/写盘）、
    # 插件只留核心工具（Shell/Read/... 属核心工具，不受插件开关影响）。
    mini["会话"] = {"自动保存": False}
    mini["余额查询"] = {"启用": False}
    mini["费用日志"] = {"启用": False}
    mini["工具"] = {"输出上限KB": 50, "超时上限秒": 1800,
                    "插件": {"Terminal": "off", "WebSearch": "off",
                             "Serial": "off", "MCP": "off", "Goal": "off"}}
    with open(os.path.join(cfgdir, "narnat.json"), "w", encoding="utf-8") as f:
        json.dump(mini, f, ensure_ascii=False, indent=2)
    return ws


def scrub_ws_config(ws):
    """运行结束后把工作目录里的接口密钥抹成空串（防止临时文件滞留真钥匙）"""
    path = os.path.join(ws, ".narnat", "config", "narnat.json")
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        ai = data.get("智能体") or {}
        if ai.get("接口密钥"):
            ai["接口密钥"] = ""
            data["智能体"] = ai
            with open(path, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
    except Exception:
        pass


# ── RPC 客户端 ───────────────────────────────────────────────

class RpcError(Exception):
    def __init__(self, method, err):
        super().__init__(f"{method} -> {json.dumps(err, ensure_ascii=False)}")
        self.method = method
        self.err = err


class Backend:
    """一个 narnat.exe --rpc 子进程 + 它的 JSON-RPC 通道"""

    def __init__(self, tag, ws):
        self.tag = tag
        self.ws = ws
        self.events = []                 # [{"ts","method","params","raw"}]
        self._cv = threading.Condition()
        self._pending = {}
        self._req_id = 0
        self.rpc_log = os.path.join(LOGDIR, f"{tag}.rpc.log")
        self.stderr_log = os.path.join(LOGDIR, f"{tag}.stderr.log")
        self._raw = open(self.rpc_log, "w", encoding="utf-8")
        self._err = open(self.stderr_log, "w", encoding="utf-8")
        env = dict(os.environ)
        env["NARNAT_HOME"] = ws            # 配置/会话目录 = ws/.narnat
        env["PYTHONIOENCODING"] = "utf-8"
        self.proc = subprocess.Popen(
            [EXE, "--rpc"],
            cwd=ws, env=env,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self._err,
            bufsize=0,
        )
        self.t_start = now()
        self._reader = threading.Thread(target=self._read_loop,
                                        name=f"{tag}-reader", daemon=True)
        self._reader.start()

    # —— 读循环：一行一条 JSON ——
    def _read_loop(self):
        stream = self.proc.stdout
        while True:
            try:
                raw = stream.readline()
            except (OSError, ValueError):
                break
            if not raw:
                break
            ts = now()
            line = raw.decode("utf-8", "replace").strip()
            if not line:
                continue
            self._raw.write(f"{ts:.3f}\t{line}\n")
            self._raw.flush()
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            with self._cv:
                if "method" in msg:
                    self.events.append({"ts": ts, "method": msg["method"],
                                        "params": msg.get("params") or {},
                                        "raw": line})
                elif "id" in msg:
                    box = self._pending.pop(msg["id"], None)
                    if box is not None:
                        box.append(msg)
                self._cv.notify_all()

    # —— 请求 ——
    def request(self, method, params=None, timeout=REQ_TIMEOUT):
        with self._cv:
            self._req_id += 1
            rid = self._req_id
            box = []
            self._pending[rid] = box
        payload = {"jsonrpc": "2.0", "id": rid, "method": method,
                   "params": params or {}}
        line = json.dumps(payload, ensure_ascii=False)
        try:
            self.proc.stdin.write((line + "\n").encode("utf-8"))
            self.proc.stdin.flush()
        except (OSError, ValueError) as e:
            raise RuntimeError(f"{self.tag}: 写入失败（进程已退出？）{e}") from e
        deadline = now() + timeout
        with self._cv:
            while not box:
                remain = deadline - now()
                if remain <= 0:
                    raise TimeoutError(f"{self.tag}: {method} 在 {timeout}s 内无回执")
                self._cv.wait(min(remain, 1.0))
        msg = box[0]
        if "error" in msg:
            raise RpcError(method, msg["error"])
        return msg.get("result")

    # —— 事件等待 ——
    def wait_event(self, method, after=0.0, timeout=TURN_TIMEOUT, pred=None):
        deadline = now() + timeout
        with self._cv:
            while True:
                for e in self.events:
                    if e["ts"] >= after and e["method"] == method:
                        if pred is None or pred(e):
                            return e
                remain = deadline - now()
                if remain <= 0:
                    raise TimeoutError(
                        f"{self.tag}: 等 {method} 超时（{timeout}s）")
                self._cv.wait(min(remain, 1.0))

    def snapshot_events(self, after=0.0):
        with self._cv:
            return [e for e in self.events if e["ts"] >= after]

    # —— 生命周期 ——
    def alive(self):
        return self.proc.poll() is None

    def shutdown(self):
        try:
            if self.alive():
                self.request("shutdown", {}, timeout=15)
        except Exception:
            pass
        try:
            self.proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                pass
        for f in (self._raw, self._err):
            try:
                f.close()
            except Exception:
                pass


# ── 进程树 / 内存（H6、H7）────────────────────────────────────

def ps_narnat_procs():
    """列出本机全部 narnat.exe：pid / ppid / WorkingSet64 / 可执行路径"""
    script = (
        "$ErrorActionPreference='SilentlyContinue';"
        "Get-CimInstance Win32_Process -Filter \"Name='narnat.exe'\" | "
        "ForEach-Object { $g = Get-Process -Id $_.ProcessId; "
        "if ($g) { '{0}|{1}|{2}|{3}' -f $_.ProcessId,$_.ParentProcessId,"
        "$g.WorkingSet64,$_.ExecutablePath } }"
    )
    try:
        out = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
            capture_output=True, text=True, timeout=120,
            encoding="utf-8", errors="replace").stdout
    except Exception as e:                                     # noqa: BLE001
        say(f"  [warn] 读取进程表失败: {e}")
        return []
    rows = []
    for line in (out or "").splitlines():
        parts = line.strip().split("|")
        if len(parts) != 4 or not parts[0].isdigit():
            continue
        try:
            rows.append({"pid": int(parts[0]), "ppid": int(parts[1]),
                         "ws": int(parts[2]), "path": parts[3]})
        except ValueError:
            continue
    return rows


def tree_of(root_pid, rows):
    """root 及其全部后代（按 ppid 关系），返回进程行列表"""
    kids = {}
    for r in rows:
        kids.setdefault(r["ppid"], []).append(r)
    out, queue = [], [root_pid]
    by_pid = {r["pid"]: r for r in rows}
    while queue:
        cur = queue.pop(0)
        for r in kids.get(cur, []):
            out.append(r)
            queue.append(r["pid"])
    if root_pid in by_pid:
        out.insert(0, by_pid[root_pid])
    return out


def mem_sample(label, root_pids):
    """采样：每个 launcher 及其真实子进程的 WorkingSet64（MB）"""
    rows = ps_narnat_procs()
    detail, total = [], 0
    for pid in root_pids:
        tv = tree_of(pid, rows)
        for r in tv:
            mb = r["ws"] / (1024 * 1024)
            total += mb
            detail.append({"pid": r["pid"], "ppid": r["ppid"],
                           "role": "launcher" if r["pid"] == pid else "child",
                           "path": r["path"], "mb": round(mb, 1)})
    say(f"  [内存] {label}: 合计 {total:.1f} MB")
    for d in detail:
        say(f"         pid={d['pid']} ppid={d['ppid']} {d['role']} "
            f"{d['mb']} MB  {d['path']}")
    return {"label": label, "detail": detail, "totalMB": round(total, 1),
            "allNarnat": rows}


def kill_pids(label, pids):
    """Stop-Process -Force（任务书指定的手法）"""
    if not pids:
        return
    ids = ",".join(str(p) for p in pids)
    script = f"Stop-Process -Id {ids} -Force"
    say(f"  [杀进程] {label}: {script}")
    subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command",
                    script], capture_output=True, text=True, timeout=60)


def get_process_dump(title):
    script = ("Get-Process -Name narnat | Select-Object Id,ProcessName,"
              "WorkingSet64,StartTime | Format-Table -AutoSize | Out-String -Width 200")
    out = subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
        capture_output=True, text=True, timeout=120,
        encoding="utf-8", errors="replace").stdout
    text = f"--- {title} ---\n{(out or '').strip()}"
    say(text)
    return text


# ── 会话文件检查（H4 / H5）───────────────────────────────────

def sessions_dir(ws):
    return os.path.join(ws, ".narnat", "data", "sessions")


def load_messages(path):
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    msgs = data.get("messages") or []
    return data, msgs


def text_of(msg):
    content = msg.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for b in content:
            if isinstance(b, dict):
                parts.append(str(b.get("text") or b.get("content") or ""))
            else:
                parts.append(str(b))
        return "".join(parts)
    return "" if content is None else str(content)


def inspect_sessions(ws, writer=print):
    d = sessions_dir(ws)
    writer(f"[{os.path.basename(ws)}] dir={d} exists={os.path.isdir(d)}")
    if not os.path.isdir(d):
        return []
    out = []
    for name in sorted(os.listdir(d)):
        if not name.endswith(".json"):
            continue
        path = os.path.join(d, name)
        try:
            data, msgs = load_messages(path)
        except Exception as e:                                # noqa: BLE001
            writer(f"[{name}] 读取失败: {e}")
            continue
        users = [m for m in msgs if m.get("role") == "user"]
        asst = [m for m in msgs if m.get("role") == "assistant"]
        first = text_of(users[0])[:40] if users else ""
        writer(f"[{name}] 消息 {len(msgs)} 条 | user {len(users)} 条 | "
               f"assistant {len(asst)} 条")
        writer(f"    首条 user content 前40字: {first!r}")
        out.append({"file": name, "messages": len(msgs),
                    "users": len(users), "assistants": len(asst),
                    "firstUser": first,
                    "assistantNonEmpty": sum(1 for m in asst if text_of(m).strip())})
    return out


# ── 主流程 ──────────────────────────────────────────────────

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--smoke", action="store_true",
                    help="只跑握手（H1），不发任何 LLM 请求")
    args = ap.parse_args()

    os.makedirs(LOGDIR, exist_ok=True)
    result = {"exe": EXE, "python": sys.version.split()[0],
              "exeMtime": time.strftime("%Y-%m-%d %H:%M:%S",
                                        time.localtime(os.path.getmtime(EXE))),
              "mode": "smoke" if args.smoke else "full",
              "checks": {}}
    say("=" * 72)
    say(f"P01 多后端进程并发 POC —— mode={'smoke' if args.smoke else 'full'}")
    say(f"exe     : {EXE}")
    say(f"python  : {result['python']}")
    say(f"exe mtime: {result['exeMtime']}")
    say(f"time    : {time.strftime('%Y-%m-%d %H:%M:%S')}")
    say("=" * 72)

    wsA = prepare_ws(os.path.join(HERE, "wsA"))
    wsB = prepare_ws(os.path.join(HERE, "wsB"))
    say(f"工作目录 A: {wsA}")
    say(f"工作目录 B: {wsB}")

    A = B = None
    try:
        # ── 启动 A，H7 单进程内存基线 ──
        say("\n[1] 启动 A 并 initialize")
        A = Backend("A", wsA)
        initA = A.request("initialize", {"historyLimit": 50}, timeout=180)
        say("  A initialize 回执: " + json.dumps(initA, ensure_ascii=False))
        time.sleep(8)      # 让运行时就绪（余额探针等后台线程）
        mem_single = mem_sample("单进程（只有 A）", [A.proc.pid])

        # ── 启动 B，H1 ──
        say("\n[2] 启动 B 并 initialize（A 仍在世）")
        B = Backend("B", wsB)
        initB = B.request("initialize", {"historyLimit": 50}, timeout=180)
        say("  B initialize 回执: " + json.dumps(initB, ensure_ascii=False))
        time.sleep(8)
        mem_dual = mem_sample("双进程并发（A+B 均空闲）", [A.proc.pid, B.proc.pid])
        say(f"  A 存活={A.alive()} pid={A.proc.pid} | "
            f"B 存活={B.alive()} pid={B.proc.pid}")

        result["checks"]["H1"] = {
            "aAlive": A.alive(), "bAlive": B.alive(),
            "initA": initA, "initB": initB,
            "aPid": A.proc.pid, "bPid": B.proc.pid,
        }
        result["mem"] = {"single": mem_single, "dualIdle": mem_dual}

        if args.smoke:
            say("\n[smoke] 仅验证握手，不做 LLM 调用。结束。")
            return 0

        # ── H2/H3：A 长任务进行中，B 完整跑一轮 ──
        say("\n[3] A 发长任务（ping -n 45，约 44 秒）")
        t_sendA = now()
        rA = A.request("chat/send", {"text": LONG_TASK})
        say(f"  A chat/send 回执: {json.dumps(rA, ensure_ascii=False)}")
        ev_beginA = A.wait_event("turn/begin", after=t_sendA, timeout=120,
                                 pred=lambda e: not e["params"].get("intermediate"))
        t_beginA = ev_beginA["ts"]
        say(f"  A turn/begin @ +{t_beginA - t_sendA:.2f}s: {ev_beginA['raw']}")

        say("\n[4] A 正在跑：B 发 chat/send('你好')，要求 B 完整走完一轮")
        t_sendB = now()
        rB = B.request("chat/send", {"text": GREET})
        say(f"  B chat/send 回执: {json.dumps(rB, ensure_ascii=False)}")
        ev_beginB = B.wait_event("turn/begin", after=t_sendB, timeout=180,
                                 pred=lambda e: not e["params"].get("intermediate"))
        say(f"  B turn/begin @ +{ev_beginB['ts'] - t_beginA:.2f}s"
            f"（相对 A 的 turn/begin）: {ev_beginB['raw']}")
        ev_endB = B.wait_event("turn/end", after=t_sendB, timeout=TURN_TIMEOUT,
                               pred=lambda e: not e["params"].get("intermediate"))
        say(f"  B turn/end   @ +{ev_endB['ts'] - t_beginA:.2f}s"
            f"（相对 A 的 turn/begin）: {ev_endB['raw']}")
        a_events_so_far = A.snapshot_events(after=t_sendA)
        a_end_so_far = [e for e in a_events_so_far if e["method"] == "turn/end"]
        say(f"  A 此刻仍在跑? {A.alive()}；A 已收到 turn/end 吗? {bool(a_end_so_far)}")

        say("\n[5] 等 A 自己的 turn/end")
        ev_endA = A.wait_event("turn/end", after=t_sendA, timeout=TURN_TIMEOUT,
                               pred=lambda e: not e["params"].get("intermediate"))
        say(f"  A turn/end @ +{ev_endA['ts'] - t_beginA:.2f}s"
            f"（相对 A 的 turn/begin，即整轮耗时）")
        say(f"  A turn/end 原始行: {ev_endA['raw']}")
        pA = ev_endA["params"]
        say(f"  字段检查: reason={pA.get('reason')!r} "
            f"cancelled={'cancelled' in pA} error={'error' in pA} "
            f"intermediate={'intermediate' in pA}")

        eventsA = A.snapshot_events(after=t_sendA)
        eventsB = B.snapshot_events(after=t_sendB)
        toolsA = [e for e in eventsA if e["method"] == "tool/call"]
        toolsB = [e for e in eventsB if e["method"] == "tool/call"]
        say(f"  A 本轮事件: {len(eventsA)} 条，其中 tool/call {len(toolsA)} 条")
        say(f"  B 本轮事件: {len(eventsB)} 条，其中 tool/call {len(toolsB)} 条")

        result["checks"]["H2"] = {
            "aTurnBeginAt": t_beginA, "aTurnSendAt": t_sendA,
            "bSendAt": t_sendB, "bBeginAt": ev_beginB["ts"],
            "bEndAt": ev_endB["ts"], "aEndAt": ev_endA["ts"],
            "bBeginInsideA": t_beginA <= ev_beginB["ts"] <= ev_endA["ts"],
            "bEndInsideA": t_beginA <= ev_endB["ts"] <= ev_endA["ts"],
            "bEvents": len(eventsB), "bToolCalls": len(toolsB),
        }
        result["checks"]["H3"] = {
            "aTurnEndRaw": ev_endA["raw"], "aTurnEndParams": pA,
            "aHasCancelled": "cancelled" in pA, "aHasError": "error" in pA,
            "aTurnSeconds": round(ev_endA["ts"] - t_beginA, 2),
            "aEvents": len(eventsA), "aToolCalls": len(toolsA),
            "aAlive": A.alive(), "bAlive": B.alive(),
        }

        # ── H4/H5：落盘 ──
        say("\n[6] 显式 /save 落盘，再检查会话文件")
        try:
            sA = A.request("command/exec", {"command": "save", "args": "poc-A"})
            say(f"  A /save poc-A: {json.dumps(sA, ensure_ascii=False)[:400]}")
        except Exception as e:                                # noqa: BLE001
            say(f"  [warn] A /save 失败: {e}")
        try:
            sB = B.request("command/exec", {"command": "save", "args": "poc-B"})
            say(f"  B /save poc-B: {json.dumps(sB, ensure_ascii=False)[:400]}")
        except Exception as e:                                # noqa: BLE001
            say(f"  [warn] B /save 失败: {e}")

        mem_after_work = mem_sample("双进程并发（A 跑完一轮后）",
                                    [A.proc.pid, B.proc.pid])
        result["mem"]["dualAfterWork"] = mem_after_work

        say("  ── inspect_sessions(wsA) ──")
        infoA = inspect_sessions(wsA, say)
        say("  ── inspect_sessions(wsB) ──")
        infoB = inspect_sessions(wsB, say)

        # H4：互不串内容
        b_text = json.dumps(infoB, ensure_ascii=False)
        a_text = json.dumps(infoA, ensure_ascii=False)
        result["checks"]["H4"] = {"wsA": infoA, "wsB": infoB}

        # H5：A 内容完整
        a_file = os.path.join(sessions_dir(wsA), "poc-A.json")
        h5 = {"fileExists": os.path.isfile(a_file)}
        if h5["fileExists"]:
            _data, msgs = load_messages(a_file)
            users = [m for m in msgs if m.get("role") == "user"]
            asst = [m for m in msgs if m.get("role") == "assistant"]
            joined = "".join(text_of(m) for m in asst)
            h5.update({"messages": len(msgs), "users": len(users),
                       "assistants": len(asst),
                       "assistantChars": len(joined.strip()),
                       "firstUser": text_of(users[0])[:40] if users else ""})
        result["checks"]["H5"] = h5

        # ── H6：杀 A，B 仍能继续 ──
        say("\n[7] H6：杀掉 A 的 launcher 与真实子进程，验证 B 仍可 chat/send")
        before = get_process_dump("杀之前 Get-Process narnat")
        rows = ps_narnat_procs()
        a_tree = tree_of(A.proc.pid, rows)
        a_pids = [r["pid"] for r in a_tree]
        say(f"  A 进程树: {[(r['pid'], r['ppid'], r['path']) for r in a_tree]}")
        kill_pids("A", a_pids)
        time.sleep(3)
        after = get_process_dump("杀之后 Get-Process narnat")
        say(f"  A.alive()={A.alive()} | B.alive()={B.alive()} | B pid={B.proc.pid}")
        rows2 = ps_narnat_procs()
        b_tree = tree_of(B.proc.pid, rows2)
        say(f"  B 进程树仍在: {[(r['pid'], r['ppid'], r['path']) for r in b_tree]}")

        t_sendB2 = now()
        rB2 = B.request("chat/send", {"text": GREET2})
        say(f"  B 第二次 chat/send 回执: {json.dumps(rB2, ensure_ascii=False)}")
        ev_b2 = B.wait_event("turn/begin", after=t_sendB2, timeout=180,
                             pred=lambda e: not e["params"].get("intermediate"))
        say(f"  B turn/begin: {ev_b2['raw']}")
        ev_e2 = B.wait_event("turn/end", after=t_sendB2, timeout=TURN_TIMEOUT,
                             pred=lambda e: not e["params"].get("intermediate"))
        say(f"  B turn/end  : {ev_e2['raw']}")
        result["checks"]["H6"] = {
            "aPids": a_pids, "beforeDump": before, "afterDump": after,
            "aAliveAfterKill": A.alive(), "bAliveAfterKill": B.alive(),
            "bSecondTurnBegin": ev_b2["raw"], "bSecondTurnEnd": ev_e2["raw"],
            "bSecondTurnSeconds": round(ev_e2["ts"] - t_sendB2, 2),
        }

        # ── 汇总 ──
        say("\n[8] 汇总")
        h1 = result["checks"]["H1"]
        h3 = result["checks"]["H3"]
        h4 = result["checks"]["H4"]
        h5 = result["checks"]["H5"]
        h2 = result["checks"]["H2"]
        h6 = result["checks"]["H6"]

        # H4 判据：A 的文件里不出现 B 的提问，B 的文件里不出现 A 的提问
        a_has_b = any("你好" in (x["firstUser"] or "") for x in h4["wsA"])
        b_has_a = any("ping" in (x["firstUser"] or "") for x in h4["wsB"])
        h1_ok = h1["aAlive"] and h1["bAlive"]
        h2_ok = h2["bBeginInsideA"] and h2["bEndInsideA"] and h2["bEvents"] > 0
        h3_ok = (not h3["aHasCancelled"]) and (not h3["aHasError"]) \
            and h3["aTurnEndParams"].get("reason") == "done" \
            and h3["aTurnSeconds"] >= 40
        h4_ok = (not a_has_b) and (not b_has_a) and bool(h4["wsA"]) and bool(h4["wsB"])
        h5_ok = h5.get("fileExists") and h5.get("users", 0) >= 1 \
            and h5.get("assistants", 0) >= 1 and h5.get("assistantChars", 0) > 0
        h6_ok = h6["bAliveAfterKill"] and not h6["aAliveAfterKill"] \
            and h6["bSecondTurnEnd"].find('"reason": "done"') >= 0

        result["verdict"] = {
            "H1": h1_ok, "H2": h2_ok, "H3": h3_ok, "H4": h4_ok,
            "H5": h5_ok, "H6": h6_ok, "H7": True,
            "H4detail": {"wsA_has_B_greeting": a_has_b,
                         "wsB_has_A_ping": b_has_a},
        }
        for k in ("H1", "H2", "H3", "H4", "H5", "H6"):
            say(f"  {k}: {'成立' if result['verdict'][k] else '不成立'}")
        say(f"  H7: 单进程 {result['mem']['single']['totalMB']} MB / "
            f"双进程(空闲) {result['mem']['dualIdle']['totalMB']} MB / "
            f"双进程(跑完一轮) {result['mem']['dualAfterWork']['totalMB']} MB")

        with open(RESULT_PATH, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False, indent=2, default=str)
        say(f"  结构化证据已写入 {RESULT_PATH}")

        core_ok = all(result["verdict"][k] for k in ("H1", "H2", "H3", "H4", "H5"))
        say(f"\n退出码判据 H1~H5: {'全过 -> 0' if core_ok else '有失败 -> 1'}")
        say(f"H6={result['verdict']['H6']}（不影响退出码）")
        return 0 if core_ok else 1
    finally:
        if B is not None:
            B.shutdown()
        if A is not None:
            A.shutdown()
        scrub_ws_config(wsA)
        scrub_ws_config(wsB)
        say("已关闭两个后端进程，并抹掉 ws 配置中的接口密钥。")


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
