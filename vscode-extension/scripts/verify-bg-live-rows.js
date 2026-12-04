/**
 * 验收 P08：会话列表 = 磁盘 ∪ 活连接；状态归池子单一权威。
 *
 * 用户报的两个现象（本脚本要复现并证明修好了，不交给用户测）：
 *   ① 后台正在跑的**未命名**会话从会话列表里消失（要等它跑完落盘才回来）；
 *   ② 绿点（后台已完成）永远不消失 —— 点进去看过了，绿点还在。
 *
 * 两半都得验（缺一半就不算修好）：
 *   · 宿主那一半（现象 ①）：`src/extension.js` 的 `mergeLiveRows` ——
 *     「行全集 = 磁盘会话 ∪ 池里的活连接」。这里直接调那个纯函数，
 *     喂假条目，不起后端、不起 webview（与 scripts/verify-c-host.js 同一手法：
 *     用 Module._load 把 `require('vscode')` 换成桩）。
 *   · webview 那一半（现象 ② + 现象 ①的点击）：把 design/ui-full.html 的
 *     `<style>`/`<body>` 与 media/narnat.js 拼成一张独立页面，用 headless Edge
 *     --dump-dom 跑完取 #RESULT 里的文本。断言全部走真实渲染路径
 *     （window.dispatchEvent(new MessageEvent('message', …))），不另抄一份
 *     渲染逻辑，也不 mock 内部函数。
 *
 * 前置：先跑过 `node scripts/sync-ui.js`（本脚本读的是 media/narnat.js，
 * 也就是**产物**，而不是只改了源却没生成的情况 —— 那正是要防的一种事故）。
 *
 * 对照跑（证明这些断言真有分辨力）：把旧产物指进来，同一套断言必须红。
 *   git show HEAD:vscode-extension/design/ui-full.html > %TEMP%\old-ui.html
 *   然后从那份旧 html 里抽出 JS（同 sync-ui.js 的正则）存成 %TEMP%\old-narnat.js，
 *   再 `NARNAT_UI_HTML=… NARNAT_UI_JS=… node scripts/verify-bg-live-rows.js`。
 *
 * 用法：node scripts/verify-bg-live-rows.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const results = [];
function ck(name, ok, detail) {
  const tail = detail === undefined ? '' : '  :: ' + String(detail).replace(/\r?\n/g, '\\n');
  results.push('RESULT ' + (ok ? 'PASS ' : 'FAIL ') + name + tail);
  if (!ok) results.push('FAILED ' + name);
}

/* ==========================================================================
   第一半：宿主演算（现象 ①）
   ========================================================================== */

/* 最小 vscode 桩：extension.js 顶层就 `require('vscode')`（与 verify-c-host.js 同构） */
const noopDisposable = { dispose() {} };
const vscodeStub = {
  Uri: {
    file: (p) => ({ fsPath: p, scheme: 'file' }),
    joinPath: (base, ...rest) => ({ fsPath: path.join(base.fsPath || base, ...rest) })
  },
  RelativePattern: class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
  ViewColumn: { Beside: -2 },
  window: {
    registerWebviewViewProvider: () => noopDisposable,
    showInformationMessage: () => Promise.resolve(undefined),
    showWarningMessage: () => Promise.resolve(undefined),
    showErrorMessage: () => Promise.resolve(undefined),
    showInputBox: () => Promise.resolve(undefined),
    showOpenDialog: () => Promise.resolve(undefined),
    showTextDocument: () => Promise.resolve(undefined),
    createWebviewPanel: () => ({ webview: {}, onDidDispose() {}, dispose() {}, reveal() {} })
  },
  workspace: {
    workspaceFolders: undefined,
    getConfiguration: () => ({ get: (k, d) => d }),
    onDidChangeConfiguration: () => noopDisposable,
    onDidChangeWorkspaceFolders: () => noopDisposable,
    createFileSystemWatcher: () => ({ onDidChange() {}, onDidCreate() {}, dispose() {} }),
    openTextDocument: () => Promise.resolve({ getText: () => '' })
  },
  commands: {
    registerCommand: () => noopDisposable,
    executeCommand: () => Promise.resolve(undefined)
  }
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscodeStub;
  return origLoad.apply(this, arguments);
};
const ext = require('../src/extension.js');
Module._load = origLoad;

