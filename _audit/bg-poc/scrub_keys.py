#!/usr/bin/env python3
"""把 _audit/bg-poc 下所有 narnat.json 里形如 sk-xxxx 的密钥值递归抹成空串。

POC 期间临时工作目录必须能读到真实密钥才能调用 LLM，跑完立刻抹掉，
避免密钥随 _audit 目录滞留/被误提交。

用法：python scrub_keys.py
"""
import json
import os
import re

HERE = os.path.dirname(os.path.abspath(__file__))
PAT = re.compile(r"^sk-[0-9a-zA-Z]{8,}")


def scrub(obj, touched):
    if isinstance(obj, dict):
        for k, v in list(obj.items()):
            if isinstance(v, str) and PAT.match(v.strip()):
                obj[k] = ""
                touched.append(k)
            else:
                scrub(v, touched)
    elif isinstance(obj, list):
        for v in obj:
            scrub(v, touched)
    return obj


def main():
    n = 0
    for root, _dirs, files in os.walk(HERE):
        for fn in files:
            if fn != "narnat.json":
                continue
            path = os.path.join(root, fn)
            try:
                with open(path, "r", encoding="utf-8") as f:
                    data = json.load(f)
            except Exception:
                continue
            touched = []
            scrub(data, touched)
            if touched:
                with open(path, "w", encoding="utf-8") as f:
                    json.dump(data, f, ensure_ascii=False, indent=2)
                print(f"已抹掉 {len(touched)} 处密钥: {path} -> {touched}")
                n += 1
    print(f"处理完成，改写文件数 {n}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
