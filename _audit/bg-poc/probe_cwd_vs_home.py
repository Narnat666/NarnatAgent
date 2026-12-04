#!/usr/bin/env python3
"""补充验证（不花 LLM 费用）：配置/会话目录到底由 cwd 还是 NARNAT_HOME 决定？

任务书①的「已确认的事实」写着「后端每个进程的 cwd 决定配置/会话目录（.narnat/）」。
本脚本把 cwd 与 NARNAT_HOME 指到两个不同目录，看 .narnat/ 落在哪边。

用法：python probe_cwd_vs_home.py
"""
import json
import os
import shutil
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
EXE = os.path.join(REPO, "dist", "narnat.exe")

CWD_DIR = os.path.join(HERE, "probe_cwd")     # 进程 cwd
HOME_DIR = os.path.join(HERE, "probe_home")   # NARNAT_HOME


def fresh(path):
    shutil.rmtree(path, ignore_errors=True)
    os.makedirs(path, exist_ok=True)


def main():
    fresh(CWD_DIR)
    fresh(HOME_DIR)
    os.makedirs(os.path.join(HOME_DIR, ".narnat", "config"), exist_ok=True)
    with open(os.path.join(REPO, ".narnat", "config", "narnat.json"),
              "r", encoding="utf-8-sig") as f:
        cfg = json.load(f)
    cfg["余额查询"] = {"启用": False}
    cfg["费用日志"] = {"启用": False}
    with open(os.path.join(HOME_DIR, ".narnat", "config", "narnat.json"),
              "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)

    env = dict(os.environ)
    env["NARNAT_HOME"] = HOME_DIR
    env["PYTHONIOENCODING"] = "utf-8"
    p = subprocess.Popen([EXE, "--rpc"], cwd=CWD_DIR, env=env,
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                         stderr=subprocess.DEVNULL, bufsize=0)
    req = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                      "params": {}}, ensure_ascii=False) + "\n"
    p.stdin.write(req.encode("utf-8"))
    p.stdin.flush()
    result = None
    t0 = time.time()
    while time.time() - t0 < 180:
        line = p.stdout.readline()
        if not line:
            break
        try:
            msg = json.loads(line.decode("utf-8", "replace"))
        except ValueError:
            continue
        if msg.get("id") == 1:
            result = msg.get("result")
            break
    print("cwd     =", CWD_DIR)
    print("NARNAT_HOME =", HOME_DIR)
    if result:
        print("initialize.workdir =", result.get("workdir"))
        print("initialize.apiKeyMissing =", result.get("apiKeyMissing"))
    print("cwd 下出现 .narnat ?", os.path.isdir(os.path.join(CWD_DIR, ".narnat")))
    print("NARNAT_HOME 下出现 .narnat/data ?",
          os.path.isdir(os.path.join(HOME_DIR, ".narnat", "data")))
    print("NARNAT_HOME 下的目录树:",
          sorted(os.listdir(os.path.join(HOME_DIR, ".narnat"))) if os.path.isdir(
              os.path.join(HOME_DIR, ".narnat")) else "(无)")
    try:
        p.stdin.write((json.dumps({"jsonrpc": "2.0", "id": 2,
                                   "method": "shutdown", "params": {}}) + "\n").encode())
        p.stdin.flush()
        p.wait(timeout=15)
    except Exception:
        p.kill()
    # 抹掉密钥
    try:
        path = os.path.join(HOME_DIR, ".narnat", "config", "narnat.json")
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if data.get("智能体", {}).get("接口密钥"):
            data["智能体"]["接口密钥"] = ""
            with open(path, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
    except Exception:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
