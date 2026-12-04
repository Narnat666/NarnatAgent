const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..', 'vscode-extension');
const html = fs.readFileSync(path.join(ROOT, 'design/ui-full.html'), 'utf8');
const CSS = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
const BODY = /<body[^>]*>([\s\S]*?)<script>/.exec(html)[1];
const JS = fs.readFileSync(path.join(ROOT, 'media/narnat.js'), 'utf8');

const probe = `
window.__p08 = async function(){
  function sleep(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
  function emit(m){ window.dispatchEvent(new MessageEvent('message', { data: m })); }
  function rows(){ return [].slice.call(document.querySelectorAll('#sessList .dw-item')); }
  function rowByName(n){
    return rows().filter(function(r){ return r.getAttribute('data-name') === n; })[0] || null;
  }
  function dotOf(row){
    if (!row) return null;
    var slot = row.querySelector('.slot');
    var d = slot ? slot.querySelector('[data-state]') : null;
    return d ? d.getAttribute('data-state') : null;
  }
  var out = [];

  REAL = true;
  body.setAttribute('data-real','true');
  emit({ type:'initialize', params:{ version:'t', protocol:1,
    model:{current:'x',options:['x']}, thinking:{effort:'high',options:{high:'高'}},
    goal:{enabled:false,maxRounds:10}, plugins:[],
    session:{ current:null, messages:[] }, workdir:'<t>' } });
  await sleep(200);

  // ---- 场景 1：磁盘空 + 一条未命名活连接 ----
  emit({ type:'session/list', params:{ current:null, groups:[], items:[] } });
  await sleep(100);
  emit({ type:'session/list', params:{ current:null, groups:[
    { label:'今天', sessions:[
      { name:'\\u0001unsaved:c1', time:'', count:3, children:[], cid:'c1', live:true, liveOnly:true }
    ] }
  ] } });
  await sleep(250);
  var r1 = rowByName('\\u0001unsaved:c1');
  out.push('S1-A 未保存行存在: ' + !!r1);
  out.push('S1-B 显示文案: ' + JSON.stringify(r1 ? (r1.querySelector('.n') || {}).textContent : null));

  // ---- 场景 2：未命名连接 running → 应该显示蓝点 ----
  emit({ type:'bg/status', params:{ current:'', activeCount:1,
    items:[ { sess:'', cid:'c1', status:'running', turnActive:true } ] } });
  await sleep(200);
  out.push('S2 空串 sess + cid 匹配到的状态点: ' + dotOf(rowByName('\\u0001unsaved:c1')));

  // ---- 场景 3：绿点 + 真实点击那条行 + 再来一次全量快照 ----
  emit({ type:'session/list', params:{ current:'alpha', groups:[
    { label:'今天', sessions:[
      { name:'alpha', time:'10:00', count:5, children:[], cid:'c1', live:true }
    ] }
  ] } });
  await sleep(200);
  emit({ type:'bg/status', params:{ current:'alpha', activeCount:1,
    items:[ { sess:'alpha', cid:'c1', status:'done', turnActive:false } ] } });
  await sleep(200);
  out.push('S3-A 打开前 alpha 状态点: ' + dotOf(rowByName('alpha')));

  // 真实点击：点那一行（会走 peek 或 switch），然后注入 history/result 让 peek 收口
  var sentBefore = (window.__sent || []).length;
  var rowA = rowByName('alpha');
  rowA.click();
  await sleep(200);
  var sent = (window.__sent || []).slice(sentBefore);
  out.push('S3-B 点击发出的请求: ' + JSON.stringify(sent.map(function(m){
    return { type: m.type, cid: m.params && m.params.cid, mode: m.params && m.params.mode };
  })));
  // 宿主侧：markSeen → 池子 done→idle → 推 idle 增量（真实宿主会这么做）
  emit({ type:'bg/status', params:{ sess:'alpha', cid:'c1', status:'idle',
    turnActive:false, activeCount:1 } });
  // 同时把 peek 的回执补上（真实宿主会回 history/result）
  emit({ type:'history/result', params:{ cid:'c1', sess:'alpha', messages:[
    { role:'user', text:'问一句' }, { role:'assistant', text:'答一句' } ],
    hasMore:false, before:0, total:2 } });
  await sleep(300);
  out.push('S3-C 点过后 alpha 状态点: ' + dotOf(rowByName('alpha')));
  out.push('S3-C2 诊断 seen=' + JSON.stringify((window.__narnatState() || {}).bg || {}));

  // 关键：陈旧的 done 全量快照又来了（模拟 sendBgSnapshot 在路上）
  emit({ type:'bg/status', params:{ current:'alpha', activeCount:1,
    items:[ { sess:'alpha', cid:'c1', status:'done', turnActive:false } ] } });
  await sleep(250);
  out.push('S3-D 陈旧 done 快照后 alpha 状态点: ' + dotOf(rowByName('alpha')));

  // 再跑一轮 → 应该重新亮绿点（不能变成"永不提醒"）
  emit({ type:'bg/status', params:{ sess:'alpha', cid:'c1', status:'running',
    turnActive:true, activeCount:1 } });
  await sleep(150);
  emit({ type:'bg/status', params:{ sess:'alpha', cid:'c1', status:'done',
    turnActive:false, activeCount:1 } });
  await sleep(200);
  out.push('S3-E 下一轮跑完再提醒: ' + dotOf(rowByName('alpha')));

  // ---- 场景 4：两条未保存会话同时存在，各自状态独立 ----
  emit({ type:'session/list', params:{ current:null, groups:[
    { label:'今天', sessions:[
      { name:'\\u0001unsaved:c1', time:'', count:2, children:[], cid:'c1', live:true, liveOnly:true },
      { name:'\\u0001unsaved:c2', time:'', count:4, children:[], cid:'c2', live:true, liveOnly:true }
    ] }
  ] } });
  await sleep(200);
  emit({ type:'bg/status', params:{ current:'', activeCount:2, items:[
    { sess:'', cid:'c1', status:'done',    turnActive:false },
    { sess:'', cid:'c2', status:'running', turnActive:true }
  ] } });
  await sleep(250);
  out.push('S4-A 行数: ' + rows().length +
    ' c1点=' + dotOf(rowByName('\\u0001unsaved:c1')) +
    ' c2点=' + dotOf(rowByName('\\u0001unsaved:c2')));

  // 点 c1 看过 → 只该清 c1，c2 的蓝点不受影响
  var n4 = (window.__sent || []).length;
  rowByName('\\u0001unsaved:c1').click();
  await sleep(200);
  out.push('S4-B c1 点击请求: ' + JSON.stringify(
    (window.__sent || []).slice(n4).map(function(m){
      return { type: m.type, cid: m.params && m.params.cid };
    })));
  emit({ type:'bg/status', params:{ sess:'', cid:'c1', status:'idle', turnActive:false, activeCount:2 } });
  emit({ type:'history/result', params:{ cid:'c1', sess:'', messages:[
    { role:'user', text:'A 的问题' } ], hasMore:false, before:0, total:1 } });
  await sleep(300);
  emit({ type:'bg/status', params:{ current:'', activeCount:2, items:[
    { sess:'', cid:'c1', status:'done',    turnActive:false },
    { sess:'', cid:'c2', status:'running', turnActive:true }
  ] } });
  await sleep(250);
  out.push('S4-C 看过c1后（陈旧快照）: c1点=' + dotOf(rowByName('\\u0001unsaved:c1')) +
    ' c2点=' + dotOf(rowByName('\\u0001unsaved:c2')));

  // ---- 场景 5：宿主真实产出的 payload 原样喂进来（未保存 A 在跑 + 新对话 c2） ----
  emit({ type:'session/list', params:{ current:null, sess:'', groups:[
    { label:'今天', sessions:[
      { name:'\\u0001unsaved:c2', time:'', count:0, children:[], cid:'c2', live:true, liveOnly:true },
      { name:'\\u0001unsaved:c1', time:'', count:0, children:[], cid:'c1', live:true, liveOnly:true }
    ] }
  ] } });
  await sleep(250);
  out.push('S5-A 宿主 payload 后行数=' + rows().length +
    ' 各行=' + JSON.stringify(rows().map(function(r){
      return { name: r.getAttribute('data-name'), label: (r.querySelector('.n')||{}).textContent };
    })));
  // 再来一次（宿主新建对话会连发两条：refreshSessions + onMembersChanged 去抖各一条）
  emit({ type:'session/list', params:{ current:null, sess:'', groups:[
    { label:'今天', sessions:[
      { name:'\\u0001unsaved:c2', time:'', count:0, children:[], cid:'c2', live:true, liveOnly:true },
      { name:'\\u0001unsaved:c1', time:'', count:0, children:[], cid:'c1', live:true, liveOnly:true }
    ] }
  ] } });
  await sleep(250);
  out.push('S5-B 连发两条后行数=' + rows().length);

  // 再来一条 bg/status 全量快照（新建对话后宿主会发）
  emit({ type:'bg/status', params:{ current:null, activeCount:2, items:[
    { sess:'', cid:'c1', status:'running', turnActive:true },
    { sess:'', cid:'c2', status:'idle',    turnActive:false }
  ] } });
  await sleep(250);
  out.push('S5-C bg/status 快照后行数=' + rows().length +
    ' c1点=' + dotOf(rowByName('\\u0001unsaved:c1')));

  // initialize（面板重建/握手）会不会把列表冲掉
  emit({ type:'initialize', params:{ version:'t', protocol:1,
    model:{current:'x',options:['x']}, thinking:{effort:'high',options:{high:'高'}},
    session:{ current:null, messages:[] }, workdir:'<t>', cid:'c2' } });
  await sleep(300);
  out.push('S5-D initialize 之后行数=' + rows().length +
    '（initialize 不带 groups，SESS 不该被清空）');

  // ---- 场景 6：完全按宿主真实顺序重放（session/result → session/list → bg/status） ----
  // 宿主实测序列见 host_seq.json：这 3 条就是「点新建对话」期间 webview 收到的全部消息。
  // 前一条（S5-D）留下的空列表就当作被 initialize 清空后的状态。
  emit({ type:'session/result', params:{
    action:'sessionNew', current:null, messageCount:0, messages:[],
    sess:'', routedTo:'', cid:'c2'
  } });
  await sleep(200);
  emit({ type:'session/list', params:{ current:null, sess:'', groups:[
    { label:'今天', count:4, sessions:[
      { name:'\\u0001unsaved:c2', time:'', count:0, children:[], cid:'c2', live:true, liveOnly:true },
      { name:'\\u0001unsaved:c1', time:'', count:2, children:[], cid:'c1', live:true, liveOnly:true },
      { name:'后台会话并发方案选型', time:'17:20', count:30, children:[] },
      { name:'试试你的工具好不好用 (2)', time:'16:40', count:12, children:[] },
      { name:'narnat agent 界面', time:'15:10', count:8, children:[] },
      { name:'试试你的工具好不好用 (3)', time:'14:02', count:5, children:[] }
    ] }
  ] } });
  await sleep(250);
  emit({ type:'bg/status', params:{ current:null, activeCount:2, items:[
    { sess:'', cid:'c1', status:'running', turnActive:true },
    { sess:'', cid:'c2', status:'idle',    turnActive:false }
  ] } });
  await sleep(250);
  var finalNames = rows().map(function(r){ return r.getAttribute('data-name'); });
  out.push('S6 真实顺序重放后 行数=' + rows().length +
    ' 有A=' + (finalNames.indexOf('\\u0001unsaved:c1') >= 0));
  out.push('S6 行名=' + JSON.stringify(finalNames));
  out.push('S6 A 的状态点=' + dotOf(rowByName('\\u0001unsaved:c1')));

  // ---- 场景 7：session/list 失败（宿主 catch 里回 groups:[], error） ----
  // 修法前：SESS = [] → 列表全空（含 A）。修法后：保留旧行、只挂一行错误提示。
  emit({ type:'session/list', params:{ groups:[], current:null, isChild:false,
    error:'读取会话列表失败：timeout', sess:'', cid:'c2' } });
  await sleep(300);
  var afterErr = rows().map(function(r){ return r.getAttribute('data-name'); });
  out.push('S7 失败回执后 行数=' + rows().length +
    ' 有A=' + (afterErr.indexOf('\\u0001unsaved:c1') >= 0) +
    ' （修法前应为 0）');

  return out;
};
window.__ready = window.__p08();
`;

