#!/usr/bin/env python3
"""H4 / H5 的证据检查器：读会话 json，打印 user 条数、首条 content 前 40 字、
assistant 条数与非空正文长度。

可复现命令：
  python inspect_sessions.py wsA poc-A
  python inspect_sessions.py wsB poc-B
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))


def text_of(msg):
    content = msg.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(str(b.get("text") or "") if isinstance(b, dict) else str(b)
                       for b in content)
    return "" if content is None else str(content)


def main():
    ws = sys.argv[1] if len(sys.argv) > 1 else "wsA"
    name = sys.argv[2] if len(sys.argv) > 2 else "poc-A"
    d = os.path.join(HERE, ws, ".narnat", "data", "sessions")
    print("sessions dir:", d)
    print("files:", sorted(os.listdir(d)) if os.path.isdir(d) else "(不存在)")
    path = os.path.join(d, name + ".json")
    data = json.load(open(path, encoding="utf-8"))
    msgs = data.get("messages") or []
    users = [m for m in msgs if m.get("role") == "user"]
    asst = [m for m in msgs if m.get("role") == "assistant"]
    print("session name:", data.get("name"))
    print("消息总数:", len(msgs))
    print("user 消息条数:", len(users))
    print("首条 user content 前 40 字:",
          repr(text_of(users[0])[:40]) if users else "(无)")
    print("assistant 消息条数:", len(asst))
    for i, m in enumerate(asst):
        t = text_of(m)
        print(f"  assistant[{i}] content={'null' if m.get('content') is None else repr(t[:60])}"
              f" 正文字数={len(t.strip())}")
    blob = json.dumps(data, ensure_ascii=False)
    print("文件里出现「你好」:", "你好" in blob)
    print("文件里出现「ping」:", "ping" in blob.lower())
    return 0


if __name__ == "__main__":
    sys.exit(main())
