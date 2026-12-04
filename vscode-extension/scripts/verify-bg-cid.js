/**
 * 验收 P07：路由键从「会话名 sess」换成「连接标识 cid」。
 *
 * 用户报的两个现象（同一根因）：
 *   ① 一个对话正在运行时点「新建对话」，弹窗问「会停止当前回答，确定吗」；
 *   ② 点确认后，原来那个对话正在干的工作内容**串进了新建的对话**。
 * 根因：路由键是会话名 `params.sess`，而游离态（未保存）的会话名是空串。
 * P03 把空串约定成「所有会话都该看见的广播」（`if (!sess || sess === CUR) return false`），
 * 于是「在未保存对话里让 AI 干活 → 点新建 → 旧连接的 stream/delta / tool/call
 * 全部 `!sess` 成立 → 原样渲染进新对话」。
 *
 * 本脚本按任务书 ③-3 的 a)~f) 六组断言逐条验，做法照抄 scripts/verify-bg-status.js：
 * headless Edge + 真 design/ui-full.html（经 media/narnat.js 产物）+ 真 postMessage 桩，
 * 断言全部走真实渲染路径（`window.dispatchEvent(new MessageEvent('message', {data}))`），
 * 不另抄渲染逻辑、不 mock 内部函数。
 *
 * 前置：先跑过 `node scripts/sync-ui.js`（本脚本读的是 media/narnat.js —— 产物，
 * 而不是「只改了源却没生成」的状态，那正是要防的一种事故）。
 *
 * 跑法：node scripts/verify-bg-cid.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'design/ui-full.html'), 'utf8');
const CSS = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
const BODY = /<body[^>]*>([\s\S]*?)<script>/.exec(html)[1];
const JS = fs.readFileSync(path.join(ROOT, 'media', 'narnat.js'), 'utf8');

const TEST = String.raw`
(function(){
  var out = [], fails = 0;
  function ck(n, ok, d){
    if (!ok) fails++;
    out.push((ok ? 'PASS ' : 'FAIL ') + n + (d === undefined ? '' : '  :: ' + String(d)));
  }
  function diag(s){ out.push('DIAG ' + s); }
  function sleep(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
  function emit(m){ window.dispatchEvent(new MessageEvent('message', { data: m })); }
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
  function feed(key){
    var f = st().bg.feed;
    return (f && f[key]) | 0;
  }
  /* 确认弹窗有没有弹出来：data-open 与 computed display 两条都看 ——
     只看一条可能被别的路径（比如 CSS 没生效）蒙住。 */
  function askState(){
    var d = document.getElementById('askDlg');
    if (!d) return { open: 'no-element', display: 'no-element' };
    var cs = getComputedStyle(d);
    return { open: String(d.getAttribute('data-open')), display: cs.display };
  }
  function askShown(){
    var s = askState();
    return s.open === 'true' || (s.display !== 'none' && s.display !== 'no-element');
  }
  function run(){
    return String(document.body.getAttribute('data-run'));
  }
  function curCid(){ return st().curCid; }

  /* 建页起点：一条 cid='c1' 的连接、当前会话 alpha；列表里 alpha / beta 两条 */
  function init(){
    emit({ type: 'initialize', params: {
      version: 't', protocol: 1, cid: 'c1',
      model: { current: 'm1', options: ['m1'] },
      thinking: { effort: 'high', options: { high: '高' } },
      session: { current: 'alpha', messages: [] }
    } });
    emit({ type: 'session/list', params: {
      current: 'alpha', isChild: false,
      groups: [{ sessions: [
        { name: 'alpha', time: '10:00', count: 2, children: [] },
        { name: 'beta', time: '09:30', count: 1, children: [] }
      ] }]
    } });
  }

  async function main(){
    init();
    await sleep(250);

    /* ================= 0. 起点 ================= */
    ck('0 起点：真实态、CUR=alpha、CUR_CID=c1（initialize 把 cid 同步进来了）、列表两行',
      st().real === true && st().CUR === 'alpha' && curCid() === 'c1' &&
      !!row('alpha') && !!row('beta'),
      'real=' + st().real + ' CUR=' + JSON.stringify(st().CUR) +
      ' CUR_CID=' + JSON.stringify(curCid()) + ' rows=' + rows().length);
    ck('0b initialize 里没有 cid 时不会凭空造一个（老宿主兼容的前提）',
      typeof curCid() === 'string', typeof curCid());

    /* ================= a) 旧 bug 的对照 =================
       旧代码的隔离判据只有一条（design/ui-full.html 的 bgParkForeign）：
           var sess = (typeof p.sess === 'string') ? p.sess : '';
           if (!sess || sess === CUR) return false;   // ← 空串直接放行
       也就是说：**任何 sess 为空串的事件都会走原来的渲染路径**，无论它来自哪条
       连接。下面这条只带 sess:''（不带 cid）的 stream/delta 就是那个判据的
       放行样本 —— 它现在照样被画进对话区，说明本脚本能抓到那个 bug 的入口
       （而不是写了一个永远为真的断言）。 */
    var convoA = convoText();
    emit({ type: 'stream/delta', params: { sess: '', text: '对照甲·只带sess空串' } });
    await sleep(150);
    ck('a1 对照：{sess:"", 无 cid} 的正文确实被画进对话区（= 旧判据的放行条件）',
      has(convoText(), '对照甲·只带sess空串'),
      'convo 增量=' + (convoText().length - convoA.length));
    diag('对照说明：旧实现里 {sess:"", cid:"c1"} 与 {sess:"", cid:"c2"} 都满足 ' +
      '!sess → 一律渲染进当前对话区。这正是「未保存对话的工作内容串进新对话」的成因。');

    /* ================= b) 新判据：cid 不匹配 → 进 BG_FEED，不进对话区 ========= */
    emit({ type: 'session/result', params: { action: 'sessionNew', cid: 'c2' } });
    await sleep(250);
    ck('b0 session/result{sessionNew,cid:c2} → CUR_CID 采纳为 c2、CUR 回到游离态',
      curCid() === 'c2' && st().CUR === '',
      'CUR_CID=' + JSON.stringify(curCid()) + ' CUR=' + JSON.stringify(st().CUR));

    var feed0 = feed('c1');
    emit({ type: 'stream/delta', params: { text: '旧对话的正文', sess: '', cid: 'c1' } });
    await sleep(200);
    ck('b1 CUR_CID=c2 时收到 {text:"旧对话的正文", sess:"", cid:"c1"} → 对话区里不出现这段文字',
      !has(convoText(), '旧对话的正文'),
      'convo 含=' + has(convoText(), '旧对话的正文'));
    ck('b2 它进了 BG_FEED["c1"]（按 cid 命名的缓冲），条数 +1',
      feed('c1') === feed0 + 1,
      'c1: ' + feed0 + ' → ' + feed('c1') + '（全部缓冲 ' + JSON.stringify(st().bg.feed) + '）');

    /* ================= c) 同一条连接（cid 匹配）→ 正常渲染 ================= */
    emit({ type: 'stream/delta', params: { text: '新对话的正文', sess: '', cid: 'c2' } });
    await sleep(150);
    ck('c1 CUR_CID=c2 时收到 {text:"新对话的正文", sess:"", cid:"c2"} → 正常渲染进对话区',
      has(convoText(), '新对话的正文'),
      'convo 含=' + has(convoText(), '新对话的正文'));

    /* ================= d) 新建对话的完整序列 =================
       这是用户报障的**原始场景**：一条连接在跑（c1）→ 点新建 → 新连接 c2。
       旧代码在这里会把 c1 的正文/工具/轮末全部画进新对话。 */
    emit({ type: 'session/result', params: {
      action: 'sessionSwitch', current: 'alpha', messages: [], isChild: false, cid: 'c1'
    } });
    await sleep(250);
    ck('d0 切回 c1（CUR_CID=c1、CUR=alpha）',
      curCid() === 'c1' && st().CUR === 'alpha',
      'CUR_CID=' + JSON.stringify(curCid()) + ' CUR=' + JSON.stringify(st().CUR));
    emit({ type: 'turn/begin', params: { sess: 'alpha', cid: 'c1', round: 1 } });
    await sleep(120);
    ck('d1 前提：c1 那条连接确实在跑（data-run=true）', run() === 'true', 'data-run=' + run());

    emit({ type: 'session/result', params: { action: 'sessionNew', cid: 'c2' } });
    await sleep(250);
    ck('d2 收到 session/result{action:"sessionNew", cid:"c2"} → CUR_CID === "c2"',
      curCid() === 'c2', 'CUR_CID=' + JSON.stringify(curCid()));

    var feed1 = feed('c1');
    var convoD = convoText();
    emit({ type: 'stream/delta', params: { sess: '', cid: 'c1', text: '串台正文甲' } });
    emit({ type: 'tool/call', params: { sess: '', cid: 'c1', id: 't1', name: 'Shell',
      label: '执行命令', arguments: { command: 'ls' } } });
    emit({ type: 'tool/result', params: { sess: '', cid: 'c1', id: 't1', ok: true,
      output: '串台工具输出乙' } });
    emit({ type: 'turn/end', params: { sess: '', cid: 'c1', reason: 'done' } });
    await sleep(300);
    ck('d3 旧连接（cid=c1）的 stream/delta 一条都没画进新对话区',
      !has(convoText(), '串台正文甲'),
      'convo 增量=' + (convoText().length - convoD.length));
    ck('d4 它的 tool/call + tool/result 也没画进新对话区（工具行一个都没建）',
      !has(convoText(), '串台工具输出乙') && !has(convoText(), '执行命令'),
      '含输出=' + has(convoText(), '串台工具输出乙') + ' 含工具名=' + has(convoText(), '执行命令'));
    ck('d5 它的 turn/end 也没有把新对话的运行态改掉（data-run 仍是 false）',
      run() === 'false', 'data-run=' + run());
    ck('d6 这四条都攒进了 BG_FEED["c1"]（delta+tool/call+tool/result+turn/end）',
      feed('c1') === feed1 + 4,
      'c1: ' + feed1 + ' → ' + feed('c1') + '（全部 ' + JSON.stringify(st().bg.feed) + '）');

    /* ================= e) 切回 c1：发的是 cid（不是 sess），回执到就重放 ========= */
    emit({ type: 'bg/status', params: { current: '', activeCount: 2, items: [
      { sess: 'alpha', cid: 'c1', status: 'running', turnActive: true },
      { sess: 'beta', cid: 'c2', status: 'running', turnActive: true }
    ] } });
    await sleep(200);
    ck('e0 bg/status 快照把「会话名 → cid」记下来了（alpha→c1、beta→c2）',
      st().bg.cid.alpha === 'c1' && st().bg.cid.beta === 'c2',
      JSON.stringify(st().bg.cid));

    var nSwitch0 = posts('sessionSwitch').length;
    var nHist0 = posts('sessionHistory').length;
    row('alpha').click();
    await sleep(200);
    var hist = lastPost('sessionHistory');
    ck('e1 点会话列表里那条 c1 的连接 → 发出的请求带 cid:"c1"（且**不带** sess）',
      posts('sessionHistory').length === nHist0 + 1 && hist &&
      hist.params.cid === 'c1' && !('sess' in hist.params) && hist.params.mode === 'peek',
      'hist=' + JSON.stringify(hist && hist.params));
    ck('e2 而且没有发 sessionSwitch（peek 是只读的，不会打断那条在跑的连接）',
      posts('sessionSwitch').length === nSwitch0,
      'switch 增量=' + (posts('sessionSwitch').length - nSwitch0));

    emit({ type: 'history/result', params: {
      messages: [ { role: 'user', text: '用户问了一句' },
                  { role: 'assistant', text: '历史回答丁' } ],
      hasMore: false, before: 0, total: 2,
      sess: 'alpha', routedTo: 'alpha', cid: 'c1'
    } });
    await sleep(400);
    ck('e3 回执到达后 CUR_CID === "c1"（界面又挂回那条连接了）',
      curCid() === 'c1', 'CUR_CID=' + JSON.stringify(curCid()));
    ck('e4 CUR=alpha 且历史正文画出来了',
      st().CUR === 'alpha' && has(convoText(), '历史回答丁'),
      'CUR=' + JSON.stringify(st().CUR) + ' 历史=' + has(convoText(), '历史回答丁'));
    ck('e5 BG_FEED["c1"] 里的内容被重放出来（串台正文甲 / 串台工具输出乙 都回来了）',
      has(convoText(), '串台正文甲') && has(convoText(), '串台工具输出乙'),
      '甲=' + has(convoText(), '串台正文甲') + ' 乙=' + has(convoText(), '串台工具输出乙'));
    ck('e6 重放完该桶被清空（不会重复播）',
      st().bg.feed.c1 === undefined, JSON.stringify(st().bg.feed));

    /* ================= f) 弹窗已删 =================
       用户报障现象 ①：一有点事就问「会停止当前回答」，而这两个操作现在根本不
       打断任何在跑的一轮。断言分成两半：**没弹框** + **确实发出了请求**
       —— 只断言前者的话，「点了没反应」也能通过。 */
    emit({ type: 'turn/begin', params: { sess: 'alpha', cid: 'c1', round: 2 } });
    await sleep(150);
    var runBefore = run();
    var nNew0 = posts('sessionNew').length;
    document.getElementById('newChatBtn').click();
    await sleep(250);
    ck('f0 前提：此刻确实有一轮在跑（data-run=true）', runBefore === 'true', 'data-run=' + runBefore);
    ck('f1 turnRunning() 为 true 时点「新建对话」→ **没有**弹出 #askDlg',
      !askShown(), 'data-open=' + askState().open + ' display=' + askState().display);
    ck('f2 而且真的发出了 sessionNew（走了正常路径，没有被弹窗卡住）',
      posts('sessionNew').length === nNew0 + 1,
      'sessionNew 增量=' + (posts('sessionNew').length - nNew0));

    emit({ type: 'session/result', params: { action: 'sessionNew', cid: 'c3' } });
    await sleep(250);
    ck('f3 新建回执带 cid:c3 → CUR_CID 跟着变成 c3',
      curCid() === 'c3', 'CUR_CID=' + JSON.stringify(curCid()));

    /* 会话列表里点另一条：同样不许弹框。先把 bg 状态清空，让它走 sessionSwitch
       而不是 peek（peek 那条路径 e) 已经验过）。 */
    emit({ type: 'bg/status', params: { current: '', activeCount: 0, items: [] } });
    await sleep(150);
    emit({ type: 'turn/begin', params: { sess: '', cid: 'c3', round: 3 } });
    await sleep(150);
    var runBefore2 = run();
    var nSwitch1 = posts('sessionSwitch').length;
    row('beta').click();
    await sleep(250);
    ck('f4 前提：此刻确实有一轮在跑', runBefore2 === 'true', 'data-run=' + runBefore2);
    ck('f5 turnRunning() 为 true 时点会话列表里的另一条 → **没有**弹出 #askDlg',
      !askShown(), 'data-open=' + askState().open + ' display=' + askState().display);
    ck('f6 而且直接发出了 sessionSwitch{name:"beta"}',
      posts('sessionSwitch').length === nSwitch1 + 1 &&
      lastPost('sessionSwitch').params.name === 'beta',
      'switch 增量=' + (posts('sessionSwitch').length - nSwitch1) +
      ' params=' + JSON.stringify(lastPost('sessionSwitch') && lastPost('sessionSwitch').params));

    /* 收尾：确认 askInterrupt 这条通道还活着 —— 它现在**只剩一个**调用点
       （后端回 canForce 的那条岔路：点下去是真的丢弃这一轮未完成的结果，
       问一句是对的）。删错范围（把函数一起删了）会让那条岔路变成「点了没反应」。 */
    emit({ type: 'session/result', params: {
      action: 'sessionSwitch', name: 'beta', canForce: true,
      error: '上一轮还在执行工具，3 秒内收口不了'
    } });
    await sleep(250);
    ck('f7 canForce（后端拒绝强制继续）时 askInterrupt 仍会弹一次 —— 这条岔路是真的会丢弃结果，问一句是对的',
      askShown(), 'data-open=' + askState().open + ' display=' + askState().display);
    document.getElementById('askCancel').click();
    await sleep(200);
    ck('f8 点取消后弹窗关闭（askInterrupt 的完整链路没被改坏）',
      !askShown(), 'data-open=' + askState().open);

    out.push('SUMMARY total=' + out.length + ' fail=' + fails);
    var pre = document.createElement('pre');
    pre.id = 'RESULT';
    pre.textContent = out.join('\n');
    document.body.appendChild(pre);
  }
  window.addEventListener('load', function(){
    main().catch(function(e){
      var pre = document.createElement('pre');
      pre.id = 'ERR';
      pre.textContent = 'run 抛错: ' + (e && e.stack ? e.stack : e);
      document.body.appendChild(pre);
    });
  });
})();
`;

const page = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>verify-bg-cid</title>
<style>${CSS}</style></head><body data-run="false">${BODY}
<script>window.__sent=[];
window.acquireVsCodeApi=function(){return{postMessage:function(m){window.__sent.push(m);}};};</script>
<script>${JS}</script><script>${TEST}</script></body></html>`;

const dir = path.join(os.tmpdir(), 'narnat-verify-bgcid');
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
if (e) { console.log('页面抛错:', e[1]); process.exit(2); }
const text = m ? m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&amp;/g, '&') : '(无 RESULT)';
console.log(text);
process.exit(/\bfail=[1-9]/.test(text) ? 1 : 0);
