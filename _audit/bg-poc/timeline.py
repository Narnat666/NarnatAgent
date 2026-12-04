#!/usr/bin/env python3
"""把两个进程的原始 RPC 日志合并成一条带墙钟时间的时间线（H2/H3 的证据）。

用法：python timeline.py A B
"""
import json
import sys
import time

import os
HERE = os.path.dirname(os.path.abspath(__file__))

KEEP = {"turn/begin", "turn/end", "tool/call", "tool/result", "stats"}


def rows(tag):
    path = os.path.join(HERE, "logs", f"{tag}.rpc.log")
    out = []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            ts, _, raw = line.partition("\t")
            try:
                msg = json.loads(raw)
            except ValueError:
                continue
            if "method" not in msg:
                continue
            out.append({"ts": float(ts), "tag": tag, "msg": msg,
                        "raw": raw.strip()})
    return out


def main():
    tags = sys.argv[1:] or ["A", "B"]
    evs = []
    for t in tags:
        evs.extend(rows(t))
    evs.sort(key=lambda e: e["ts"])
    base = next(e["ts"] for e in evs
                if e["msg"]["method"] == "turn/begin" and e["tag"] == tags[0])
    print(f"{'墙钟时间':<14}{'相对A开始':>10}  {'进程':<3} 事件 / 关键字段")
    print("-" * 96)
    for e in evs:
        m = e["msg"]["method"]
        if m not in KEEP:
            continue
        p = e["msg"].get("params") or {}
        if m == "turn/begin":
            extra = f"round={p.get('round')} startedAt={p.get('startedAt')}"
        elif m == "turn/end":
            extra = json.dumps(p, ensure_ascii=False)
        elif m == "tool/call":
            extra = f"{p.get('name')} {p.get('summary')!r}"
        elif m == "tool/result":
            extra = (f"ok={p.get('ok')} durationMs={p.get('durationMs')} "
                     f"output={str(p.get('output'))[:40]!r}")
        else:
            extra = (f"in={p.get('inputTokens')} out={p.get('outputTokens')} "
                     f"cost={p.get('cost')}")
        wall = time.strftime("%H:%M:%S", time.localtime(e["ts"])) + \
            f".{int((e['ts'] % 1) * 1000):03d}"
        print(f"{wall:<14}{e['ts'] - base:>9.3f}s  {e['tag']:<3} {m:<11} {extra}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
