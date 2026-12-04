#!/usr/bin/env python3
"""H7 补充 + H1 的规模验证：同时起 8 个后端进程（产品上限），
全部 initialize 成功，并采样每个 launcher / 真实子进程的 WorkingSet64。

不调用 LLM（只有 initialize + shutdown），不产生费用。

用法：python probe_8x.py
"""
import json
import os
import sys
import time

import poc
from poc import Backend, mem_sample, prepare_ws, say

HERE = os.path.dirname(os.path.abspath(__file__))
N = 8


def main():
    poc.set_transcript("8x.transcript.log")
    say("=" * 72)
    say(f"8 进程并发验证（N={N}），仅 initialize，不调 LLM")
    backends = []
    try:
        for i in range(1, N + 1):
            ws = prepare_ws(os.path.join(HERE, f"wsN{i}"))
            backends.append(Backend(f"N{i}", ws))
        say(f"已启动 {len(backends)} 个 launcher，等待就绪…")
        time.sleep(10)
        ok = 0
        for b in backends:
            try:
                init = b.request("initialize", {}, timeout=180)
                ok += 1
                say(f"  {b.tag}: pid={b.proc.pid} version={init.get('version')} "
                    f"workdir={os.path.basename(init.get('workdir') or '')} "
                    f"pluginLocked={init.get('pluginsLocked')}")
            except Exception as e:                            # noqa: BLE001
                say(f"  {b.tag}: initialize 失败 {e}")
        time.sleep(5)
        sample = mem_sample(f"{N} 进程并发（全部 initialize 成功 {ok}/{N}）",
                            [b.proc.pid for b in backends])
        total = sample["totalMB"]
        per = total / max(1, len(sample["detail"]))
        say(f"  合计 {total} MB / {len(sample['detail'])} 个进程 ="
            f" 平均 {per:.1f} MB/进程")
        out = {"requested": N, "initOk": ok, "sample": sample,
               "avgPerProcMB": round(per, 1)}
        with open(os.path.join(HERE, "result_8x.json"), "w", encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False, indent=2, default=str)
        say(f"  结果已写入 {os.path.join(HERE, 'result_8x.json')}")
        return 0 if ok == N else 1
    finally:
        for b in backends:
            b.shutdown()
        for i in range(1, N + 1):
            poc.scrub_ws_config(os.path.join(HERE, f"wsN{i}"))
        say("8 个后端已全部关闭，密钥已抹掉。")


if __name__ == "__main__":
    sys.exit(main())
