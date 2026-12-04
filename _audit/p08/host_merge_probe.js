const fs = require('fs');
const path = require('path');
const vm = require('vm');

const EXT = path.resolve(__dirname, '..', '..', 'vscode-extension', 'src', 'extension.js');
const POOL = path.resolve(__dirname, '..', '..', 'vscode-extension', 'src', 'bg-pool.js');
const src = fs.readFileSync(EXT, 'utf8');

// 从 extension.js 里抠出 mergeLiveRows 及其依赖的常量/小函数（不 require 整个文件，
// 它顶层就 require('vscode')）。
function grab(name) {
  const re = new RegExp('^function ' + name + '\\s*\\([\\s\\S]*?\\n\\}', 'm');
  const m = re.exec(src);
  if (!m) throw new Error('抠不出来: ' + name);
  return m[0];
}
const constants = [];
for (const m of src.matchAll(/^const (LIVE_NAME_PREFIX|FREE_SESSION)\s*=\s*.*$/gm)) {
  constants.push(m[0]);
}

const sandbox = {
  console,
  Object, Array, Set, Map, String, Number, Boolean, JSON, Math, Date,
  uiSession: '',
  uiCid: '',
  module: { exports: {} }
};
vm.createContext(sandbox);
// 编译期需要 FREE_SESSION 等，先声明
const prelude = [
  "const FREE_SESSION = '';",
  "const LIVE_NAME_PREFIX = '\\u0001unsaved:';"
].concat(constants.filter((c) => !/FREE_SESSION|LIVE_NAME_PREFIX/.test(c))).join('\n');
vm.runInContext(prelude + '\n' + grab('liveRowName') + '\n' + grab('poolEntryAlive') +
  '\n' + grab('liveMessageCount') + '\n' + grab('mergeLiveRows') +
  '\nmodule.exports = { mergeLiveRows, liveRowName };', sandbox);

const { mergeLiveRows, liveRowName } = sandbox.module.exports;
const { BgPool } = require(POOL);

class FakeClient {
  constructor() { this.handlers = new Map(); this.requests = []; this.connected = true; this.disposed = 0; }
  on(n, h) { if (!this.handlers.has(n)) this.handlers.set(n, []); this.handlers.get(n).push(h); return this; }
  off() { return this; }
  start() { return this; }
  isConnected() { return this.connected; }
  request(m, p) { this.requests.push({ method: m, params: p }); return Promise.resolve({ version: 'v', protocol: 1, session: { current: null, messages: [{ role: 'user', text: 'x' }] }, groups: [] }); }
  dispose() { this.disposed += 1; return Promise.resolve(); }
  newLines(n) { this.connected = n; }
  push(method, params) { for (const h of (this.handlers.get('*') || [])) h({ method, params }); }
}

(async () => {
  const clients = [];
  const pool = new BgPool({
    max: 8,
    createClient: () => { const c = new FakeClient(); clients.push(c); return c; },
    clientOptions: () => ({}),
    onNotice: () => {}
  });

  const out = [];

  // ---- 1) A 在跑（未命名）----
  const c1 = await pool.ensure('', { fresh: true });
  c1.client.push('turn/begin', { round: 1 });
  out.push('1) A 建立: cid=' + c1.cid + ' session=' + JSON.stringify(c1.session) +
    ' status=' + c1.status + ' turnActive=' + c1.turnActive);
  out.push('   list 长度=' + pool.list().length);

  // ---- 2) 用户点「新建对话」：resolveRoute 走 fresh 新连接，然后 adoptAsMain ----
  const c2 = await pool.ensure('', { fresh: true });
  out.push('2) 新连接: cid=' + c2.cid + ' session=' + JSON.stringify(c2.session));
  // adoptAsMain 的顺序（P06/P08）：先降旧前台，再提新前台
  out.push('   pin(c1,false) 返回: ' + JSON.stringify(pool.pin(c1, false) ? 'entry(保留)' : 'null(被回收)'));
  pool.pin(c2, true);
  out.push('   之后 list=' + JSON.stringify(pool.list().map((e) => ({ cid: e.cid, sess: e.session, pinned: e.pinned, status: e.status }))));

  // ---- 3) 宿主合并：磁盘 groups 为空（都没落盘）----
  const merged = mergeLiveRows({ current: null, groups: [] }, pool.list());
  const rows = (merged.groups[0] ? merged.groups[0].sessions : []);
  out.push('3) 合并后行数=' + rows.length);
  rows.forEach((r) => out.push('   行: name=' + JSON.stringify(r.name) +
    ' cid=' + r.cid + ' liveOnly=' + r.liveOnly + ' count=' + r.count));

  // ---- 4) 关键：老连接 A 那一行还在吗？----
  const rowA = rows.filter((r) => r.cid === c1.cid)[0];
  out.push('4) A 的行: ' + (rowA ? '在（' + JSON.stringify(rowA.name) + '）' : '**不在**'));

  // ---- 5) 模拟「过一会儿 A 的自动保存触发，变成了正式会话」----
  c1.client.push('session/saved', { name: 'alpha', current: 'alpha', switched: true });
  const merged2 = mergeLiveRows({ current: null, groups: [] }, pool.list());
  const rows2 = (merged2.groups[0] ? merged2.groups[0].sessions : []);
  out.push('5) A 自动命名成 alpha 后（磁盘仍空）行数=' + rows2.length +
    ' 各行=' + JSON.stringify(rows2.map((r) => ({ name: r.name, cid: r.cid }))));

  // ---- 6) 磁盘上已有 alpha（已落盘）时 ----
  const merged3 = mergeLiveRows({
    current: null,
    groups: [{ label: '今天', sessions: [{ name: 'alpha', time: '10:00', count: 5, children: [] }] }]
  }, pool.list());
  const rows3 = merged3.groups[0].sessions;
  out.push('6) 磁盘有 alpha 时行数=' + rows3.length +
    ' 各行=' + JSON.stringify(rows3.map((r) => ({ name: r.name, cid: r.cid, live: r.live }))));

  console.log(out.join('\n'));
})();