const PREFIX = ext.LIVE_NAME_PREFIX;
ck('H0 extension.js 导出了 mergeLiveRows / LIVE_NAME_PREFIX（校验入口存在）',
  typeof ext.mergeLiveRows === 'function' && typeof PREFIX === 'string' && PREFIX.length > 0,
  'mergeLiveRows=' + typeof ext.mergeLiveRows + ' prefix=' + JSON.stringify(PREFIX));

/** 造一条池条目（形状照抄 bg-pool 的 _spawn，客户端用桩） */
function entry(spec) {
  const e = Object.assign({
    cid: 'c1',
    session: '',
    init: { session: { current: null, messages: [{}, {}] } },
    turnActive: false,
    lastTurnEndAt: 0,
    status: 'idle',
    pinned: false,
    closing: false,
    exited: false,
    createdAt: 1000,
    client: { isConnected: () => true }
  }, spec || {});
  if (spec && spec.dead) e.client = { isConnected: () => false };
  if (spec && spec.messages !== undefined) {
    e.init = { session: { current: null, messages: spec.messages } };
  }
  return e;
}

/* ---------- 验收 4-a：池里一条 session==='' 的活连接 + 后端 groups 为空 ---------- */
{
  const payload = { current: null, groups: [] };
  const merged = ext.mergeLiveRows(payload, [entry({ cid: 'c1', session: '', messages: [{}, {}, {}] })]);
  const rows = (merged.groups[0] && merged.groups[0].sessions) || [];
  ck('4-a 未命名活连接 + 后端 groups 为空 → 合并后 groups[0].sessions 长度 = 1',
    merged.groups.length === 1 && rows.length === 1,
    'groups=' + merged.groups.length + ' sessions=' + rows.length);
  const row = rows[0] || {};
  ck('4-a 该行 live === true、带 cid、带 liveOnly（磁盘上没有它）',
    row.live === true && row.cid === 'c1' && row.liveOnly === true,
    JSON.stringify({ live: row.live, cid: row.cid, liveOnly: row.liveOnly }));
  ck('4-a 行名 = 占位名（前缀 + cid），count 用该连接内存里的消息数',
    row.name === PREFIX + 'c1' && row.count === 3,
    'name=' + JSON.stringify(row.name) + ' count=' + row.count);
  ck('4-a 行形状与后端给的行一致（name/time/count/group/ghost/current/deleted/children 都在）',
    typeof row.time === 'string' && typeof row.group === 'string' &&
    row.ghost === false && row.deleted === false && Array.isArray(row.children),
    JSON.stringify(Object.keys(row).sort()));
  ck('4-a 输入 payload 没被就地改动（纯函数）',
    payload.groups.length === 0, 'payload.groups=' + payload.groups.length);
}

/* ---------- 验收 4-b：池里有 session==='alpha' 的活连接 + 后端已有 alpha ---------- */
{
  const backendRow = {
    name: 'alpha', time: '10:00', count: 2, group: '今天',
    ghost: false, current: true, deleted: false, children: []
  };
  const payload = { current: 'alpha', groups: [{ label: '今天', count: 1, sessions: [backendRow] }] };
  const merged = ext.mergeLiveRows(payload, [entry({ cid: 'c7', session: 'alpha', messages: [{}, {}, {}, {}, {}] })]);
  const rows = merged.groups[0].sessions;
  ck('4-b 磁盘上已有 alpha → **不重复加行**（长度仍是 1）', rows.length === 1, 'len=' + rows.length);
  ck('4-b 用后端那一行为准（time/count 不被池里的内存值覆盖）',
    rows[0].name === 'alpha' && rows[0].time === '10:00' && rows[0].count === 2,
    JSON.stringify({ name: rows[0].name, time: rows[0].time, count: rows[0].count }));
  ck('4-b 但补上了 live 与 cid（点它仍能按 cid 路由到那条连接）',
    rows[0].live === true && rows[0].cid === 'c7',
    JSON.stringify({ live: rows[0].live, cid: rows[0].cid }));
  ck('4-b 补的 live/cid 没有污染原始行对象（纯函数）',
    backendRow.live === undefined && backendRow.cid === undefined,
    JSON.stringify({ live: backendRow.live, cid: backendRow.cid }));
}

