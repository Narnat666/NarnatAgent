#!/usr/bin/env python3
"""汇总本次 POC 全部进程的 LLM 请求次数与费用（stats.cost 逐笔相加）。

用法：python sum_cost.py
"""
import glob
import json
import os

HERE = os.path.dirname(os.path.abspath(__file__))


def main():
    total, rows = 0.0, []
    for path in sorted(glob.glob(os.path.join(HERE, "logs", "*.rpc.log"))):
        with open(path, "r", encoding="utf-8") as f:
            for line in f:
                _ts, _, raw = line.partition("\t")
                try:
                    msg = json.loads(raw)
                except ValueError:
                    continue
                if msg.get("method") != "stats":
                    continue
                cost = (msg.get("params") or {}).get("cost") or 0
                total += cost
                rows.append((os.path.basename(path), round(cost, 6)))
    for name, cost in rows:
        print(f"  {name}: {cost}")
    print(f"LLM 请求数 {len(rows)}，合计 cost = {round(total, 4)} 元")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
