/**
 * 把 host_flow_probe 录到的**真实宿主消息序列**原样回放进前端，
 * 断言最终会话列表里有没有「未保存的那条 A」。
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..', 'vscode-extension');
const html = fs.readFileSync(path.join(ROOT, 'design/ui-full.html'), 'utf8');
const CSS = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
const BODY = /<body[^>]*>([\s\S]*?)<script>/.exec(html)[1];
const JS = fs.readFileSync(path.join(ROOT, 'media', 'narnat.js'), 'utf8');
const SEQ = fs.readFileSync(path.join(__dirname, 'host_seq.json'), 'utf8');

const probe = `
window.__replay = async function(){
  function sleep(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
  function emit(m){ window.dispatchEvent(new MessageEvent('message', { data: m })); }
  function rows(){ return [].slice.call(document.querySelectorAll('#sessList .dw-item')); }
  function names(){ return rows().map(function(r){ return r.getAttribute('data-name'); }); }
  var out = [];

  REAL = true;
  body.setAttribute('data-real','true');

  // 起始：磁盘 4 条历史 + A（未保存、在跑）
  emit({ type:'initialize', params:{ version:'t', protocol:1,
    model:{current:'m',options:['m']}, thinking:{effort:'high',options:{high:'高'}},
    session:{ current:null, messages:[] }, workdir:'<t>', cid:'c1' } });
  await sleep(200);
  emit({ type:'session/list', params:{ current:null, sess:'', groups:[
    { label:'今天', sessions:[
      { name:'\\u0001unsaved:c1', time:'', count:2, children:[], cid:'c1', live:true, liveOnly:true },
      { name:'后台会话并发方案选型', time:'17:20', count:30, children:[] },
      { name:'试试你的工具好不好用 (2)', time:'16:40', count:12, children:[] },
      { name:'narnat agent 界面', time:'15:10', count:8, children:[] },
      { name:'试试你的工具好不好用 (3)', time:'14:02', count:5, children:[] }
    ] }
  ] } });
  await sleep(250);
  out.push('起点 行数=' + rows().length + ' 有A=' + (names().indexOf('\\u0001unsaved:c1') >= 0));

  // 回放宿主真实录到的序列
  var SEQ = ${SEQ};
  for (var i = 0; i < SEQ.length; i++) {
    emit(SEQ[i]);
    await sleep(150);
    out.push('  回放 #' + (i + 1) + ' ' + SEQ[i].type +
      ' → 行数=' + rows().length +
      ' 有A=' + (names().indexOf('\\u0001unsaved:c1') >= 0));
  }
  await sleep(300);
  out.push('终局 行数=' + rows().length);
  out.push('终局 行名=' + JSON.stringify(names()));
  out.push('终局 有A=' + (names().indexOf('\\u0001unsaved:c1') >= 0));
  return out;
};
`;

const lastClose = JS.lastIndexOf('})();');
const injected = JS.slice(0, lastClose) + probe + '\n' + JS.slice(lastClose);
const page = '<!DOCTYPE html><html><head><meta charset="utf-8"><style>' + CSS +
  '</style></head><body data-run="false">' + BODY +
  '<script>window.__sent=[];window.acquireVsCodeApi=function(){return{postMessage:function(m){window.__sent.push(m);}};};</script>' +
  '<script>window.__replay().then(function(lines){' +
  'var pre=document.createElement("pre");pre.id="R";pre.textContent=lines.join("\\n");document.body.appendChild(pre);' +
  '},function(e){var pre=document.createElement("pre");pre.id="R";pre.textContent="ERR: "+(e&&e.stack||e);document.body.appendChild(pre);});' +
  '</script></body></html>';

const tmp = path.join(__dirname, '_replay.html');
fs.writeFileSync(tmp, page, 'utf8');

const runner = `
const { execFileSync } = require('child_process');
const dom = execFileSync(process.argv[2], ['--headless=new','--disable-gpu','--no-sandbox',
  '--virtual-time-budget=20000','--dump-dom', process.argv[3]], {encoding:'utf8', timeout:240000});
const m = /<pre id="R">([\\s\\S]*?)<\\/pre>/.exec(dom);
if (m) {
  console.log(m[1].replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&'));
} else {
  console.log('(无 pre) DOM 长度=' + dom.length);
  const i = dom.indexOf('sessList');
  console.log('sessList 附近: ' + JSON.stringify(dom.slice(Math.max(0,i-100), i + 400)));
}
`;
const rf = path.join(__dirname, '_replay_run.js');
fs.writeFileSync(rf, runner, 'utf8');

const browser = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => fs.existsSync(p));
console.log(execFileSync('node', [rf, browser, tmp], { encoding: 'utf8', timeout: 300000 }));
