/**
 * 缺陷 1 的路由级验证：**直接跑 extension.js 里真正的 resolveRoute**（不是抄一份逻辑）。
 *
 * 做法：把 src/extension.js 的源码放进一个 vm 上下文里执行（只把 `vscode` 换成桩，
 * 其余 require 用真模块），于是里面的函数声明（含 resolveRoute / currentPoolEntry）
 * 都挂到那个上下文的全局上；再把模块级的 `bgPool / mainEntry / rpc / uiSession`
 * 换成桩，直接调用 resolveRoute('sessionExplore', ...)，看它把请求指到了哪条连接、
 * 以及父会话那条连接**收到了什么**。
 *
 * 断言：
 *   A1 父会话正在跑（turnActive=true）→ 路由指向**另一条**连接，且在它上面先发了
 *      session/switch{name:父会话}（这样后端 _m_session_explore 才认得出父会话）
 *   A2 父会话那条连接在这期间**一条请求都没收到**（尤其没有 session/switch、
 *      session/explore —— 那会掐断它正在跑的那一轮）
 *   A3 父会话没在跑 → 就地 explore（原行为，不额外起进程）
 *   A4 游离态（没名字）正在跑 → 也另起一条（就地 explore 会掐断它，且后端本来
 *      就不支持游离态 explore）
 *   A5 在新连接上 switch 失败（父会话没有落盘快照）→ 抛错并释放那条连接，
 *      **不**退回就地 explore
 *
 * 跑法：node _audit/p05/verify-route-explore.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const EXT = path.resolve(__dirname, '..', '..', 'vscode-extension', 'src', 'extension.js');
const SRC = fs.readFileSync(EXT, 'utf8');

const out = [];
let fails = 0;
function ck(name, ok, detail) {
  if (!ok) fails++;
  out.push((ok ? 'PASS ' : 'FAIL ') + name + '  :: ' + String(detail));
}

/** 假 vscode：extension.js 顶层只 require 它，激活期才用它的成员 */
const vscodeStub = {
  window: { createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }) },
  workspace: { getConfiguration: () => ({ get: () => undefined, update: async () => {} }) },
  commands: { registerCommand: () => ({ dispose() {} }) },
  ViewColumn: { One: 1, Two: 2, Beside: -2 },
  Uri: { joinPath: (...a) => ({ fsPath: a.join('/'), toString: () => a.join('/') }) },
  ThemeColor: class { constructor(id) { this.id = id; } },
  EventEmitter: class { constructor() { this.event = () => ({ dispose() {} }); } fire() {} dispose() {} },
  Disposable: class { constructor(f) { this._f = f; } dispose() { if (this._f) this._f(); } }
};

const sandbox = {
  console, process, Buffer,
  setTimeout, clearTimeout, setInterval, clearInterval, setImmediate,
  __dirname: path.dirname(EXT),
  __filename: EXT,
  module: { exports: {} },
  exports: {}
};
sandbox.exports = sandbox.module.exports;
/* src/webview.js 里也 require('vscode')：整个进程范围内把它换成桩，
   否则加载 webview.js 时会 MODULE_NOT_FOUND。加载完立刻还原。 */
const Module = require('module');
const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'vscode') return vscodeStub;
  return origLoad.call(this, request, parent, isMain);
};
try {
  sandbox.require = (id) => {
    if (id === 'vscode') return vscodeStub;
    if (id.charAt(0) === '.') return require(path.resolve(path.dirname(EXT), id));
    return require(id);
  };
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: EXT });
} finally {
  Module._load = origLoad;
}

const run = (code) => vm.runInContext(code, sandbox);

/** 造一条假连接（记录收到的每个请求） */
function fakeClient(tag, opts) {
  const o = opts || {};
  const calls = [];
  return {
    tag,
    calls,
    async request(method, params) {
      calls.push({ method, params: params || {} });
      if (o.failSwitch && method === 'session/switch') {
        throw new Error('会话不存在: ' + (params && params.name));
      }
      if (method === 'session/switch') {
        return { current: (params && params.name) || '', messages: [], isChild: false };
      }
      if (method === 'initialize') {
        // 模拟「switch 之后再握手」：快照里的 current 已经是 switch 过去的那个会话
        return { protocol: 1, session: { current: o.initCurrent === undefined ? '' : o.initCurrent } };
      }
      return { ok: true };
    },
    isConnected: () => true,
    on() { return this; },
    start() { return this; },
    dispose() { return Promise.resolve(); }
  };
}

function fakeEntry(tag, session, turnActive, opts) {
  return { session, client: fakeClient(tag, opts), init: {}, turnActive: !!turnActive,
    status: turnActive ? 'running' : 'idle', pinned: true, closing: false, lastTurnEndAt: 0 };
}

/**
 * 装一次上下文：current = 当前界面那条连接，fresh = 新起的那条
 * @returns {{current: any, spawned: any[]}}
 */
