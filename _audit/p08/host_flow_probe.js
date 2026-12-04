/**
 * 把真实的 extension.js 整个放进 vm 沙箱跑（假 vscode + 假 RpcClient），
 * 完整走一遍「A 未保存且在跑 → 点新建对话」的宿主流程，
 * 看宿主到底广播了哪些 session/list、里面有没有 A 那一行。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..', 'vscode-extension');
const EXT = path.join(ROOT, 'src', 'extension.js');
const POOL = path.join(ROOT, 'src', 'bg-pool.js');

/* ---------- 假 RpcClient ---------- */
let seq = 0;
class FakeClient {
  constructor(opts) {
    this.id = ++seq;
    this.opts = opts || {};
    this.handlers = new Map();
    this.requests = [];
    this.connected = true;
    this.disposed = 0;
    this.spawnFailed = false;
    this.session = null;           // 这条后端自己认为的当前会话名
    this.messages = [];
  }
  on(n, h) { if (!this.handlers.has(n)) this.handlers.set(n, []); this.handlers.get(n).push(h); return this; }
  off() { return this; }
  start() { this.connected = true; return this; }
  isConnected() { return this.connected; }
  dispose() { this.disposed += 1; this.connected = false; return Promise.resolve(); }
  kill() { this.dispose(); }
  request(method, params) {
    this.requests.push({ method, params });
    if (method === 'initialize') {
      return Promise.resolve({
        version: 'fake', protocol: 1,
        model: { current: 'm', options: ['m'] },
        thinking: { effort: 'high', options: { high: '高' } },
        session: { current: this.session, messages: this.messages.slice() },
        theme: {}, inputHistory: [], workdir: '<t>', busySend: 'queue'
      });
    }
    if (method === 'session/list') {
      // 模拟**真实磁盘有历史会话**（用户实际场景），且当前这两条都没落盘
      return Promise.resolve({
        current: this.session,
        isChild: false,
        groups: [{ label: '今天', count: 4, sessions: [
          { name: '后台会话并发方案选型', time: '17:20', count: 30, group: '今天', children: [], current: false, deleted: false },
          { name: '试试你的工具好不好用 (2)', time: '16:40', count: 12, group: '今天', children: [], current: false, deleted: false },
          { name: 'narnat agent 界面', time: '15:10', count: 8, group: '今天', children: [], current: false, deleted: false },
          { name: '试试你的工具好不好用 (3)', time: '14:02', count: 5, group: '今天', children: [], current: false, deleted: false }
        ] }]
      });
    }
    if (method === 'session/new') { this.session = null; this.messages = []; return Promise.resolve({ current: null, messages: [] }); }
    if (method === 'session/switch') { this.session = params && params.name; return Promise.resolve({ current: this.session, messages: [] }); }
    if (method === 'session/history') {
      return Promise.resolve({ messages: this.messages.slice(), hasMore: false, before: 0, total: this.messages.length });
    }
    if (method === 'chat/cancel') { return Promise.resolve({ cancelled: true }); }
    if (method === 'chat/send') { return Promise.resolve({ accepted: true }); }
    return Promise.resolve({});
  }
  push(method, params) { for (const h of (this.handlers.get('*') || [])) { try { h({ method, params }); } catch (e) { console.error('onEvent 抛错', e); } } }
}

/* 让 bg-pool 内部的 require('./rpc-client') 也拿到假类 */
const rpcPath = require.resolve(path.join(ROOT, 'src', 'rpc-client.js'));
require.cache[rpcPath] = {
  id: rpcPath, filename: rpcPath, loaded: true, children: [], paths: [],
  exports: { RpcClient: FakeClient }
};
const { BgPool } = require(POOL);

