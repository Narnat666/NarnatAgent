/**
 * 验收「工具卡片 OUT 段的换行开关」——口径照 dsh 的 DiffBlock。
 *
 * dsh 事实（`packages/client/ui-primitives/src/DiffBlock.module.css`）：
 *   默认 `.line{white-space:pre}` + `.body{overflow-x:auto}`（横滚，保住缩进）
 *   `.block[data-code-wrap="true"] .line{white-space:pre-wrap;overflow-wrap:anywhere}`
 *   开关在卡片工具栏上（`CodeToolbar` 的换行图标，`useState(false)`）。
 *
 * 断言（249px 侧边栏，最窄的真实场景）：
 *   W1 默认不折行：长行与短行同高，段内**有**横向溢出
 *   W2 默认 white-space 是 pre
 *   W3 换行按钮存在、data-on="false"、.io 的 data-wrap="false"
 *   W4 点一次 → pre-wrap、长行变高、段内无横向溢出、data-on="true"
 *   W5 再点一次 → 回到 pre + 横滚（开关是双向的）
 *   W6 开关状态跨卡片生效（第二张卡片按上一步的偏好渲染）
 *   W7 行号仍渲染、槽宽仍 32px；复制按钮仍各段一个
 *   W8 命令输出的超长无空格串同理（不是只对 diff 生效）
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

/** 真实的坏行：74 个空格之后接一串不该存在的键值对，整行 150+ 字符 */
const DEL_LINE = '    "接口地址": "https://api.deepseek.com/anthropic",' +
  '                                        ·   : "https://api.deepseek.com/anthropic",';
const ADD_LINE = '    "接口地址": "https://api.deepseek.com/anthropic",';
const LONG_TOKEN = 'https://example.com/' + 'a'.repeat(160) + '/index.json';
const LONG_PATH_FULL = 'C:\\Users\\someone\\.narnat\\config\\' +
  'a-very-long-directory-name/another-level/' + 'x'.repeat(80) + '.json';

