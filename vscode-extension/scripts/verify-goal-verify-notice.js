/**
 * 验收「独立验证返工指令」不进界面历史（用户报障）。
 *
 * 返工指令 = 审核 AI 打回工作 AI 的 continue_prompt，以 user 角色写进消息列表。
 * 它不以 [系统提醒] 开头，曾漏过过滤被画成「用户从没说过」的气泡。
 *
 * 断言：
 *   N1 以「[独立验证未通过]」开头的 user 消息不渲染成用户气泡
 *   N2 对照：[系统提醒] 内部通知同样不渲染（回归）
 *   N3 包含该短语、但不以其开头的用户消息仍正常显示（不误杀）
 *   N4 普通用户消息正常显示
 *
 * 页面组装与收尾照抄 scripts/verify-goal-row.js（headless Edge + --dump-dom）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'design/ui-full.html'), 'utf8');
const CSS = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
const BODY = /<body[^>]*>([\s\S]*?)<script>/.exec(html)[1];
const JS = fs.readFileSync(path.join(ROOT, 'media/narnat.js'), 'utf8');

const TEST = String.raw`
(function(){
  var out = [], fails = 0;
  function ck(n, ok, d){
    if (!ok) fails++;
    out.push((ok ? 'PASS ' : 'FAIL ') + n + (d === undefined ? '' : '  :: ' + String(d)));
  }
  function sleep(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
  function emit(m){ window.dispatchEvent(new MessageEvent('message', { data: m })); }

  function userTexts(){
    return [].slice.call(document.querySelectorAll('#convo .msg[data-role="user"] .text'))
      .map(function(e){ return (e.textContent || '').trim(); })
      .filter(function(t){ return t; });
  }
  function anyStarts(list, prefix){
    return list.some(function(t){ return t.indexOf(prefix) === 0; });
  }

  async function run(){
    emit({ type: 'initialize', params: {
      version: 't', protocol: 1,
      model: { current: 'm1', options: ['m1'] },
      thinking: { effort: 'high', options: { high: '高' } },
      session: { current: '甲', messages: [] },
      goal: { enabled: false, maxRounds: 10, locked: false },
      plugins: [{ name: 'Goal', label: '目标模式', enabled: true }],
      pluginsLocked: false
    } });
    await sleep(250);

    emit({ type: 'session/result', params: { action: 'sessionSwitch', current: '甲', messages: [
      { role: 'user', text: '帮我改 a.py' },
      { role: 'assistant', text: '好的' },
      { role: 'user', text: '[独立验证未通过] a.py 未改，请修改后调用 GoalComplete。' },
      { role: 'assistant', text: '已修改' },
      { role: 'user', text: '[系统提醒] 请简洁' },
      { role: 'assistant', text: '收到' },
      { role: 'user', text: '请解释 [独立验证未通过] 这个报错' },
      { role: 'assistant', text: '这是验证器打回的标记' }
    ] } });
    await sleep(500);

    var texts = userTexts();
    ck('N1 返工指令不渲染成用户气泡',
      !anyStarts(texts, '[独立验证未通过]'), JSON.stringify(texts));
    ck('N2 对照：[系统提醒] 内部通知也不渲染（回归）',
      !anyStarts(texts, '[系统提醒]'), JSON.stringify(texts));
    ck('N3 含短语但非开头的用户消息仍显示（不误杀）',
      texts.indexOf('请解释 [独立验证未通过] 这个报错') >= 0, JSON.stringify(texts));
    ck('N4 普通用户消息正常显示',
      texts.indexOf('帮我改 a.py') >= 0, JSON.stringify(texts));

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

const page = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>verify-goal-verify-notice</title>
<style>${CSS}</style></head><body data-run="false">${BODY}
<script>window.__sent=[];
window.acquireVsCodeApi=function(){return{postMessage:function(m){window.__sent.push(m);}};};</script>
<script>${JS}</script><script>${TEST}</script></body></html>`;

const dir = path.join(os.tmpdir(), 'narnat-vrfy-verify-notice');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, 't.html');
fs.writeFileSync(file, page, 'utf8');
const browser = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => fs.existsSync(p));
const dom = execFileSync(browser, ['--headless=new', '--disable-gpu', '--no-first-run',
  '--user-data-dir=' + path.join(dir, 'p'), '--virtual-time-budget=30000', '--dump-dom',
  'file:///' + file.replace(/\\/g, '/')],
{ encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
const m = /<pre id="RESULT">([\s\S]*?)<\/pre>/.exec(dom);
const e = /<pre id="ERR">([\s\S]*?)<\/pre>/.exec(dom);
if (e) { console.log('页面抛错:', e[1]); process.exit(2); }
const text = m ? m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&amp;/g, '&') : '(无 RESULT)';
console.log(text);
process.exit(/\bfail=[1-9]/.test(text) ? 1 : 0);
