/**
 * P05 缺陷 1 + 问题 Q 的真跑验证（两个真实 `python main.py --rpc` 进程，NARNAT_HOME 隔离）。
 *
 * 缺陷 1（探索分支不许打断父会话）：
 *   P1(A) 在自己进程里跑一轮长工具任务；P2(E) 是**另一条真实连接**，按本次修好的
 *   路由逻辑（bg-pool 起新连接 → 在 E 上 session/switch 到父会话 → 再 session/explore）
 *   新建分支。断言：
 *     · A 那条连接**没有收到过** session/switch / session/explore（请求流水为证）；
 *     · A 的 turn/end 仍然是 reason:"done"（不是 cancelled）；
 *     · 分支确实建出来了（current = parent/br-p05）。
 *
 * 问题 Q（session/done 与父会话的后台连接同时写同一个 json）：
 *   上一步的 P2 继续走：分支里聊一句 → command/exec save → session/done（合并回父会话），
 *   而这一切都发生在 A 的长任务还没跑完的时候。等 A 跑完，再看磁盘与通知，回答：
 *     · 出现的是 parent.json 还是同时冒出 parent (2).json？
 *     · 两个文件各几条消息？
 *     · A 的 turn/end 是否仍为 done？
 *     · 有没有「会话被另存为」的 notice / stderr？
 *
 * 跑法：node _audit/p05/verify-explore-and-done.js
 * LLM 轮数：4（父会话第 1 轮短问答 / 父会话第 2 轮长任务 / 分支 1 轮 / done 摘要 1 轮）
 */
'use strict';
const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');
const HOME = path.join(REPO, '_audit', 'p05', 'tmp-session');
const SESS_DIR = path.join(HOME, '.narnat', 'data', 'sessions');
const SHORT_MS = 4000;
// 长任务：让父会话的 Shell 工具真的跑 120 秒，给 P2 充足的时间窗口做完
// switch → explore → 聊一句 → save → done
const LONG_REPORT = '用 Shell 工具执行这条命令：python -c "from time import sleep; sleep(120)"'
  + '（Shell 的 timeout 参数设 240）。命令返回后只回复两个字：完成。不要做别的事，不要读写文件。';
const SLEEP_SEC = 120;

if (!fs.existsSync(path.join(HOME, '.narnat'))) {
  console.error('缺少隔离目录：' + path.join(HOME, '.narnat'));
  process.exit(2);
}
process.env.NARNAT_HOME = HOME;

const { BgPool } = require('../../vscode-extension/src/bg-pool');

const T0 = Date.now();
const timeline = [];
const events = [];
const requests = [];
const stderr = [];

function now() {
  return ((Date.now() - T0) / 1000).toFixed(2) + 's';
}
function log(line) {
  const s = '[' + now() + '] ' + line;
  timeline.push(s);
  console.log(s);
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 等一条事件（轮询；够用且不会漏掉已经到过的） */
async function waitEvent(tag, method, timeoutMs, from) {
  const start = Date.now();
  const base = typeof from === 'number' ? from : 0;
  while (Date.now() - start < timeoutMs) {
    for (let i = base; i < events.length; i++) {
      const e = events[i];
      if (e.tag === tag && e.method === method) return e;
    }
    await sleep(100);
  }
  throw new Error('等 ' + tag + ' 的 ' + method + ' 超时（' + timeoutMs + 'ms）');
}

function tagClient(entry, tag) {
  const client = entry.client;
  const orig = client.request.bind(client);
  client.request = (method, params) => {
    requests.push({ tag, method, params: params || {}, t: now() });
    log(tag + ' → ' + method + ' ' + JSON.stringify(params || {}).slice(0, 140));
    return orig(method, params);
  };
  client.on('*', (m) => {
    if (!m || typeof m.method !== 'string') return;
    events.push({ tag, method: m.method, params: m.params || {}, t: now() });
    // 只打关键事件，正文 delta 不刷屏
    if (m.method !== 'stream/delta' && m.method !== 'thinking/delta' &&
        m.method !== 'tool/call_delta' && m.method !== 'stats') {
      log(tag + ' ← ' + m.method + ' ' + JSON.stringify(m.params || {}).slice(0, 200));
    }
  });
}

function readSession(file) {
  const p = path.join(SESS_DIR, file);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    return { __parseError: String(e) };
  }
}