/* ---------- 假 vscode ---------- */
const cfg = {
  'rpc.executable': 'fake-narnat', 'rpc.args': ['--rpc'], 'rpc.timeout': 30000, 'autoOpen': false
};
const vscodeStub = {
  workspace: {
    getConfiguration: () => ({ get: (k, d) => (k in cfg ? cfg[k] : d) }),
    workspaceFolders: undefined,
    onDidChangeConfiguration: () => ({ dispose() {} })
  },
  window: {
    registerWebviewViewProvider: () => ({ dispose() {} }),
    showInputBox: () => Promise.resolve(undefined),
    showInformationMessage: () => Promise.resolve(undefined),
    showErrorMessage: () => Promise.resolve(undefined),
    createWebviewPanel: () => ({ webview: {} }),
    createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
    activeTextEditor: undefined,
    onDidChangeActiveTextEditor: () => ({ dispose() {} })
  },
  commands: { registerCommand: () => ({ dispose() {} }), executeCommand: () => Promise.resolve() },
  Uri: { file: (p) => ({ fsPath: p, scheme: 'file' }), joinPath: () => ({ fsPath: '' }) },
  ViewColumn: { Beside: 2, Active: -1 },
  EventEmitter: class { constructor() { this.listeners = []; } get event() { return () => ({ dispose() {} }); } fire() {} dispose() {} },
  Disposable: class { constructor(f) { this._f = f; } dispose() { if (this._f) this._f(); } },
  StatusBarAlignment: { Right: 2 },
  extensions: { getExtension: () => undefined }
};

/* ---------- 建沙箱 ---------- */
const fakeModules = {
  vscode: vscodeStub,
  './webview': { getHtml: () => '<html></html>' },
  './rpc-client': {
    RpcClient: class extends FakeClient {
      constructor(o) { super(o); global.__lastClient = this; }
    }
  },
  './attach-store': {
    save: () => '', thumb: () => '', check: () => ({}), list: () => []
  }
};

const sandbox = {
  console, process: { platform: 'win32', env: {}, cwd: () => ROOT },
  setTimeout, clearTimeout, setInterval, clearInterval, setImmediate,
  Buffer, URL, TextDecoder, TextEncoder,
  Object, Array, Set, Map, String, Number, Boolean, JSON, Math, Date, RegExp, Error, Promise,
  __dirname: path.join(ROOT, 'src'),
  module: { exports: {} },
  exports: {},
  require: (name) => {
    if (name in fakeModules) return fakeModules[name];
    if (name.startsWith('./') || name.startsWith('../')) {
      const p = path.resolve(ROOT, 'src', name + (name.endsWith('.js') ? '' : '.js'));
      if (fs.existsSync(p)) return require(p);
    }
    return require(name);
  },
  __broadcasts: []
};

// bg-pool 要注入 createClient：把 BgPool 包的 require('./rpc-client') 换成假的
const poolSrc = fs.readFileSync(POOL, 'utf8');
const fakePoolMod = { BgPool, MAX_BG: 8, FREE_SESSION: '', DEMOTE_SETTLE_MS: 3000, STATUSES: [] };
fakeModules['./bg-pool'] = fakePoolMod;

