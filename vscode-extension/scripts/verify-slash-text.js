/**
 * 验收「/ 开头的文本不再一律当命令报错」。
 *
 * 用户报障：输入 /* 注释内容 *\/ 被当成命令，弹出「没有这个命令」/「技能不存在」。
 * 期望：/ 开头先当命令、再当技能名（/技能名 ≡ /skill 技能名）；两者都没有就是
 * 普通提问，照常发出去，一个字都不该报错。
 *
 * 断言：
 *   s1 空闲输入 /* 注释内容 *\/ 回车 → 发 command（name='*'，text 原文），
 *      对话区不出「没有这个命令」
 *   s2 后端回 command/result{handled:false} → 原文作为用户气泡发出、进入运行态
 *      （宿主随后转 chat/send，用户看到的是自己那句话）
 *   s3 /工具-禅道 回车 → 发 command（name='工具-禅道'），同样不报错
 *   s4 后端回 command/result{handled:true, lines:['已加载技能: 工具-禅道']}
 *      → 出现 ✓ 回执行
 *   s5 运行中输入 /* 再问一句 *\/ 回车 → 发 chat（原文），不提示「命令需等本轮结束」
 *   s6 运行中输入 /mode 回车 → 不发 chat，仍提示「命令需等本轮结束」（回归）
 *
 * 用 design/ui-full.html 的 style + body + 生成的 media/narnat.js，无头 Edge 里跑。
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
  var out = [], fails = 0, total = 0;
  function ck(n, ok, d){
    total++;
    if (!ok) fails++;
    out.push((ok ? 'PASS ' : 'FAIL ') + n + (d === undefined ? '' : '  :: ' + String(d)));
  }
  function sleep(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
  function emit(m){ window.dispatchEvent(new MessageEvent('message', { data: m })); }
  function input(){ return document.getElementById('input'); }
  function convoText(){
    var c = document.getElementById('convo');
    return (c.textContent || '');
  }
  function hintText(){
    var h = document.getElementById('insertHint');
    if (!h || h.getAttribute('data-on') !== 'true') return '';
    return (h.textContent || '');
  }
  function setVal(v){
    input().value = v;
    input().dispatchEvent(new Event('input', { bubbles: true }));
  }
  function enter(){
    input().dispatchEvent(new KeyboardEvent('keydown',
      { key: 'Enter', bubbles: true, cancelable: true }));
  }
  function posted(type){
    return (window.__sent || []).filter(function(m){ return m && m.type === type; });
  }
  function last(type){
    var l = posted(type);
    return l.length ? l[l.length - 1].params : null;
  }
  function userBubbles(){
    return document.getElementById('convo').querySelectorAll('.msg[data-role="user"]');
  }
  function lastUserText(){
    var l = userBubbles();
    return l.length ? (l[l.length - 1].textContent || '').trim() : '';
  }

  async function run(){
    emit({ type: 'initialize', params: { version: 't', protocol: 1,
      model: { current: 'm1', options: ['m1'] },
      thinking: { effort: 'high', options: { high: '高' } },
      goal: { enabled: false, maxRounds: 10 }, plugins: [], session: {} } });
    await sleep(260);

    /* ===== s1 注释文本不再被拦成「没有这个命令」 ===== */
    var c0 = posted('command').length;
    setVal('/* 注释内容 */');
    await sleep(40);
    enter();
    await sleep(80);
    var p1 = last('command');
    ck('s1 /* 注释内容 */ 回车 → 发 command（name=*，带原文），不弹「没有这个命令」',
      posted('command').length === c0 + 1 && !!p1 && p1.command === '*' &&
      p1.text === '/* 注释内容 */' && convoText().indexOf('没有这个命令') < 0,
      'command=' + JSON.stringify(p1) +
      ' 对话区含错误提示=' + (convoText().indexOf('没有这个命令') >= 0));

    /* ===== s2 后端说 handled:false → 原文当提问发出 ===== */
    var ub0 = userBubbles().length;
    emit({ type: 'command/result', params: { command: '*', args: '注释内容 */',
      text: '/* 注释内容 */', handled: false } });
    await sleep(120);
    ck('s2 command/result{handled:false} → 原文作为用户气泡显示并进入运行态',
      userBubbles().length === ub0 + 1 && lastUserText() === '/* 注释内容 */' &&
      document.body.getAttribute('data-run') === 'true',
      '气泡增量=' + (userBubbles().length - ub0) +
      ' 文本=' + JSON.stringify(lastUserText()) +
      ' data-run=' + document.body.getAttribute('data-run'));

    /* 收口这一轮，回到空闲 */
    emit({ type: 'chat/result', params: { accepted: true } });
    emit({ type: 'turn/end', params: { reason: 'done' } });
    await sleep(240);

    /* ===== s3 技能名照样走命令通路 ===== */
    var c1 = posted('command').length;
    setVal('/工具-禅道');
    await sleep(40);
    enter();
    await sleep(80);
    var p3 = last('command');
    ck('s3 /工具-禅道 回车 → 发 command（name=工具-禅道），由后端试技能',
      posted('command').length === c1 + 1 && !!p3 && p3.command === '工具-禅道' &&
      convoText().indexOf('没有这个命令') < 0,
      'command=' + JSON.stringify(p3));

    /* ===== s4 技能命中 → ✓ 回执行 ===== */
    emit({ type: 'command/result', params: { command: '工具-禅道', args: '',
      text: '/工具-禅道', handled: true, ok: true, noop: false,
      lines: ['已加载技能: 工具-禅道'], stateChanged: ['context'] } });
    await sleep(120);
    ck('s4 回执 lines 里有「已加载技能」→ 对话区出现该行',
      convoText().indexOf('已加载技能: 工具-禅道') >= 0,
      '对话区含已加载技能=' + (convoText().indexOf('已加载技能') >= 0));
    emit({ type: 'turn/end', params: { reason: 'done' } });
    await sleep(200);

    /* ===== s5 运行中：非命令的 / 文本按提问发 ===== */
    emit({ type: 'turn/begin', params: { round: 2 } });
    await sleep(80);
    var chat0 = posted('chat').length;
    setVal('/* 再问一句 */');
    await sleep(40);
    enter();
    await sleep(100);
    var p5 = last('chat');
    ck('s5 运行中 /* 再问一句 */ 回车 → 发 chat（原文），不提示「命令需等本轮结束」',
      posted('chat').length === chat0 + 1 && !!p5 &&
      String(p5.text || '').indexOf('/* 再问一句 */') === 0 &&
      hintText().indexOf('命令需等本轮结束') < 0,
      'chat=' + JSON.stringify(p5) +
      ' 提示=' + JSON.stringify(hintText()));

    /* ===== s6 运行中：真命令仍然拦住并提示 ===== */
    var chat1 = posted('chat').length;
    setVal('/mode');
    await sleep(40);
    enter();
    await sleep(100);
    ck('s6 运行中 /mode 回车 → 不发 chat，仍提示「命令需等本轮结束」',
      posted('chat').length === chat1 &&
      hintText().indexOf('命令需等本轮结束') >= 0,
      'chat增量=' + (posted('chat').length - chat1) +
      ' 提示=' + JSON.stringify(hintText()));

    out.push('SUMMARY total=' + total + ' fail=' + fails);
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