/* ---------- 补充：已命名但还没落盘 → 也要加一行；死连接不加；顺序稳定 ---------- */
{
  const merged = ext.mergeLiveRows({ current: null, groups: [] }, [
    entry({ cid: 'c1', session: '', createdAt: 2000 }),
    entry({ cid: 'c2', session: 'beta', createdAt: 3000 }),
    entry({ cid: 'c3', session: 'dead', createdAt: 1000, dead: true })
  ]);
  const rows = merged.groups[0].sessions;
  ck('H1 已命名但磁盘上没有（beta）+ 一条未命名 → 两行；死连接不进列表',
    rows.length === 2 && rows.some((r) => r.name === 'beta') && rows.some((r) => r.name === PREFIX + 'c1'),
    JSON.stringify(rows.map((r) => r.name)));
  ck('H2 死了的连接不进列表（点它必然报错）',
    !rows.some((r) => r.cid === 'c3'), JSON.stringify(rows.map((r) => r.cid)));
  const p2 = ext.mergeLiveRows({ current: null, groups: [] }, [entry({ cid: 'c9', session: '', pinned: true, createdAt: 100 })]);
  ck('H3 前台那条（pinned）排在最前', p2.groups[0].sessions[0].cid === 'c9', JSON.stringify(p2.groups[0].sessions.map((r) => r.cid)));
  const p3 = ext.mergeLiveRows({ current: null, groups: [] }, []);
  ck('H4 池子空 + 后端空 → **不**凭空造一个空组（列表该显示「还没有已保存的对话」）',
    p3.groups.length === 0, 'groups=' + p3.groups.length);
  const p4 = ext.mergeLiveRows({ current: null, groups: [{ label: '今天', sessions: [{ name: 'x' }] }] },
    [entry({ cid: 'c1', session: '', createdAt: 1 })]);
  ck('H5 合成行插在 groups[0].sessions 的**最前面**（今天那组顶部）',
    p4.groups[0].sessions[0].name === PREFIX + 'c1' && p4.groups[0].sessions.length === 2,
    JSON.stringify(p4.groups[0].sessions.map((r) => r.name)));
  // 两条未命名连接：行名必须互不相同（否则 data-name 撞车，只有一行点得进去）
  const p5 = ext.mergeLiveRows({ current: null, groups: [] }, [
    entry({ cid: 'c1', session: '' }), entry({ cid: 'c2', session: '' })
  ]);
  const names = p5.groups[0].sessions.map((r) => r.name);
  ck('H6 两条未命名连接 → 两行、行名不同、各自带自己的 cid',
    names.length === 2 && names[0] !== names[1] &&
    p5.groups[0].sessions.map((r) => r.cid).join(',') === 'c1,c2',
    JSON.stringify(p5.groups[0].sessions.map((r) => ({ n: r.name, cid: r.cid }))));
}

