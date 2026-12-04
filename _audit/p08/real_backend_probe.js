/**
 * 用真实后端（python main.py --rpc）+ 真实磁盘会话文件，验证宿主合并行的行为。
 *
 * 隔离：NARNAT_HOME 指到临时目录，里面只放几个**用户真实会话文件的副本**（只读复制），
 * 跑完删掉。绝不读写仓库的 .narnat。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFileSync, spawn } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
const EXT = path.join(REPO, 'vscode-extension', 'src', 'extension.js');

/* ---------- 从 extension.js 抠 mergeLiveRows 一族（不连 vscode） ---------- */
const src = fs.readFileSync(EXT, 'utf8');
function grab(name) {
  const re = new RegExp('^function ' + name + '\\s*\\([\\s\\S]*?\\n\\}', 'm');
  const m = re.exec(src);
  if (!m) throw new Error('抠不出来: ' + name);
  return m[0];
}
const sb = {
  console, Object, Array, Set, Map, String, Number, Boolean, JSON, Math, Date,
  uiSession: '', uiCid: '', module: { exports: {} }
};
vm.createContext(sb);
vm.runInContext([
  "const FREE_SESSION = '';",
  "const LIVE_NAME_PREFIX = '\\u0001unsaved:';",
  grab('liveRowName'), grab('poolEntryAlive'), grab('liveMessageCount'),
  grab('mergeLiveRows'),
  'module.exports = { mergeLiveRows };'
].join('\n'), sb);
const { mergeLiveRows } = sb.module.exports;

/* ---------- 建临时 NARNAT_HOME ---------- */
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'p08-real-'));
const sessionsDst = path.join(T, '.narnat', 'data', 'sessions');
fs.mkdirSync(sessionsDst, { recursive: true });
const sessionsSrc = path.join(REPO, '.narnat', 'data', 'sessions');
let copied = 0;
if (fs.existsSync(sessionsSrc)) {
  for (const f of fs.readdirSync(sessionsSrc)) {
    if (!f.endsWith('.json')) continue;
    if (copied >= 3) break;
    try {
      const st = fs.statSync(path.join(sessionsSrc, f));
      if (st.size > 400 * 1024) continue;           // 太大就跳过，只为验证结构
      fs.copyFileSync(path.join(sessionsSrc, f), path.join(sessionsDst, f));
      copied += 1;
    } catch (e) { /* 忽略读不到的 */ }
  }
}
console.log('临时 NARNAT_HOME=' + T + '，复制真实会话 ' + copied + ' 个');

/* ---------- 起真实后端，问一次 session/list ---------- */
function ask(lines, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn('python', ['-u', 'main.py', '--rpc'], {
      cwd: REPO,
      env: Object.assign({}, process.env, { NARNAT_HOME: T }),
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let buf = '';
    const out = [];
    let err = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch (e) {}
      resolve(out);                                  // 超时也给已收到的
    }, timeoutMs || 30000);
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith('{')) continue;
        try { out.push(JSON.parse(line)); } catch (e) {}
      }
    });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.stdin.write(lines.map((l) => JSON.stringify(l) + '\n').join(''));
    child.on('exit', () => { clearTimeout(timer); resolve(out); });
  });
}

(async () => {
  const replies = await ask([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'session/list', params: {} }
  ], 40000);

  const listReply = replies.filter((r) => r.id === 2 && r.result)[0];
  if (!listReply) {
    console.log('没拿到 session/list 回执；收到的消息类型: ' +
      JSON.stringify(replies.map((r) => r.method || ('id=' + r.id))));
    cleanup();
    return;
  }
  const real = listReply.result;
  const realRows = (real.groups || []).reduce((a, g) => a.concat(g.sessions || []), []);
  console.log('真实 session/list: current=' + JSON.stringify(real.current) +
    ' groups=' + (real.groups || []).length + ' 行=' + realRows.length);
  console.log('  行名=' + JSON.stringify(realRows.map((s) => s.name)));
  console.log('  第一行字段=' + JSON.stringify(Object.keys(realRows[0] || {})));

  /* ---------- 喂一条「未保存且在跑」的假连接条目 ---------- */
  const fakeEntries = [{
    cid: 'c9', session: '', pinned: false, closing: false, turnActive: true,
    status: 'running', createdAt: Date.now(),
    client: { isConnected: () => true },
    init: { session: { current: null, messages: [{ role: 'user', text: 'a' }] } }
  }];
  const merged = mergeLiveRows(real, fakeEntries);
  const mRows = (merged.groups || []).reduce((a, g) => a.concat(g.sessions || []), []);
  console.log('合并后 行数=' + mRows.length);
  console.log('  第一行=' + JSON.stringify({
    name: mRows[0] && mRows[0].name, cid: mRows[0] && mRows[0].cid,
    liveOnly: mRows[0] && mRows[0].liveOnly, count: mRows[0] && mRows[0].count
  }));
  console.log('  未保存行存在=' + mRows.some((r) => r.cid === 'c9'));
  console.log('  真实行全部保留=' + realRows.every((r) => mRows.some((m) => m.name === r.name)));
  console.log('  没有重复行=' + (new Set(mRows.map((r) => r.name)).size === mRows.length));

  /* 真实会话里已有的名字，若池里也有活连接，应被标记 live 而不是重复加行 */
  if (realRows.length) {
    const nm = realRows[0].name;
    const m2 = mergeLiveRows(real, [{
      cid: 'c9', session: nm, pinned: true, closing: false, turnActive: false,
      status: 'idle', createdAt: Date.now(), client: { isConnected: () => true }, init: null
    }]);
    const r2 = (m2.groups || []).reduce((a, g) => a.concat(g.sessions || []), []);
    const hit = r2.filter((r) => r.name === nm);
    console.log('磁盘已有「' + nm + '」+ 活连接时：同名行数=' + hit.length +
      ' 该行 live=' + (hit[0] && hit[0].live) + ' cid=' + (hit[0] && hit[0].cid));
    console.log('  总行数（不应多出重复行）=' + r2.length + '（原 ' + realRows.length + '）');
  }

  cleanup();

  function cleanup() {
    try { fs.rmSync(T, { recursive: true, force: true }); console.log('临时目录已删除'); }
    catch (e) { console.log('临时目录删除失败: ' + e.message); }
  }
})().catch((e) => { console.error('探针抛错:', e && e.stack || e); });