vm.createContext(sandbox);
const src = fs.readFileSync(EXT, 'utf8').replace(/^#!.*\n/, '');
try {
  vm.runInContext(src, sandbox, { filename: 'extension.js' });
} catch (e) {
  console.error('加载 extension.js 失败:', e.message);
  process.exit(1);
}

/* ---------- 抓 broadcast ---------- */
// broadcast 是内部函数；改成包一层：劫持 webview.postMessage
const sent = [];
const fakeWebview = { postMessage: (m) => { sent.push(m); return Promise.resolve(true); }, asWebviewUri: (u) => u, cspSource: '', options: {} };
sandbox.__webviews = undefined;
// extension.js 的 webviews 是模块级 Set，直接往里塞一个假 webview
const webviewsSet = vm.runInContext('webviews', sandbox);
webviewsSet.add(fakeWebview);

/* ---------- 驱动真实流程 ---------- */
(async () => {
  const out = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 1) 起主连接（相当于面板打开 / startRpc）
  if (typeof sandbox.startRpc === 'function') {
    sandbox.startRpc('test');
  } else {
    out.push('!! 沙箱里没有 startRpc');
  }
  await sleep(400);
  const pool = vm.runInContext('bgPool', sandbox);
  out.push('1) 起主连接后 pool=' + (pool ? pool.list().map((e) => e.cid + '/' + JSON.stringify(e.session)).join(',') : 'null'));
  out.push('   uiSession=' + JSON.stringify(vm.runInContext('uiSession', sandbox)) +
    ' uiCid=' + JSON.stringify(vm.runInContext('uiCid', sandbox)));

  // 2) 用户在 A 里发一句话 → A 开始跑（后端推 turn/begin）
  const mainEntry = pool.list()[0];
  mainEntry.client.messages = [
    { role: 'user', text: '帮我干个活' },
    { role: 'assistant', text: '好，开始' }
  ];
  mainEntry.client.push('turn/begin', { round: 1 });
  await sleep(100);
  out.push('2) A 开始跑: cid=' + mainEntry.cid + ' status=' + mainEntry.status +
    ' turnActive=' + mainEntry.turnActive + ' sess=' + JSON.stringify(mainEntry.session));

  // 3) 用户点「新建对话」→ 走真实的 onWebviewMessage 分发
  sent.length = 0;
  sandbox.handleMessage({ type: 'sessionNew', params: {} }, 'view');
  await sleep(1200);

  out.push('3) 新建对话后 pool=' + pool.list().map((e) => e.cid + '/' +
    JSON.stringify(e.session) + (e.pinned ? '(前台)' : '') + '[' + e.status + ']').join(', '));

  const lists = sent.filter((m) => m && m.type === 'session/list');
  out.push('   收到 session/list 广播 ' + lists.length + ' 条');
  lists.forEach((m, i) => {
    const gs = (m.params && m.params.groups) || [];
    const rows = gs.reduce((a, g) => a.concat(g.sessions || []), []);
    out.push('   #' + (i + 1) + ' current=' + JSON.stringify(m.params && m.params.current) +
      ' sess=' + JSON.stringify(m.params && m.params.sess) +
      ' 行=' + JSON.stringify(rows.map((r) => ({
        name: r.name, cid: r.cid, live: r.live, liveOnly: r.liveOnly, count: r.count
      }))));
  });

  // 4) A 那一行还在不在最后一条列表里
  const last = lists[lists.length - 1];
  const lastRows = last ? ((last.params.groups || []).reduce((a, g) => a.concat(g.sessions || []), [])) : [];
  const hasA = lastRows.some((r) => r.cid === mainEntry.cid);
  out.push('4) 最后一条列表里 A 的行: ' + (hasA ? '在' : '**不在（就是用户报的现象）**'));

  // 5) A 继续工作的事件还转发吗
  sent.length = 0;
  mainEntry.client.push('stream/delta', { text: '我还在干活' });
  await sleep(100);
  const fwd = sent.filter((m) => m && m.type === 'stream/delta');
  out.push('5) A 的 stream/delta 转发: ' + fwd.length + ' 条' +
    (fwd[0] ? ' cid=' + JSON.stringify(fwd[0].params.cid) + ' sess=' + JSON.stringify(fwd[0].params.sess) : ''));

  // 6) 把「新建对话」期间的全部消息序列单独录一份，供前端回放
  sent.length = 0;
  const main2 = pool.list().filter((e) => e.cid === mainEntry.cid)[0];
  sandbox.handleMessage({ type: 'sessionNew', params: {} }, 'view');
  await sleep(1200);
  const seqTypes = sent.map((m) => m.type);
  out.push('6) 再点一次新建对话，宿主发出: ' + JSON.stringify(seqTypes));
  fs.writeFileSync(path.join(__dirname, 'host_seq.json'),
    JSON.stringify(sent, null, 1), 'utf8');
  out.push('   序列已存 host_seq.json（' + sent.length + ' 条）');

  console.log(out.join('\n'));
  process.exit(0);
})().catch((e) => { console.error('probe 抛错:', e && e.stack || e); process.exit(1); });