const TEST = String.raw`
(function(){
  var out = [], fails = 0;
  function ck(name, ok, detail){
    if (!ok) fails++;
    out.push('RESULT ' + (ok ? 'PASS ' : 'FAIL ') + name +
      (detail === undefined ? '' : '  :: ' + String(detail).replace(/\r?\n/g, '\\n')));
  }
  function diag(k, v){ out.push('DIAG ' + k + ' = ' + v); }
  function sleep(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
  function emit(m){ window.dispatchEvent(new MessageEvent('message', { data: m })); }
  function convo(){ return document.getElementById('convo'); }
  function h(el){ return el ? Math.round(el.getBoundingClientRect().height) : -1; }

  async function runTool(seq, name, label, summary, params){
    emit({ type: 'turn/begin', params: { round: seq } });
    await sleep(15);
    emit({ type: 'tool/call', params: { id: 'w' + seq, name: name, label: label,
      summary: summary, arguments: {} } });
    await sleep(15);
    emit({ type: 'tool/result', params: Object.assign({ id: 'w' + seq, ok: true,
      durationMs: 2, output: '' }, params) });
    await sleep(50);
    var wraps = convo().querySelectorAll('.tools');
    var last = wraps[wraps.length - 1];
    var row = last ? last.querySelector('.row') : null;
    if (row) row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await sleep(60);
    return last;
  }
  function outSecOf(wrap){ var s = wrap.querySelectorAll('.io-sec'); return s[s.length - 1]; }
  function clickWrap(io){
    var b = io.querySelector('.io-wrap');
    if (!b) return false;
    b.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return true;
  }

  async function run(){
    emit({ type: 'initialize', params: { version: 't', protocol: 1,
      model: { current: 'm', options: ['m'] },
      thinking: { effort: 'high', options: { high: '高' } },
      goal: { enabled: false, maxRounds: 10 }, plugins: [],
      session: { current: null }, workdir: '<t>' } });
    await sleep(60);
    /* 最窄的真实面板宽度：249px 侧边栏。写死宽度而不是靠窗口尺寸，
       窗口尺寸在 headless 下受设备缩放影响（实测 innerWidth 474 对 300 的
       窗口），靠它量出来的宽度不可复现。 */
    document.querySelector('.shell').style.width = '249px';
    await sleep(80);

    /* ---------- W1~W3、W7：默认态 ---------- */
    var wrap = await runTool(1, 'Edit', '编辑', ${JSON.stringify(LONG_PATH_FULL)}, {
      output: '',
      diff: { added: 1, removed: 1, truncated: false, lines: [
        { type: 'del', no: 4, text: ${JSON.stringify(DEL_LINE)} },
        { type: 'add', no: 4, text: ${JSON.stringify(ADD_LINE)} }
      ] }
    });
    var io = wrap.querySelector('.io');
    var outSec = outSecOf(wrap);
    var lns = outSec.querySelectorAll('.ln');
    var delLn = lns[0], addLn = lns[1];
    var tx = delLn.querySelector('.tx');

    diag('默认 .io[data-wrap]', io.getAttribute('data-wrap'));
    diag('默认 outSec', outSec.clientWidth + '/' + outSec.scrollWidth);
    diag('默认 del/add 行高', h(delLn) + ' / ' + h(addLn));
    ck('W3a .io 默认 data-wrap="false"', io.getAttribute('data-wrap') === 'false',
      io.getAttribute('data-wrap'));
    ck('W3b 换行按钮存在', !!io.querySelector('.io-wrap'), 'has');
    ck('W3c 换行按钮默认 data-on="false"',
      io.querySelector('.io-wrap').getAttribute('data-on') === 'false',
      io.querySelector('.io-wrap').getAttribute('data-on'));
    ck('W2 默认 white-space=pre', getComputedStyle(tx).whiteSpace === 'pre',
      getComputedStyle(tx).whiteSpace);
    ck('W1a 默认长行不折（与短行同高）', h(delLn) === h(addLn),
      h(delLn) + ' vs ' + h(addLn));
    ck('W1b 默认段内有横向溢出（横滚而非折行）',
      outSec.clientWidth > 0 && outSec.scrollWidth > outSec.clientWidth + 1,
      outSec.clientWidth + '/' + outSec.scrollWidth);
    /* 行盒子必须跟随内容宽，否则红绿条只铺到分配宽、后半截文字裸在底色外
       （用户截图：「红条中途断掉」）。判据是 .ln 宽 >= 它的 scrollWidth。 */
    ck('W1c 长行的盒子宽跟随内容（行背景铺满，不中途断掉）',
      delLn.clientWidth >= delLn.scrollWidth - 1,
      delLn.clientWidth + ' / scrollW ' + delLn.scrollWidth);
    /* 「换行」与「复制」都在 IN 段里，必须并排而不重叠：曾把换行绝对定位到
       卡片右上，正好压住 IN 段复制按钮（实测 585,107 vs 583,108）。 */
    var inCopy = wrap.querySelector('.io-sec .io-copy');
    var wrapB = wrap.querySelector('.io-wrap');
    var overlap = false;
    if (inCopy && wrapB) {
      var ra = inCopy.getBoundingClientRect(), rb = wrapB.getBoundingClientRect();
      overlap = ra.left < rb.right && rb.left < ra.right && ra.top < rb.bottom && rb.top < ra.bottom;
    }
    ck('W1d 换行按钮与 IN 段复制按钮不重叠', !!wrapB && !overlap,
      wrapB ? 'wrapBtn 存在，重叠=' + overlap : '无换行按钮');
    var no = delLn.querySelector('.no');
    ck('W7a 行号仍渲染为 4', !!no && no.textContent.trim() === '4',
      no ? JSON.stringify(no.textContent) : '(none)');
    ck('W7b 行号槽宽仍 32px', !!no && Math.round(no.getBoundingClientRect().width) === 32,
      no ? String(Math.round(no.getBoundingClientRect().width)) : '(none)');
    ck('W7c IN 与 OUT 两段复制按钮都还在', io.querySelectorAll('.io-copy').length === 2,
      String(io.querySelectorAll('.io-copy').length));

    /* ---------- W4：点一次 → 折行 ---------- */
    ck('W4a 点到换行按钮', clickWrap(io), 'click');
    await sleep(80);
    ck('W4b data-wrap 切成 true', io.getAttribute('data-wrap') === 'true',
      io.getAttribute('data-wrap'));
    ck('W4c 按钮 data-on 切成 true',
      io.querySelector('.io-wrap').getAttribute('data-on') === 'true',
      io.querySelector('.io-wrap').getAttribute('data-on'));
    ck('W4d white-space 切成 pre-wrap', getComputedStyle(tx).whiteSpace === 'pre-wrap',
      getComputedStyle(tx).whiteSpace);
    ck('W4e 长行折成多行（比短行高）', h(delLn) > h(addLn) + 5,
      h(delLn) + ' vs ' + h(addLn));
    ck('W4f 折行后段内无横向溢出',
      outSec.scrollWidth <= outSec.clientWidth + 1,
      outSec.clientWidth + '/' + outSec.scrollWidth);
    ck('W4g 折行后 .tx 不溢出自身', tx.scrollWidth <= tx.clientWidth + 1,
      tx.clientWidth + '/' + tx.scrollWidth);
    /* .tx 必须吃掉 .no 之外的宽度：overflow-wrap:anywhere 会把 min-content
       压到一个字符，若允许收缩就会被压成几十像素、长行逐字竖排（实测 36px
       宽 / 410px 高）。下界取 .ln 宽的一半，防「假通过」。 */
    var lnW = delLn.clientWidth;
    ck('W4h 折行后 .tx 占满剩余宽度（没有被压成窄条）',
      tx.clientWidth > lnW * 0.5, tx.clientWidth + ' / .ln ' + lnW);

    /* ---------- W6：偏好跨卡片生效 ---------- */
    convo().innerHTML = '';
    var wrap2 = await runTool(2, 'Shell', '执行命令', 'curl -s ' + ${JSON.stringify(LONG_TOKEN)}, {
      output: 'fetching…\n' + ${JSON.stringify(LONG_TOKEN)} + '\ndone'
    });
    var io2 = wrap2.querySelector('.io');
    ck('W6a 新卡片继承上一步的换行偏好（data-wrap="true"）',
      io2.getAttribute('data-wrap') === 'true', io2.getAttribute('data-wrap'));
    ck('W6b 新卡片按钮 data-on="true"',
      io2.querySelector('.io-wrap').getAttribute('data-on') === 'true',
      io2.querySelector('.io-wrap').getAttribute('data-on'));

    /* ---------- W8：输出的超长无空格串也折 ---------- */
    var sec2 = outSecOf(wrap2);
    var tx2 = sec2.querySelectorAll('.ln .tx')[1];
    ck('W8a 输出段折行后无横向溢出',
      sec2.clientWidth > 0 && sec2.scrollWidth <= sec2.clientWidth + 1,
      sec2.clientWidth + '/' + sec2.scrollWidth);
    ck('W8b 超长无空格串所在的 .tx 不溢出自身',
      !!tx2 && tx2.scrollWidth <= tx2.clientWidth + 1,
      tx2 ? tx2.clientWidth + '/' + tx2.scrollWidth : '(none)');

    /* ---------- W5：再点一次 → 回到横滚 ---------- */
    ck('W5a 再点到换行按钮', clickWrap(io2), 'click');
    await sleep(80);
    ck('W5b data-wrap 切回 false', io2.getAttribute('data-wrap') === 'false',
      io2.getAttribute('data-wrap'));
    ck('W5c white-space 切回 pre',
      getComputedStyle(sec2.querySelectorAll('.ln .tx')[1]).whiteSpace === 'pre',
      getComputedStyle(sec2.querySelectorAll('.ln .tx')[1]).whiteSpace);
    ck('W5d 段内重新出现横向溢出',
      sec2.scrollWidth > sec2.clientWidth + 1,
      sec2.clientWidth + '/' + sec2.scrollWidth);

    out.push('SUMMARY total=' + out.length + ' fail=' + fails);
    var pre = document.createElement('pre');
    pre.id = 'RESULT-BLOCK';
    pre.textContent = out.join('\n');
    document.body.appendChild(pre);
  }

  window.addEventListener('load', function(){
    run().catch(function(e){
      var st = (e && e.stack) ? e.stack : String(e);
      var pre = document.createElement('pre');
      pre.id = 'RESULT-BLOCK';
      pre.textContent = (out.length ? out.join('\n') + '\n' : '') +
        'RESULT FAIL 测试脚本抛错 :: ' + st;
      document.body.appendChild(pre);
    });
  });
})();
`;

