/**
 * 验收 P03「前端会话状态显示（照抄 dsh）+ 切回后台会话看完整过程」。
 *
 * 覆盖任务书 ③ 里的 a) b) c) 三组，外加两块同样属于 P03 的行为：
 *   · 后台会话的事件不许混进当前对话区（sess 路由 + 4000 条上限 + 丢弃计数）
 *   · 切回后台会话走 sessionHistory{params.sess} 而不是 sessionSwitch，
 *     重画后把攒下来的过程按顺序重放出来
 *
 * 做法照抄同目录 scripts/verify-session-sync.js：把 design/ui-full.html 的
 * <style>/<body> 与 media/narnat.js 拼成一张独立页面，用 headless Edge
 * --dump-dom 跑完取 #RESULT 里的文本。断言全部走真实渲染路径
 * （window.dispatchEvent(new MessageEvent('message', {data})），
 * 不另抄一份渲染逻辑，也不 mock 内部函数）。
 *
 * 前置：先跑过 `node scripts/sync-ui.js`（本脚本读的是 media/narnat.js，
 * 也就是**产物**，而不是只改了源却没生成的情况 —— 那正是要防的一种事故）。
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
  function sleep(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
  function emit(m){ window.dispatchEvent(new MessageEvent('message', { data: m })); }
  function $(sel){ return document.querySelector(sel); }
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
  function slotOf(name){
    var r = row(name);
    if (!r) return null;
    return r.querySelector('.slot');
  }
  function slotHtml(name){
    var s = slotOf(name);
    return s ? s.innerHTML : '(没有这一行或没有 .slot)';
  }
  function slotHasState(name){
    var s = slotOf(name);
    return !!s && s.querySelector('[data-state]') !== null;
  }
  function slotState(name){
    var s = slotOf(name);
    if (!s) return '(没有这一行)';
    var el = s.querySelector('[data-state]');
    return el ? el.getAttribute('data-state') : '(无)';
  }
  function slotWords(name){
    var s = slotOf(name);
    return s ? (s.textContent || '').trim() : '(没有这一行)';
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

  /* 建页时的起点：一次握手 + 一份会话列表（alpha 有一个子会话 kid，beta 无子会话） */
  function init(){
    emit({ type: 'initialize', params: {
      version: 't', protocol: 1,
      model: { current: 'm1', options: ['m1'] },
      thinking: { effort: 'high', options: { high: '高' } },
      session: { current: 'alpha', messages: [] }
    } });
    emit({ type: 'session/list', params: {
      current: 'alpha', isChild: false,
      groups: [{ sessions: [
        { name: 'alpha', time: '10:00', count: 2, children: [{ name: 'kid', time: '09:00' }] },
        { name: 'beta', time: '09:30', count: 1, children: [] }
      ] }]
    } });
  }

  async function run(){
    init();
    await sleep(200);

    /* ================= 0. 起点 ================= */
    ck('0 起点：进入真实态、CUR=alpha、列表两行都在',
      st().real === true && st().CUR === 'alpha' && !!row('alpha') && !!row('beta'),
      'real=' + st().real + ' CUR=' + JSON.stringify(st().CUR) +
      ' rows=' + rows().length);

    /* ================= a) sessionStatuses 的四态优先级（函数级） =============
       按任务书原文的入参逐条给：waiting > running > done|error > idle。 */
    var ss = window.__narnatSessionStatuses;
    ck('a0 sessionStatuses 已挂到 window（校验入口存在）', typeof ss === 'function',
      typeof ss);
    if (typeof ss === 'function') {
      ck('a1 {waiting,running} → waiting',
        ss({ waiting: true, running: true }) === 'waiting', ss({ waiting: true, running: true }));
      ck('a2 {running,done} → running',
        ss({ running: true, done: true }) === 'running', ss({ running: true, done: true }));
      ck('a3 {done} → done',
        ss({ done: true }) === 'done', ss({ done: true }));
      ck('a4 全 false → idle',
        ss({}) === 'idle' && ss({ waiting: false, running: false, done: false, error: false }) === 'idle',
        ss({}) + '/' + ss({ waiting: false, running: false, done: false, error: false }));
      ck('a5 {error} → error；{waiting,error} → waiting（提醒优先于出错）',
        ss({ error: true }) === 'error' && ss({ waiting: true, error: true }) === 'waiting',
        ss({ error: true }) + '/' + ss({ waiting: true, error: true }));
    }

    /* ================= b) 状态点的渲染（四态 + 子会话行 + 无障碍） ============= */
    emit({ type: 'bg/status', params: {
      current: 'alpha', activeCount: 2,
      items: [
        { sess: 'alpha', status: 'running', turnActive: true },
        { sess: 'beta', status: 'done', turnActive: false }
      ]
    } });
    await sleep(120);

    ck('b1 running：槽里有 <svg 且 data-state="ongoing"',
      has(slotHtml('alpha'), '<svg') && has(slotHtml('alpha'), 'data-state="ongoing"'),
      slotHtml('alpha'));
    ck('b2 running：SVG 是 8 个 2px 方块、aria-hidden、状态词「后台运行中」',
      (row('alpha').querySelectorAll('.slot svg rect').length === 8) &&
      has(slotHtml('alpha'), 'aria-hidden="true"') &&
      slotWords('alpha') === '后台运行中',
      'rect=' + row('alpha').querySelectorAll('.slot svg rect').length +
      ' words=' + JSON.stringify(slotWords('alpha')));
    ck('b3 done：绿色静态点（data-state="done"，没画 svg）+ 状态词「后台已完成」',
      slotState('beta') === 'done' && !has(slotHtml('beta'), '<svg') &&
      slotWords('beta') === '后台已完成',
      slotState('beta') + ' / ' + slotWords('beta'));
    ck('b4 状态点在会话名之前（.slot 是 .dw-item 的第一个子节点）',
      row('alpha').firstElementChild &&
      row('alpha').firstElementChild.className === 'slot',
      row('alpha').firstElementChild && row('alpha').firstElementChild.className);

    /* waiting（增量形态）—— 视觉在 dsh 里叫 warning（琥珀那一档） */
    emit({ type: 'bg/status', params: { sess: 'beta', status: 'waiting', turnActive: false } });
    await sleep(120);
    ck('b5 waiting：琥珀点 data-state="warning" + 状态词「等待确认」',
      slotState('beta') === 'warning' && slotWords('beta') === '等待确认',
      slotState('beta') + ' / ' + slotWords('beta'));

    /* error */
    emit({ type: 'bg/status', params: { sess: 'beta', status: 'error', turnActive: false } });
    await sleep(120);
    ck('b6 error：红点 data-state="error" + 状态词「出错」',
      slotState('beta') === 'error' && slotWords('beta') === '出错',
      slotState('beta') + ' / ' + slotWords('beta'));

    /* idle：槽位仍在、里面什么都不画 */
    emit({ type: 'bg/status', params: { sess: 'beta', status: 'idle', turnActive: false } });
    await sleep(120);
    ck('b7 idle：槽位保留但**不含**任何 data-state 元素、也没有状态词',
      !!slotOf('beta') && !slotHasState('beta') && slotWords('beta') === '' &&
      slotHtml('beta') === '',
      'html=' + JSON.stringify(slotHtml('beta')) + ' words=' + JSON.stringify(slotWords('beta')));

    /* 优先级走到 DOM：status=done 但 turnActive=true → 显示 running 而不是 done */
    emit({ type: 'bg/status', params: {
      current: 'beta', activeCount: 1,
      items: [{ sess: 'beta', status: 'done', turnActive: true }]
    } });
    await sleep(120);
    ck('b8 同时 done 与 turnActive → 行上显示 running（不是绿点）',
      slotState('beta') === 'ongoing' && !has(slotHtml('beta'), 'data-state="done"'),
      slotState('beta'));

    /* 子会话行（.dw-sub）也要有状态槽：先把 alpha 的分支展开 */
    var br = row('alpha').querySelector('.br');
    ck('b9 alpha 行有分支标记可展开', !!br, br && br.textContent);
    if (br) {
      br.click();
      await sleep(120);
      emit({ type: 'bg/status', params: { sess: 'alpha/kid', status: 'waiting', turnActive: false } });
      await sleep(120);
      var kidRow = row('alpha/kid');
      ck('b10 子会话行存在且有状态槽（dw-sub 缩进行）',
        !!kidRow && kidRow.className.indexOf('dw-sub') >= 0 && !!slotOf('alpha/kid'),
        kidRow && kidRow.className);
      ck('b11 子会话行的状态点是 data-state="warning" + 状态词「等待确认」',
        slotState('alpha/kid') === 'warning' && slotWords('alpha/kid') === '等待确认',
        slotState('alpha/kid') + ' / ' + slotWords('alpha/kid'));
    }

    /* ================= c) done 的清除：切进去就不再显示绿点 ================= */
    emit({ type: 'bg/status', params: {
      current: 'alpha', activeCount: 1,
      items: [{ sess: 'beta', status: 'done', turnActive: false }]
    } });
    await sleep(120);
    ck('c0 起点：beta 是 done（绿点）',
      slotState('beta') === 'done', slotState('beta'));

    /* 【缺陷 2 的核心断言】done 的会话在池里**还有一条活连接**（跑完了但进程
       还在、内容只在它内存里），点它必须走 peek 而不是 sessionSwitch：
       sessionSwitch 打给主连接 / 只用磁盘历史，而未到自动保存阈值的会话
       轮末不写文件 —— 用户点进去看到的是空白对话区。 */
    var nSwitch0 = posts('sessionSwitch').length;
    var nHistDone = posts('sessionHistory').length;
    row('beta').click();
    await sleep(150);
    var peekDone = lastPost('sessionHistory');
    ck('c1 done 的会话（池里有活连接）点它 → 发 sessionHistory{sess:beta,mode:peek}',
      posts('sessionHistory').length === nHistDone + 1 && peekDone &&
      peekDone.params.sess === 'beta' && peekDone.params.mode === 'peek',
      'hist=' + JSON.stringify(peekDone && peekDone.params));
    ck('c1b done 的会话点它 → **不发** sessionSwitch（否则只能拿到磁盘历史 = 空白）',
      posts('sessionSwitch').length === nSwitch0,
      'switch 增量=' + (posts('sessionSwitch').length - nSwitch0));

    emit({ type: 'history/result', params: {
      messages: [ { role: 'user', text: '后台跑完的那句提问' },
                  { role: 'assistant', text: '后台跑完的那段回答' } ],
      hasMore: false, before: 0, total: 2
    } });
    await sleep(300);
    ck('c2 done 会话的 peek 回执到了就整块重画：CUR=beta、内存里的内容画出来了',
      st().CUR === 'beta' && has(convoText(), '后台跑完的那段回答'),
      'CUR=' + JSON.stringify(st().CUR) + ' 内容=' + has(convoText(), '后台跑完的那段回答'));
    ck('c2b 切进 beta 之后重绘列表：该行不再有绿点（槽里没有任何 data-state）',
      !slotHasState('beta'),
      'state=' + slotState('beta'));
    ck('c3 BG_STATUS 里 beta 的记录被清掉（你回来看了，提醒消失）',
      st().bg.status.beta === undefined,
      JSON.stringify(st().bg.status));

    /* error 同样是「池里有活连接」的一种（那一轮报错，但进程还在、内容还在
       内存里）：也必须走 peek，不能退回 sessionSwitch。 */
    emit({ type: 'bg/status', params: {
      current: 'beta', activeCount: 1,
      items: [{ sess: 'alpha', status: 'error', turnActive: false }]
    } });
    await sleep(120);
    var nSwitchErr = posts('sessionSwitch').length;
    var nHistErr = posts('sessionHistory').length;
    row('alpha').click();
    await sleep(150);
    ck('c4 error 的会话点它 → 同样走 peek（sessionHistory{sess:alpha}），不发 sessionSwitch',
      posts('sessionHistory').length === nHistErr + 1 &&
      lastPost('sessionHistory').params.sess === 'alpha' &&
      posts('sessionSwitch').length === nSwitchErr,
      'hist=' + JSON.stringify(lastPost('sessionHistory') && lastPost('sessionHistory').params) +
      ' switch 增量=' + (posts('sessionSwitch').length - nSwitchErr));
    emit({ type: 'history/result', params: { ok: false, error: '读不到这个会话' } });
    await sleep(200);
    ck('c5 peek 失败（进程没了/读不到）→ 退回 sessionSwitch，点了不会没反应',
      posts('sessionSwitch').length === nSwitchErr + 1 &&
      lastPost('sessionSwitch').params.name === 'alpha' &&
      st().bg.pendingPeek === '',
      'switch 增量=' + (posts('sessionSwitch').length - nSwitchErr) +
      ' pendingPeek=' + JSON.stringify(st().bg.pendingPeek));

    /* 那条 fallback 的 sessionSwitch 也要有回执落地，否则 pendingSwitchTo 一直占着
       alpha，下面 c6 再点同一个名字会被「正在切过去」挡住（不算 bug，是防连点） */
    emit({ type: 'session/result', params: {
      action: 'sessionSwitch', current: 'alpha', messages: [], isChild: false, messageCount: 0
    } });
    await sleep(200);

    /* 表里没有记录的会话（= 池里没有它的连接，状态 idle 不入表）仍走老路径 */
    emit({ type: 'bg/status', params: { sess: 'alpha', status: 'idle', turnActive: false } });
    await sleep(120);
    var nSwitchIdle = posts('sessionSwitch').length;
    var nHistIdle = posts('sessionHistory').length;
    row('alpha').click();
    await sleep(150);
    ck('c6 表里没记录（池里没有连接）的会话 → 走原来的 sessionSwitch，不发 peek',
      posts('sessionSwitch').length === nSwitchIdle + 1 &&
      posts('sessionHistory').length === nHistIdle,
      'switch 增量=' + (posts('sessionSwitch').length - nSwitchIdle) +
      ' hist 增量=' + (posts('sessionHistory').length - nHistIdle));

    /* 收尾：把界面切回 beta —— 后面 d) 段的前提是「CUR=beta，alpha 在后台跑」 */
    emit({ type: 'session/result', params: {
      action: 'sessionSwitch', current: 'beta', messages: [], isChild: false, messageCount: 0
    } });
    await sleep(200);
    ck('c7 收尾：界面回到 beta（CUR=beta）',
      st().CUR === 'beta', 'CUR=' + JSON.stringify(st().CUR));

    /* ================= d) 后台事件不混进当前对话区 + 切回时重放 ============== */
    /* beta 是 CUR；alpha 变成一个「在后台跑」的会话 */
    emit({ type: 'bg/status', params: {
      current: 'beta', activeCount: 1,
      items: [{ sess: 'alpha', status: 'running', turnActive: true }]
    } });
    await sleep(120);
    ck('d0 alpha 显示 runnning 的追逐动画、beta 空闲无状态',
      slotState('alpha') === 'ongoing' && !slotHasState('beta'),
      slotState('alpha') + ' / ' + slotState('beta'));

    var convo0 = convoText();
    emit({ type: 'stream/delta', params: { sess: 'alpha', text: '后台正文片段甲' } });
    emit({ type: 'tool/call', params: { sess: 'alpha', id: 't1', name: 'Shell',
      label: '执行命令', arguments: { command: 'ls' } } });
    emit({ type: 'tool/result', params: { sess: 'alpha', id: 't1', ok: true, output: '执行结果乙' } });
    emit({ type: 'notice', params: { sess: 'alpha', text: '后台须知丙' } });
    emit({ type: 'todo/update', params: { sess: 'alpha', todos: [] } });   // 同族但不攒：丢弃
    await sleep(200);
    ck('d1 别的会话的事件一条都没渲染进当前对话区',
      !has(convoText(), '后台正文片段甲') && !has(convoText(), '执行结果乙') &&
      !has(convoText(), '后台须知丙'),
      'convo 增量=' + (convoText().length - convo0.length));
    ck('d2 四条该攒的进了 BG_FEED.alpha，todo/update 没进（只丢不攒）',
      st().bg.feed.alpha === 4, JSON.stringify(st().bg.feed));

    /* 点回后台会话：不发 sessionSwitch，发 sessionHistory{sess} */
    var nSwitch1 = posts('sessionSwitch').length;
    var nHist0 = posts('sessionHistory').length;
    row('alpha').click();
    await sleep(150);
    var hist = lastPost('sessionHistory');
    ck('d3 点正在后台跑的会话 → 发 sessionHistory，params.sess=目标名',
      posts('sessionHistory').length === nHist0 + 1 && hist &&
      hist.params.sess === 'alpha' && hist.params.mode === 'peek',
      'hist=' + JSON.stringify(hist && hist.params));
    ck('d4 而且**不带 name**、也**没有**发 sessionSwitch（不打给主连接）',
      hist && !('name' in hist.params) && posts('sessionSwitch').length === nSwitch1,
      'hasName=' + (hist && ('name' in hist.params)) +
      ' switch 增量=' + (posts('sessionSwitch').length - nSwitch1));

    emit({ type: 'history/result', params: {
      messages: [ { role: 'user', text: '用户问了一句' },
                  { role: 'assistant', text: '历史回答丁' } ],
      hasMore: false, before: 0, total: 2
    } });
    await sleep(300);
    ck('d5 回执到了就整块重画：CUR=alpha、历史正文画出来了',
      st().CUR === 'alpha' && has(convoText(), '用户问了一句') && has(convoText(), '历史回答丁'),
      'CUR=' + JSON.stringify(st().CUR) + ' 历史=' + has(convoText(), '历史回答丁'));
    ck('d6 先插一条「后台运行期间的进度」说明行',
      has(convoText(), '后台运行期间的进度'), 'convo 含说明行=' + has(convoText(), '后台运行期间的进度'));
    ck('d7 攒下来的过程按顺序重放：正文 / 工具输出 / 通知都回来了',
      has(convoText(), '后台正文片段甲') && has(convoText(), '执行结果乙') &&
      has(convoText(), '后台须知丙'),
      '甲=' + has(convoText(), '后台正文片段甲') +
      ' 乙=' + has(convoText(), '执行结果乙') +
      ' 丙=' + has(convoText(), '后台须知丙'));
    ck('d8 说明行在重放内容之前',
      convoText().indexOf('后台运行期间的进度') < convoText().indexOf('后台正文片段甲'),
      'i1=' + convoText().indexOf('后台运行期间的进度') +
      ' i2=' + convoText().indexOf('后台正文片段甲'));
    ck('d9 重放完清空缓冲与 peek 标记（不会重复播）',
      st().bg.feed.alpha === undefined && st().bg.pendingPeek === '',
      'feed=' + JSON.stringify(st().bg.feed) + ' pendingPeek=' + JSON.stringify(st().bg.pendingPeek));

    /* 偷看态的请求必须带 sess：否则这句话会被宿主打进上一个会话的上下文 */
    var nChat0 = posts('chat').length;
    document.getElementById('input').value = '偷看之后说的一句话';
    document.getElementById('sendBtn').click();
    await sleep(150);
    var chatMsg = posts('chat')[posts('chat').length - 1];
    ck('d9b 偷看态下发出去的 chat 带 params.sess=当前显示的会话',
      posts('chat').length === nChat0 + 1 && chatMsg && chatMsg.params.sess === 'alpha',
      'chat=' + JSON.stringify(chatMsg && chatMsg.params).slice(0, 200));
    /* 收尾：让界面回到空闲（sendChat 会先乐观进运行态），不影响后面的用例 */
    emit({ type: 'turn/end', params: { sess: 'alpha', reason: 'done' } });
    await sleep(150);

    /* sess 为空串 / 等于 CUR → 必须仍走原来的渲染路径 */
    emit({ type: 'stream/delta', params: { sess: '', text: '游离态正文戊' } });
    await sleep(100);
    ck('d10 sess === 空串 → 照原样渲染进当前对话区',
      has(convoText(), '游离态正文戊'), 'has=' + has(convoText(), '游离态正文戊'));
    emit({ type: 'stream/delta', params: { sess: 'alpha', text: '当前会话正文己' } });
    await sleep(100);
    ck('d11 sess === CUR → 照原样渲染进当前对话区',
      st().CUR === 'alpha' && has(convoText(), '当前会话正文己'),
      'CUR=' + JSON.stringify(st().CUR) + ' has=' + has(convoText(), '当前会话正文己'));
    emit({ type: 'stream/delta', params: { text: '没有 sess 字段的正文庚' } });
    await sleep(100);
    ck('d12 完全没有 sess 字段（老后端）→ 仍走原路径',
      has(convoText(), '没有 sess 字段的正文庚'),
      'has=' + has(convoText(), '没有 sess 字段的正文庚'));

    /* ================= e) 4000 条上限 + 丢弃计数 + 警告文案 ============== */
    emit({ type: 'session/result', params: {
      action: 'sessionSwitch', current: 'beta', messages: [], isChild: false, messageCount: 0
    } });
    await sleep(200);
    emit({ type: 'bg/status', params: {
      current: 'beta', activeCount: 1,
      items: [{ sess: 'alpha', status: 'running', turnActive: true }]
    } });
    await sleep(120);
    for (var i = 0; i < 4005; i++) {
      emit({ type: 'stats', params: { sess: 'alpha' } });
    }
    await sleep(300);
    ck('e1 每会话上限 4000 条：攒下的正好 4000，被丢掉 5 条',
      st().bg.feed.alpha === 4000 && st().bg.dropped.alpha === 5,
      'feed=' + st().bg.feed.alpha + ' dropped=' + st().bg.dropped.alpha);
    row('alpha').click();
    await sleep(150);
    emit({ type: 'history/result', params: { messages: [], hasMore: false, before: 0, total: 0 } });
    await sleep(400);
    ck('e2 重放后补一条「⚠ 后台期间有 5 段内容未能保留」',
      has(convoText(), '后台期间有 5 段内容未能保留'),
      'has=' + has(convoText(), '后台期间有 5 段内容未能保留'));
    ck('e3 丢弃计数重放完清零',
      st().bg.dropped.alpha === undefined && st().bg.feed.alpha === undefined,
      JSON.stringify(st().bg.dropped) + ' / ' + JSON.stringify(st().bg.feed));

    /* ================= f) 读不到时的兜底：退回 sessionSwitch ============== */
    emit({ type: 'bg/status', params: {
      current: 'alpha', activeCount: 1,
      items: [{ sess: 'beta', status: 'running', turnActive: true }]
    } });
    await sleep(120);
    var nSwitch2 = posts('sessionSwitch').length;
    var nHist2 = posts('sessionHistory').length;
    row('beta').click();
    await sleep(150);
    ck('f1 点后台运行中的 beta → 先尝试 peek（发 sessionHistory{sess:beta}）',
      posts('sessionHistory').length === nHist2 + 1 &&
      lastPost('sessionHistory').params.sess === 'beta',
      'hist 增量=' + (posts('sessionHistory').length - nHist2) +
      ' params=' + JSON.stringify(lastPost('sessionHistory') && lastPost('sessionHistory').params));
    emit({ type: 'history/result', params: { ok: false, error: '后端不支持按会话取历史' } });
    await sleep(200);
    ck('f2 peek 失败 → 退回原来的 sessionSwitch（点了不能没反应）',
      posts('sessionSwitch').length === nSwitch2 + 1 &&
      lastPost('sessionSwitch').params.name === 'beta' &&
      st().bg.pendingPeek === '',
      'switch 增量=' + (posts('sessionSwitch').length - nSwitch2) +
      ' pendingPeek=' + JSON.stringify(st().bg.pendingPeek));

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

const page = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>verify-bg-status</title>
<style>${CSS}</style></head><body data-run="false">${BODY}
<script>window.__sent=[];
window.acquireVsCodeApi=function(){return{postMessage:function(m){window.__sent.push(m);}};};</script>
<script>${JS}</script><script>${TEST}</script></body></html>`;

const dir = path.join(os.tmpdir(), 'narnat-verify-bgstatus');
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