function describeMessages(data) {
  if (!data) return '(文件不存在)';
  const msgs = Array.isArray(data.messages) ? data.messages : [];
  const roles = {};
  let branchSummary = 0;
  let sleepTool = 0;
  for (const m of msgs) {
    const role = String(m.role || '?');
    roles[role] = (roles[role] | 0) + 1;
    const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
    if (text.indexOf('# 子会话 [br-p05]') >= 0) branchSummary += 1;
    if (text.indexOf('sleep(120)') >= 0) sleepTool += 1;
  }
  return '条数=' + msgs.length + ' roles=' + JSON.stringify(roles) +
    ' 含分支结论=' + branchSummary + ' 含长任务提问=' + sleepTool +
    ' status=' + JSON.stringify(data.status) + ' name=' + JSON.stringify(data.name);
}

(async () => {
  const pool = new BgPool({
    max: 8,
    clientOptions: () => ({
      command: 'python',
      args: ['main.py', '--rpc'],
      cwd: REPO,
      timeout: 240000,
      onLog: (line) => {
        stderr.push('[' + now() + '] ' + line);
        if (line.indexOf('另存') >= 0 || line.indexOf('自动保存') >= 0) {
          log('P1-stderr: ' + line);
        }
      }
    })
  });

  try {
    /* ---------------- P1：父会话 ---------------- */
    const A = await pool.ensure('', { pin: true });
    tagClient(A, 'A');
    const initA = await A.client.request('initialize', {});
    log('A initialize：current=' + JSON.stringify(initA.session && initA.session.current));

    // 第 1 轮（LLM 轮 1）：短问答，只为让父会话有内容可存
    await A.client.request('chat/send', {
      text: '只回复两个字：就绪。不要调用任何工具。'
    });
    await waitEvent('A', 'turn/end', 240000);
    log('A 第 1 轮结束');

    // 显式落盘成父会话 parent（不 save 就没有文件 —— 自动保存受 20000 token 阈值限制）
    const save1 = await A.client.request('command/exec', { command: 'save', args: 'parent' });
    log('A /save parent → ' + JSON.stringify(save1).slice(0, 200));
    const parentPath = path.join(SESS_DIR, 'parent.json');
    if (!fs.existsSync(parentPath)) throw new Error('parent.json 没生成，后续验证无从谈起');
    log('parent.json 已生成：' + describeMessages(readSession('parent.json')));

    // 第 2 轮（LLM 轮 2）：长任务
    const reqMark = requests.length;      // 下面用它切出「长任务开始后 A 收到的请求」
    const evMark = events.length;
    await A.client.request('chat/send', { text: LONG_REPORT });
    const toolCall = await waitEvent('A', 'tool/call', 240000, evMark);
    log('A 已开始跑工具：' + JSON.stringify(toolCall.params).slice(0, 200));

    /* ---------------- P2：按修好的路由逻辑建分支 ---------------- */
    // 这就是 resolveRoute('sessionExplore') 在 currentEntry.turnActive=true 时做的事：
    //   1) 新起一条游离连接 E   2) 在 E 上 session/switch{父会话名}
    //   3) 在 E 上 session/explore（由调用方发）  4) adoptAsMain
    const E = await pool.ensure('', { fresh: true });
    tagClient(E, 'E');
    const initE = await E.client.request('initialize', {});
    log('E initialize：current=' + JSON.stringify(initE.session && initE.session.current) +
      '（新进程，空上下文）');
    const swE = await E.client.request('session/switch', { name: 'parent' });
    log('E session/switch parent → current=' + JSON.stringify(swE.current) +
      ' messages=' + (Array.isArray(swE.messages) ? swE.messages.length : '?'));
    const exE = await E.client.request('session/explore', { name: 'br-p05' });
    log('E session/explore br-p05 → current=' + JSON.stringify(exE.current) +
      ' messageCount=' + exE.messageCount + ' isChild=' + exE.isChild);

    // 分支里聊一句（LLM 轮 3）—— 让 session/done 有可合并的增量
    const evMarkE = events.length;
    await E.client.request('chat/send', { text: '只回复两个字：分支。不要调用任何工具。' });
    await waitEvent('E', 'turn/end', 240000, evMarkE);
    log('E 分支第 1 轮结束');
    const saveE = await E.client.request('command/exec', { command: 'save', args: '' });
    log('E 分支 /save → ' + JSON.stringify(saveE).slice(0, 240));
    log('分支文件：' + describeMessages(readSession(path.join('parent', 'br-p05.json'))));

    // session/done（LLM 轮 4：摘要合并回父会话）
    const doneE = await E.client.request('session/done', {});
    log('E session/done → ' + JSON.stringify({
      merged: doneE.merged, current: doneE.current, bytes: doneE.bytes,
      messageCount: Array.isArray(doneE.messages) ? doneE.messages.length : '?'
    }));
    log('done 之后 parent.json：' + describeMessages(readSession('parent.json')));

    /* ---------------- 等 A 跑完 ---------------- */
    const endA = await waitEvent('A', 'turn/end', 300000, evMark);
    log('★ A 的 turn/end：' + JSON.stringify(endA.params));

    /* ---------------- 断言 ---------------- */
    const afterLong = requests.filter((r, i) => i >= reqMark && r.tag === 'A');
    const methodsA = afterLong.map((r) => r.method);
    const forbidden = methodsA.filter((m) => m === 'session/switch' || m === 'session/explore');
    const pass = [];
    const fail = [];
    const ck = (name, ok, detail) => {
      (ok ? pass : fail).push((ok ? 'PASS ' : 'FAIL ') + name + '  :: ' + String(detail));
    };

    ck('缺陷1-① A 在长任务期间没有收到 session/switch / session/explore',
      forbidden.length === 0, 'A 收到的请求=' + JSON.stringify(methodsA));
    ck('缺陷1-② A 的 turn/end 仍是 reason:"done"（没被掐断）',
      endA.params && endA.params.reason === 'done',
      'reason=' + JSON.stringify(endA.params && endA.params.reason));
    ck('缺陷1-③ 分支确实建出来了（current=parent/br-p05）',
      exE.current === 'parent/br-p05', 'current=' + JSON.stringify(exE.current));

    /* Q：磁盘最终形态 */
    await sleep(1500);      // 给轮末自动保存/退出兜底留一点时间
    const parentFile = readSession('parent.json');
    const parent2File = readSession('parent (2).json');
    const branchFile = readSession(path.join('parent', 'br-p05.json'));
    const parent2Path = path.join(SESS_DIR, 'parent (2).json');
    const notices = events.filter((e) => e.method === 'notice' &&
      JSON.stringify(e.params).indexOf('另存') >= 0);
    const savedEvents = events.filter((e) => e.method === 'session/saved');
    const stderrResaved = stderr.filter((s) => s.indexOf('另存') >= 0);

    console.log('\n================ 原始取值（Q） ================');
    console.log('parent.json        : ' + describeMessages(parentFile));
    console.log('parent (2).json    : ' + (fs.existsSync(parent2Path)
      ? describeMessages(parent2File) : '(不存在)'));
    console.log('parent/br-p05.json : ' + describeMessages(branchFile));
    console.log('A 的 turn/end.reason: ' + JSON.stringify(endA.params && endA.params.reason));
    console.log('notice(含「另存」) : ' + JSON.stringify(notices.map((n) => n.params)));
    console.log('session/saved 事件 : ' + JSON.stringify(savedEvents.map((s) => s.params)));
    console.log('P1 stderr(含「另存」): ' + JSON.stringify(stderrResaved));
    console.log('\n================ 时间线 ================');
    console.log(timeline.join('\n'));
    console.log('\n================ 断言 ================');
    console.log(pass.concat(fail).join('\n'));
    console.log('SUMMARY pass=' + pass.length + ' fail=' + fail.length +
      '  LLM 轮数=4  睡眠=' + SLEEP_SEC + 's');

    // 落一份原始证据，供报告引用
    fs.writeFileSync(path.join(__dirname, 'run-explore-and-done.log'),
      timeline.join('\n') + '\n\n=== 断言 ===\n' + pass.concat(fail).join('\n') + '\n',
      'utf8');
    fs.writeFileSync(path.join(__dirname, 'run-explore-and-done.json'),
      JSON.stringify({
        requests, events: events.filter((e) => e.method !== 'stream/delta' &&
          e.method !== 'thinking/delta' && e.method !== 'tool/call_delta'),
        stderr, pass, fail,
        files: {
          'parent.json': parentFile,
          'parent (2).json': parent2File,
          'parent/br-p05.json': branchFile
        },
        turnEndA: endA.params
      }, null, 2), 'utf8');

    await pool.shutdownAll();
    process.exit(fail.length ? 1 : 0);
  } catch (err) {
    console.error('跑挂了：' + (err && err.stack ? err.stack : err));
    console.log(timeline.join('\n'));
    try {
      await pool.shutdownAll();
    } catch (e) { /* ignore */ }
    process.exit(3);
  }
})();