function setup(current, opts) {
  const o = opts || {};
  const spawned = [];
  const pool = {
    ensure: async (name, options) => {
      const e = fakeEntry('fresh' + spawned.length, name || '', false,
        { failSwitch: !!o.failSwitch, initCurrent: o.initCurrent });
      spawned.push({ name, options: options || {}, entry: e });
      return e;
    },
    release: async (target) => { (o.released || (o.released = [])).push(target); return true; },
    setSession: (entry, newName) => { entry.session = newName; return entry; },
    pin: (e) => e,
    get: (n) => (current && current.session === n ? current : null),
    list: () => (current ? [current] : []),
    getByClient: (c) => (current && current.client === c ? current : null),
    setCurrent: () => {},
    statusPayload: () => ({}),
    snapshot: () => ({ items: [] }),
    activeCount: () => 1
  };
  run('bgPool = null; mainEntry = null; rpc = null; uiSession = "";');
  sandbox.__pool = pool;
  sandbox.__current = current;
  run('bgPool = __pool;');
  if (current) {
    sandbox.__client = current.client;
    run('mainEntry = __current; rpc = __client;');
  }
  run('uiSession = __current ? __current.session : "";');
  return { pool, spawned };
}

(async () => {
  /* ---------- A1/A2：父会话正在跑 ---------- */
  {
    const cur = fakeEntry('A', 'parent', true);
    const { spawned } = setup(cur, { initCurrent: 'parent' });
    const curCalls = cur.client.calls.slice();
    const route = await run('resolveRoute("sessionExplore", { name: "br" })');
    const freshCalls = spawned[0] ? spawned[0].entry.client.calls.map((c) => c.method) : [];
    ck('A1 父会话正在跑 → 路由指向新起的连接，并在它上面先发 session/switch{父会话}',
      spawned.length === 1 && route.client === spawned[0].entry.client &&
      freshCalls[0] === 'session/switch' &&
      spawned[0].entry.client.calls[0].params.name === 'parent',
      '新连接收到的请求=' + JSON.stringify(freshCalls) +
      ' switch.params=' + JSON.stringify(spawned[0] && spawned[0].entry.client.calls[0] &&
        spawned[0].entry.client.calls[0].params));
    ck('A2 父会话那条连接一个请求都没多收（没有 session/switch / session/explore）',
      cur.client.calls.length === curCalls.length,
      '父会话连接收到的请求=' + JSON.stringify(cur.client.calls.map((c) => c.method)));
    ck('A2b 新连接被收为主连接（adopt），分支从此归它',
      route.adopt === spawned[0].entry && route.entry === spawned[0].entry,
      'adopt==entry=' + (route.adopt === route.entry) + ' prepared=' + route.prepared);
    ck('A2c switch 之后刷新了新连接的握手快照（current 已是父会话，面板重建不会退回「未保存」）',
      spawned[0].entry.init && spawned[0].entry.init.session &&
      spawned[0].entry.init.session.current === 'parent' &&
      freshCalls.indexOf('initialize') > 0,
      'entry.init.session.current=' + JSON.stringify(spawned[0].entry.init &&
        spawned[0].entry.init.session && spawned[0].entry.init.session.current) +
      ' 请求=' + JSON.stringify(freshCalls));
    ck('A2d 新连接上按顺序：switch → initialize（探索请求由 dispatch 之后发出）',
      freshCalls.join(',') === 'session/switch,initialize', freshCalls.join(','));
  }

  /* ---------- A3：父会话没在跑 → 就地 explore ---------- */
  {
    const cur = fakeEntry('A', 'parent', false);
    const { spawned } = setup(cur);
    const route = await run('resolveRoute("sessionExplore", { name: "br" })');
    ck('A3 父会话没在跑 → 就地 explore（不额外 spawn）',
      spawned.length === 0 && route.client === cur.client &&
      cur.client.calls.length === 0,
      'spawn=' + spawned.length + ' 用主连接=' + (route.client === cur.client));
  }

  /* ---------- A4：游离态（没名字）正在跑 ---------- */
  {
    const cur = fakeEntry('A', '', true);
    const { spawned } = setup(cur);
    const route = await run('resolveRoute("sessionExplore", { name: "br" })');
    ck('A4 游离态正在跑 → 也另起一条（就地 explore 会掐断它）',
      spawned.length === 1 && route.client === spawned[0].entry.client &&
      cur.client.calls.length === 0,
      'spawn=' + spawned.length + ' 父会话连接收到=' +
        JSON.stringify(cur.client.calls.map((c) => c.method)));
  }

  /* ---------- A5：switch 失败 → 抛错 + 释放，不退回就地 ---------- */
  {
    const cur = fakeEntry('A', 'parent', true);
    const opts = { failSwitch: true };
    const { spawned } = setup(cur, opts);
    let err = null;
    try {
      await run('resolveRoute("sessionExplore", { name: "br" })');
    } catch (e) {
      err = e;
    }
    ck('A5 新连接上 switch 失败 → 抛错（不退回就地 explore，不掐断父会话）',
      !!err && /已取消新建分支/.test(err.message) && cur.client.calls.length === 0 &&
      (opts.released || []).length === 1,
      'err=' + (err && err.message) + ' 父会话连接收到=' +
        JSON.stringify(cur.client.calls.map((c) => c.method)) +
        ' released=' + (opts.released || []).length);
  }

  console.log(out.join('\n'));
  console.log('SUMMARY total=' + out.length + ' fail=' + fails);
  fs.writeFileSync(path.join(__dirname, 'route-explore.log'), out.join('\n') + '\n', 'utf8');
  process.exit(fails ? 1 : 0);
})().catch((e) => {
  console.error('跑挂了：' + (e && e.stack ? e.stack : e));
  process.exit(3);
});
