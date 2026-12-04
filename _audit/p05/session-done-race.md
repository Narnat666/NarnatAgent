# Q：`session/done` 与父会话的后台连接同时写同一个 json —— 会怎样？

> 结论先行：**可接受（有保护、不丢数据），代价是一个重复会话 + 父会话历史被拆成两份文件。**
> 没有出现静默覆盖、没有内容丢失；后写的一方被冲突检测改名另存，并且**明确告知**了用户。
> 三条最硬的证据见 §4。
>
> 全部数据是**真跑**出来的（不是读代码推断）：两个真实 `python main.py --rpc` 进程，
> `NARNAT_HOME` 指向临时目录，仓库 `.narnat` 一个字节都没写。

---

## 1. 验证方法（可复跑）

```bat
:: 1) 准备隔离目录（T\.narnat = 仓库 .narnat 的整份拷贝；执行后清空会话库，让断言干净）
cd /d d:\desktop\NarnatAgent
xcopy .narnat _audit\p05\tmp-session\.narnat /E /I /Q /Y
del /q /s _audit\p05\tmp-session\.narnat\data\sessions\*

:: 2) 跑
cd _audit\p05 && node verify-explore-and-done.js
```

- 脚本：`_audit/p05/verify-explore-and-done.js`
- 原始输出：`_audit/p05/run-explore-and-done.log`（人类可读时间线）
- 原始数据：`_audit/p05/run-explore-and-done.json`（每条请求 / 每条事件 / stderr / 三个会话文件全文）
- 隔离：`process.env.NARNAT_HOME = T`（`narnat_agent/config/loader.py:324` 优先读它）；
  验证过程中不触碰 `d:\desktop\NarnatAgent\.narnat`。
- LLM 调用 4 轮（父会话第 1 轮短问答、父会话第 2 轮长任务、分支 1 轮、`/done` 摘要 1 轮）。
- 两个进程都由 `vscode-extension/src/bg-pool.js`（真实 `BgPool`）拉起，`python main.py --rpc`。

### 复现的两个进程分别做什么

| 进程 | 连接 | 动作 |
|---|---|---|
| P1 | `A`（Pool 主连接） | `initialize` → `chat/send`「只回复两个字：就绪」→ 轮末 → `command/exec {"command":"save","args":"parent"}`（**不 save 就没有文件**）→ `chat/send` 长任务：`Shell` 执行 `python -c "from time import sleep; sleep(120)"` |
| P2 | `E`（新起的游离连接，= 本次修好的 explore 路由） | `initialize` → `session/switch {"name":"parent"}` → `session/explore {"name":"br-p05"}` → `chat/send`「只回复两个字：分支」→ 轮末 → `command/exec save` → `session/done` |

时间上 P2 的整套动作（6.85s ~ 15.71s）全部落在 P1 的长任务（6.07s ~ 126.13s）之内 ——
也就是说 **`session/done` 写父会话 json 时，父会话那条连接正在跑轮次**，正是要验的竞争场景。

---

## 2. 原始时间线（`run-explore-and-done.log` 节选，逐字）

```
[0.86s] A → initialize {}
[0.86s] A → chat/send {"text":"只回复两个字：就绪。不要调用任何工具。"}
[1.92s] A ← turn/begin {"round":1,...}
[3.21s] A ← turn/end {"reason":"done"}
[3.25s] A → command/exec {"command":"save","args":"parent"}
[3.26s] A /save parent → {"handled":true,"ok":true,"noop":false,"lines":["  会话已保存: parent"],"stateChanged":["session"],...}
[3.26s] parent.json 已生成：条数=3 roles={"system":1,"user":1,"assistant":1} ...
[3.26s] A → chat/send {"text":"用 Shell 工具执行这条命令：python -c \"from time import sleep; sleep(120)\"..."}
[6.07s] A ← tool/call {"id":"call_00_PF4KKzwRPdE1M48p8xcU4653","name":"Shell","summary":"python -c \"from time import sleep; sleep(120)\""}
[6.85s] E → initialize {}
[6.86s] E → session/switch {"name":"parent"}
[6.86s] E session/switch parent → current="parent" messages=2
[6.86s] E → session/explore {"name":"br-p05"}
[6.87s] E session/explore br-p05 → current="parent/br-p05" messageCount=3 isChild=true
[6.87s] E → chat/send {"text":"只回复两个字：分支。不要调用任何工具。"}
[9.82s] E ← turn/end {"reason":"done"}
[9.92s] E → command/exec {"command":"save","args":""}
[9.92s] E 分支 /save → {"handled":true,"ok":false,...,"lines":["  /save 在当前状态下不可用"],...}   ← 分支不支持 /save，轮末已自动落盘
[9.93s] 分支文件：条数=5 roles={"system":1,"user":2,"assistant":2} status="active" name="br-p05"
[9.93s] E → session/done {}
[15.71s] E session/done → {"merged":true,"current":"parent","bytes":49,"messageCount":3}
[15.71s] done 之后 parent.json：条数=4 roles={"system":2,"user":1,"assistant":1} 含分支结论=1 含长任务提问=0
[126.13s] A ← tool/result {"id":"call_00_PF4KKzwRPdE1M48p8xcU4653","ok":true,"durationMs":120066}
[127.82s] A ← turn/end {"reason":"done"}
[127.83s] P1-stderr:   [提示: 检测到另一个实例正在写该会话，本次内容已另存为 "parent (2)"]
[127.83s] A ← notice {"text":"[提示: 检测到另一个实例正在写该会话，本次内容已另存为 \"parent (2)\"]"}
[127.83s] A ← session/saved {"name":"parent (2)","current":"parent (2)","switched":true}
```

