#!/usr/bin/env python3
"""H3 的对照组：**单独**跑一次与 A 完全相同的长任务，拿到基线事件形态。

用途：验证「并发时 A 的 turn/end 与整轮事件形态，和单独跑时一致」。
判据不看耗时（会波动），只看：
  1) turn/end 的字段集合与 reason 取值
  2) 事件方法序列（连续同类折叠成 ×N）是否一致
  3) 会话文件里 assistant 正文是否非空

用法：python baseline_solo.py
"""
import json
import os
import sys
import time

import poc
from poc import Backend, LONG_TASK, LOGDIR, load_messages, prepare_ws, say, sessions_dir

HERE = os.path.dirname(os.path.abspath(__file__))


def collapse(events):
    out = []
    for e in events:
        m = e["method"]
        if out and out[-1][0] == m:
            out[-1][1] += 1
        else:
            out.append([m, 1])
    return [f"{m}x{n}" if n > 1 else m for m, n in out]


def events_from_log(path, method_filter=None):
    """从 rpc 原始日志重建事件列表（过滤掉响应行）"""
    evs = []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            _, _, raw = line.partition("\t")
            try:
                msg = json.loads(raw)
            except ValueError:
                continue
            if "method" not in msg:
                continue
            evs.append({"method": msg["method"], "params": msg.get("params") or {}})
    return evs


def main():
    poc.set_transcript("baseline.transcript.log")
    ws = prepare_ws(os.path.join(HERE, "wsS"))
    say("=" * 72)
    say("对照组：单进程单独跑同一个长任务（baseline_solo）")
    say(f"工作目录: {ws}")
    backend = Backend("S", ws)
    try:
        init = backend.request("initialize", {"historyLimit": 50}, timeout=180)
        say(f"initialize.version={init.get('version')} workdir={init.get('workdir')}")
        t0 = time.time()
        say("chat/send: " + backend.request("chat/send", {"text": LONG_TASK})["accepted"].__str__())
        begin = backend.wait_event("turn/begin", after=t0, timeout=120,
                                   pred=lambda e: not e["params"].get("intermediate"))
        end = backend.wait_event("turn/end", after=t0, timeout=240,
                                 pred=lambda e: not e["params"].get("intermediate"))
        dur = end["ts"] - begin["ts"]
        say(f"单独跑：turn/begin -> turn/end = {dur:.2f}s")
        say(f"turn/end 原始行: {end['raw']}")
        backend.request("command/exec", {"command": "save", "args": "poc-S"})
        path = os.path.join(sessions_dir(ws), "poc-S.json")
        _d, msgs = load_messages(path)
        asst = [m for m in msgs if m.get("role") == "assistant"]
        say(f"会话文件: {os.path.basename(path)} 消息 {len(msgs)} 条，assistant {len(asst)} 条")

        solo_seq = collapse(events_from_log(os.path.join(LOGDIR, "S.rpc.log")))
        a_seq = collapse(events_from_log(os.path.join(LOGDIR, "A.rpc.log")))
        solo_end = json.loads(end["raw"])["params"]

        # A 的 turn/end 原始行（并发那次）
        with open(os.path.join(LOGDIR, "A.rpc.log"), "r", encoding="utf-8") as f:
            a_end_raw = [ln.split("\t", 1)[1].strip() for ln in f
                         if '"turn/end"' in ln][0]
        a_end = json.loads(a_end_raw)["params"]

        say("\n── 形态对比 ──")
        say(f"  并发 A turn/end: {a_end_raw}")
        say(f"  单独 S turn/end: {end['raw']}")
        say(f"  字段集合一致: {sorted(a_end) == sorted(solo_end)}")
        say(f"  reason 一致  : {a_end.get('reason') == solo_end.get('reason')}")
        say(f"  并发 A 事件序列({len(a_seq)}): {a_seq}")
        say(f"  单独 S 事件序列({len(solo_seq)}): {solo_seq}")
        same = a_seq == solo_seq
        say(f"  折叠后事件形态一致: {same}")
        if not same:
            diff = [(i, x, y) for i, (x, y) in enumerate(zip(a_seq, solo_seq)) if x != y]
            say(f"  首个差异: {diff[:3]}  (长度 {len(a_seq)} vs {len(solo_seq)})")
        out = {"aTurnEnd": a_end, "soloTurnEnd": solo_end,
               "aSeq": a_seq, "soloSeq": solo_seq, "sameShape": same,
               "soloSeconds": round(dur, 2),
               "fieldSetSame": sorted(a_end) == sorted(solo_end)}
        with open(os.path.join(HERE, "baseline.json"), "w", encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False, indent=2)
        return 0
    finally:
        backend.shutdown()
        poc.scrub_ws_config(ws)
        say("对照组进程已关闭，密钥已抹掉。")


if __name__ == "__main__":
    sys.exit(main())