const page = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><title>verify-io-wrap</title>
<style>${CSS}</style></head>
<body data-run="false">
${BODY}
<script>window.__sent=[];
window.acquireVsCodeApi=function(){return{postMessage:function(m){window.__sent.push(m);}};};</script>
<script>${JS}</script>
<script>${TEST}</script>
</body></html>`;

const dir = path.join(os.tmpdir(), 'narnat-verify');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, 'verify-io-wrap.html');
fs.writeFileSync(file, page, 'utf8');

const candidates = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
];
const browser = candidates.find((p) => fs.existsSync(p));
if (!browser) {
  console.error('找不到 Edge/Chrome，无法跑真实 DOM 验收。页面已生成：' + file);
  process.exit(1);
}

const url = 'file:///' + file.replace(/\\/g, '/');
let dom = '';
try {
  dom = execFileSync(browser, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--user-data-dir=' + path.join(dir, 'profile-io-wrap'),
    '--window-size=760,900',
    '--virtual-time-budget=20000',
    '--dump-dom', url
  ], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], timeout: 180000 });
} catch (err) {
  console.error('浏览器执行失败：' + (err && err.message ? err.message : err));
  console.error('生成的页面：' + file);
  process.exit(1);
}

const block = /<pre id="RESULT-BLOCK">([\s\S]*?)<\/pre>/.exec(dom);
if (!block) {
  console.error('没拿到任何断言输出（页面可能没跑起来）：' + file);
  process.exit(1);
}
const lines = block[1]
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
  .split(/\r?\n/)
  .filter((l) => /^(RESULT|DIAG|SUMMARY) /.test(l));
if (!lines.length) {
  console.error('断言输出为空（页面可能没跑起来）：' + file);
  process.exit(1);
}
console.log(lines.join('\n'));
const fails = lines.filter((l) => l.indexOf('RESULT FAIL') === 0);
console.log(fails.length ? '验收失败 ' + fails.length + ' 项' : '验收全部通过');
process.exit(fails.length ? 2 : 0);