/* ---------- 真实池子跑一遍「现象 ①」的场景（不是假条目，是 bg-pool 本身） ----------
   用户原话的复现路径：在会话 A 让 AI 干活（A 还没名字、还没落盘）→ 点「新建对话」
   → 回看列表，A 那一行不见了。
   这里用**真的 BgPool**（桩 client，不 spawn 进程）走一遍那两步，然后拿
   `session/list` 的真实返回形态（磁盘上什么都没有：`groups: []`，因为自动保存
   有 token 阈值，A 还没落盘）去合并，看 A 那一行在不在。 */
{
  const { BgPool } = require('../src/bg-pool.js');
  class StubClient {
    constructor() { this.handlers = new Map(); this.connected = true; }
    on(n, h) { if (!this.handlers.has(n)) this.handlers.set(n, []); this.handlers.get(n).push(h); return this; }
    start() { return this; }
    isConnected() { return this.connected; }
    request() { return Promise.resolve({}); }
    dispose() { this.connected = false; return Promise.resolve(); }
    kill() { this.connected = false; }
    push(method, params) {
      const message = { method, params: params || {} };
      for (const h of (this.handlers.get('*') || [])) h(message);
    }
  }
  const clients = [];
  const statuses = [];
  const pool = new BgPool({
    createClient: () => { const c = new StubClient(); clients.push(c); return c; },
    clientOptions: () => ({ command: 'stub', args: [] }),
    onStatus: (entry, prev) => statuses.push({ sess: entry.session, cid: entry.cid, from: prev, to: entry.status })
  });
  // ① 用户在未命名会话 A 里让 AI 干活
  const opened = pool.ensure('', { pin: true });
  const a = pool.acquire('', { pin: true });
  clients[0].push('turn/begin', { startedAt: Date.now() });
  a.init = { session: { current: null, messages: [{ role: 'user' }, { role: 'assistant' }] } };
  // ② 点「新建对话」：主连接在跑 → 另起一条游离连接，再按 adoptAsMain 的顺序
  //    （先降旧前台、再提新前台）把新那条提为前台
  const fresh = pool.acquire('', { fresh: true });
  pool.pin(a, false);
  pool.pin(fresh, true);
  fresh.init = { session: { current: null, messages: [] } };
  ck('R1 场景就位：池里两条未命名连接（A 在跑、新对话空闲），A 仍是 running',
    !!opened && pool.list().length === 2 && a.status === 'running' && a.turnActive === true &&
    pool.currentCid === fresh.cid,
    JSON.stringify(pool.list().map((e) => ({ cid: e.cid, sess: e.session, st: e.status, pin: e.pinned }))));
  // ③ 后端此刻的 session/list：磁盘上一个会话文件都没有（A 还没落盘）
  const backendView = { current: null, isChild: false, groups: [] };
  const view = ext.mergeLiveRows(backendView, pool.list());
  const rowsA = view.groups[0].sessions;
  ck('R2b 旧路径（不合并、原样广播这份回执）下是 **0 行** —— 这就是 A 从列表消失的机制',
    backendView.groups.length === 0, 'groups=' + backendView.groups.length);
  ck('R2 修好之后：磁盘为空，A 那一行仍在列表里（未保存对话，带 cid，live）',
    rowsA.length === 2 && rowsA.some((r) => r.cid === a.cid) && rowsA.some((r) => r.cid === fresh.cid) &&
    rowsA.every((r) => r.live === true && r.name.indexOf(PREFIX) === 0),
    JSON.stringify(rowsA.map((r) => ({ n: r.name, cid: r.cid }))));
  const rowA = rowsA.filter((r) => r.cid === a.cid)[0];
  ck('R2 A 那一行的 count 来自它自己内存里的消息数（不是磁盘、也不是 0）',
    rowA && rowA.count === 2, 'count=' + (rowA && rowA.count));
  ck('R3 前台那条（用户刚点的新对话）排在最上面',
    rowsA[0].cid === fresh.cid, 'first=' + rowsA[0].cid);

  /* ---------- 现象 ② 的池子那一半：快照里不许再是 done ---------- */
  // 另起一个池子做干净场景：alpha 在后台跑完 → done
  const p2statuses = [];
  const p2 = new BgPool({
    createClient: () => { const c = new StubClient(); clients.push(c); return c; },
    clientOptions: () => ({ command: 'stub', args: [] }),
    onStatus: (entry, prev) => p2statuses.push({ sess: entry.session, from: prev, to: entry.status })
  });
  const alpha = p2.acquire('alpha');
  p2.setCurrent('other');
  clients[clients.length - 1].push('turn/begin', {});
  clients[clients.length - 1].push('turn/end', {});
  ck('R4 场景就位：alpha 后台跑完 → done，快照里是 done（这就是用户看到的绿点）',
    alpha.status === 'done' && p2.snapshot().items.every((it) => it.status === 'done'),
    JSON.stringify(p2.snapshot().items));
  // 用户点进 alpha（宿主 adoptAsMain → pin(entry,true)）
  p2.pin(alpha, true);
  const after = p2.snapshot();
  ck('R5 点进去之后**池子**的状态已经变 idle（不再靠 webview 删本地副本）',
    alpha.status === 'idle' && p2statuses.some((x) => x.from === 'done' && x.to === 'idle'),
    'status=' + alpha.status + ' statuses=' + JSON.stringify(p2statuses));
  ck('R6 随后的全量快照（sendBgSnapshot 就是发它）里 alpha 是 idle —— 绿点没有复活的机会',
    after.items.every((it) => it.status === 'idle'), JSON.stringify(after.items));
  // 连续 5 次快照都一样（旧代码：每次快照都把 done 推回来）
  let stable = true;
  for (let i = 0; i < 5; i++) {
    if (p2.snapshot().items.some((it) => it.status === 'done')) stable = false;
  }
  ck('R7 连发 5 次全量快照，alpha 始终 idle（旧代码每次都会把 done 推回来）', stable);
}

/* ==========================================================================
   第二半：webview 真 DOM（现象 ① 的点击 + 现象 ② 的绿点）
   ========================================================================== */

