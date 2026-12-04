#!/usr/bin/env python3
"""H2 强化：让 B 的操作**精确落在 A 的工具执行窗口内**。

poc.py 里 B 的请求是在 A 的 turn/begin 之后立刻发的，B 的整轮（2.5 秒）
落在 A 的首个 LLM 请求期间，而不是 A 那次 44.5 秒的工具执行期间。
本脚本改成：**等 A 的 tool/call 事件出现后**再让 B 发问，证明「A 正卡在
工具里时，B 能完整跑一轮」。

用法：python probe_overlap.py   （2 轮 LLM 调用）
"""
import json
import os
import sys
import time

import poc
from poc import (Backend, GREET, LONG_TASK, LOGDIR, mem_sample, prepare_ws, say)

HERE = os.path.dirname(os.path.abspath(__file__))


def wall(ts):
    return time.strftime("%H:%M:%S", time.localtime(ts)) + \
        f".{int((ts % 1) * 1000):03d}"


def main():
    poc.set_transcript("overlap.transcript.log")
    wsA = prepare_ws(os.path.join(HERE, "wsA2"))
    wsB = prepare_ws(os.path.join(HERE, "wsB2"))
    say("=" * 72)
    say("H2 强化：B 的一轮必须落在 A 的工具执行窗口内")
    A = B = None
    try:
        A = Backend("A2", wsA)
        A.request("initialize", {}, timeout=180)
        B = Backend("B2", wsB)
        B.request("initialize", {}, timeout=180)
        say(f"A pid={A.proc.pid} / B pid={B.proc.pid}，均已 initialize")

        t0 = time.time()
        A.request("chat/send", {"text": LONG_TASK})
        begin = A.wait_event("turn/begin", after=t0, timeout=120,
                             pred=lambda e: not e["params"].get("intermediate"))
        call = A.wait_event("tool/call", after=begin["ts"], timeout=120)
        say(f"A turn/begin {wall(begin['ts'])} -> tool/call {wall(call['ts'])}"
            f"（{call['params'].get('name')} {call['params'].get('summary')!r}）")
        say("A 现在卡在工具里，开始给 B 发 chat/send")

        t_sendB = time.time()
        B.request("chat/send", {"text": GREET})
        b_begin = B.wait_event("turn/begin", after=t_sendB, timeout=180,
                               pred=lambda e: not e["params"].get("intermediate"))
        b_end = B.wait_event("turn/end", after=t_sendB, timeout=240,
                             pred=lambda e: not e["params"].get("intermediate"))
        a_result = A.wait_event("tool/result", after=call["ts"], timeout=240)
        a_end = A.wait_event("turn/end", after=t0, timeout=240,
                             pred=lambda e: not e["params"].get("intermediate"))

        rows = [
            ("A turn/begin", begin["ts"]),
            ("A tool/call  ", call["ts"]),
            ("B turn/begin ", b_begin["ts"]),
            ("B turn/end   ", b_end["ts"]),
            ("A tool/result", a_result["ts"]),
            ("A turn/end   ", a_end["ts"]),
        ]
        say("\n时间线（相对 A 的 turn/begin）：")
        for name, ts in rows:
            say(f"  {wall(ts)}  +{ts - begin['ts']:7.3f}s  {name}")
        inside = call["ts"] <= b_begin["ts"] and b_end["ts"] <= a_result["ts"]
        say(f"\nB 的整轮 [{b_begin['ts'] - begin['ts']:.3f}s, "
            f"{b_end['ts'] - begin['ts']:.3f}s] 是否完全落在 A 的工具窗口 "
            f"[{call['ts'] - begin['ts']:.3f}s, "
            f"{a_result['ts'] - begin['ts']:.3f}s] 内: {inside}")
        say(f"A tool/result durationMs={a_result['params'].get('durationMs')}")
        say(f"A turn/end 原始行: {a_end['raw']}")
        p = a_end["params"]
        say(f"A turn/end 字段: {p}  cancelled={'cancelled' in p} error={'error' in p}")
        say(f"A/B 均存活: {A.alive()}/{B.alive()}")

        out = {"inside": inside,
               "rows": [{"event": n.strip(), "ts": ts, "rel": round(ts - begin["ts"], 3)}
                        for n, ts in rows],
               "wall": [{"event": n.strip(), "wall": wall(ts)} for n, ts in rows],
               "aToolMs": a_result["params"].get("durationMs"),
               "aTurnEnd": a_end["raw"],
               "bTurnEnd": b_end["raw"]}
        with open(os.path.join(HERE, "result_overlap.json"), "w",
                  encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False, indent=2)
        say(f"结果写入 {os.path.join(HERE, 'result_overlap.json')}")
        return 0 if inside else 1
    finally:
        if B is not None:
            B.shutdown()
        if A is not None:
            A.shutdown()
        poc.scrub_ws_config(wsA)
        poc.scrub_ws_config(wsB)
        say("两个后端已优雅关闭，密钥已抹掉。")


if __name__ == "__main__":
    sys.exit(main())