---

## 3. 四条断言的实际取值

### 断言 1：磁盘上出现的是 `parent.json`，还是同时冒出了 `parent (2).json`？

**两个都出现了。**

```
d:\desktop\NarnatAgent\_audit\p05\tmp-session\.narnat\data\sessions
2026/12/03  15:37            18,312 parent (2).json
2026/12/03  15:37            17,081 parent.json
2026/12/03  15:35    <DIR>          parent            ← parent\br-p05.json（分支）
```

### 断言 2：各有几条消息？

| 文件 | 条数 | 逐条内容（前 70 字） |
|---|---|---|
| `parent.json` | **4** | 0 system（系统提示）/ 1 user「只回复两个字：就绪…」/ 2 assistant「就绪。」/ 3 system「# 子会话 [br-p05] 结论\n\n[无实质性更新]」 |
| `parent (2).json` | **7** | 0 system / 1 user「只回复两个字：就绪…」/ 2 assistant「就绪。」/ 3 user「用 Shell 工具执行这条命令：python -c "from time import sleep; sleep(120)"…」/ 4 assistant（带 tool_call，content 为 null）/ 5 tool（空输出）/ 6 assistant「完成。」 |
| `parent/br-p05.json` | 5 | system / user「就绪」/ assistant「就绪。」/ user「分支」/ assistant「分支。」；`status="completed"` |

**关键事实：父会话的第 2 轮（那条长任务）不在 `parent.json` 里，在 `parent (2).json` 里；
而分支结论只在 `parent.json` 里。** 两份合起来才是完整历史 —— 没有任何消息丢失。

### 断言 3：P1 的 `turn/end` 是否仍为 `reason:"done"`？

**是。** 原始事件：`[127.82s] A ← turn/end {"reason":"done"}`，
脚本断言原文：`PASS 缺陷1-② A 的 turn/end 仍是 reason:"done"（没被掐断）  :: reason="done"`。
（`session/done` 打在 P2 自己那条连接上，`_settle_before_context_change` 只对 P2 生效。）

### 断言 4：有没有 `notice` / stderr 提示「会话被另存为」？

**有，两条都出现了（同一条消息的两个出口）：**

```
[127.83s] P1-stderr:   [提示: 检测到另一个实例正在写该会话，本次内容已另存为 "parent (2)"]
[127.83s] A ← notice {"text":"[提示: 检测到另一个实例正在写该会话，本次内容已另存为 \"parent (2)\"]"}
[127.83s] A ← session/saved {"name":"parent (2)","current":"parent (2)","switched":true}
```

`session/saved{switched:true}` 是 `rpc/server.py:178` 的 `_on_state_resaved` 推的，
含义是「这条连接的内存内容现在存在 `parent (2)` 里了」——界面据此把当前会话指到实际落点。

---

## 4. 判定结论与三条最硬的证据

### 结论

**这是「可接受（有保护、不丢数据）」。** 后写的一方被冲突检测拦下、改名另存，并明确告知；
两份内容都在磁盘上，最坏情况是用户会多看到一条 `parent (2)` 会话，而不是丢内容。