const html = fs.readFileSync(process.env.NARNAT_UI_HTML || path.join(ROOT, 'design/ui-full.html'), 'utf8');
const CSS = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
const BODY = /<body[^>]*>([\s\S]*?)<script>/.exec(html)[1];
const JSN = fs.readFileSync(process.env.NARNAT_UI_JS || path.join(ROOT, 'media', 'narnat.js'), 'utf8');

const TEST = String.raw`
(function(){
  var out = [], fails = 0;
  var LIVE_PREFIX = __PREFIX__;
  function ck(n, ok, d){
    if (!ok) fails++;
    out.push((ok ? 'PASS ' : 'FAIL ') + n + (d === undefined ? '' : '  :: ' + String(d)));
  }
  function sleep(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
  function emit(m){ window.dispatchEvent(new MessageEvent('message', { data: m })); }
  function $(sel){ return document.querySelector(sel); }
  function rows(){
    return Array.prototype.slice.call(document.querySelectorAll('#sessList .dw-item'));
  }
  function row(name){
    var a = rows();
    for (var i = 0; i < a.length; i++) {
      if (a[i].getAttribute('data-name') === name) return a[i];
    }
    return null;
  }
  function rowNames(){ return rows().map(function(r){ return r.getAttribute('data-name'); }); }
  function shownName(name){
    var r = row(name);
    if (!r) return '(没有这一行)';
    var el = r.querySelector('.n');
    return el ? (el.textContent || '') : '(没有 .n)';
  }
  function slotState(name){
    var r = row(name);
    if (!r) return '(没有这一行)';
    var el = r.querySelector('.slot [data-state]');
    return el ? el.getAttribute('data-state') : '(无)';
  }
  function slotWords(name){
    var r = row(name);
    if (!r) return '(没有这一行)';
    var s = r.querySelector('.slot');
    return s ? (s.textContent || '').trim() : '(没有 .slot)';
  }
  function posts(type){
    return (window.__sent || []).filter(function(m){ return m && m.type === type; });
  }
  function lastPost(type){
    var a = posts(type);
    return a.length ? a[a.length - 1] : null;
  }
  function convoText(){
    var c = document.getElementById('convo');
    return c ? (c.textContent || '') : '';
  }
  function st(){ return window.__narnatState(); }
  function has(s, sub){ return String(s).indexOf(sub) >= 0; }
  function liveRow(name){
    var a = st().sessions;
    for (var i = 0; i < a.length; i++) { if (a[i].name === name) return a[i]; }
    return null;
  }

  /* 一条未保存连接的行 —— 形状与宿主 src/extension.js 的 mergeLiveRows 产出一致 */
  function unsavedRow(cid, count){
    return {
      name: LIVE_PREFIX + cid, time: '', count: count || 0, group: '今天',
      ghost: false, current: false, deleted: false, children: [],
      cid: cid, live: true, liveOnly: true
    };
  }
  function diskRow(name, time, count){
    return { name: name, time: time || '', count: count || 0, group: '今天',
      ghost: false, current: false, deleted: false, children: [] };
  }
  function listPayload(sessions, current){
    return { type: 'session/list', params: {
      current: current === undefined ? 'main' : current, isChild: false,
      groups: [{ label: '今天', count: sessions.length, sessions: sessions }]
    } };
  }

  /* 建页：一次握手 + 一份「宿主已合并」的列表（未保存行在最上面，下面是磁盘行） */
  function init(){
    emit({ type: 'initialize', params: {
      version: 't', protocol: 1,
      model: { current: 'm1', options: ['m1'] },
      thinking: { effort: 'high', options: { high: '高' } },
      session: { current: 'main', messages: [] }
    } });
    emit(listPayload([unsavedRow('c1', 2), diskRow('alpha', '10:00', 2), diskRow('main', '09:00', 1)], 'main'));
  }

  async function run(){
    init();
    await sleep(200);

    /* ================= 现象 ①-a：列表里能看到未保存的那一行 ================= */
    var U = LIVE_PREFIX + 'c1';
    ck('A0 起点：进入真实态、三行都在（未保存行 + alpha + main）',
      st().real === true && rows().length === 3 && !!row(U) && !!row('alpha') && !!row('main'),
      'real=' + st().real + ' rows=' + JSON.stringify(rowNames()));
    ck('4-c 未保存行的显示文案是「未保存对话」，**不是**内部占位名',
      shownName(U) === '未保存对话' && !has(shownName(U), 'unsaved'),
      JSON.stringify(shownName(U)));
    ck('4-c 显示文案里不含 U+0001（内部名一个字符都没漏到界面上）',
      shownName(U).indexOf('\u0001') < 0, JSON.stringify(shownName(U)));
    ck('A1 SESS 里这一行保留了 live / liveOnly / cid（宿主合并时带的字段没被丢）',
      (function(){ var r = liveRow(U); return !!r && r.live === true && r.liveOnly === true && r.cid === 'c1'; })(),
      JSON.stringify(liveRow(U)));
    ck('A2 tooltip 也是「未保存对话」（不是内部名）',
      row(U).querySelector('.n').getAttribute('data-tip') === '未保存对话',
      JSON.stringify(row(U).querySelector('.n').getAttribute('data-tip')));

    /* ================= 4-e：空串 sess 的连接能正常匹配状态点 ================= */
    emit({ type: 'bg/status', params: { current: 'main', activeCount: 1,
      items: [{ sess: '', cid: 'c1', status: 'running', turnActive: true }] } });
    await sleep(120);
    ck('4-e bg/status{sess:"",cid:"c1",status:"running"} → 该行是**蓝色 running**（空串没被早退丢掉）',
      slotState(U) === 'ongoing' && slotWords(U) === '后台运行中',
      'state=' + slotState(U) + ' words=' + JSON.stringify(slotWords(U)));
    ck('4-e 空串 sess 也进了 BG_STATUS（键 = 占位名，不再是空串）',
      st().bg.status[U] === 'running', JSON.stringify(st().bg.status));

    /* 增量形态同样不能早退（sess:'' + cid 就是未命名连接的增量） */
    emit({ type: 'bg/status', params: { sess: '', cid: 'c1', status: 'done', turnActive: false } });
    await sleep(120);
    ck('A3 增量形态 {sess:"",cid:"c1",status:"done"} → 该行出现绿点',
      slotState(U) === 'done', 'state=' + slotState(U));
    emit({ type: 'bg/status', params: { sess: '', cid: 'c1', status: 'idle', turnActive: false } });
    await sleep(120);
    ck('A4 增量 idle → 绿点消失', slotState(U) === '(无)', 'state=' + slotState(U));
    emit({ type: 'bg/status', params: { sess: '', cid: 'c1', status: 'running', turnActive: true } });
    await sleep(120);

    /* ================= 4-d：点它 → sessionHistory{cid}，不是 sessionSwitch ================= */
    var nSwitch0 = posts('sessionSwitch').length;
    var nHist0 = posts('sessionHistory').length;
    row(U).click();
    await sleep(150);
    var peek1 = lastPost('sessionHistory');
    ck('4-d 点未保存行 → 发 sessionHistory 且带 cid',
      posts('sessionHistory').length === nHist0 + 1 && peek1 && peek1.params.cid === 'c1',
      'hist=' + JSON.stringify(peek1 && peek1.params));
    ck('4-d 而且**不发** sessionSwitch（后端没有这个名字，会回「会话不存在」）',
      posts('sessionSwitch').length === nSwitch0,
      'switch 增量=' + (posts('sessionSwitch').length - nSwitch0));
    ck('4-d 请求里**没有**把占位名当会话名发出去（params.sess 不存在或不是占位名）',
      peek1 && (peek1.params.sess === undefined || !has(peek1.params.sess, 'unsaved')),
      'sess=' + JSON.stringify(peek1 && peek1.params.sess));

    /* peek 回执：真会话名是空串（未保存），由宿主的 withRoute 带回来 */
    emit({ type: 'history/result', params: {
      sess: '', cid: 'c1',
      messages: [ { role: 'user', text: '未保存会话里的提问' },
                  { role: 'assistant', text: '未保存会话里的回答' } ],
      hasMore: false, before: 0, total: 2
    } });
    await sleep(300);
    ck('A5 peek 回执到了就整块重画：CUR 是**真实会话名**（空串 = 未保存），CUR_CID 是 cid',
      st().CUR === '' && st().curCid === 'c1',
      'CUR=' + JSON.stringify(st().CUR) + ' curCid=' + JSON.stringify(st().curCid));
    ck('A6 内容真的画出来了（内存里的历史，不是磁盘）',
      has(convoText(), '未保存会话里的回答'), 'has=' + has(convoText(), '未保存会话里的回答'));
    ck('A7 这一行被标成当前行（data-cur，占位名只能靠 cid 认）',
      row(U).getAttribute('data-cur') === 'true',
      'data-cur=' + JSON.stringify(row(U).getAttribute('data-cur')));
    ck('A8 顶栏显示「未保存」而不是占位名',
      !has(document.querySelector('#sessBtn .branch').textContent, 'unsaved'),
      JSON.stringify(document.querySelector('#sessBtn .branch').textContent));

    /* ================= 现象 ②：绿点进来看过就消失，且**不会被快照推回来** ===== */
    /* 3-a：alpha 后台跑完 → 绿点 */
    emit({ type: 'bg/status', params: { current: 'main', activeCount: 1,
      items: [{ sess: 'alpha', cid: 'ca', status: 'done', turnActive: false }] } });
    await sleep(120);
    ck('3-a bg/status{items:[{sess:"alpha",cid:"ca",status:"done"}]} → alpha 行有绿点',
      slotState('alpha') === 'done' && slotWords('alpha') === '后台已完成',
      'state=' + slotState('alpha') + ' words=' + JSON.stringify(slotWords('alpha')));

    /* 3-b：点进去（走 peek —— alpha 在池里有活连接）→ 绿点消失 */
    var nSwitch1 = posts('sessionSwitch').length;
    row('alpha').click();
    await sleep(150);
    ck('3-b 点 alpha → 先发 sessionHistory{cid:"ca"}（有活连接就只能偷看）',
      lastPost('sessionHistory') && lastPost('sessionHistory').params.cid === 'ca' &&
      posts('sessionSwitch').length === nSwitch1,
      JSON.stringify(lastPost('sessionHistory') && lastPost('sessionHistory').params));
    emit({ type: 'history/result', params: {
      sess: 'alpha', cid: 'ca',
      messages: [ { role: 'user', text: 'alpha 的提问' }, { role: 'assistant', text: 'alpha 的回答' } ],
      hasMore: false, before: 0, total: 2
    } });
    await sleep(300);
    ck('3-b alpha 的绿点消失（你回来看了），并且已经切到 alpha',
      slotState('alpha') === '(无)' && st().CUR === 'alpha',
      'state=' + slotState('alpha') + ' CUR=' + JSON.stringify(st().CUR));
    ck('3-b BG_STATUS 里 alpha 那条被清掉，且记了一笔「已看过」',
      st().bg.status.alpha === undefined && (st().bg.seen || {}).ca === true,
      'status=' + JSON.stringify(st().bg.status) + ' seen=' + JSON.stringify(st().bg.seen));

    /* 3-c【关键】紧接着再收到一次**同样的全量快照**（模拟 sendBgSnapshot）→ 绿点不许复活 */
    emit({ type: 'bg/status', params: { current: 'main', activeCount: 1,
      items: [{ sess: 'alpha', cid: 'ca', status: 'done', turnActive: false }] } });
    await sleep(150);
    ck('3-c 再收到一次同样的全量快照（done）→ **绿点仍然不出现**（旧代码在这里复活）',
      slotState('alpha') === '(无)' && st().bg.status.alpha === undefined,
      'state=' + slotState('alpha') + ' status=' + JSON.stringify(st().bg.status));

    /* 3-d：宿主推来的本来就是 idle → 更不该有点 */
    emit({ type: 'bg/status', params: { current: 'main', activeCount: 1,
      items: [{ sess: 'alpha', cid: 'ca', status: 'idle', turnActive: false }] } });
    await sleep(150);
    ck('3-d 宿主推 status:"idle" → 绿点也不出现', slotState('alpha') === '(无)', 'state=' + slotState('alpha'));

    /* 3-e（补充）：这一轮重新跑起来 → 下一轮的 done 必须重新提醒（账本要能解除） */
    emit({ type: 'bg/status', params: { current: 'main', activeCount: 1,
      items: [{ sess: 'alpha', cid: 'ca', status: 'running', turnActive: true }] } });
    await sleep(120);
    ck('3-e alpha 又开始跑 → running 动画照常出现', slotState('alpha') === 'ongoing', 'state=' + slotState('alpha'));
    emit({ type: 'bg/status', params: { current: 'main', activeCount: 1,
      items: [{ sess: 'alpha', cid: 'ca', status: 'done', turnActive: false }] } });
    await sleep(120);
    ck('3-e 这一轮又跑完 → 绿点**重新**提醒（「已看过」不是永久屏蔽）',
      slotState('alpha') === 'done', 'state=' + slotState('alpha'));

    /* ================= 补充：两条未保存连接同时在列表里 ================= */
    emit(listPayload([unsavedRow('c1', 2), unsavedRow('c2', 5), diskRow('alpha', '10:00', 2), diskRow('main', '09:00', 1)], 'main'));
    await sleep(200);
    var U2 = LIVE_PREFIX + 'c2';
    ck('B1 两条未保存连接 → 两行、名字都显示「未保存对话」、行身份互不相同',
      !!row(U) && !!row(U2) && shownName(U) === '未保存对话' && shownName(U2) === '未保存对话' &&
      U !== U2,
      JSON.stringify(rowNames()));
    var nHist2 = posts('sessionHistory').length;
    var nSwitch2 = posts('sessionSwitch').length;
    row(U2).click();
    await sleep(150);
    ck('B2 点第二条未保存行 → 发的是它自己的 cid（c2），不是第一条的',
      posts('sessionHistory').length === nHist2 + 1 &&
      lastPost('sessionHistory').params.cid === 'c2' &&
      posts('sessionSwitch').length === nSwitch2,
      JSON.stringify(lastPost('sessionHistory') && lastPost('sessionHistory').params));

    /* 收尾：整个过程中一次 sessionSwitch 都不该发（两条未保存行都不能走它） */
    ck('B3 全程 0 条 sessionSwitch（未保存行/活连接行一律走 peek）',
      posts('sessionSwitch').length === 0,
      'switch=' + posts('sessionSwitch').length);

    out.push('SUMMARY total=' + out.length + ' fail=' + fails);
    var pre = document.createElement('pre');
    pre.id = 'RESULT';
    pre.textContent = out.join('\n');
    document.body.appendChild(pre);
  }
  window.addEventListener('load', function(){
    run().catch(function(e){
      var pre = document.createElement('pre');
      pre.id = 'ERR';
      pre.textContent = 'run 抛错: ' + (e && e.stack ? e.stack : e);
      document.body.appendChild(pre);
    });
  });
})();
`;