const page = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>verify-slash-text</title>
<style>${CSS}</style></head><body data-run="false">${BODY}
<script>window.__sent=[];
window.acquireVsCodeApi=function(){return{postMessage:function(m){window.__sent.push(m);}};};</script>
<script>${JS}</script><script>${TEST}</script></body></html>`;

const dir = path.join(os.tmpdir(), 'narnat-slash-text');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, 't.html');
fs.writeFileSync(file, page, 'utf8');
const browser = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => fs.existsSync(p));
if (!browser) {
  console.log('找不到 Edge，无法跑无头验证');
  process.exit(2);
}
const dom = execFileSync(browser, ['--headless=new', '--disable-gpu', '--no-first-run',
  '--user-data-dir=' + path.join(dir, 'p'), '--virtual-time-budget=20000', '--dump-dom',
  'file:///' + file.replace(/\\/g, '/')],
{ encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
const m = /<pre id="RESULT">([\s\S]*?)<\/pre>/.exec(dom);
const e = /<pre id="ERR">([\s\S]*?)<\/pre>/.exec(dom);
if (e) { console.log('页面抛错:', e[1]); process.exit(2); }
const text = m ? m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&amp;/g, '&') : '(无 RESULT)';
console.log(text);
process.exit(/\bfail=[1-9]/.test(text) ? 1 : 0);