const lastClose = JS.lastIndexOf('})();');
if (lastClose < 0) { console.error('找不到 IIFE 结尾'); process.exit(1); }
const injected = JS.slice(0, lastClose) + probe + '\n' + JS.slice(lastClose);
const page = '<!DOCTYPE html><html><head><meta charset="utf-8"><style>' + CSS +
  '</style></head><body data-run="false">' + BODY +
  '<script>window.__sent=[];window.acquireVsCodeApi=function(){return{postMessage:function(m){window.__sent.push(m);}};};</script>' +
  '<script>' + injected + '</script></body></html>';
const tmp = path.join(ROOT, 'shots', '_p08_probe.html');
fs.mkdirSync(path.join(ROOT, 'shots'), { recursive: true });
fs.writeFileSync(tmp, page, 'utf8');

const browser = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => fs.existsSync(p));
if (!browser) { console.error('找不到 msedge.exe'); process.exit(1); }

const runner = `
const { execFileSync } = require('child_process');
const out = execFileSync(process.argv[2], ['--headless=new','--disable-gpu','--no-sandbox',
  '--virtual-time-budget=25000','--dump-dom', process.argv[3]], {encoding:'utf8', timeout:180000});
const m = /<pre id="P08">([\\s\\S]*?)<\\/pre>/.exec(out);
if (!m) { console.log('(没拿到结果) DOM=' + out.length); }
else console.log(m[1].replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&'));
`;
const rfile = path.join(ROOT, 'shots', '_p08_run.js');
fs.writeFileSync(rfile, runner, 'utf8');

const probeHtml = page.replace('window.__ready = window.__p08();',
  'window.__p08().then(function(lines){' +
  ' var pre = document.createElement("pre"); pre.id="P08";' +
  ' pre.textContent = lines.join("\\n"); document.body.appendChild(pre);' +
  ' }, function(e){ var pre=document.createElement("pre"); pre.id="P08";' +
  ' pre.textContent = "ERR: " + (e && e.stack ? e.stack : e); document.body.appendChild(pre); });');
fs.writeFileSync(tmp, probeHtml, 'utf8');

const dom = execFileSync('node', [rfile, browser.trim(), tmp], { encoding: 'utf8', timeout: 240000 });
console.log(dom);