const testJs = TEST.replace('__PREFIX__', JSON.stringify(PREFIX));

const page = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>verify-bg-live-rows</title>
<style>${CSS}</style></head><body data-run="false">${BODY}
<script>window.__sent=[];
window.acquireVsCodeApi=function(){return{postMessage:function(m){window.__sent.push(m);}};};</script>
<script>${JSN}</script><script>${testJs}</script></body></html>`;

const dir = path.join(os.tmpdir(), 'narnat-verify-liverows');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, 't.html');
fs.writeFileSync(file, page, 'utf8');
const browser = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => fs.existsSync(p));
if (!browser) {
  console.error('找不到 Edge（headless 需要 msedge.exe）：同目录其它 verify-*.js 也一样');
  process.exit(2);
}
const dom = execFileSync(browser, ['--headless=new', '--disable-gpu', '--no-first-run',
  '--user-data-dir=' + path.join(dir, 'p'), '--virtual-time-budget=120000', '--dump-dom',
  'file:///' + file.replace(/\\/g, '/')],
{ encoding: 'utf8', maxBuffer: 128 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
const m = /<pre id="RESULT">([\s\S]*?)<\/pre>/.exec(dom);
const e = /<pre id="ERR">([\s\S]*?)<\/pre>/.exec(dom);
if (e) {
  console.log('页面抛错:', e[1]);
  process.exit(2);
}
const text = m ? m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&amp;/g, '&') : '(无 RESULT)';

const domResults = text.split('\n').filter((line) => /^(PASS|FAIL) /.test(line));
results.push(...domResults.map((line) => 'RESULT ' + line));
const domSummary = /SUMMARY (total=\d+ fail=\d+)/.exec(text);

console.log(results.map((r) => r.replace(/^RESULT /, '')).join('\n'));
if (!domSummary) console.log('(webview 那一半没有产出 SUMMARY：)' + text);
const fails = results.filter((r) => r.indexOf('RESULT FAIL ') === 0).length;
console.log('SUMMARY total=' + results.length + ' fail=' + fails);
process.exit(fails ? 1 : 0);
