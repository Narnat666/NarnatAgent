const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..', 'vscode-extension');
const html = fs.readFileSync(path.join(ROOT, 'design/ui-full.html'), 'utf8');
const CSS = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
const BODY = /<body[^>]*>([\s\S]*?)<script>/.exec(html)[1];
const JS = /<script>\r?\n([\s\S]*?)\r?\n<\/script>\s*<\/body>/.exec(html)[1];

const probe = `
window.__probe = function(){
  REAL = true;
  body.setAttribute('data-real','true');
  SESS = [
    { name:'alpha-running', time:'10:01', count:5, children:[] },
    { name:'beta-done', time:'10:02', count:6, children:[] },
    { name:'gamma-waiting', time:'10:03', count:7, children:[] },
    { name:'delta-error', time:'10:04', count:8, children:[] },
    { name:'epsilon-idle', time:'10:05', count:9, children:[] }
  ];
  CUR = 'epsilon-idle';
  BG_STATUS = {
    'alpha-running':'running',
    'beta-done':'done',
    'gamma-waiting':'waiting',
    'delta-error':'error'
  };
  BG_TURN = { 'alpha-running': true };
  renderSessions();
  setDrawer(true);
  var rows = document.querySelectorAll('#sessList .dw-item');
  var out = [];
  for (var i=0;i<rows.length;i++){
    var nm = rows[i].getAttribute('data-name');
    var slot = rows[i].querySelector('.slot');
    var dot = slot ? slot.querySelector('[data-state]') : null;
    out.push({
      name: nm,
      slotWidth: slot ? getComputedStyle(slot).width : null,
      state: dot ? dot.getAttribute('data-state') : null,
      tag: dot ? dot.tagName : null,
      rects: dot && dot.tagName === 'svg' ? dot.querySelectorAll('rect').length : 0,
      color: dot ? getComputedStyle(dot).color : null,
      word: slot && slot.querySelector('.vh') ? slot.querySelector('.vh').textContent : null
    });
  }
  return out;
};
window.__out = window.__probe();
`;
const lastClose = JS.lastIndexOf('})();');
if (lastClose < 0) { console.error('找不到 IIFE 结尾'); process.exit(1); }
const injected = JS.slice(0, lastClose) + probe + '\n' + JS.slice(lastClose);
const page = '<!DOCTYPE html><html><head><meta charset="utf-8"><style>' + CSS + '</style></head><body>'
  + BODY + '<script>' + injected + '\n</script></body></html>';
const tmp = path.join(ROOT, 'shots', '_p04_probe.html');
fs.mkdirSync(path.join(ROOT, 'shots'), { recursive: true });
fs.writeFileSync(tmp, page, 'utf8');

const browser = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => fs.existsSync(p));
if (!browser) { console.error('找不到 msedge.exe'); process.exit(1); }

const dump = path.join(ROOT, 'shots', '_p04_result.html');
const shot = path.join(ROOT, 'shots', 'p04-bg-status.png');
execFileSync(browser, ['--headless=new', '--disable-gpu', '--no-sandbox',
  '--window-size=900,700',
  '--virtual-time-budget=3000',
  '--screenshot=' + shot,
  tmp], { stdio: 'ignore', timeout: 120000 });

const evalScript = `
const { execFileSync } = require('child_process');
const out = execFileSync(process.argv[2], ['--headless=new','--disable-gpu','--no-sandbox',
  '--virtual-time-budget=3000','--dump-dom', process.argv[3]], {encoding:'utf8', timeout:120000});
console.log(out);
`;
const rs = path.join(ROOT, 'shots', '_p04_dump.js');
fs.writeFileSync(rs, evalScript, 'utf8');
const dom = execFileSync('node', [rs, browser, tmp], { encoding: 'utf8', timeout: 180000 });
fs.writeFileSync(dump, dom, 'utf8');

const marker = 'data-name="alpha-running"';
const idx = dom.indexOf(marker);
const seg = idx >= 0 ? dom.slice(Math.max(0, idx - 300), idx + 700) : '(未找到 alpha-running)';
console.log('=== alpha-running 行 DOM 片段 ===');
console.log(seg.replace(/></g, '>\n<').slice(0, 1600));
console.log('');
for (const nm of ['beta-done', 'gamma-waiting', 'delta-error', 'epsilon-idle']) {
  const ok = dom.indexOf('data-name="' + nm + '"') >= 0;
  console.log('行存在 ' + nm + ': ' + ok);
}
console.log('');
console.log('截图:', shot, fs.existsSync(shot) ? fs.statSync(shot).size + ' 字节' : '缺失');
console.log('dump:', dump, fs.statSync(dump).size + ' 字节');