**代价（如实记录，不是零成本）**：一次 `/done` 之后父会话的历史被拆成两份文件
（`parent.json` 缺那一轮长任务，`parent (2).json` 缺分支结论），会话列表里会多出一条
`parent (2)`。如果验收口径是「一次操作后磁盘上不许出现重复会话」，那它就落在
「不可接受」那一侧 —— 最小复现见 §5。本文按「有没有丢数据」这条线判定为可接受。

### 三条最硬的证据

1. **冲突检测真的拦住了覆盖**：P1 的轮末保存带了「上次读/写这个文件时的指纹」
   （`RootSession._persist → save_session(expected_signature=self._sig)`），
   磁盘指纹已被 P2 的 `/done` 改过，于是它**没有**按名覆盖，而是走
   `_claim_free_name` 占了个新名字并回 `result.conflict=True`
   （`narnat_agent/config/session_store.py:496-512`）—— 原始证据是 127.83s 那三行
   （stderr 提示 + `notice` + `session/saved`）。
2. **两份内容都完整**：`parent (2).json` 的 7 条里逐字包含那一轮长任务的
   user / assistant(tool_call) / tool / assistant「完成。」（§3 断言 2 的表格）；
   `parent.json` 的 4 条里逐字包含 `# 子会话 [br-p05] 结论`。**没有任何一条消息消失**，
   合并后的父会话文件也没有被写坏（`/done` 是在 `load_session(parent)` 之后
   追加结论再整份写回，所以它保住了读盘那一刻的内容）。
3. **父会话那一轮完全没受影响**：P1 的 `turn/end` 仍是 `reason:"done"`，
   tool/result 的 `ok:true`、`durationMs:120066` 完整，且 P1 在长任务期间
   **只收到过它自己那条 `chat/send`**（`A 收到的请求=["chat/send"]`）。

### 补充：最坏时序下的数据安全

`session/done` 的父会话写盘是 `save_session(..., plugins=...)`，**没有**传
`expected_signature`（`narnat_agent/core/session_callbacks.py:1115`）——
即「按名覆盖、不做冲突检测」。所以理论上存在一个窗口：
**`/done` 里 `load_session(parent)` 之后、`save_session(parent)` 的 `os.replace` 之前**
（写 tmp 的几十毫秒），如果 P1 的轮末保存正好落在这个窗口里，P1 那一轮会被 `/done`
覆盖掉。即便如此内容也不会永久丢：P1 的 `_sig` 此时与磁盘不符，它**下一次**保存
（轮末或进程退出时的 `exit_flush` → `_persist`）仍会走冲突检测，把这一轮存成
`parent (3)`。本次实测没命中这个窗口（P2 的 `/done` 在 15.71s 完成，P1 在 127.83s 才写），
所以上述是代码层推理，不是实测结论。

---

## 5. 最小复现（若把「重复会话」判为不可接受）

1. 会话 `parent` 已保存到磁盘（`/save parent`）。
2. 在 `parent` 里发一句会跑很久的任务（本例 `Shell: sleep 120`）。
3. 长任务还在跑时，另起一个后端连接：`session/switch parent` → `session/explore br` →
   在分支里聊一句 → `session/done`。
4. 等父会话那一轮跑完（轮末自动保存）。
   → 观测到：`parent.json`（含分支结论、缺那一轮）与 `parent (2).json`（含那一轮、缺分支结论），
   外加 stderr/`notice` 的「本次内容已另存为 "parent (2)"」。

按任务书要求，**没有动代码**修这条。

---

## 6. 与本次改动的关系（必须让决策者知道）

- 修好缺陷 1 之后，这个竞争**更容易发生**：改之前「从正在跑的会话新建探索分支」会先把父会话
  那一轮掐断，所以 `/done` 时父会话通常已经不在跑了；改之后父会话会一直跑到自己结束，
  `/done` 与它的轮末保存撞车的概率变大。这正是任务书点名「这条不要你改代码」的那条已知取舍。
- 界面层面还有一处附带影响（**代码级判断，本次没有跑完整扩展 UI 验证**）：
  `session/saved{name:"parent (2)", current:"parent (2)", switched:true}` 到达 webview 后，
  `applySessionSaved`（`design/ui-full.html:15161-15168`）会把 `CUR` 改成 `parent (2)` 并改顶栏名字；
  而解释这条改名的那句 `notice`（`params.sess = "parent (2)"`）会被 P03 的后台事件隔离
  `bgParkForeign` 收进 `BG_FEED["parent (2)"]`（因为此刻 `CUR` 还是 `parent`），
  要等用户再点一次 `parent (2)` 才随重放显示出来。已列入 `P05.report.md` 的「待裁决」。
