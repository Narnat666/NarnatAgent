'use strict';

const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getHtml } = require('./webview');
const { RpcClient } = require('./rpc-client');
/**
 * 连接池：一个会话一条后端进程（最多 MAX_BG 条）。
 *
 * 这里是**唯一**构造 RpcClient 的地方（在 bg-pool.js 里）：单连接时代
 * startRpc 自己 new 一个，多连接之后每个会话都要一条，两处各 new 一次
 * 必然出现「池子里没有的那条连接」——它的事件没 sess、状态没人管、
 * 回收也回收不到。
 */
const { BgPool, MAX_BG, FREE_SESSION } = require('./bg-pool');
const attachStore = require('./attach-store');

/** 对话视图 id（与 package.json contributes.views 一致） */
const CHAT_VIEW_ID = 'narnat.chatView';
/** 降级面板的 viewType（仅宿主 < 1.106 时使用） */
const PANEL_TYPE = 'narnat.chatPanel';

/** webview 消息类型 → RPC 方法（协议 §3） */
const MESSAGE_METHODS = {
  chat: 'chat/send',
  cancel: 'chat/cancel',
  confirmReply: 'confirm/reply',
  command: 'command/exec',
  sessionList: 'session/list',
  sessionNew: 'session/new',
  sessionSwitch: 'session/switch',
  sessionDelete: 'session/delete',
  sessionRename: 'session/rename',
  sessionExplore: 'session/explore',
  sessionDone: 'session/done',
  /* 历史分页：界面点「加载更早」时往前翻一页（server.py 的 session/history）。
     这张表是严格白名单（dispatch 里 MESSAGE_METHODS[msg.type] 取不到就 return），
     没登记 = 消息被静默丢弃，界面永远等不到回执、按钮卡在「加载中…」。 */
  sessionHistory: 'session/history',
  /* /skill 的参数补全候选（后端 skill/list）。同 sessionHistory：不登记
     就是被 dispatch 静默丢弃，面板永远等不到候选、敲完 /skill 空格没反应。

     ⚠ 两个键都要留，别删任何一个：这张表的键是 **webview 发的 msg.type**，
     而前端历史上发的是 `skill/list`（斜杠），这张表里写的是 `skillList`
     （驼峰）。键名对不上 → `MESSAGE_METHODS[msg.type]` 取不到 → dispatch
     静默 return，`/skill` 补全从此永远为空（R45-3 的 P1-1 实测复现）。
     两个键都指同一个 RPC 方法，任一侧改名都不会再断；
     `scripts/verify-rpc-contract.js` 会把「前端所有 post 类型都能在
     这张表里命中」钉成断言，防止第三次分叉。 */
  skillList: 'skill/list',
  'skill/list': 'skill/list',
  configSet: 'config/set',
  /* 设置面板用的三条。不需要配置面板的人也会走到这里 —— 未注册的类型
     会落到 dispatch 的 catch 里，所以必须一起登记，否则报「未知类型」。
     回执类型（config/describe、narnatmd/result、configSet/result）
     由下面各自的分支单独发，不走通用的 RECEIPT_TYPES 白名单。 */
  configDescribe: 'config/describe',
  narnatmdGet: 'narnatmd/get',
  narnatmdSet: 'narnatmd/set',
  /* 运行中插话（界面见 media/narnat.js 的 submitInsert / 队列条）。
     四条必须一起登记：chatInsert 把「运行中说的那句话」送进后端待处理队列，
     insertList 是面板重建后拉一次队列快照，insertEdit / insertRemove 是队列条上
     那两个文字按钮。少登记任何一条，那条消息都会被 dispatch 的
     `MESSAGE_METHODS[msg.type]` 静默丢弃 —— 表现是「点了没反应」，与前几次
     分叉（sessionHistory / skillList）同一个坑。 */
  chatInsert: 'chat/insert',
  insertList: 'insert/list',
  insertEdit: 'insert/edit',
  insertRemove: 'insert/remove',
  /* 排队队列（排队发送）：运行中提交的默认去向，与插话队列并列的另一条。
     同样四条必须一起登记，少一条就是「点了没反应」（见上面同一段注释）。 */
  queueList: 'queue/list',
  queueEdit: 'queue/edit',
  queueRemove: 'queue/remove',
  queueSteer: 'queue/steer'
};

/**
 * 原样转发给 webview 的通知前缀（协议 §4）。
 *
 * 'insert/' 是运行中插话的三条后端事件（insert/queued 入队、insert/consumed
 * 真正进了上下文、insert/updated 编辑删除后的全量快照）。漏掉这个前缀会怎样：
 * 事件在宿主这一层就被丢掉，前端队列条永远不动、被消费的那条也画不出气泡 ——
 * 而请求是全通的，看起来像「后端没发事件」，极难查。
 */
const EVENT_PREFIXES = ['turn/', 'stream/', 'thinking/', 'tool/', 'todo/', 'verify/', 'compress/', 'bg/', 'confirm/', 'insert/', 'queue/'];
/** 原样转发给 webview 的完整通知方法名 */
const EVENT_METHODS = ['stats', 'error', 'session/list', 'session/saved',
  // 会话级配置快照（插件 / 插件锁定 / 审核模式）：每轮收口时后端推一条。
  // 漏了它 = 用户问完第一句、AI 跑完后插件下拉仍是未锁定外观（点一下才被拒），
  // 而请求与回执全通，看起来像「后端没发通知」——与 insert/ 前缀那次同一个坑。
  'session/config', 'notice',
  /* 多连接状态（P02 定死的通知类型，P03 按它画会话列表上的状态点）。
     宿主动态生成它（不是后端发来的），登记在这里有两个用处：
       1. isForwardedEvent() 对它成立，将来后端若也开始发同名通知不会被吞；
       2. 这条白名单就是「宿主会对 webview 说什么」的唯一清单，
          新增类型不登记就会被下一次审计判成"漏了一条"。 */
  'bg/status'];

/**
 * 这条 webview 消息是不是「要 /skill 候选」。
 *
 * 为什么需要函数而不是一个字符串比较：前端历史上发过 `skill/list`（斜杠）
 * 与 `skillList`（驼峰）两种拼写，而这里有两处独立的判定（失败回执 / 成功回执）。
 * 只在 MESSAGE_METHODS 里兼容一种、判定处认另一种，请求就发得出去但回执回不来
 * —— 界面上表现为「敲 /skill 空格，面板闪一下什么都没有」，比完全不发更难查。
 * 所有判定都走这个函数，就不会再出现「一处兼容一处没兼容」。
 * @param {unknown} type
 * @returns {boolean}
 */
function isSkillListType(type) {
  return type === 'skillList' || type === 'skill/list';
}

/** @type {vscode.WebviewView | undefined} 辅助侧边栏里的对话视图 */
let chatView;
/** @type {vscode.WebviewPanel | undefined} 低版本宿主的降级面板 */
let panel;
/** 最近一次实际使用的界面形态：secondary / explorer / panel / null */
let surfaceKind = null;

/** 已激活的 webview，用于广播命令 @type {Set<vscode.Webview>} */
const webviews = new Set();

/** @type {RpcClient | null} */
let rpc = null;
/**
 * 最近一次「曾经是权威连接」的实例。
 *
 * 进程崩溃时 exit 处理器会同步把 rpc 置空，而挂在那条连接上的请求是**之后**
 * 的微任务里才 reject —— 那一刻 rpc 已经是 null，光比对 `client !== rpc` 会把
 * 「当前连接崩了」误判成「旧客户端的迟到错误」，进而把「可能已在执行」的提示
 * 整条吞掉（R28 引入、第 22 轮实测的 P0）。这里记住它，守卫只看一件事：
 * 这个 client 有没有资格代表界面说话。
 * @type {RpcClient | null}
 */
let lastAuthority = null;

/**
 * 这个 client 是否（曾经或正在）是权威连接。
 *
 * true = 它写出/未写出的结论可以决定界面对用户说什么；
 * false = 它已经被换掉（手动重连、配置变更），它的迟到错误由重连时的补发交代。
 * @param {RpcClient | null} client
 * @returns {boolean}
 */
function isAuthorityClient(client) {
  return !!client && (client === rpc || client === lastAuthority);
}

/** initialize 的返回结果，webview 重新就绪时补发 @type {any} */
let lastInit = null;
/** 最近一次致命/非致命错误文案 @type {string | null} */
let lastError = null;
/** 最近一次实际使用的后端启动配置（诊断/测试用，含 kind） @type {any} */
let lastRpcSettings = null;
/** webview 是否已发过 ready */
let webviewReady = false;
/** webview 最近一次渲染回执（测试与诊断用） @type {any} */
let lastRender = null;
const renderLog = [];
/**
 * 渲染回执的累计条数。renderLog 会被裁到 50 条，它的 length 不能当总数；
 * 测试要按「基数 + 后续增量」取窗口，缺了总数算不出窗口的全局起点，
 * 跑过 50 条后 slice(50) 恒为空 → 明明发生了却判没发生（实测 confirm/reply）。
 */
let renderTotal = 0;
/** webview 尚未就绪时暂存的事件，就绪后补发 @type {any[]} */
const pendingEvents = [];
const PENDING_LIMIT = 200;
/**
 * 队列满时被丢掉的片段数。
 * 队列只有 200 条，面板关着跑一轮长回答会溢出——丢掉的是**最旧的**那些，
 * 也就是正文开头。重开后正文从中间开始，不说的话用户会把半截回答当完整结论。
 */
let droppedEvents = 0;

/* ------------------------------ RPC 接线 ------------------------------ */

/**
 * @param {string} method 通知方法名
 * @returns {boolean}
 */
function isForwardedEvent(method) {
  if (EVENT_METHODS.indexOf(method) >= 0) {
    return true;
  }
  return EVENT_PREFIXES.some((prefix) => method.startsWith(prefix));
}

/**
 * 是否有一轮对话正在跑（由 turn/begin 与 turn/end 通知驱动）。
 * 后端进程意外退出时用它判断要不要提示「这一轮被中断」——
 * 没有这个判断，用户只会看到半截回答永远停在那里。
 */
let turnActive = false;
function turnWasActive() {
  return turnActive;
}

/**
 * 正在跑的这一轮的权威起点（毫秒，后端 turn/begin 里的 startedAt）。
 * 0 = 不知道。重建面板补发 turn/begin{resumed} 时要带回去，否则 webview
 * 只能把起点重算成「现在」——跑了 5 分钟的一轮会被报成「1 秒」。
 * 与 turnActive 一样只在 forwardEvent() 里维护，不旁路双写。
 */
let turnStartedAt = 0;

/**
 * 最后一条还没被应答的确认请求。
 * webview 重建（关面板再打开、VSCode 重载界面）后必须补发：确认条只发一次，
 * 不补发的话用户眼前没有任何按钮可点，而后端还在原地等确认——
 * 这一轮永远不结束，之后所有消息都被 busy 拒绝（实测死锁）。
 */
let pendingConfirm = null;

/**
 * 转发一条 RPC 事件。webview 还没就绪时先入队，等 webview ready 后补发。
 *
 * params.sess 是这条事件属于哪个会话（游离态是空串）。多连接之后
 * 「谁的 turn/begin」必须分得清，否则 A 跑完一条 turn/end 会把 B 的
 * 「运行中」状态、确认条一起收掉。事件本身**一律照原样转发**，
 * 只有宿主自己的镜像（turnActive / pendingConfirm / turnStartedAt）
 * 只认当前界面会话那一条 —— 那三个标记的语义就是「界面此刻这一轮」。
 *
 * P07：真正拿来做隔离判据的是 `params.cid`（来源连接的标识）。
 * 这里补默认值是「宿主自己产生的事件」的兜底 —— 它们不属于任何一条
 * 后端连接，语义上就是「界面此刻这个会话」，所以盖 `uiCid`。
 * 池子转发过来的事件已经在 `onPoolEvent` 里盖好了来源连接的 cid，不会被覆盖。
 * @param {any} message
 */
function forwardEvent(message) {
  // 单一真源：从这里出去的每一条事件都必须带 sess（+ 能带就带 cid）。
  //  · 后端通知由 onPoolEvent 盖上**来源连接**绑定的会话名与 cid；
  //  · 宿主自己产生的事件（中断提示、握手提示、收口 turn/end）在下面补上
  //    `uiSession` / `uiCid` —— 它们的语义就是「界面此刻这个会话」。
  // 在这里兜底而不是逐个调用点手写：漏一处就会让某条通知落到「没有会话」的
  // 分支上，P03 只能把它当成当前会话，切走之后会画错地方。
  if (!message || typeof message !== 'object') {
    return;
  }
  const rawParams = message.params;
  const params = (rawParams && typeof rawParams === 'object') ? Object.assign({}, rawParams) : {};
  if (typeof params.sess !== 'string') {
    params.sess = uiSession;
  }
  if (typeof params.cid !== 'string' || !params.cid) {
    // uiCid 为空（还没握手 / 没有主连接）时保持空串：webview 会退回 sess 判据，
    // 而不是把这条事件当成「别人的」丢掉。
    params.cid = uiCid;
  }
  message = { type: message.type, params: params };
  const sess = params.sess;
  const isCurrent = sess === null || sess === uiSession;
  if (isCurrent) {
    if (message && message.type === 'turn/begin') {
      turnActive = true;
      const startedAt = message.params && message.params.startedAt;
      turnStartedAt = (typeof startedAt === 'number' && startedAt > 0) ? startedAt : 0;
    } else if (message && message.type === 'turn/end') {
      turnActive = false;
      turnStartedAt = 0;              // 轮次结束，起点失效
      pendingConfirm = null;          // 轮次结束，确认条自然失效
    } else if (message && message.type === 'confirm/request') {
      pendingConfirm = message;
    } else if (message && message.type === 'confirm/result') {
      pendingConfirm = null;
    }
  }
  if (!webviews.size) {
    pendingEvents.push(message);
    if (pendingEvents.length > PENDING_LIMIT) {
      pendingEvents.shift();
      // 丢掉的是最旧的流式片段。不说会怎样（实测）：面板关着时跑一轮，
      // 重开后正文从中间开始、前后不接，而界面上没有任何提示——
      // 用户会把半截回答当成完整结论（也可能据此改代码）。
      droppedEvents += 1;
    }
    return;
  }
  broadcast(message);
}

/**
 * 握手结果是否「有实质内容」。
 *
 * 这一个判据必须在**所有**把 initialize 交给 webview 的路径上生效：
 *   · requestInitialize 的成功回调（第一次握手）
 *   · onWebviewReady 的 `if (lastInit) 补发`
 *   · onWebviewReady 里「重建后重新握手」的 then
 * 只在第一处加校验会怎样（第 24 轮 Z1 实测 P0）：空包被拦下、报了 rpc/error，
 * 但 1 ms 后 onWebviewReady 的补发路径又把它原样送达 webview —— 前端 REAL 置 true、
 * 清掉离线态，界面变成"已连接但什么都没有"，比不拦更糟（用户以为连上了）。
 * 抽成一处是为了让「新增一条补发路径」不会漏掉这个校验。
 */
function initHasContent(r) {
  if (!r || typeof r !== 'object') return false;
  // 后端正常的 initialize 必然带 version（见 rpc/server.py）；
  // 允许精简到只有 session 的实现（测试用假后端就是这样）。
  return !!(r.version || r.protocol || r.session);
}
const INIT_EMPTY_MSG = '后端的握手结果没有内容（version / protocol / session 全缺）';

/**
 * 这些 webview 消息类型在失败时**已经有自己的专用回执**。
 *
 * 单一真源：下面 dispatch 的 catch 里「给专用回执」的分支、以及
 * 「要不要再补一条通用 notice」的判断，都必须引用这一份。
 * 手工维护两份名单一定漂移 —— 第 24 轮我手写了一份，漏了 configSet 与
 * confirmReply，于是那两类失败会「专用回执 + 通用 notice」双报
 * （用户以为发生了两件事）。第 25 轮 W1 又验到同类风险，故抽成常量。
 */
const RECEIPT_TYPES = {
  chat: 1, cancel: 1, sessionList: 1,
  sessionNew: 1, sessionSwitch: 1, sessionDelete: 1,
  sessionRename: 1, sessionExplore: 1, sessionDone: 1,
  sessionHistory: 1,
  // 两种拼写都登记：这张表的键是 webview 发的 msg.type，
  // 前端历史上发过 skill/list 与 skillList 两种（同 MESSAGE_METHODS 的说明）。
  // 漏登记会怎样：失败时走不到 failReceipt 的专门分支，退回通用 notice ——
  // 而通用 notice 是「发生了一件别的事」的语义，用户会以为出了两个问题。
  skillList: 1,
  'skill/list': 1,
  command: 1, configSet: 1, confirmReply: 1,
  // 这三条也走专用回执（见 failReceipt 里各自的 branch）。
  // 不登记会怎样（第五轮 R42 实测）：失败时专用回执 + 通用 notice 双报，
  // 同屏两句话讲同一件事。这份名单的唯一用途就是「别补通用 notice」，
  // 所以只要 failReceipt 里有专属分支，这里就必须登记 —— 两处必须同步。
  configDescribe: 1, narnatmdGet: 1, narnatmdSet: 1,
  // 运行中插话的发送。它在 failReceipt 里有专属分支（理由见那一支），
  // 所以必须登记 —— 不登记就是「专用回执 + 通用 notice」双报，
  // 用户会以为插话失败是两件事。
  chatInsert: 1,
  // 排队行的「插话发送」。同样在 failReceipt 里有专属分支：后端会拒绝
  // （-32010「当前轮次已结束，不再接受插话」），拒绝必须送回 webview，
  // 否则那一行永远停在 busy（按钮全禁用）、用户也不知道为什么没插进去。
  queueSteer: 1,
  queueRemove: 1,
  queueEdit: 1
};

/**
 * 主动结束这一轮（后端被杀 / 主动重启）：补一条「不完整」提示 + turn/end。
 *
 * 必须同时把 turnActive 清掉。原先是直接 broadcast()，而 turnActive 只在
 * forwardEvent() 里更新——于是标记永久停在 true：
 *   · 重建面板时会发出假的 turn/begin{resumed}，界面显示「运行中」实际没跑
 *   · 此后每次后端退出都误报「这一轮被中断」（实测）
 * @param {string} why 给用户看的原因
 */
function endTurnLocally(why) {
  if (!turnActive) {
    return;
  }
  // turnActive / pendingConfirm 的清理交给 forwardEvent —— 它本来就是这两个
  // 标记的唯一权威，这里自己再设一遍就成了双写（写漏一处就会永久停在
  // 「运行中」或者永久挂着失效的确认条）。
  //
  // 【为什么必须走 forwardEvent 而不是 broadcast】第 24 轮实测：
  // broadcast 只投给**当前活着的** webview；面板关着 / 用户切走了编辑器时
  // 它什么都做不了，于是这两条（「这一轮被中断」+ `turn/end`）**永久丢失**。
  // 后果是用户回来后面板一直显示「运行中」、停止按钮不还原，
  // 而后端其实早就没在跑了 —— 再发消息还会被 busy 拒。
  // 同一次崩溃里走 forwardEvent 的「已自动重连」提示能补发，这两条却丢了，
  // 两相对照就暴露了这个不一致。
  // forwardEvent 会把它们压进 pendingEvents，webview 就绪时统一补发。
  forwardEvent({ type: 'notice', params: {
    text: '⚠ 这一轮被中断，上面的回答可能不完整\n' + why,
    sess: uiSession,
    // 这一轮属于界面此刻挂着的那条连接 —— 路由键也要一起给，
    // 否则 webview 只能按会话名猜（游离态下会猜错）。
    cid: uiCid
  } });
  forwardEvent({ type: 'turn/end', params: {
    reason: 'cancelled', sess: uiSession, cid: uiCid
  } });
}

/** 把 webview 就绪前攒下的事件补发出去 */
function flushPendingEvents() {
  if (!webviews.size) {
    return;
  }
  if (!pendingEvents.length) {
    // 队列里没东西，但之前丢过片段：单独说明一次，否则用户看到的正文
    // 从中间开始而毫无提示（见 forwardEvent 里的 droppedEvents）
    if (droppedEvents > 0) {
      const n = droppedEvents;
      droppedEvents = 0;
      broadcast({ type: 'notice', params: {
        text: '⚠ 面板关闭期间有 ' + n + ' 段内容没能保留，上面的回答可能不完整'
      } });
    }
    return;
  }
  const items = pendingEvents.splice(0, pendingEvents.length);
  const lost = droppedEvents;
  droppedEvents = 0;
  if (lost > 0) {
    // 放在补发之前：用户先看到「前面缺了东西」，再读到从中间开始的正文
    broadcast({ type: 'notice', params: {
      text: '⚠ 面板关闭期间有 ' + lost + ' 段内容没能保留，上面的回答可能不完整'
    } });
  }
  for (const message of items) {
    if (message.type === 'initialize' || message.type === 'rpc/error') {
      continue;
    }
    broadcast(message);
  }
}

/**
 * 向所有 webview 推送一条消息。
 * @param {any} message
 */
function broadcast(message) {
  for (const webview of webviews) {
    try {
      webview.postMessage(message);
    } catch (err) {
      console.warn('[narnat] postMessage 失败：', err && err.message ? err.message : err);
    }
  }
}

/* ------------------ 多连接：会话 ↔ 后端进程（P02） ------------------ */

/**
 * 当前界面所处的会话名（'' = 游离态，还没 /save）。
 *
 * 与 lastInit.session.current 是同一件事的两个用途：lastInit 是给 webview 的
 * 握手快照，这个变量给「请求该发给哪条连接」和「turn/end 之后是 done 还是 idle」。
 * 两者由 setUiSession / rememberCurrentSession 同步维护。
 *
 * ⚠ P07：**它不是路由键**。路由键是下面那个 `uiCid`。会话名会改（自动命名 /
 * /save / /cd / rename / merge）、会撞名、游离态下还是空串 —— 用它当路由键
 * 就是「未保存对话里 AI 干活的内容串进下一个新对话」那个 P0 的根因。
 * @type {string}
 */
let uiSession = '';
/**
 * 界面此刻所挂的那条连接的 `cid`（连接标识，永不为空、终生不变）。
 *
 * 与 uiSession 是一对：uiSession 给人看（顶栏那行字），uiCid 决定
 * 「事件该不该画进当前对话区」（webview 的 `CUR_CID` 与它配对）。
 * 维护点只有三处，漏一处就会串台：
 *   · `startRpc()`   —— 新起的主连接
 *   · `adoptAsMain()` —— 切/新建/探索/合并之后把某条连接提为前台
 *   · `stopRpc()` / 池子 `shutdownAll()` —— 一条都不剩了，清成 ''
 * 另外 `bgPool.pin(entry, true)` 会顺手把池子自己的 `currentCid` 同步过来。
 * @type {string}
 */
let uiCid = '';
/** 连接池。第一次 startRpc 时才建：早建没有可用的启动参数。 @type {BgPool | null} */
let bgPool = null;
/** 当前界面会话对应的池条目（= rpc 所属的那一条） @type {any} */
let mainEntry = null;

/**
 * 取（必要时创建）连接池。
 * @returns {BgPool}
 */
function ensurePool() {
  if (bgPool) {
    return bgPool;
  }
  bgPool = new BgPool({
    max: MAX_BG,
    // 后台连接与主连接用同一份启动参数：切会话不该换 exe / cwd / 超时
    clientOptions: () => {
      const settings = lastRpcSettings || rpcSettings();
      return {
        command: settings.executable,
        args: settings.args,
        cwd: settings.cwd,
        timeout: settings.timeout,
        onLog: (line) => console.log('[narnat:rpc] ' + line)
      };
    },
    onEvent: onPoolEvent,
    onStatus: onPoolStatus,
    onRename: onPoolRename,
    onExit: onPoolExit,
    // 池子唯一需要「跟用户说一句话」的场合：后台已满时切走的那个会话这一轮被停了。
    // 走 broadcast（不是 reportError）：它不是错误，界面也不该进离线态。
    onNotice: (text) => broadcast({ type: 'notice', params: { text } }),
    // 成员集合变了（新增一条活连接 / 回收了一条）→ 会话列表的行全集变了。
    // P08 现象 1：未命名会话只活在池子里，磁盘列表里没有它；池子不通知，
    // 列表就永远少这一行（见 mergeLiveRows / scheduleLiveRowsRefresh）。
    onMembersChanged: () => scheduleLiveRowsRefresh()
  });
  bgPool.setCurrent(uiSession);
  bgPool.setCurrentCid(uiCid);
  return bgPool;
}

/**
 * 记下「界面此刻在哪个会话」，池子的状态机据此判 done / idle。
 *
 * ⚠ 它只管**会话名**。路由键是 `setUiCid`（两者必须一起维护，见那里的注释）。
 * @param {string} name
 */
function setUiSession(name) {
  uiSession = typeof name === 'string' ? name : FREE_SESSION;
  if (bgPool) {
    bgPool.setCurrent(uiSession);
  }
}

/**
 * 记下「界面此刻挂在哪条连接上」（路由键）。
 * @param {string} cid
 */
function setUiCid(cid) {
  uiCid = (typeof cid === 'string') ? cid : '';
  if (bgPool) {
    bgPool.setCurrentCid(uiCid);
  }
}

/**
 * 这条 client 还属于池子吗（= 它还是宿主认识的一条活连接）。
 * 用它替代原来的 `rpc === client`：多连接后「不是主连接」不等于「已经过期」，
 * 用旧判据会把后台会话的回执整条丢掉。
 * @param {any} client
 * @returns {boolean}
 */
function isLivePoolClient(client) {
  return !!(bgPool && client && bgPool.getByClient(client));
}

/**
 * 当前界面会话那条连接（没有主连接时退到池里任意一条已握手的）。
 * @returns {any | null}
 */
function currentPoolEntry() {
  if (mainEntry && !mainEntry.closing && mainEntry.client) {
    return mainEntry;
  }
  if (bgPool) {
    const byName = bgPool.get(uiSession);
    if (byName && byName.client) {
      return byName;
    }
    for (const entry of bgPool.list()) {
      if (!entry.closing && entry.init && entry.client) {
        return entry;
      }
    }
  }
  return null;
}

/**
 * 给 params 盖上「来源连接的会话名 + 来源连接的 cid」。
 *
 * 两个字段的语义（P07 之后代码只该信 cid）：
 *   · `sess` —— 给人看的会话名，游离态是 `''`。**它不能当路由键**：
 *     会话改名会变、撞名会重、游离态下更是两条连接同为 `''`。
 *     保留它只是为了老 webview 的兼容路径（以及状态点显示）。
 *   · `cid`  —— 这条事件**确实来自哪条连接**。永不为空、终生不变。
 *     webview 用它做后台隔离判据（`params.cid !== CUR_CID` → 不是当前这条）。
 * @param {any} params
 * @param {string} sess 来源连接的会话名（游离态传 ''）
 * @param {string} cid 来源连接的 cid（拿不到就传 ''，webview 会退回 sess 判据）
 * @returns {object}
 */
function withSession(params, sess, cid) {
  const out = (params && typeof params === 'object') ? Object.assign({}, params) : {};
  out.sess = typeof sess === 'string' ? sess : FREE_SESSION;
  // 传了 cid 就必须盖上去（哪怕调用方 params 里已经有一个 —— 那个可能是
  // 上一条事件的残留，来源以调用方为准）；没传就保持原样（不清空别人的字段）。
  if (typeof cid === 'string' && cid) {
    out.cid = cid;
  }
  return out;
}

/**
 * 回执里盖上「属于哪个会话 / 哪条连接 / 这条请求实际给了谁」。
 *
 * `sess` 与 `routedTo` 是给人看、给老路径用的；`cid` 才是 webview 认领
 * 「这条回执对应哪条连接」的唯一可靠字段（P07：`session/result` 的 `cid`
 * 会被 webview 直接吃成 `CUR_CID`）。
 * @param {any} params
 * @param {any} route
 * @returns {object}
 */
function withRoute(params, route) {
  const out = (params && typeof params === 'object') ? Object.assign({}, params) : {};
  const sess = (route && typeof route.sess === 'string') ? route.sess : uiSession;
  out.sess = sess;
  out.routedTo = (route && typeof route.routedTo === 'string') ? route.routedTo : sess;
  // cid 的优先级：route 明确给的 → route.entry 的 → 这条 client 反查到的 → 界面当前那条。
  // 多级兜底是为了「漏了一个调用点也不会把事件盖成别人的 cid」——
  // 盖错 cid 比不盖更糟（不盖还有 sess 兜底，盖错就是直接串台）。
  let cid = (route && typeof route.cid === 'string') ? route.cid : '';
  if (!cid && route && route.entry && typeof route.entry.cid === 'string') {
    cid = route.entry.cid;
  }
  if (!cid) {
    const byClient = (bgPool && route && route.client) ? bgPool.getByClient(route.client) : null;
    if (byClient && typeof byClient.cid === 'string') {
      cid = byClient.cid;
    }
  }
  if (!cid) {
    cid = uiCid;
  }
  if (cid) {
    out.cid = cid;
  }
  if (route && route.requested) {
    out.requested = route.requested;
  }
  return out;
}

/**
 * 把宿主自己的路由字段从要发给后端的参数里摘掉。
 * `sess` / `cid` / `routedTo` 只对宿主有意义，后端不认识它们；留着虽然目前会被
 * 忽略，但一旦后端开始严格校验参数就是「一发消息就 -32602」。
 * @param {any} params
 * @returns {any}
 */
function stripRouteParams(params) {
  if (!params || typeof params !== 'object') {
    return params;
  }
  if (params.sess === undefined && params.routedTo === undefined &&
      params.requested === undefined && params.cid === undefined) {
    return params;
  }
  const out = Object.assign({}, params);
  delete out.sess;
  delete out.routedTo;
  delete out.requested;
  // `cid` 是 P07 的反向通道路由键（webview 用它指名「发给哪条连接」）：
  // 它是**宿主内部**的字段，绝不能出现在 RPC 参数里。
  delete out.cid;
  return out;
}

/**
 * 把某条连接提为「主连接」（界面此刻说的话都发给它）。
 *
 * 这也是「用户切走到别处」的唯一出口：旧前台在这里被降级成后台。
 * 池子对降级有一个硬规则（P06 §①-4）：**后台已满 8 条时打断它自己**这一轮
 * 并回收它，代价只落在刚被切走的那个会话身上 —— 而不是把用户挡在外面。
 * 降级必须**显式**调一次 `pin(旧, false)`：池子的 `pin(新, true)` 里那段隐式
 * 降级不套这条规则（它不知道谁是「刚被切走的」），漏了这一步后台就会悄悄
 * 涨到第 9 条，上限形同虚设。
 * @param {any} entry
 * @returns {any | null}
 */
function adoptAsMain(entry) {
  if (!entry || !entry.client) {
    return null;
  }
  const client = entry.client;
  // 必须在 mainEntry 被覆盖之前抓住「被切走的那个」
  const prevMain = mainEntry;
  rpc = client;
  mainEntry = entry;
  lastAuthority = client;
  lastError = null;
  connectedAt = Date.now();
  // 这条连接自己的握手快照就是这个会话的真实快照（后台跑过几轮时它比旧快照新）
  lastInit = entry.init || null;
  setUiSession(entry.session);
  // 路由键与会话名一起挪：只改其中一个，事件路由与实际显示的会话就分叉了
  // （那正是 P0 串台的形态：界面看着新对话，事件还按旧连接算）。
  setUiCid(entry.cid);
  if (bgPool) {
    // 先降级旧的、再提新的：顺序反了的话（先 pin 新的）旧的已经被隐式降级，
    // 这次显式调用会变成「本来就是后台」的空操作，打断规则永远不触发。
    if (prevMain && prevMain !== entry) {
      bgPool.pin(prevMain, false);
    }
    bgPool.pin(entry, true);
  }
  return entry;
}

/**
 * 发一条增量状态（bg/status 形态一）。
 *
 * ⚠ 这里**不能**套 `withSession(...)`：普通事件流的 `params.sess` 语义是
 * 「这条事件来自哪条连接」，而 bg/status 里的 `sess` 是「被描述的那个会话」。
 * 套上去会让 P03 把整类状态通知当成别的会话的后台事件吞掉（P03 §3.4-⑤ 点名）。
 * @param {any} entry
 */
function sendBgStatus(entry) {
  if (!bgPool || !entry) {
    return;
  }
  broadcast({ type: 'bg/status', params: bgPool.statusPayload(entry) });
}

/**
 * 发一条全量快照（bg/status 形态二）。
 * 会话切换/新建/探索/合并之后必须发一次：webview 只有从快照里才看得到新的 current。
 */
function sendBgSnapshot() {
  if (!bgPool) {
    return;
  }
  broadcast({ type: 'bg/status', params: bgPool.snapshot() });
}

/**
 * 池子收到一条后端通知：盖上它**来源连接**的 sess 与 cid 后照原样转发。
 * 这里是「按来源连接路由事件」的唯一出口 —— 不再有「不是当前会话就丢掉」。
 *
 * `cid` 是路由的权威字段（P07）：`sess` 在游离态是空串、改名会变，
 * 用它当隔离判据会让「未保存对话」的正文串进下一个新对话。
 * @param {any} entry
 * @param {{method: string, params: object}} message
 */
function onPoolEvent(entry, message) {
  if (!message || !isForwardedEvent(message.method)) {
    return;
  }
  forwardEvent({
    type: message.method,
    params: withSession(message.params, entry.session, entry.cid)
  });
}

/**
 * 某条连接状态变了 → 下发增量。
 * @param {any} entry
 */
function onPoolStatus(entry) {
  sendBgStatus(entry);
}

/**
 * 某条连接的会话名变了（游离态被自动命名 / /save / /cd）。
 * 绑定键改了还不够：界面上的 current、宿主的 uiSession、会话列表都得跟着走。
 * @param {any} entry
 * @param {string} oldName
 * @param {string} newName
 */
function onPoolRename(entry, oldName, newName) {
  if (entry === mainEntry) {
    setUiSession(newName);
    rememberCurrentSession(newName);
  }
  sendBgStatus(entry);
  sendBgSnapshot();
  if (oldName === FREE_SESSION && newName && rpc && rpc.isConnected()) {
    // 后台那个游离态刚变成了正式会话：抽屉里必须能看到这个新名字
    refreshSessions(rpc);
  }
}

/**
 * 后台连接进程退出了（主连接由 startRpc 里那个 exit 处理器负责）。
 * @param {any} entry
 */
function onPoolExit(entry) {
  if (entry === mainEntry) {
    return;
  }
  const name = entry.session || '（未保存的对话）';
  forwardEvent({ type: 'notice', params: withSession({ text:
    '⚠ 后台会话「' + name + '」的后端进程已退出，它这一轮的进展可能不完整'
  }, entry.session, entry.cid) });
}

/* ---------------- UI 自省：驱动并读取 webview 真实 DOM ---------------- */

let uiSeq = 0;
/** @type {Map<number, {resolve: Function, reject: Function, timer: any}>} */
const uiWaiters = new Map();

/**
 * 让 webview 执行一个动作并返回结果。
 * 宿主测试读不到 webview 内部 DOM，靠它验证「点得开」「表格渲染成 table」这类事。
 * @param {string} action query | click | setValue | scrollTop
 * @param {object} params
 * @returns {Promise<any>}
 */
function uiAction(action, params) {
  return new Promise((resolve, reject) => {
    if (!webviews.size) {
      reject(new Error('webview 未就绪'));
      return;
    }
    const id = ++uiSeq;
    const timer = setTimeout(() => {
      uiWaiters.delete(id);
      reject(new Error('webview 无响应：' + action + ' ' + (params && params.selector)));
    }, 10000);
    uiWaiters.set(id, { resolve, reject, timer });
    broadcast({ type: 'ui/' + action, params: Object.assign({ id }, params || {}) });
  });
}

/**
 * 查询 webview 里某个元素。
 * @param {string} selector
 * @param {string[]} [attrs] 额外要读的属性
 * @param {number} [index] 第几个匹配，-1 表示最后一个（默认 0）
 */
function uiQuery(selector, attrs, index) {
  return uiAction('query', { selector, attrs: attrs || [], index: index || 0 });
}

/** 点击 webview 里的元素（走真实事件链路） */
function uiClick(selector, index) {
  return uiAction('click', { selector, index: index || 0 });
}

/** 设置输入框内容并触发 input 事件 */
function uiSetValue(selector, value) {
  return uiAction('setValue', { selector, value });
}

/**
 * 用 VSCode 原生输入框向用户要一段文本，结果回给 webview。
 *
 * webview 发 { type:'prompt', params:{ id, title, placeholder, value } }，
 * 这里回 { type:'prompt/result', params:{ id, value, cancelled } }。
 * 用 id 配对：同时点两次也只有对应的那个回执会被认领。
 *
 * @param {{id?: number|string, title?: string, placeholder?: string,
 *          value?: string, prompt?: string, validate?: string}} p
 */
async function showPrompt(p) {
  const id = p.id;
  let value;
  try {
    value = await vscode.window.showInputBox({
      title: p.title || 'Narnat',
      prompt: p.prompt || undefined,
      placeHolder: p.placeholder || undefined,
      value: typeof p.value === 'string' ? p.value : '',
      ignoreFocusOut: true,
      // 空名有没有意义取决于调用方：
      //   「保存当前对话」允许留空 → 由 AI 自动命名（placeholder 已经这么承诺，
      //     这里再拦「不能为空」就是自相矛盾，用户按提示留空反而被挡回去）
      //   「新建探索分支」不允许空名 → 由 p.requireValue 明确要求
      validateInput: (v) => {
        const s = String(v == null ? '' : v);
        if (!s.trim()) {
          if (p.requireValue) return p.validate || '不能为空';
          return undefined;          // 允许留空，交给后端自动命名
        }
        if (/[\\/:*?"<>|]/.test(s)) return '名称不能包含 \\ / : * ? " < > |';
        return undefined;
      }
    });
  } catch (err) {
    console.warn('[narnat] 输入框失败：', err && err.message ? err.message : err);
    value = undefined;
  }
  broadcast({
    type: 'prompt/result',
    params: { id: id, value: value === undefined ? '' : value, cancelled: value === undefined }
  });
}

/* --------------------------- 附件（webview → 宿主） ---------------------------
 * 语义（用户明确要求）：拖 / 粘贴进来的**文件、文件夹不复制、不存储**，
 * 只把绝对路径发给 AI，让它自己用 Read/Grep/Glob 处理。
 * **图片例外**：图片会被复制一份进用户附图目录（`attachUserDir`）。
 * 原因（用户报障「图丢了」）：图片只留原路径时，原文件一被移动/清理，
 * 历史里那条消息就永久变成「图片已不在」。dsh 的图不丢也不是因为存了多份，
 * 而是因为它存在用户数据目录、并且只认库里的那一份
 * （`attachment-local/src/store.ts`）。这里对齐那个「库是权威」的思路。
 * 其余文件仍然不复制：它们是用户工作区里的真实文件，AI 直接读原文件才对。
 */

/** 单张图片上限（与前端 ATCH_MAX_IMG 一致）：超过不读、不落盘 */
const ATTACH_MAX_BYTES = 8 * 1024 * 1024;
/** 扩展名 → MIME */
const IMAGE_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml'
};

/**
 * @param {string} p 文件路径
 * @returns {string} 命中的图片扩展名（小写），不是图片返回空串
 */
function imageExt(p) {
  const m = /\.([A-Za-z0-9]+)$/.exec(String(p || ''));
  if (!m) return '';
  const ext = '.' + m[1].toLowerCase();
  return IMAGE_MIME[ext] ? ext : '';
}

/**
 * 附件类型：folder / image / file。
 * 前端猜不出文件夹（拖进来的文件夹没有扩展名），只能由宿主看 stat。
 * @param {string} p
 * @returns {string} 不存在时返回空串
 */
function attachKind(p) {
  try {
    if (fs.statSync(p).isDirectory()) return 'folder';
  } catch (err) {
    return '';
  }
  return imageExt(p) ? 'image' : 'file';
}

/**
 * 用户附图目录：**放在项目数据目录下，不放在系统临时目录**。
 *
 * 为什么改（原先是 `os.tmpdir()/narnat_attachments`）：用户报障
 * 「图丢了」——临时目录是操作系统的清理区（Windows 磁盘清理、各种
 * 清理工具默认就清 %TEMP%），图放那儿随时会消失，历史里的气泡于是
 * 变成「图片已不在」。dsh 的图之所以不丢，不是因为存了多份，而是因为
 * 它存在 DSH_HOME（用户数据目录）这种**不会被系统清理**的位置。
 *
 * 推导不出来（配置路径未知）时回退系统临时目录——降级也要能工作，
 * 只是那种情况下不保证长期存在。纯逻辑在 `src/attach-store.js`（可单测）。
 * @returns {string}
 */
function attachUserDir() {
  let cfgPath = '';
  try {
    const settings = lastRpcSettings || rpcSettings();
    cfgPath = resolveConfigPath(settings) || '';
  } catch (err) {
    cfgPath = '';
  }
  return attachStore.userImageDir(cfgPath, path.join(os.tmpdir(), 'narnat_attachments'));
}

/**
 * 核对一批路径：存在性与类型；**图片会被复制进用户附图目录**。
 * 纯逻辑在 `src/attach-store.js`（那边可脱离 vscode 单测）。
 * @param {string[]} paths
 * @returns {{path: string, source?: string, exists: boolean, kind: string}[]}
 */
function attachCheck(paths) {
  return attachStore.checkPaths(paths, {
    dir: attachUserDir(),
    maxBytes: ATTACH_MAX_BYTES,
    onWarn: (msg) => console.warn('[narnat] ' + msg),
  });
}

/**
 * 把 webview 传来的 base64 图片（截图 / 剪贴板）存进用户附图目录。
 *
 * 与 `attachCheck` 里的图片走**同一个库**（`storeUserImage`）：内容寻址、
 * 保留扩展名、放在项目数据目录下。原先是写进系统临时目录 + 时间戳文件名，
 * 两个问题：① 系统清理 %TEMP% 后历史里的图就没了；② 同一张图贴两次占两份。
 * @param {string} name
 * @param {string} dataB64
 * @returns {{path?: string, kind?: string, error?: string}}
 */
function attachSave(name, dataB64) {
  const safe = String(name || 'image.png').replace(/[\\/:*?"<>|]/g, '_').slice(-60) || 'image.png';
  let buf;
  try {
    buf = Buffer.from(String(dataB64 || ''), 'base64');
  } catch (err) {
    return { error: '图片数据无法解码' };
  }
  if (!buf.length) return { error: '图片数据为空' };
  if (buf.length > ATTACH_MAX_BYTES) return { error: '图片超过 8MB' };
  try {
    return { path: attachStore.storeUserImage(attachUserDir(), buf, safe), kind: 'image' };
  } catch (err) {
    return { error: err && err.message ? err.message : String(err) };
  }
}

/**
 * 读本地图片成 dataURL（webview 的 CSP 允许 img-src … data:）。
 * 文件已被清理 / 不是图片 / 超过 8MB → null，界面显示 [图片] 占位符。
 * @param {string} p
 * @returns {string|null}
 */
function attachThumb(p) {
  const file = String(p || '');
  const ext = imageExt(file);
  if (!ext) return null;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > ATTACH_MAX_BYTES) return null;
    return 'data:' + IMAGE_MIME[ext] + ';base64,' + fs.readFileSync(file).toString('base64');
  } catch (err) {
    return null;
  }
}

/**
 * 「＋」按钮：用 VS Code 原生选择框添加**文件**（不支持目录）。
 *
 * ## 为什么 canSelectFolders 必须是 false（用户报障）
 * 原来写的是 `canSelectFiles: true, canSelectFolders: true` —— 在 Windows
 * 和 Linux 上**这是无效组合**。VS Code 官方文档（OpenDialogOptions）写得很明确：
 *
 *   > On Windows and Linux, a file dialog cannot be both a file selector and a
 *   > folder selector, so if you set both canSelectFiles and canSelectFolders
 *   > to true on Windows or Linux, an error will be thrown.
 *
 * 实测表现是**文件夹选择器生效**：对话框只能选目录，文本/代码文件根本选不中
 * —— 用户报的「只能传文件夹、不能传文本文件」就是这个。
 * @param {{id?: number}} p
 */
async function pickAttachments(p) {
  const id = p ? p.id : undefined;
  let paths = [];
  let cancelled = false;
  try {
    const picked = await vscode.window.showOpenDialog({
      title: '选择要发给 AI 的文件',
      openLabel: '添加文件',
      canSelectFiles: true,
      // 必须 false：同时为 true 时文件夹会胜出，文本/代码文件一个都选不中。
      canSelectFolders: false,
      canSelectMany: true
    });
    if (!picked || !picked.length) {
      cancelled = true;
    } else {
      paths = picked.map((uri) => uri.fsPath);
    }
  } catch (err) {
    cancelled = true;
    console.warn('[narnat] 选择附件失败：', err && err.message ? err.message : err);
  }
  broadcast({ type: 'attach/picked', params: { id, paths, cancelled } });
}

/**
 * @param {string} message
 * @param {string} [detail]
 */
function reportError(message, detail) {
  lastError = message;
  // 【R27】这条 rpc/error 会让前端进离线态（showOffline → settlePendingMessage）：
  // 把「刚点发送、已经写到后端、只是没等到确认」的那条消息删掉、塞回输入框，
  // 并写「这条消息没有发出去」。只要曾有一条请求写出去过，就必须先补
  // chat/result{accepted:true,uncertain:true} 让它别撤回，否则同屏出现
  // 「没发出去」+「可能已在执行」——两句互斥，用户按前者重发就是再执行一遍。
  // 放在这一个出口而不是各调用点：掉线有 exit / 握手失败 / 初始化失败 / 派发时
  // 后端已不在等多条路径，漏一条就退回原 P0。
  flushUncertainReceipts('offline');
  console.warn('[narnat] ' + message + (detail ? '（' + detail + '）' : ''));
  broadcast({ type: 'rpc/error', params: { message, detail } });
}

/**
 * 该目录是否是 Narnat 后端源码根。
 *
 * 只认 main.py 不够：任何 Python 项目（如带 main.py 的 Web 服务）都会被
 * 误判成后端源码，于是扩展改用 `python main.py --rpc` 启动别人的程序——
 * 对方的依赖没装就 code=1 崩掉，面板永远「后端未连接」（实测：工作区
 * E:\桌面\HalfSugar，python 3.14 无 uvicorn）。
 * 加一条 narnat_agent/ 包目录，只对真仓库生效；开发态源码联调不受影响。
 * @param {string} [dir]
 * @returns {boolean}
 */
function isNarnatSource(dir) {
  if (!dir) return false;
  const path = require('path');
  const fs = require('fs');
  if (!fs.existsSync(path.join(dir, 'main.py'))) return false;
  try {
    return fs.statSync(path.join(dir, 'narnat_agent')).isDirectory();
  } catch (err) {
    return false;
  }
}

/**
 * 解析后端可执行文件。优先级：
 *   1. 用户显式配置的 narnat.rpc.executable（非默认值即视为显式）
 *   2. 工作区里能跑源码（是 Narnat 源码根 + python 可用）→ python main.py --rpc
 *   3. 扩展自带的 bin/narnat.exe（发布形态）
 *   4. PATH 里的 narnat.exe
 * 前两条让「开发态」无需编译就能联调，后两条是发布形态。
 * @returns {{executable: string, args: string[], cwd?: string, timeout: number, kind: string}}
 */
function rpcSettings() {
  const config = vscode.workspace.getConfiguration('narnat');
  const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  const cwd = folder ? folder.uri.fsPath : undefined;
  const timeout = config.get('rpc.timeout', 30000);
  const rawArgs = config.get('rpc.args', ['--rpc']);
  const args = Array.isArray(rawArgs) ? rawArgs : ['--rpc'];

  const configured = config.get('rpc.executable', '');
  if (configured && configured !== 'narnat.exe') {
    return { executable: configured, args, cwd, timeout, kind: 'configured' };
  }

  if (isNarnatSource(cwd)) {
    return {
      executable: process.platform === 'win32' ? 'python' : 'python3',
      args: ['main.py', ...args],
      cwd,
      timeout,
      kind: 'source'
    };
  }

  // 开发态兜底：扩展目录的上一级若是仓库根（是 Narnat 源码），用源码启动。
  // 让「任意工作区 + 扩展开发宿主」都能联调，不必把后端拷进工作区。
  const repoRoot = require('path').resolve(__dirname, '..', '..');
  if (isNarnatSource(repoRoot)) {
    return {
      executable: process.platform === 'win32' ? 'python' : 'python3',
      args: ['main.py', ...args],
      cwd: repoRoot,
      timeout,
      kind: 'source-repo'
    };
  }

  const bundled = require('path').join(__dirname, '..', 'bin', 'narnat.exe');
  if (require('fs').existsSync(bundled)) {
    return { executable: bundled, args, cwd, timeout, kind: 'bundled' };
  }

  return { executable: 'narnat.exe', args, cwd, timeout, kind: 'path' };
}

/**
 * 定位后端使用的配置文件路径。
 * 规则必须与后端 config/loader.py:_find_project_root 逐条一致：
 *   1. NARNAT_HOME 环境变量 → 用它（但要求 <NARNAT_HOME>/.narnat 已是目录，
 *      否则视同未设置，继续走后续规则——后端就是这么判的）
 *   2. 打包 exe 装在临时目录（VSCode 扩展目录 / 系统 temp）→ 用户主目录
 *      （升级 vsix 会把扩展目录删掉重建，后端因此刻意改道 HOME）
 *   3. 其它打包 exe / 指定可执行文件 → 该文件所在目录
 *   4. 源码启动（python main.py）→ 从 cwd 向上找已有的 .narnat，找不到用 cwd
 *      （跳过用户主目录那一层；cwd 本身是主目录时仍用它）
 * @param {object} settings rpcSettings() 的返回值
 * @returns {string|null}
 */
function resolveConfigPath(settings) {
  const path = require('path');
  const fs = require('fs');
  const os = require('os');

  const cfg = (base) => path.join(base, '.narnat', 'config', 'narnat.json');

  // 1. 显式指定优先（后端同样如此）。
  //    后端只在 <NARNAT_HOME>/.narnat 是目录时才采用该变量，否则忽略、继续往下走；
  //    前端若无条件采用，设了 NARNAT_HOME 但还没生成 .narnat 的用户（首次安装最常见）
  //    点「打开配置文件」就会指向后端根本不用的路径（实测）。
  const envHome = process.env.NARNAT_HOME;
  if (envHome) {
    try {
      if (fs.statSync(path.join(envHome, '.narnat')).isDirectory()) return cfg(envHome);
    } catch (e) { /* 不存在 / 不可读：视同未设置 */ }
  }

  if (settings.kind === 'path') {
    return null;   // 裸命令名，交给 PATH 解析，扩展推不出位置
  }

  const home = os.homedir();

  // 2. 扩展内自带的 exe：后端会把数据放到 HOME。
  //    这里不跟着走的话，「打开配置文件（填 API Key）」会指向
  //    <扩展目录>/bin/.narnat/config/narnat.json —— 一个永远不会存在的路径，
  //    新装客户唯一能填 Key 的入口直接弹「找不到配置文件」（实测）。
  if (settings.kind === 'bundled') {
    return cfg(home);
  }

  // 3. 用户指定了可执行文件
  if (settings.kind === 'configured') {
    const exe = settings.executable || '';
    if (exe && path.isAbsolute(exe) && fs.existsSync(exe)) {
      const dir = path.dirname(exe);
      if (isEphemeralDir(dir)) return cfg(home);
      return cfg(dir);
    }
  }

  // 4. 源码启动：与后端开发模式一致，从启动目录向上找一个已有的 .narnat。
  //    与后端同步跳过用户主目录这一层：装过 bundled/vsix 版的人 HOME 下已有一份
  //    自动生成的默认配置（Key 为空），跟着它会指向用户根本没在用的文件——
  //    在工作区里填 Key 自然不生效（后端读的是工作区那份）。
  //    cwd 本身就是主目录时照旧用它（直接在主目录启动是合法用法）。
  const args = settings.args || [];
  const script = args.find((a) => typeof a === 'string' && /\.py$/i.test(a));
  let base = null;
  if (script) {
    base = path.isAbsolute(script) ? path.dirname(script) : settings.cwd;
  }
  if (!base) base = settings.cwd;
  if (!base) return null;

  const homeKey = normKey(home);
  if (normKey(base) === homeKey) return cfg(base);
  let candidate = base;
  for (let i = 0; i < 10; i++) {
    if (homeKey && normKey(candidate) === homeKey) break;
    if (fs.existsSync(path.join(candidate, '.narnat'))) return cfg(candidate);
    const parent = path.dirname(candidate);
    if (parent === candidate) break;
    candidate = parent;
  }
  return cfg(base);
}

/**
 * 路径比对用的归一化（Windows 大小写不敏感），对应后端 loader.py 的 _norm_path。
 */
function normKey(p) {
  const abs = require('path').resolve(p);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

/**
 * 这个目录是不是「升级就会被删掉」的临时安装位置。
 * 标记列表与后端 loader.py:_is_ephemeral_install_dir 的 markers 逐条对应（顺序也一致）：
 *   /.vscode/extensions/ · /.vscode-insiders/extensions/ · /.vscode-server/extensions/
 *   / .cursor/extensions/ · /data/extensions/（VSCode 便携版）
 *   /appdata/local/temp/ · /tmp/
 */
function isEphemeralDir(dir) {
  const low = String(dir || '').replace(/\\/g, '/').toLowerCase();
  return low.includes('/.vscode/extensions/')
    || low.includes('/.vscode-insiders/extensions/')
    || low.includes('/.vscode-server/extensions/')
    || low.includes('/.cursor/extensions/')
    || low.includes('/data/extensions/')
    || low.includes('/appdata/local/temp/')
    || low.includes('/tmp/');
}

/**
 * 打开后端配置文件（首次使用时填 API Key）。
 * 文件不存在就先拉起一次后端——后端启动时会自动生成默认配置。
 */
async function openSettings() {
  const fs = require('fs');
  const path = require('path');
  const settings = lastRpcSettings || rpcSettings();
  let cfgPath = resolveConfigPath(settings);

  if (!cfgPath) {
    // 推不出位置（配置成了裸命令名等）：退回最可能的位置——工作区根。
    // 原先这里只弹一条「请在它所在目录查找」，用户根本不知道该去哪个目录，
    // 点了命令等于什么也没发生（实测）。至少试一下工作区根。
    const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
    if (folder) {
      cfgPath = path.join(folder.uri.fsPath, '.narnat', 'config', 'narnat.json');
    }
    if (!cfgPath) {
      const hint = settings.executable || '外部可执行文件';
      vscode.window.showWarningMessage(
        'Narnat: 当前用 ' + hint + ' 启动，配置文件位置由它自行决定。' +
        '请先打开一个工作区文件夹，再执行本命令。');
      return;
    }
  }

  if (!fs.existsSync(cfgPath)) {
    // 后端首次启动会自动写入默认配置，先拉一次
    const client = rpc;
    if (!client || !client.isConnected()) {
      try {
        await startRpc();
      } catch (e) {
        /* 启动失败也继续尝试：文件可能已被生成 */
      }
    }
    for (let i = 0; i < 40 && !fs.existsSync(cfgPath); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  if (!fs.existsSync(cfgPath)) {
    const dir = path.dirname(cfgPath);
    // 只弹「找不到配置文件」等于把用户扔在原地：他没被告知该做什么。
    // 给可操作指引——路径、找谁重新生成、以及「改完要重启后端」这条口径
    // （与文件被删除、手工修改后的提示保持一致）。
    vscode.window.showErrorMessage(
      'Narnat: 找不到配置文件 ' + cfgPath + '（目录 ' + dir + '）。' +
      '后端仍在使用内存里的旧配置；点「重启后端」（命令面板里执行 ' +
      'Narnat: 重启后端（改完配置后用））会让它重新生成默认配置，' +
      '改完需要重启后端才会生效。');
    return;
  }

  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(cfgPath));
  await vscode.window.showTextDocument(doc, { preview: false });
  const hasKey = /"接口密钥"\s*:\s*"[^"]+"/.test(doc.getText());
  if (!hasKey) {
    // 不能写「重开面板即可生效」：后端只在**进程启动时**读一次配置，
    // 重开面板（webview 重建）不会重读，密钥填了也不会生效（实测）。
    // 真实路径是：改完保存 → 扩展的配置监视会提示「需要重启后端」→ 点那个按钮。
    vscode.window.showInformationMessage(
      'Narnat: 请在「智能体 → 接口密钥」处填入 API Key，保存后按提示重启后端即可生效。');
  }
}

/**
 * 后端意外退出后的自动重连（退避 + 上限）。
 *
 * 为什么需要：后端是无窗口子进程，被系统回收、被人 taskkill、自身崩溃都
 * 不会惊动 VSCode。此前只有「重载窗口」能恢复，用户看到的是
 * 「离线：后端未连接」然后卡死。这里自动重试，连上后界面自己回到正轨。
 *
 * 退避序列 1s/2s/4s/8s/16s/30s（指数增长，封顶 30s），连续失败 6 次后停下并把
 * 原因留在 lastError 里——避免后端真坏了时无限刷错误。
 */
const RECONNECT_BASE_DELAY = 1000;
const RECONNECT_MAX_DELAY = 30000;
const RECONNECT_MAX_TRIES = 6;
/**
 * 连接稳定跑满这么久，才认为这次重连「有效」，下次崩溃时把退避计数清零。
 * 原先握手成功就清零 —— 于是「握手成功→立刻崩溃」的循环永远停在第一档
 * （实测 0.29s 一次无限重试），退避等于没起作用。
 */
const RECONNECT_STABLE_MS = 10000;
let reconnectTimer = null;
let reconnectAttempt = 0;
/** 最近一次握手成功的时刻（0 = 当前没有活动连接） */
let connectedAt = 0;
/** 重启/重连之前的当前会话名（见 notifySessionAfterRestart） */
let sessionBeforeRestart = '';

/**
 * 握手（initialize）超时后的重试退避（毫秒）：1s/2s/4s/8s，最多 4 次。
 *
 * 为什么要重试而不是判离线：后端冷启动（首次加载配置/模型、杀软扫描 exe）
 * 常常晚于 narnat.rpc.timeout 才回 initialize，此时进程是活的、后面那条
 * chat/send 会被**完整执行**。原先超时即判死：面板永久离线（只能重载窗口），
 * 界面还写着「消息未发送」，用户重发 → 后端又执行一遍（实测 data\sessions\
 * 下出现两份同样的会话）。超时只代表「状态未知」，不代表连接坏了。
 */
const HANDSHAKE_RETRY_DELAYS = [1000, 2000, 4000, 8000];
let handshakeTimer = null;
/** 已经重试过几次（0 = 首次请求） */
let handshakeAttempt = 0;
/** 连接在、但握手还没成功（状态未知：既不是就绪，也不能判离线） */
let handshakeWaiting = false;
/**
 * 每一条 chat/send 的账本：`{ wrote, reported, noticed, promise }`。
 *
 * 为什么要一张表：R25 起这段逻辑用三个互相折算的整数（uncertainChats /
 * inflightChats / inflightReported）记「谁写出去过、谁交代过了」，同一批请求
 * 会同时落在好几个字段里——漏减一处就让界面把一条消息数成两条，多加一处就
 * 让「可能已执行」的提示消失。R27、R28 连修两次都栽在这上面（R28 甚至因为
 * 「记账归零」把崩溃路径的提示整条吞掉，退回原 P0）。
 *
 * 现在收敛成单一映射：一条请求一行，四个事实都在这一行上——
 *   wrote    已写进后端 stdin（后端可能已经在执行；false = 确定没送达）
 *   reported 已经补发过 `chat/result{uncertain:true}`（界面据此不撤回它）
 *   noticed  已经发过「可能已在执行」的提示（同一条只说一次）
 *   promise  原始请求，`promise.written` 可实时取到「有没有真的写出去」
 * 补发、收口、守卫全部读同一份数据，不再有「计数之间对不上」这种状态。
 * @type {Set<{wrote: boolean, reported: boolean, noticed: boolean, promise: any}>}
 */
const chatJournal = new Set();

/**
 * 这条 chat 到底有没有写进后端。
 *
 * **以请求自己的实时状态为准**（`promise.written`），不在登记时抄快照：
 *   · spawn 失败时 write() 会先「成功」（字节进了没人读的管道），等 ENOENT
 *     回来才被复位成「未写出」—— 抄快照就会把这条当成「可能已执行」，
 *     界面于是让用户不敢重发（R28 修的正是这个 P0）；
 *   · 反过来，请求先排队、稍后才 flush 进 stdin 时，快照是 false 而实时是 true。
 * 只有拿不到实时状态（极端情况）时才退回登记值。
 * @param {any} entry
 * @returns {boolean}
 */
function entryWrote(entry) {
  if (!entry) {
    return false;
  }
  if (entry.promise && typeof entry.promise.written === 'boolean') {
    return entry.promise.written;
  }
  return !!entry.wrote;
}

/** 已写出（可能已在执行）的 chat 条数 */
function journalSent() {
  let n = 0;
  for (const entry of chatJournal) {
    if (entryWrote(entry)) {
      n += 1;
    }
  }
  return n;
}

/** 已写出、但还没交代给界面的 chat 条数 */
function journalUnreported() {
  let n = 0;
  for (const entry of chatJournal) {
    if (entryWrote(entry) && !entry.reported) {
      n += 1;
    }
  }
  return n;
}

/** 已经发过「可能在执行」提示的 chat 条数 */
function journalNoticed() {
  let n = 0;
  for (const entry of chatJournal) {
    if (entry.noticed) {
      n += 1;
    }
  }
  return n;
}

/** 账已结清（回执与提示都做过）的条目可以退场，别让它在下次补发里再被数一遍 */
function dropSettledChats() {
  for (const entry of chatJournal) {
    if (entry.reported && entry.noticed) {
      chatJournal.delete(entry);
    }
  }
}

/**
 * 跟踪一条 chat/send 的「在途」状态（已写出、还没回执）。
 *
 * 成功 → 这条已经有回执，账直接结掉；失败 → 条目留给 catch 定性
 * （「没写出去」撤回 / 「可能已执行」提示并等补发回执）。
 * @param {() => Promise<any>} run 实际发请求的动作
 * @returns {Promise<any>}
 */
function trackChat(run) {
  const entry = { wrote: false, reported: false, noticed: false, promise: null };
  chatJournal.add(entry);
  let promise;
  try {
    promise = run();
  } catch (err) {
    chatJournal.delete(entry);
    throw err;
  }
  entry.promise = promise;
  if (promise && promise.written) {
    entry.wrote = true;
  }
  return promise.then(
    (result) => { chatJournal.delete(entry); return result; },
    (err) => {
      if (err && typeof err === 'object') {
        // 把账本条目挂在错误上：catch 里要靠它判断「这条到底写出去没有、
        // 交代过没有」，而不是靠「当前连接是不是它」这种间接推断（R29 的根因）。
        err.chatEntry = entry;
        if (err.sent === true) {
          entry.wrote = true;
        }
      }
      throw err;
    }
  );
}

/**
 * 第 attempt 次重连要等多久（指数退避，封顶 RECONNECT_MAX_DELAY）
 * @param {number} attempt 从 0 开始
 * @returns {number} 毫秒
 */
function reconnectDelay(attempt) {
  return Math.min(RECONNECT_BASE_DELAY * Math.pow(2, attempt), RECONNECT_MAX_DELAY);
}

/**
 * lastInit 里的当前会话名；没有会话时返回空串。
 * @returns {string}
 */
function currentSessionName() {
  const session = lastInit && typeof lastInit === 'object' ? lastInit.session : null;
  return session && typeof session.current === 'string' ? session.current : '';
}

/**
 * 「重启/重连后处于新对话」的提示。
 *
 * 后端没有会话恢复机制：重启后 session.current 为空，但会话仍在磁盘与列表里。
 * 原先一句提示都没有，用户看到空对话区就以为历史被删了（测试方实测）。
 * 这里只提示「去哪儿找回」，**不做**自动 session/switch：自动切回会让「重启」
 * 的语义变得不可预期，还会打断用户此刻正想开的新对话。
 * @param {any} result 新连接的 initialize 返回值
 * @param {string} reason 触发原因：restart（手动/配置变更）| crash（崩溃后自动重连）
 */
function notifySessionAfterRestart(result, reason) {
  const name = sessionBeforeRestart;
  sessionBeforeRestart = '';        // 一条只提示一次
  if (!name) {
    return;
  }
  const cur = result && result.session && typeof result.session.current === 'string'
    ? result.session.current : '';
  if (cur) {
    return;                         // 后端自己回到了某个会话，不该误报
  }
  const how = reason === 'crash' ? '后端已自动重连' : '后端已重启';
  // 一行说清两件事：现在是新对话、上一段去哪儿找。
  // 原来还带「已保存在列表里」「点右上角会话按钮可切回」两句，等于把
  // 同一个意思讲三遍。
  forwardEvent({ type: 'notice', params: { text:
    how + '，进入新对话；上一段仍在会话「' + name + '」' } });
}

function scheduleReconnect(reason) {
  if (reconnectTimer) {
    return; // 已经排上了，别叠加
  }
  if (reconnectAttempt >= RECONNECT_MAX_TRIES) {
    console.warn('[narnat] 自动重连已达上限，放弃（' + reason + '）');
    // 放弃后必须留下能自救的路径：用户装完 python、改好配置、或网络恢复后，
    // 只要再发一句话就该重新起后端。没有这条会怎样（实测）：重连 5 次
    // 放弃后，发消息、点界面都不会再触发重连，只能改配置或重载整个窗口——
    // 用户根本不知道还有这个土办法。
    broadcast({ type: 'notice', params: {
      text: '⚠ 自动重连已停止（' + reason + '）\n修好后随便发一句话即可重新连接'
    } });
    return;
  }
  const delay = reconnectDelay(reconnectAttempt);
  reconnectAttempt++;
  console.log('[narnat] ' + (delay / 1000) + 's 后自动重连（第 ' +
    reconnectAttempt + ' 次，原因：' + reason + '）');
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    // 用户可能在这期间手动重载了窗口或改了配置：那时 rpc 已就绪，不必重连
    if (rpc && rpc.isConnected()) {
      console.log('[narnat] 后端已就绪，跳过自动重连');
      return;
    }
    try {
      startRpc('crash');
    } catch (err) {
      console.warn('[narnat] 自动重连失败：', err && err.message ? err.message : err);
      scheduleReconnect('重连抛错');
    }
  }, delay);
}

/**
 * 启动（或重启）后端子进程，成功后发 initialize。
 *
 * 多连接之后这里只负责「主连接」：它是一条**游离态**的后端进程（新进程必然是
 * 新对话），由池子托管 —— 全仓唯一一处 RpcClient 构造在 bg-pool.js 里。
 * 别的会话各自持有自己的连接，重启主连接不会把它们一起清掉
 * （崩溃重连时尤其重要：那几条正在跑）。
 * @param {string} [reason] 谁触发的：restart（手动/配置变更）| crash（崩溃重连）
 */
function startRpc(reason) {
  // 重启前的会话名必须在 stopRpc / lastInit 清空之前抓：后端「重启即新对话」，
  // 而会话仍躺在列表里，不提示用户就会以为历史被删了（实测）。
  // 切工作区例外：旧会话属于上一个项目，新项目的列表里根本没有它，
  // 提示「已保存在列表里」是错的。
  if (reason === 'workspace') {
    sessionBeforeRestart = '';
  } else {
    const before = currentSessionName();
    if (before) {
      sessionBeforeRestart = before;
    }
  }
  // 崩溃重连只换掉死掉的那一条：后台正在跑的会话不能被一次重连全部清掉。
  // 手动重启 / 改配置 / 切工作区则整体回收 —— 旧进程的 cwd、exe、配置全过期了。
  stopRpc({ all: reason !== 'crash' });
  const settings = rpcSettings();
  lastRpcSettings = settings;
  const pool = ensurePool();
  let entry;
  try {
    entry = pool.acquire(FREE_SESSION, { pin: true });
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    console.warn('[narnat] 无法分配后端连接：' + message);
    reportError('Narnat 后端未启动：' + message);
    return;
  }
  const client = entry.client;
  rpc = client;
  mainEntry = entry;
  lastAuthority = client;
  lastInit = null;
  lastError = null;
  setUiSession(FREE_SESSION);
  // 新主连接 = 新 cid。不在这里盖的话，界面会拿上一条（已经死了的）连接的
  // cid 去判「这条事件是不是我的」，重连后的所有事件都会被当成别人的丢掉。
  setUiCid(entry.cid);

  client.on('*', (msg) => {
    if (msg && msg.method === 'session/saved') {
      // 自动保存后会话变成了正式会话：缓存的握手快照也要跟着改。
      // 不改会怎样（实测）：重载窗口时 onWebviewReady 补发的是旧的
      // lastInit（session.current 还是 null），界面回到「(未保存)」，
      // 而磁盘上那个会话明明已经存在——用户以为自动保存没生效。
      const saved = msg.params || {};
      const cur = (typeof saved.current === 'string' && saved.current)
        ? saved.current
        : (saved.switched ? String(saved.name || '') : '');
      if (cur && lastInit && typeof lastInit === 'object') {
        lastInit.session = lastInit.session || {};
        lastInit.session.current = cur;
      }
    }
    // 【不要再在这里转发事件】事件转发统一由池子的回调（onPoolEvent）做：
    // 它会给每条事件盖上来源连接的 sess。宿主自己再转一次的话，同一条通知
    // 会被转发两遍，其中一遍没有 sess —— 界面会把它当「当前会话」的内容。
  });

  client.on('exit', (info) => {
    if (rpc !== client) {
      // 不是当前主连接。两种情形必须分开：
      //   · 它曾经是主连接、刚刚被换掉（重启/改配置）→ 正在跑的那一轮要收口；
      //   · 它已经变成后台连接（用户切走了）→ 绝不能拿它的退出去收口
      //     **当前**会话的那一轮，那一轮在另一条进程里跑得好好的。
      // 判据用 lastAuthority（只有「代表过界面的那条」才允许说话）。
      if (client === lastAuthority) {
        endTurnLocally('后端已重启。');
      }
      return;
    }
    // 进程没了：握手重试也没意义了，停掉等待中的那一次
    clearHandshakeTimer();
    handshakeWaiting = false;
    rpc = null;
    // 这条连接崩了，但它**曾经**是权威连接：挂在它上面的请求随后会 reject，
    // 那些错误必须照常走「可能已执行」的流程（见 isAuthorityClient）。
    lastAuthority = client;
    // 进程没了，但会话还在磁盘和列表里：先记下名字（下面 lastInit 会被清空），
    // 重连成功后要告诉用户去哪儿找回
    const beforeCrash = currentSessionName();
    if (beforeCrash) {
      sessionBeforeRestart = beforeCrash;
    }
    // 只有稳定跑满 RECONNECT_STABLE_MS 的连接才把退避清零；「握手成功→立刻崩溃」
    // 的循环必须继续升级退避（原先握手即清零，实测 0.29s 一次无限重试）
    if (connectedAt && Date.now() - connectedAt >= RECONNECT_STABLE_MS) {
      reconnectAttempt = 0;
    }
    connectedAt = 0;
    const code = info ? info.code : undefined;
    let why;
    if (info && info.error) {
      why = '启动失败：' + (info.error.message || info.error.code);
    } else if (code === 2) {
      // argparse 用法错误（最常见：exe 太旧，不认识 --rpc 参数）。
      // 只说「code=2」用户完全无从下手，而真因往往就是 PATH 里那个
      // 旧的 narnat.exe（它的 -v 还照样报版本号，光看版本号看不出来）。
      why = '后端不认识启动参数（code=2）。通常是 PATH 里的 narnat.exe 版本过旧、'
        + '不支持 --rpc，请升级插件或改用新版可执行文件';
    } else if (typeof code === 'number' && code !== 0) {
      // 非 0 退出要说成「异常退出」：和正常结束用同一句话，
      // 用户无法判断是「它干完了」还是「它崩了」（实测 code=3 也这么写）。
      why = '后端异常退出（code=' + code +
        (info && info.signal ? ', signal=' + info.signal : '') + '）';
    } else {
      why = '后端进程已退出（code=' + (code === undefined ? '?' : code) +
        (info && info.signal ? ', signal=' + info.signal : '') + '）';
    }
    // 【R28】spawn 失败（exe 路径配错最常见）：进程根本没起来，之前 write()
    // 的字节进的是一个没有任何进程读的管道，等于没发出去。这种情况不再需要
    // 在这里清任何计数：那条请求的 `promise.written` 恒为 false
    //（rpc-client 的 _spawnFailed 分支让 write 直接返回 'failed'），账本里
    // wrote=false 的条目永远不会被算成「已写出」，下面的 reportError 也就
    // 补不出 uncertain 回执 —— 界面只说「这条消息没有发出去」。
    if (client.spawnFailed) {
      console.log('[narnat] 后端子进程未启动（spawn 失败），在途消息一律按「未发出」处理');
    }
    // 【R29】崩溃时「已写出、还在等回执」的那条消息：前端只有 turn/begin
    // 会摘掉 [data-pending]（accepted 回执刻意不摘，见 media/narnat.js 的
    // applyChatResult）。不补这一条，回放结束后气泡仍写着「发送中」——
    // 用户既不敢重发，也等不到任何回答（第 22 轮实测的 P0：pending=1）。
    // 这一条只是把界面从「发送中」推进到「可能已执行」，不代表后端真的开工
    // 了，所以用 broadcast 而不是 forwardEvent：不能污染宿主自己的 turnActive，
    // 否则下面的 endTurnLocally 会再补一句「这一轮被中断」，而崩溃时并没有
    // 真正在跑的一轮。turnActive 为 true 时不补 —— 那种情况后端早已接受这条
    // 消息，pending 早在真正的 turn/begin 里摘过了，再补会把流式正文重置。
    if (!turnActive && journalSent() > 0) {
      broadcast({ type: 'turn/begin', params: {} });
    }
    reportError('Narnat 后端不可用：' + why, info && info.error ? String(info.error.code) : undefined);
    // 进程已经没了，缓存的握手快照必须作废。不作废会怎样（实测）：
    // 面板关着时后端崩掉，再打开面板走到 onWebviewReady —— 那里
    // `if (lastInit) 补 initialize; else if (lastError) 补 rpc/error`
    // 会把 rpc/error 整条吞掉，界面显示「● 已连接后端」，而进程早已退出。
    lastInit = null;
    // 跑轮中被杀：界面上那半截回答会永远停在那里，没有任何「这一轮没说完」
    // 的标记，用户回看时会把半句话当完整结论。这里补一条明确提示。
    // 走 endTurnLocally 而不是自己 broadcast：它会把 turnActive 一起清掉，
    // 否则标记永久停在 true，之后每次退出都误报「这一轮被中断」（实测）。
    endTurnLocally('后端已退出（' + why + '）');
    scheduleReconnect(why);
  });

  client.start();

  beginHandshake(client, reason);
}

/** 停掉等待中的握手重试（重启/退出/重新握手前调用） */
function clearHandshakeTimer() {
  if (handshakeTimer) {
    clearTimeout(handshakeTimer);
    handshakeTimer = null;
  }
}

/**
 * 握手彻底失败时的文案。
 * 不能说「消息未发送」：后端可能只是慢，那条消息很可能已经被执行。
 * @returns {string}
 */
function handshakeFailureText() {
  return '握手超时（后端可能仍在启动），点「重新连接」重试';
}

/**
 * 给离线态一个可点的重连入口。
 *
 * webview 里的离线提示是一行文本，没有按钮（前端不在本轮可改范围），
 * 所以用 VS Code 原生通知带一个「重新连接」按钮——这是宿主侧能提供的
 * 真·可点击入口；同时 host 也支持 webview 发 {type:'reconnect'}（见 handleMessage）。
 */
function offerReconnect() {
  try {
    const picked = vscode.window.showWarningMessage(
      'Narnat: 后端握手超时（它可能仍在启动，或已经卡住）。可以点下面的按钮重启后端。',
      '重新连接'
    );
    if (picked && typeof picked.then === 'function') {
      picked.then((pick) => {
        if (pick === '重新连接') {
          requestReconnect('通知按钮');
        }
      }, () => { /* 用户关掉通知：不影响自动重连 */ });
    }
  } catch (err) {
    console.warn('[narnat] 弹重连提示失败：', err && err.message ? err.message : err);
  }
}

/**
 * 用户主动要求重连（离线提示上的「重新连接」/ webview 的 reconnect 消息）。
 * 与命令 narnat.restartBackend 等价：重置退避计数后重新拉起后端。
 * @param {string} [from] 触发来源（日志用）
 */
function requestReconnect(from) {
  reconnectAttempt = 0;
  handshakeAttempt = 0;
  clearHandshakeTimer();
  handshakeWaiting = false;
  try {
    startRpc('restart');
    // 握手是异步的：等一小会儿再拉会话列表，避免拿到旧连接
    setTimeout(() => {
      if (rpc && rpc.isConnected()) refreshSessions(rpc);
    }, 1500);
    watchConfigFile();
    console.log('[narnat] 用户主动重连（来源：' + (from || '未标注') + '）');
    vscode.window.showInformationMessage('Narnat: 正在重新连接后端…');
  } catch (e) {
    vscode.window.showWarningMessage(
      'Narnat: 后端重连失败 — ' + (e && e.message ? e.message : e));
  }
}

/**
 * 开始（或重新开始）握手。
 * @param {RpcClient} client
 * @param {string} [reason]
 */
function beginHandshake(client, reason) {
  clearHandshakeTimer();
  handshakeAttempt = 0;
  handshakeWaiting = false;
  // 【R27】重连（手动/自动）前必须先把「已写出但没收到后端确认」的消息交代给界面，
  // 再开始新一轮握手。此前这里直接 uncertainChats = 0：超时期间那条消息的
  // 「可能已在执行」信息就此丢失，新一轮握手一旦失败，前端 showOffline() 会把
  // 它撤回输入框并写「这条消息没有发出去」，而同屏还挂着「可能已在执行」的
  // notice——用户按前者重发，后端再执行一遍（与 R25 修之前同一个 P0）。
  // 选「重连前补发」而不是「跨重连保留计数」：补发后信息落在界面上（前端只认
  // chat/result），后续无论是新握手成功、失败还是再重连，界面都不会撤回它；
  // 保留计数则要覆盖握手成功/失败/超时/写失败每条分支，漏一条就退回原 P0。
  // 第二个参数 announced=true：下面紧跟着一句汇总提示（「重连前有 N 条消息
  // 已写出…」），所以这批条目不必再逐条补「可能已在执行」，账当场结清。
  const carried = flushUncertainReceipts('reconnect', true);
  if (carried > 0) {
    // 只说「已写出、是否被执行不确定」，绝不说「没发出去」——两者互斥。
    forwardEvent({ type: 'notice', params: { text:
      '⚠ 重连前有 ' + carried + ' 条消息已写出但没等到后端确认\n' +
      '界面会保留它们；是否已在执行不确定，请先看会话列表再决定是否重发（重发会再执行一遍）'
    } });
  }
  requestInitialize(client, reason);
}

/**
 * 发一次 initialize。超时 → 后台退避重试（不判离线）；重试全失败才判离线。
 * @param {RpcClient} client
 * @param {string} [reason]
 */
function requestInitialize(client, reason) {
  client.request('initialize', {}).then(
    (result) => {
      if (rpc !== client) {
        return;
      }
      const wasWaiting = handshakeWaiting;
      handshakeWaiting = false;
      handshakeAttempt = 0;
      clearHandshakeTimer();
      // 【顺序要紧】校验必须在赋给 lastInit **之前**。
      // 第 25 轮 W1 实测 P0：原来先 `lastInit = result` 再校验，空包虽然被拦下、
      // 也报了 rpc/error，但它已经躺在 lastInit 里了 —— 随后 refreshSessions
      // 成功时 rememberCurrentSession 会给它补一个 session 字段，
      // 下一次面板重建时 initHasContent(lastInit) 就通过了，
      // 一个空包被当成有效握手送出去（界面「已连接但全空」，真因被掩盖）。
      // 现在只有校验通过的结果才会成为快照，空包压根进不来。
      // 握手结果必须是个对象。为空/非对象时前端 applyInitialize 一行都读不到，
      // REAL 永远不置 true —— 界面就永久停在演示态（假对话、假回答），
      // 而后端其实是好的（实测 initialize 返回 null 就复现）。
      // 这种情况当「握手失败」处理：报错并让界面知道后端不能用。
      if (!initHasContent(result)) {
        lastError = (result && typeof result === 'object')
          ? INIT_EMPTY_MSG
          : '后端返回了空的握手结果（initialize 没有内容）';
        reportError(lastError);
        return;
      }
      lastInit = result;
      lastError = null;
      // 池里的条目也要记一份握手快照：用户切走之后它就是「后台会话最近一次
      // 自报的状态」，切回来时先拿它顶上（随后还会再问一次 initialize）。
      if (mainEntry && mainEntry.client === client) {
        mainEntry.init = result;
      }
      // 记下握手时刻：退出时用它判断这次连接「撑够久了没有」，
      // 决定要不要把退避计数清零。不能在这里直接清零（见 RECONNECT_STABLE_MS）。
      connectedAt = Date.now();
      console.log('[narnat] initialize 成功，version=' + (result && result.version) +
        ' protocol=' + (result && result.protocol) +
        (wasWaiting ? '（超时后重试成功，此前只是启动慢）' : ''));
      broadcast({ type: 'initialize', params: withSession(result, uiSession, uiCid) });
      if (wasWaiting) {
        // 超时期间界面被告知的是「可能已在执行」而不是「未发送」：这里把状态说清楚，
        // 免得用户还把刚才那条当成没发出去、再发一遍（后端会再执行一遍）。
        const lookedSent = journalNoticed();
        const extra = lookedSent > 0
          ? '\n超时期间发出的 ' + lookedSent + ' 条消息没有丢，请以会话列表为准'
          : '';
        // 这里**不**把它们的账删掉：这些条目还等着「补一条 uncertain 回执」把
        // 界面钉住（前端只在收到 chat/result 后，离线时才不撤回那条消息）。
        // 删了会怎样（实测）：下一次崩溃时 showOffline() 找不到「可能已被接受」
        // 的标记，把消息撤回输入框并写「这条消息没有发出去」，而屏幕上还挂着
        // 刚才那句「可能已在执行」——两句互斥（R25 的 P0）。
        forwardEvent({ type: 'notice', params: { text:
          '✓ 后端握手成功（之前只是启动较慢），面板已恢复' + extra } });
      }
      notifySessionAfterRestart(result, reason);
      if (result && typeof result.protocol === 'number' && result.protocol > 1) {
        reportError('协议版本 ' + result.protocol + ' 高于扩展支持的版本 1，请升级扩展');
      }
      // 思考回传不再由扩展强写。
      // 原先这里每次 initialize 都发 config/set{thinkback:true}，而后端会把
      // 它持久化进用户的 narnat.json（session_callbacks.py 的 on_thinkback
      // 会 _persist_config）。后果：用户在 CLI 里 /thinkback off 关掉思考回传，
      // 下次在 VSCode 打开面板就被静默改回 true —— 面板偷偷改用户配置文件，
      // 这是不能接受的副作用（实测复现）。
      // 现在尊重用户配置：要开思考请用界面的「思考」下拉或 /thinkback 命令。
      // 连上就拉一次会话列表：否则用户打开面板看到的是空抽屉
      // （早先只在命令/session 操作后才刷新，首次打开永远是空的）
      refreshSessions(client);
    },
    (err) => {
      if (rpc !== client) {
        return;
      }
      const message = err && err.message ? err.message : String(err);
      const timeout = !!(err && err.timeout) || /请求超时|timed out|timeout/i.test(message);
      if (!timeout) {
        // 真写不出去（EPIPE / 进程已不在 / initialize 回了错误）：
        // 直接报可读错误，不重试、不刷屏。
        handshakeWaiting = false;
        clearHandshakeTimer();
        reportError('Narnat 后端初始化失败：' + message);
        return;
      }
      if (!client.isConnected()) {
        // 进程已经不在了：退出路径会负责提示与重连，这里不叠加
        handshakeWaiting = false;
        clearHandshakeTimer();
        return;
      }
      if (handshakeAttempt >= HANDSHAKE_RETRY_DELAYS.length) {
        handshakeWaiting = false;
        const text = handshakeFailureText();
        console.warn('[narnat] initialize 重试 ' + HANDSHAKE_RETRY_DELAYS.length +
          ' 次全部超时，判为不可用：' + message);
        // 重试全部失败才判离线，且文案只说「握手超时」——绝不说「消息未发送」，
        // 后端可能仍在启动，超时期间发出去的消息很可能已经执行。
        //
        // 【顺序要紧】补回执必须排在 reportError 之前。
        // 前端 `design/ui-full.html` 的撤回逻辑挂在 chat/result 上：收到
        // accepted:true 才记下「这条可能已被接受」，showOffline() 时才不撤回。
        // 而 reportError 会立刻推 rpc/error → 前端 showOffline() 把 [data-pending]
        // 那条从对话区删掉、塞回输入框、写「这条消息没有发出去」。
        // R24 把超时改发 notice 后这里漏了回执，结果同屏两句互相矛盾的话：
        // 「这条消息没有发出去」+ notice「可能已在执行 / 重发会再执行一遍」，
        // 用户照前者重发 → 后端再执行一遍（P0，R25 修的就是这个）。
        const lookedSent = journalSent();
        reportError(text, '已重试 ' + HANDSHAKE_RETRY_DELAYS.length + ' 次；最后一次：' + message);
        if (lookedSent > 0) {
          // 离线屏上也要交代清楚：那几条只是「没收到回执」，不代表没执行
          forwardEvent({ type: 'notice', params: { text:
            '⚠ 握手超时前发出的 ' + lookedSent + ' 条消息可能已被后端执行\n' +
            '是否已在执行不确定，请先看会话列表再决定是否重发（重发会再执行一遍）' } });
          // reportError 里的补发已经把回执发过了，这里再补一句汇总提示，
          // 这批条目就交代完毕，当场结清（否则下次重连会再数一遍）。
          for (const entry of chatJournal) {
            entry.noticed = true;
          }
          dropSettledChats();
        }
        offerReconnect();
        return;
      }
      const delay = HANDSHAKE_RETRY_DELAYS[handshakeAttempt];
      handshakeAttempt += 1;
      handshakeWaiting = true;
      console.log('[narnat] initialize 超时，' + (delay / 1000) + 's 后重试握手（第 ' +
        handshakeAttempt + '/' + HANDSHAKE_RETRY_DELAYS.length + ' 次）：' + message);
      // 用 notice 而不是 rpc/error：rpc/error 会让界面进离线态并把待发消息退回输入框，
      // 而这时连接是好的、消息可能已经被执行。
      forwardEvent({ type: 'notice', params: { text:
        '· 后端握手超时（可能仍在启动），正在第 ' + handshakeAttempt + ' 次重试…' } });
      clearHandshakeTimer();
      handshakeTimer = setTimeout(() => {
        handshakeTimer = null;
        if (rpc === client) {
          requestInitialize(client, reason);
        }
      }, delay);
    }
  );
}

/**
 * 停掉主连接（必要时连后台连接一起停）。
 *
 * @param {{all?: boolean}} [options]
 *   all !== false：整个池子一起回收（手动重启 / 改配置 / 切工作区 / 停用扩展）——
 *       后台连接还挂在旧 cwd、旧 exe、旧配置上，留着只会写错项目。
 *   all === false：只回收死掉的那条主连接（崩溃重连）—— 后台那几条正在跑，
 *       一次重连把它们全杀掉的代价是用户几十分钟的活。
 */
function stopRpc(options) {
  const opts = options || {};
  // 主动停止（配置变更/停用扩展）不该触发重连：取消已排队的重试
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  // 旧连接的握手重试也必须停：否则它会在新连接就绪后继续跑，
  // 把「已重试 N 次」的计数和 notice 带到新会话上。
  clearHandshakeTimer();
  handshakeWaiting = false;
  handshakeAttempt = 0;
  const old = rpc;
  const oldEntry = mainEntry;
  rpc = null;
  mainEntry = null;
  // 主连接没了：界面此刻不挂任何连接，路由键必须一起清 ——
  // 留着上一个 cid 会让新连接的 initialize/事件全被判成「别人的」。
  setUiCid('');
  if (old) {
    // 主动换掉的实例仍然「曾经是权威连接」：它上面在途的请求会 reject，
    // 那些错误的去向由 beginHandshake 的补发交代（见 isAuthorityClient）。
    lastAuthority = old;
  }
  const all = opts.all !== false;
  if (bgPool) {
    if (all) {
      bgPool.shutdownAll().catch((err) => {
        console.warn('[narnat] 关闭后端连接池失败：', err && err.message ? err.message : err);
      });
    } else if (oldEntry) {
      bgPool.release(oldEntry, 'stop').catch((err) => {
        console.warn('[narnat] 关闭旧后端失败：', err && err.message ? err.message : err);
      });
    }
  } else if (old) {
    old.dispose().catch((err) => {
      console.warn('[narnat] 关闭旧后端失败：', err && err.message ? err.message : err);
    });
  }
}

/**
 * 把「当前会话」记进握手快照。
 *
 * 为什么要单独记：lastInit 只在 initialize / session/saved 时更新，而用户
 * 用会话按钮切来切去走的是 session/switch —— 不记的话重启前 lastInit 里
 * 还是 null，P1-1 的「去哪儿找回」提示就永远不会出现（实测切完即重启时
 * 提示一条都没有）。
 * @param {unknown} name 后端报的当前会话名；空值表示回到了游离态
 */
function rememberCurrentSession(name) {
  if (!lastInit || typeof lastInit !== 'object') {
    return;
  }
  // 【关键】空包不能被"补字段"救活。
  // 第 25 轮 W1 实测 P0：空 initialize 被 requestInitialize 拦下（对的），
  // 但 refreshSessions 成功后这里会给 lastInit 补一个 session 对象，
  // 于是下一次面板重建时 onWebviewReady 的 `initHasContent(lastInit)` 就通过了 ——
  // 一个空包被当成有效握手送给 webview，前端 REAL=true、撤掉离线横幅，
  // 「已连接但全空」，而真正的错误原因（lastError）被彻底掩盖。
  // 判据与 initHasContent 保持一致：本身没有实质内容的快照，一律不去修饰它。
  if (!initHasContent(lastInit)) {
    return;
  }
  lastInit.session = lastInit.session || {};
  lastInit.session.current = typeof name === 'string' && name ? name : null;
}

/**
 * 「未命名活连接」在会话列表里的**行名**前缀。
 *
 * 为什么需要一个占位名而不是直接给空串：会话列表用 `data-name` 当行的身份
 * （点击、高亮、行内确认全靠它），空串会让「所有未保存对话」共用一行。
 * 所以行名 = 前缀 + cid —— cid 唯一且终生不变，两条未命名连接因此是两行。
 *
 * 为什么选 `\u0001` 这个控制字符（而不是 `\u0000` 或 `?` 之类）：
 *   · 它**不可能出现在真实会话名里**：会话名最终是磁盘上的文件名，用户
 *     没法在终端/输入框里敲出 U+0001（`/save` 走的是行内文本），
 *     所以不会与真实行撞名；
 *   · 它**能活着穿过 HTML**：`\u0000` 在 HTML 属性值里会被解析器换成
 *     U+FFFD（行名写进去、读出来就不是同一个串了），U+0001 不在那条规则里；
 *   · webview 侧有一份**逐字相同**的常量（design/ui-full.html 的
 *     `LIVE_NAME_PREFIX`），两边必须一起改，否则那一行会显示成一串乱码。
 * 除了这个前缀，行上还有显式字段 `live` / `liveOnly` / `cid` —— 判据优先用
 * 字段，前缀只用于「显示文案」和「这条行名不是真会话名」的兜底判断。
 */
const LIVE_NAME_PREFIX = '\u0001unsaved:';
/* 显示文案（「未保存对话」）不在这里用：文案归 webview
   （design/ui-full.html 的 LIVE_UNSAVED_LABEL），宿主只管行身份与字段。
   两边靠 `live` / `liveOnly` / `cid` 三个显式字段对接，不靠文案。 */

/** 拼一条未保存连接的行名 */
function liveRowName(cid) {
  return LIVE_NAME_PREFIX + cid;
}

/**
 * 这条池条目还活着吗（进程在、不在回收途中）。
 * 与 bg-pool 内部的 `_alive` 判据保持一致，但这里是宿主侧的独立判断：
 * 池子可能还留着一个已崩但未摘除的条目，那种不能进列表（点进去必然报错）。
 * @param {any} entry
 * @returns {boolean}
 */
function poolEntryAlive(entry) {
  if (!entry || entry.closing || !entry.client) return false;
  if (typeof entry.client.isConnected === 'function') {
    return !!entry.client.isConnected();
  }
  return !entry.exited;
}

/**
 * 这条连接内存里的消息条数（拿不到就 0）。
 * 用 `initialize` 快照里的 messages —— 那正是「这条连接自己记得的对话」，
 * 比磁盘上的文件新（自动保存有 token 阈值，没到阈值根本不写盘）。
 * @param {any} entry
 * @returns {number}
 */
function liveMessageCount(entry) {
  const session = entry && entry.init && entry.init.session;
  return (session && Array.isArray(session.messages)) ? session.messages.length : 0;
}

/**
 * 把「池子里有活连接、但磁盘列表里没有」的会话合成行，合并进 session/list 的结果。
 *
 * **这是 P08 的核心修补：行全集 = 磁盘会话 ∪ 池里的活连接。**
 * 后端 `session/list` 只报磁盘上的会话文件（`server.py::_m_session_list` →
 * `list_sessions_tree_checked`），而未命名会话没落盘（自动保存有 token 阈值），
 * 于是「正在后台干活的那个未保存对话」在列表里**根本不存在** —— 用户点一次
 * 「新建对话」，那一行就凭空消失，要等它跑完、自动保存成功才回来。
 * 而它的内容明明还活在池子里那条连接的进程中。行全集归宿主算，webview 只看
 * 「行」，不必知道这一行是磁盘来的还是内存来的（下沉复杂性）。
 *
 * 规则：
 *   · 未命名（`entry.session === ''`）→ **一定**加一行，行名用占位名（带 cid）；
 *   · 已命名但磁盘 groups 里找不到同名 → 也加一行（自动保存还没落盘但已被自动命名）；
 *   · 磁盘上已经有这一行 → **不重复加**，以磁盘那行为准，只补 `live` / `cid`
 *     （点它仍能按 cid 路由到那条连接）；
 *   · 合成行的形状与后端给的行**完全一致**（`{name,time,count,group,ghost,
 *     current,deleted,children}`），额外带 `cid` 与 `live` / `liveOnly`；
 *   · 插到 `groups[0].sessions` 的**最前面**（今天那组顶部）。
 *
 * 纯函数（不读全局）：`entries` 由调用方给（生产是 `bgPool.list()`，
 * `scripts/verify-bg-live-rows.js` 直接喂假条目，不必起后端）。
 *
 * @param {any} payload 后端 session/list 的结果
 * @param {any[]} entries 池里的条目（bgPool.list() 的形态）
 * @returns {any} 合并后的新 payload（`groups` 一定是新数组；输入不是对象就原样返回）
 */
function mergeLiveRows(payload, entries) {
  const src = (payload && typeof payload === 'object') ? payload : payload;
  if (!src || typeof src !== 'object') return src;
  if (!Array.isArray(src.groups)) return src;
  // groups / sessions / 行都复制一层：调用方给的很可能是后端回执对象，
  // 就地 unshift 或就地盖 live/cid 会让「同一份行对象被两处当成不同快照」这种
  // 坑显形（也让人没法把这个函数当纯函数测）。行对象都很小，复制一遍无成本。
  const groups = src.groups.map((g) => (g && typeof g === 'object')
    ? Object.assign({}, g, {
      sessions: Array.isArray(g.sessions)
        ? g.sessions.map((s) => ((s && typeof s === 'object') ? Object.assign({}, s) : s))
        : []
    })
    : { sessions: [] });
  const groupLabel = (groups[0] && typeof groups[0].label === 'string') ? groups[0].label : '';

  // 磁盘上已有的名字（父会话名 + 「父/子」全路径都算）
  const onDisk = new Set();
  for (const g of groups) {
    for (const s of g.sessions) {
      if (!s || typeof s.name !== 'string' || !s.name) continue;
      onDisk.add(s.name);
      const kids = Array.isArray(s.children) ? s.children : [];
      for (const c of kids) {
        if (c && typeof c.name === 'string' && c.name) onDisk.add(s.name + '/' + c.name);
      }
    }
  }

  const list = Array.isArray(entries) ? entries : [];
  // 顺序：前台那条（用户此刻正看着）在最前，其余按创建时间 —— 与抽屉里
  // 「最新的在最上面」的观感一致；不排序的话顺序取决于池子内部的增删历史。
  const ordered = list
    .filter((entry) => poolEntryAlive(entry))
    .slice()
    .sort((a, b) => {
      const pa = a.pinned ? 1 : 0;
      const pb = b.pinned ? 1 : 0;
      if (pa !== pb) return pb - pa;
      return (a.createdAt || 0) - (b.createdAt || 0);
    });

  const added = [];
  const handled = new Set();
  for (const entry of ordered) {
    const name = (typeof entry.session === 'string') ? entry.session : FREE_SESSION;
    const cid = (typeof entry.cid === 'string') ? entry.cid : '';
    if (name) {
      if (onDisk.has(name)) {
        // 磁盘上已经有这一行：以磁盘那行为准，只补「它在池里还有一条活连接」。
        // 补 cid 是为了让点击能按 cid 路由到那条连接（而不是按名字去磁盘读）。
        for (const g of groups) {
          for (const s of g.sessions) {
            if (!s || s.name !== name) continue;
            s.live = true;
            if (cid) s.cid = cid;
          }
        }
        continue;
      }
      if (handled.has(name)) continue;   // 同名两条（撞名）：列表里只留一行
      handled.add(name);
      added.push({
        name,
        time: '',
        count: liveMessageCount(entry),
        group: groupLabel,
        ghost: false,
        current: name === uiSession,
        deleted: false,
        children: [],
        cid,
        live: true,
        // liveOnly：磁盘上**没有**这一行，只能靠池子里的连接看到它。
        // webview 据此判断「点它不能走 sessionSwitch」（后端会回会话不存在），
        // 必须走 peek（按 cid 取内存历史）。
        liveOnly: true
      });
      continue;
    }
    // 未命名：一条连接一行，行名带上 cid 才唯一
    if (!cid) continue;                  // 连 cid 都没有：定位不了，宁可不画
    const rowName = liveRowName(cid);
    if (handled.has(rowName)) continue;
    handled.add(rowName);
    added.push({
      name: rowName,
      time: '',
      count: liveMessageCount(entry),
      group: groupLabel,
      ghost: false,
      current: cid === uiCid,
      deleted: false,
      children: [],
      cid,
      live: true,
      liveOnly: true
    });
  }

  if (added.length) {
    if (!groups.length) groups.push({ label: groupLabel, sessions: [] });
    groups[0].sessions = added.concat(groups[0].sessions);
  }
  return Object.assign({}, src, { groups });
}

/**
 * 池子的**成员集合**变了（新增一条活连接 / 回收了一条）→ 会话列表的行全集变了。
 *
 * 为什么不在每次 `sendBgSnapshot()` 之后都重刷：bg/status 全量快照在
 * **每条连接**的每一轮 turn/begin、turn/end 之后都会发一次，而
 * `session/list` 是一次真后端的磁盘扫描请求 —— 挂上去就是请求风暴
 * （8 条后台连接各跑一轮 = 十几条多余的 session/list）。
 * 所以改成「只有成员增删才刷」，由 bg-pool 的 `onMembersChanged` 触发，
 * 再加 120ms 去抖（新建对话一次操作会连着 spawn 一条、回收一条）。
 */
const LIVE_ROWS_REFRESH_MS = 120;
/** 上面的去抖定时器（null = 没有待执行的刷新） @type {any} */
let liveRowsTimer = null;

/**
 * 安排一次「行全集」重刷（去抖）。窗口期内的多次成员变化合并成一次请求。
 */
function scheduleLiveRowsRefresh() {
  if (liveRowsTimer) return;
  liveRowsTimer = setTimeout(() => {
    liveRowsTimer = null;
    // 用**主连接**去问磁盘列表：刚 spawn 的那条连接可能还在握手，
    // 向它发 session/list 会失败（后端没 initialize 完）。
    const conn = (rpc && typeof rpc.isConnected === 'function' && rpc.isConnected())
      ? rpc
      : (() => {
        const entry = currentPoolEntry();
        return (entry && entry.client && typeof entry.client.isConnected === 'function'
          && entry.client.isConnected()) ? entry.client : null;
      })();
    if (!conn) return;      // 一条可用连接都没有：列表本来也无从刷新
    refreshSessions(conn);
  }, LIVE_ROWS_REFRESH_MS);
  // 别因为这个定时器把 Node 事件循环钉住（扩展宿主里无所谓，脚本里利索）
  if (liveRowsTimer && typeof liveRowsTimer.unref === 'function') liveRowsTimer.unref();
}

/**
 * 拉一次会话列表并推给 webview。
 *
 * 多连接之后「谁回的这一份」要分清：session/list 的 `current` 是**那条连接自己**
 * 的当前会话，后台连接的 current 与界面此刻显示的会话无关 —— 直接照抄会让
 * 顶栏会话名跳成别人。所以只有主连接报的 current 才写进 lastInit。
 *
 * P08：推送之前先过一遍 `mergeLiveRows` —— 后端的列表**只有磁盘上的会话**，
 * 而池里还有「未命名、没落盘但还活着」的连接。行全集在这里拼齐，webview
 * 只管画行（它不必知道这一行来自磁盘还是内存）。
 * @param {RpcClient} client
 */
async function refreshSessions(client) {
  try {
    const result = await client.request('session/list', {});
    if (!isLivePoolClient(client) && !isAuthorityClient(client)) {
      return;
    }
    // 这份列表是哪条连接回的：cid 优先按 client 反查（后台连接的列表也要
    // 带上它自己的 cid，否则界面没法把「这条会话名 → 哪条连接」记下来）。
    const askCid = (() => {
      const entry = bgPool ? bgPool.getByClient(client) : null;
      return (entry && typeof entry.cid === 'string') ? entry.cid : uiCid;
    })();
    const payload = (result && typeof result === 'object') ? Object.assign({}, result) : result;
    if (rpc === client) {
      // 只在后端明确报了 current（字符串或 null）时更新；老后端不带该字段时
      // 别把已知的会话名抹掉
      if (payload && (payload.current === null || typeof payload.current === 'string')) {
        rememberCurrentSession(payload.current);
      }
    } else if (payload && typeof payload === 'object') {
      payload.current = uiSession || null;
    }
    // 行全集 = 磁盘会话 ∪ 池里的活连接（见 mergeLiveRows）。
    // 后端只看得到磁盘上的会话文件，未命名会话没落盘 —— 不补这一段，
    // 用户点一次「新建对话」，后台还在干活的那个未保存对话就从列表里消失了。
    const merged = mergeLiveRows(payload, bgPool ? bgPool.list() : []);
    broadcast({ type: 'session/list', params: withSession(merged, uiSession, askCid) });
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    console.warn('[narnat] session/list 失败：', message);
    // 失败也必须回一条 session/list，否则前端永远等不到回执：
    //   · 点「展开其余」时按钮永久停在「正在加载全部会话…」（data-pending 不释放）
    //   · 面板刚打开时自动刷新失败 → 抽屉空白，且屏幕上没有任何说明
    //     （用户以为会话全没了）
    // 前端 applySessionList 已经支持 { groups, error } 形态（会画一行
    // 「读取会话列表失败」并在下次成功时撤掉），所以这里按那个契约回即可。
    // 只给 error 不给 groups 不行 —— 前端会因 groups 不是数组整条丢弃。
    if (isLivePoolClient(client) || isAuthorityClient(client)) {
      const errEntry = bgPool ? bgPool.getByClient(client) : null;
      const errCid = (errEntry && typeof errEntry.cid === 'string') ? errEntry.cid : uiCid;
      broadcast({ type: 'session/list', params: withSession({
        groups: [], current: null, isChild: false,
        error: '读取会话列表失败：' + message
      }, uiSession, errCid) });
    }
  }
}

/**
 * 这条 chat/send 是不是「已经写到后端、只是没等到回执」？
 *
 * rpc-client 给每个请求盖 sent 字段：true=已写进 stdin（后端可能已经在执行），
 * false=确定没发出去（EPIPE / 未 spawn）。只有后者才能对用户说“消息未发送”。
 * @param {any} err
 * @returns {boolean}
 */
function chatMaybeSent(err) {
  return !!(err && err.sent === true);
}

/**
 * 如实告诉用户「可能已在执行」，而不是「未发送」。
 *
 * 走 notice 而不是 chat/result：前端收到 accepted:false 会把消息撤回输入框并
 * 写「消息未发送」，用户照着重发 → 后端再执行一遍（实测两份同样的会话）。
 * 同一条请求只提示一次（账本上的 noticed）：崩溃时它既会碰到离线路径、又会
 * 碰到 catch，提示两遍等于让用户怀疑是不是发了两条。
 * @param {any} err
 * @returns {boolean} 这次是否真的提示了（false = 之前已提示过）
 */
function noteChatMaybeAccepted(err) {
  const entry = err && err.chatEntry;
  if (entry) {
    if (entry.noticed) {
      return false;
    }
    entry.noticed = true;
  }
  const ms = err && typeof err.timeoutMs === 'number' && err.timeoutMs > 0
    ? err.timeoutMs
    : (lastRpcSettings && lastRpcSettings.timeout ? lastRpcSettings.timeout : 30000);
  const secs = Math.max(1, Math.round(ms / 1000));
  const text = err && err.timeout
    ? '⚠ 后端未在 ' + secs + ' 秒内确认，这条消息可能已在执行\n' +
      '请先看会话列表再决定是否重发（重发会再执行一遍）'
    : '⚠ 与后端的连接在处理这条消息时中断，它可能已被执行\n' +
      '请先看会话列表再决定是否重发（重发会再执行一遍）';
  console.log('[narnat] chat/send 未收到回执（' + (err && err.message ? err.message : err) +
    '），按「可能已执行」上报');
  forwardEvent({ type: 'notice', params: { text } });
  return true;
}

/**
 * 把「已写出但没收到后端确认」的 chat 条数如实交代给界面。
 *
 * 补一条 `chat/result{accepted:true, uncertain:true}`：前端只认 accepted:true
 * 才在离线时**不**把那条消息撤回输入框（前端禁改，只能这样表达）。这不是
 * 「后端已受理」——uncertain:true / count / inFlight 明说只是写出去过。
 * @param {string} reason 触发场景（写进回执，便于诊断）
 * @param {boolean} [announced] 调用方紧接着还会发一句汇总提示：那这批条目就算
 *        已经交代过，catch 里不必再逐条补「可能已在执行」。
 * @returns {number} 交代了几条；0 = 没有这类消息，什么也没发
 */
function flushUncertainReceipts(reason, announced) {
  // 谁还没交代过？只认账本：一条请求一行，`reported` 一置就再也不会被数第二遍
  //（R28 之前靠两个计数相减，漏减一处就把同一条消息数成两条）。
  const fresh = [];
  for (const entry of chatJournal) {
    if (entryWrote(entry) && !entry.reported) {
      fresh.push(entry);
    }
  }
  if (!fresh.length) {
    return 0;
  }
  for (const entry of fresh) {
    entry.reported = true;
    if (announced) {
      entry.noticed = true;
    }
  }
  broadcast({ type: 'chat/result', params: {
    accepted: true,
    uncertain: true,
    count: fresh.length,
    inFlight: chatJournal.size,
    reason: reason || ''
  } });
  dropSettledChats();
  return fresh.length;
}

/**
 * chat 类请求失败时的统一出口（两个调用点共用，避免逻辑漂移）。
 *
 * 判据只有一条：**这条请求到底有没有写进后端**。写出去过就按「可能已执行」
 * 上报（绝不能说没发出去），确定没写出就交回调用方撤回。
 * @param {RpcClient} client 发起这条请求的连接
 * @param {any} err
 * @returns {boolean} true = 已经处理完，调用方直接 return
 */
function settleChatFailure(client, err) {
  const entry = err && err.chatEntry;
  // 「后端明确拒绝」必须与「状态未知」区分开。
  // 后端回了一个合法的 JSON-RPC error 响应（err.code 有值），意味着这条请求
  // **已经被后端收到并处理过**，它给出的是明确的拒绝（如 -32000 busy、-32603 内部错），
  // 消息**没有被执行**。这时说「可能已执行、别重发」是错的 —— 实测后果：
  //   用户在 busy 时发一条 → 气泡永久停在发送中、没有「未发送」标记、
  //   还被告知「可能已被执行，请勿重发」→ 他既等不到回答，也不敢重发。
  // 而「写出过但没等到回执」（超时 / 进程崩溃）才是真的状态未知。
  // 判据：后端回了 JSON-RPC error 响应 = 它**收到并处理过**这条请求，
  // 给出的是明确拒绝（-32000 busy / -32603 内部错 / -32601 方法不存在 /
  // -32602 参数错）—— 这几种都意味着消息**没有被执行**，说「可能已执行」
  // 反而让用户不敢重发。
  // 只有「写出过但没等到任何回执」（超时 / 进程崩溃）才是真的状态未知。
  //
  // 边界的处理：
  //   · `code === 0` / 空字符串：JSON-RPC 规范里 0 不是合法错误码，
  //     出现了说明对端非标准 —— 按「未知」处理更保守（不撤回，让用户自己判断），
  //     因为撤回的代价是「用户重发 → 后端再执行一遍 → 重复会话」。
  //   · `code` 为负数（标准）：明确拒绝。
  //   · `code` 为正数：非标准但确实是对端主动回的 → 也按明确拒绝。
  const rejected = !!(err && typeof err.code === 'number' && err.code !== 0);
  const wrote = !rejected && (chatMaybeSent(err) || entryWrote(entry));
  if (!wrote) {
    // 确定没送出（EPIPE / spawn 失败 / 未连接），**或后端明确拒绝**：
    // 都回 accepted:false 让界面把消息撤回输入框/标「未发送」——这时说
    // 「没发出去」是真话，用户重发也不会造成重复执行。
    if (entry) {
      chatJournal.delete(entry);
    }
    return false;
  }
  const authority = isAuthorityClient(client) || isLivePoolClient(client);
  if (!authority && !(entry && entry.reported)) {
    // 真正被换掉的旧实例、且这笔账还没交代过：它有没有执行会由重连时的补发
    // 统一交代（beginHandshake → flushUncertainReceipts）。这里再说一遍就是
    // 同一个错误记两次账（R28 的 P1-1 实测 count=2 而实际 1 条）。
    return true;
  }
  noteChatMaybeAccepted(err);
  if (entry && entry.reported) {
    // 补发的回执（界面不撤回）+ 这句提示都已完成，这条到此结清，
    // 别让它在下一次重连时被再数一遍（R28 的 P1-2）。
    chatJournal.delete(entry);
  }
  return true;
}

/**
 * 把一条 webview 消息转成 RPC 请求。
 * @param {string} type
 * @param {string} method
 * @param {any} params
 */
/**
 * 「为了让前端别停在加载态」的按类型失败回执。
 *
 * 两处调用：dispatch 的 catch（RPC 抛错）和 dispatch 开头的掉线早退。
 * 抽成一个函数是因为**掉线那条更早的出口**曾经漏过（第五轮 R42 实测）：
 * 只有 catch 里有回执，掉线时只发 rpc/error，于是 skillList / configDescribe /
 * narnatmdGet / narnatmdSet 这四条会让界面永久停在「正在读取…」。
 *
 * 手工维护两份会漂移，所以这里只有一份定义。
 * @param {string} type webview 消息类型
 * @param {string} message 可读失败原因
 * @param {object} [params] 原始参数（session/result 需要用它的 action/name）
 * @param {object} [errData] JSON-RPC 错误的 data（透传 retryable/canForce）
 * @param {object} [route] 这条请求的路由结果（盖 sess / routedTo 用）
 */
function failReceipt(type, message, params, errData, route) {
  /**
   * 本函数的唯一出口：失败回执同样要带 sess / routedTo。
   * 不带的话 webview 无法判断「这条失败是 A 的还是 B 的」——
   * 而反向通道回落时，routedTo 是唯一能说明「实际发给了谁」的字段。
   */
  const send = (receiptType, payload) => {
    const body = (payload && typeof payload === 'object') ? payload : {};
    broadcast({ type: receiptType, params: withRoute(body, route) });
  };
  // chat/cancel 失败必须显式回执：否则 webview 会一直停在「运行中」
  // （stop 按钮不还原、输入框不可用）。busy 是最常见的失败原因。
  if (type === 'chat') {
    send('chat/result', { accepted: false, error: message });
  } else if (type === 'cancel') {
    send('cancel/result', { cancelled: false, error: message });
  } else if (type === 'sessionList') {
    // sessionList 失败也必须回执：用户点「展开其余」时按钮会停在
    // 「正在加载全部会话…」永不恢复（data-pending 不释放）；
    // 面板打开时的自动刷新失败则让抽屉空白且毫无说明（用户以为会话全丢）。
    // 按前端已支持的 { groups, error } 契约回，前端会画一行
    // 「读取会话列表失败」并在下次成功时撤掉。
    send('session/list', {
      groups: [], current: null, isChild: false,
      error: '读取会话列表失败：' + message
    });
  } else if (type === 'sessionHistory') {
    // 失败也必须回执：不回的话界面那个「加载中…」按钮永远不还原，
    // 用户反复点也没用（锁只在回执到达时解开，见 ui-full.html 的 OFFLINE_BLOCKED/回执复位）。
    send('history/result', { ok: false, error: message });
  } else if (isSkillListType(type)) {
    // 技能目录读不到/扫不动时也要回执：界面在等这一份候选，
    // 不回就永远停在「没有技能」——和「没有技能」看起来一样，但原因完全不同。
    send('skill/result', { items: [], error: message });
  } else if (type === 'configDescribe') {
    // 设置面板在等这一份配置全貌，不回就永远停在「正在读取配置…」。
    send('config/describe', { ok: false, items: [], groups: [],
      error: message, message: message });
  } else if (type === 'narnatmdGet') {
    send('narnatmd/result', { ok: false, error: message,
      message: message });
  } else if (type === 'narnatmdSet') {
    send('narnatmd/saved', { ok: false, error: message,
      message: message });
  } else if (type === 'configSet') {
    // config/set 抛错（-32000 写盘失败 / -32603 内部错误）必须回执。
    // 不回执会怎样（实测）：界面点下拉时已经本地打了勾、换了按钮文字，
    // 后端其实没写成功 —— 用户以为切换了模型，下次重开面板又变回旧值。
    send('config/result', { ok: false, error: message, message });
    send('configSet/result', { ok: false, error: message, message });
  } else if (type === 'confirmReply') {
    // confirm/reply 失败（超时、后端已不在等这条确认）也必须回执。
    // 不回执会怎样（实测）：界面点完就写了「已提交确认，等待后端执行…」，
    // 而后端根本没收到 —— 那句话永久停在等待状态，用户一直等一个不会发生的执行。
    send('confirm/result', {
      accepted: false, ok: false, error: message, message: message
    });
  } else if (type === 'chatInsert') {
    // 插话失败（掉线、旧后端没有 chat/insert 回 -32601、内部错误）也必须回执。
    // 不回执会怎样：前端在 submitInsert 里已经把输入框清空了，它等的就是这个
    // 返回值 —— 没有回执，用户打的那句话既没进队列、也没回到输入框，屏幕上
    // 一条痕迹都没有（比原来「静默 return」更糟）。reason 用一个前端认识的
    // 专有值，避免被误当成 'idle'（那会让它改走普通发送）。
    send('chatInsert/result', {
      inserted: false, reason: 'error', error: message, message: message
    });
  } else if (type === 'queueSteer') {
    // 「插话发送」失败必须回执。后端 -32010（当前轮次已结束）是最常见的拒绝，
    // 前端要靠这条回执解 busy，并把原因显示出来 —— 不回执会怎样：那一行三颗
    // 按钮永久 disabled（点下去就置 busy，只等这一条），用户以为面板卡死；
    // 而消息其实还在排队队列里，等这一轮跑完才发出去。
    send('queueSteer/result', {
      steered: false, error: message, message: message
    });
  } else if (type === 'queueRemove' || type === 'queueEdit') {
    // 同一条理由：删/改的回执没到，busy 就不解，行也停在原地。
    const key = type === 'queueRemove' ? 'removed' : 'edited';
    const payload = { error: message, message: message };
    payload[key] = false;
    send(type + '/result', payload);
  } else if (type === 'command') {
    // command/exec 抛错（-32000 业务拒绝、-32603 内部错误）时也必须回执。
    // 原来这条只在 handled:false 时回，异常路径一条都不发 —— 界面点了
    // 「保存当前为…」完全没反应，用户不知道存没存（实测）。
    send('command/result', {
      command: (params && params.command) || '',
      args: (params && params.args) || '',
      text: (params && params.text) || '',
      origin: (params && params.origin) || '',
      ok: false, handled: true, noop: false, lines: [message],
      stateChanged: [], error: message
    });
  } else if (type === 'sessionNew' || type === 'sessionSwitch' ||
             type === 'sessionDelete' || type === 'sessionRename' ||
             type === 'sessionExplore' || type === 'sessionDone') {
    // 会话操作失败也必须回执：原来这类失败只走 reportError，
    // 前端压根不知道「新建没成功」，用户会以为已经开了新对话，
    // 接着 /save 就把上一段的全部历史存进新会话（实测真的发生过）。
    //
    // canForce（后端 -32010）：后端因为「上一轮还在执行工具、收口不了」而
    // 拒绝切换时，界面需要知道这是**可强制继续**的拒绝（而不是真坏了），
    // 才能弹「强制切换」让用户自己决定。掉线路径的 errData 是空对象，
    // 透传出去就是 false —— 语义正确（掉线不是「可强制」的拒绝）。
    send('session/result', {
      action: type, error: message,
      retryable: !!(errData && errData.retryable),
      canForce: !!(errData && errData.canForce)
    });
  }
}

/* ------------- 请求路由：一条消息该发给哪个会话的连接（P02） ------------- */

/**
 * 这些 webview 消息属于「当前界面所处的会话」：它们会跑轮次 / 动这条会话的
 * 上下文，必须打给那个会话自己的连接。
 *
 * `cancel` 之所以在这里就够了，是因为「停止按钮只停当前会话那一条连接」这件事
 * 由**路由**保证，不需要再遍历所有连接去逐个 cancel（遍历反而会掐断后台会话）。
 */
const SESSION_ROUTE_TYPES = {
  chat: 1, cancel: 1, chatInsert: 1, insertList: 1, insertEdit: 1, insertRemove: 1,
  queueList: 1, queueEdit: 1, queueRemove: 1, queueSteer: 1, confirmReply: 1, command: 1
};

/**
 * 这些不跑轮次，串行到「主连接」（界面当前所在的那一条）即可。
 * 单独列出来不是为了分流（它们与上面落到同一条连接），而是为了让
 * 「哪些消息有资格代表界面」这件事在代码里有一张能逐行看懂的名单。
 */
const MAIN_ROUTE_TYPES = {
  sessionList: 1, sessionHistory: 1, sessionDelete: 1, sessionRename: 1,
  sessionDone: 1, configSet: 1, configDescribe: 1, narnatmdGet: 1, narnatmdSet: 1,
  skillList: 1, 'skill/list': 1
};

/**
 * 目标会话已经有连接时返回它（session/switch 的上游用它决定「复用」）。
 *
 * 认三个键，优先级从高到低：`cid`（P07 的新路由键，唯一且不受改名影响）、
 * `name`（正常切换）、`sess`（P03 走反向通道指定「要切回哪条连接」）。
 * 只认 name 的话，一条只带 sess/cid 的 sessionSwitch 会落到默认路由上，
 * 被真的发成 session/switch —— 那会把目标连接正在跑的那一轮掐断。
 * @param {any} params
 * @returns {any | null}
 */
function switchTargetEntry(params) {
  const p = (params && typeof params === 'object') ? params : {};
  const cid = (typeof p.cid === 'string') ? p.cid.trim() : '';
  const name = (typeof p.name === 'string') ? p.name.trim() : '';
  const sess = (typeof p.sess === 'string') ? p.sess.trim() : '';
  if (!bgPool || (!cid && !name && !sess)) {
    return null;
  }
  const entry = cid ? bgPool.getByCid(cid) : bgPool.get(name || sess);
  if (!entry || entry.closing || !entry.client) {
    return null;
  }
  if (typeof entry.client.isConnected === 'function' && !entry.client.isConnected()) {
    return null;
  }
  return entry;
}

/** 拼 session/result 时要丢掉的握手字段（它们只属于 initialize，不属于切会话回执） */
const ADOPT_SKIP_KEYS = {
  session: 1, theme: 1, inputHistory: 1, version: 1, protocol: 1,
  workdir: 1, configWarnings: 1, apiKeyMissing: 1
};

/**
 * 用某条连接自己的握手快照拼一份 session/switch 回执。
 *
 * 为什么能这么拼：`initialize` 回的就是那条进程**当前**的会话状态
 * （session.current / messages / isChild）加上会话级配置快照，
 * 与后端 session/switch 的返回字段是同一套。区别只在于——我们没发 switch，
 * 所以那个进程正在跑的那一轮不会被掐断。
 * @param {any} entry
 * @param {any} init
 * @returns {object}
 */
function switchPayloadFromInit(entry, init) {
  const src = (init && typeof init === 'object') ? init : {};
  const session = (src.session && typeof src.session === 'object') ? src.session : {};
  const out = {};
  for (const key of Object.keys(src)) {
    if (ADOPT_SKIP_KEYS[key]) continue;
    out[key] = src[key];
  }
  out.action = 'sessionSwitch';
  out.current = (typeof session.current === 'string' && session.current)
    ? session.current
    : entry.session;
  out.isChild = !!session.isChild;
  if (Array.isArray(session.messages)) {
    out.messages = session.messages;
    out.messageCount = session.messages.length;
  }
  if (typeof session.hasMore === 'boolean') out.hasMore = session.hasMore;
  if (session.before !== undefined) out.before = session.before;
  if (typeof session.total === 'number') out.total = session.total;
  return out;
}

/**
 * 切回一条**已经在跑**的连接。
 *
 * 关键：这里**不发 session/switch**。发过去会让后端
 * `_settle_before_context_change` 掐断它自己正在跑的那一轮 ——
 * 而「切回 A 还能看到它这一路的完整过程」正是本任务要的效果。
 * 因此改为向它要一份自己的快照（initialize，纯读），拼成切换回执。
 * @param {any} entry
 */
async function adoptSessionSwitch(entry) {
  const client = entry.client;
  const init = await refreshEntryInit(entry);
  const payload = switchPayloadFromInit(entry, init);
  adoptAsMain(entry);
  // cid 必须是**新连接**的：webview 收到这条回执就把 CUR_CID 换成它，
  // 之后凡是别的连接发来的事件一律当后台攒着（P07 的核心判据）。
  broadcast({ type: 'session/result', params: withRoute(payload, {
    sess: entry.session, routedTo: entry.session, cid: entry.cid
  }) });
  console.log('[narnat] 切回已有连接：' + (entry.session || '（游离态）') +
    ' cid=' + entry.cid + '（复用连接，未重新 spawn、未发 session/switch）');
  // 这条后台连接可能正卡在「等用户点确认」上：后端 confirm/request 只发一次，
  // 用户切走那一刻那条事件就没人看见了（webview 那边也按「别的会话」丢掉了）。
  // 不在这里补发，用户切回来只看到一个 waiting 状态点、没有可点的按钮，
  // 这一轮永远不结束，而池子里那条连接还白占一个名额。
  const waiting = bgPool ? bgPool.pendingConfirmOf(entry) : null;
  if (waiting) {
    forwardEvent({ type: 'confirm/request', params: withSession(waiting, entry.session, entry.cid) });
  }
  await refreshSessions(client);
  sendBgSnapshot();
}

/**
 * 这条请求该用哪条连接。
 *
 * 路由表（与任务书一一对应）：
 *   · chat / cancel / chatInsert / insert* / queue* / confirmReply / command
 *       → 当前界面所处的会话那条连接
 *   · sessionSwitch  → 目标会话名；已有连接就复用（见 adoptSessionSwitch），
 *                       没有就用主连接（它此刻没跑轮次）或新开一条游离连接
 *   · sessionNew / sessionExplore → 游离态（新对话）。
 *                       主连接没跑轮次就就地新建，正在跑就另起一条，绝不打断它
 *                       （explore 还要在那条新连接上先 switch 到父会话名，
 *                        这样后端 `_m_session_explore` 才认得出父会话）
 *   · sessionList / sessionHistory / sessionDelete / sessionRename / sessionDone
 *     / configSet / configDescribe / narnatmdGet / narnatmdSet / skillList
 *       → 主连接（界面当前所在的那条；没有就退到池里任意一条已握手的）
 * @param {string} type
 * @param {any} params
 * @returns {Promise<object>}
 */
async function resolveRoute(type, params) {
  const p = (params && typeof params === 'object') ? params : {};
  const isConnected = (entry) => !!(entry && !entry.closing && entry.client
    && (typeof entry.client.isConnected !== 'function' || entry.client.isConnected()));

  // ⓪ 反向通道（P07 的新判据）：webview 用 `params.cid` 指名「这条请求发给哪条连接」。
  //    **优先级高于 params.sess** —— 理由就是 P07 要修的那个 P0：
  //    游离态会话名是空串，`sess:''` 根本指不出「哪一条」（两条游离连接同键），
  //    而 cid 唯一、不受改名影响、绝不会撞车。
  //    找不到这条连接时退回下面的 sess / 默认路由，回执里的 cid/routedTo 会
  //    说明实际给了谁（webview 据此判断「我要的那条已经没了」）。
  const requestedCid = (typeof p.cid === 'string' && p.cid) ? p.cid : '';
  if (requestedCid && bgPool) {
    const entry = bgPool.getByCid(requestedCid);
    if (isConnected(entry)) {
      return {
        client: entry.client, sess: entry.session, cid: entry.cid,
        routedTo: entry.session, forced: true, entry, requestedCid
      };
    }
  }

  // ① 反向通道（P03 的旧判据）：webview 用 params.sess 指定了目标会话。
  //    P03 靠这条「切回后台会话、只读拉内存历史、不打断它」——
  //    找不到对应连接时退回默认路由，回执里的 routedTo 会说明实际给了谁。
  //    留着它纯粹为了兼容：只要 webview 带了 cid，上面那一段就先命中了。
  const requested = (typeof p.sess === 'string' && p.sess) ? p.sess : '';
  if (requested && bgPool) {
    const entry = bgPool.get(requested);
    if (isConnected(entry)) {
      return {
        client: entry.client, sess: entry.session, cid: entry.cid,
        routedTo: entry.session, forced: true, entry, requested,
        requestedCid: requestedCid || undefined
      };
    }
  }

  const currentEntry = currentPoolEntry();
  const asCurrent = () => {
    const client = currentEntry ? currentEntry.client : rpc;
    const sess = currentEntry ? currentEntry.session : uiSession;
    return {
      client, sess, routedTo: sess, forced: false, entry: currentEntry,
      cid: (currentEntry && typeof currentEntry.cid === 'string') ? currentEntry.cid : uiCid,
      requested: requested || undefined,
      requestedCid: requestedCid || undefined
    };
  };

  if (type === 'sessionSwitch') {
    const name = (typeof p.name === 'string') ? p.name.trim() : '';
    if (!name) {
      return asCurrent();
    }
    // 主连接此刻没跑轮次 → 就地切过去，不额外起进程（切走的那段上下文由
    // 后端 NoSession.enter 的 carry_over 自动保存）。
    if (isConnected(currentEntry) && !currentEntry.turnActive) {
      const route = asCurrent();
      route.rekeyTo = name;
      return route;
    }
    // 主连接正在跑（那一轮在它自己的进程里）：绝不能在它上面发 session/switch,
    // 那会掐断它自己。新开一条游离连接去接目标会话。
    const fresh = await ensurePool().ensure(FREE_SESSION, { fresh: true });
    return {
      client: fresh.client, sess: FREE_SESSION, routedTo: name, forced: false,
      entry: fresh, adopt: fresh, rekeyTo: name, requested: requested || undefined
    };
  }

  if (type === 'sessionNew') {
    if (isConnected(currentEntry) && !currentEntry.turnActive) {
      return {
        client: currentEntry.client, sess: FREE_SESSION, routedTo: FREE_SESSION,
        forced: false, entry: currentEntry, rekeyTo: FREE_SESSION,
        requested: requested || undefined
      };
    }
    const fresh = await ensurePool().ensure(FREE_SESSION, { fresh: true });
    return {
      client: fresh.client, sess: FREE_SESSION, routedTo: FREE_SESSION, forced: false,
      entry: fresh, adopt: fresh, rekeyTo: FREE_SESSION, requested: requested || undefined
    };
  }

  if (type === 'sessionExplore') {
    // 探索分支的父会话由后端按**它自己**的当前会话取（_m_session_explore 里的
    // `state.session_name()`），所以这条请求必须打在「装着父会话」的那条连接上。
    //
    // 但「装着父会话的那条连接」**不等于**「当前界面那条」：父会话正在跑一轮时，
    // 把 session/explore 打进它自己的进程会让后端先 `_settle_before_context_change`
    // （rpc/server.py:1716）—— 那一轮会被掐断，而这正是用户点名不许发生的事
    //（「创建探索分支也不许打断」）。
    //
    // 所以分两种：
    //   · 父会话没在跑 → 就地 explore（原行为，零额外进程）
    //   · 父会话正在跑 → 另起一条游离连接 E：E 是空的，后端 `_turn_active` 恒
    //     false，`_cancel_and_wait_turn` 直接返回 (False, True)，一个工具都不掐。
    //     先在 E 上 `session/switch {name: 父会话}`（E 从此装着父会话的上下文，
    //     explore 的父会话就是它），再在 E 上 explore，最后把 E 收为主连接 ——
    //     分支成为 E 的当前会话，A 那条连接一条请求都没多收。
    //     父会话的内容取自**磁盘上最后一次落盘的快照**（switch 只能从磁盘读）；
    //     正在跑、还没落盘的那一轮不在分支起点里 —— 这是「不打断」的代价，
    //     已在 P05 报告里披露。
    if (isConnected(currentEntry) && !currentEntry.turnActive) {
      return {
        client: currentEntry.client, sess: currentEntry.session,
        routedTo: currentEntry.session, forced: false, entry: currentEntry,
        requested: requested || undefined
      };
    }
    // 有名有姓的父会话才能被 switch 过去（游离态的父会话本来就不支持 explore：
    // 后端 NoSession.explore 直接回「当前状态不可用 /explore」）。
    if (isConnected(currentEntry) && currentEntry.turnActive && currentEntry.session) {
      const parentName = currentEntry.session;
      const fresh = await ensurePool().ensure(FREE_SESSION, { fresh: true });
      try {
        await fresh.client.request('session/switch', { name: parentName });
      } catch (err) {
        // 父会话在磁盘上没有可用快照（被删 / 名字解析失败）：宁可让这次新建分支
        // 失败并说清原因，也**不**退回「就地 explore」—— 那会把正在跑的那一轮
        // 掐断，正是本次要修掉的行为。
        await ensurePool().release(fresh, 'explore-prepare-failed');
        const why = err && err.message ? err.message : String(err);
        throw new Error('父会话「' + parentName + '」没有可用的落盘快照（' + why
          + '）；为避免打断正在进行的这一轮，已取消新建分支');
      }
      // E 的内存里现在是父会话了：绑定键跟着改，否则它转出去的事件 sess 会是空串
      // （游离态），P03 会把它当成「所有会话都该看见的广播」。
      if (bgPool) {
        bgPool.setSession(fresh, parentName);
      }
      // 快照不用在这里刷：explore 成功后 afterSessionOp 会统一刷新
      // （那时的快照才是「分支本身」，比这里「刚 switch 到父会话」的更准）。
      return {
        client: fresh.client, sess: parentName, routedTo: parentName, forced: false,
        entry: fresh, adopt: fresh, prepared: 'switch', requested: requested || undefined
      };
    }
    const fresh = await ensurePool().ensure(FREE_SESSION, { fresh: true });
    return {
      client: fresh.client, sess: FREE_SESSION, routedTo: FREE_SESSION, forced: false,
      entry: fresh, adopt: fresh, requested: requested || undefined
    };
  }

  if (!SESSION_ROUTE_TYPES[type] && !MAIN_ROUTE_TYPES[type]) {
    // 名单外的类型（themeGet 之类宿主内部发起的）同样走主连接
    return asCurrent();
  }
  return asCurrent();
}

/**
 * 给路由结果补齐 `cid`（这条请求实际打给了哪条连接）。
 *
 * 为什么不在 `resolveRoute` 里每条 return 都写一遍：那段代码有 9 个出口
 * （switch / new / explore 各两种、反向通道两种、默认一种），手写必然漏一条，
 * 而漏掉的那条就等于「那条请求的回执没有路由键」—— 回执只能退回按会话名归属，
 * 又是 P0 那个坑。集中补一次，漏不掉。
 * @param {any} route
 * @returns {any}
 */
function normalizeRouteCid(route) {
  if (!route || typeof route !== 'object') {
    return route;
  }
  if (typeof route.cid === 'string' && route.cid) {
    return route;
  }
  if (route.entry && typeof route.entry.cid === 'string' && route.entry.cid) {
    route.cid = route.entry.cid;
    return route;
  }
  const byClient = (bgPool && route.client) ? bgPool.getByClient(route.client) : null;
  if (byClient && typeof byClient.cid === 'string' && byClient.cid) {
    route.cid = byClient.cid;
    return route;
  }
  route.cid = uiCid;
  return route;
}

/**
 * 重新向这条连接要一份握手快照，并把池里记着的那份换掉。
 *
 * 池里的 `entry.init` 是「进程刚握手那一刻」的快照。会话换过之后（switch /
 * explore / done），它里面 `session.current` 还是旧值 —— 而
 * `adoptAsMain()` 会把这份快照提为宿主的 `lastInit`，面板一重建，
 * `onWebviewReady` 补发的就是它：webview 拿到 `session.current=null`，
 * 于是把顶栏清成「未保存」、把对话区整块抹掉。用户看到的是
 * 「切过去聊了几句，重开面板内容全没了」。
 *
 * 失败不影响这次操作本身：回执里的 messages 才是界面要画的东西，
 * 这里只是把「宿主的握手快照」追平。
 * @param {any} entry
 * @returns {Promise<any>} 刷新后的快照（拿不到就退回池里那份）
 */
async function refreshEntryInit(entry) {
  if (!entry || !entry.client) {
    return null;
  }
  try {
    const init = await entry.client.request('initialize', {});
    if (init && initHasContent(init)) {
      entry.init = init;
      return init;
    }
  } catch (err) {
    console.warn('[narnat] 刷新连接快照失败，改用池里缓存的那份：',
      err && err.message ? err.message : err);
  }
  return entry.init || null;
}

/**
 * 会话操作成功之后：把池里的绑定键、主连接、uiSession 一起挪到位。
 * 三处必须同时改 —— 只改一处会让「界面显示的会话」与「请求实际打给谁」分叉。
 * @param {string} type
 * @param {any} params
 * @param {any} route
 * @param {any} result
 */
async function afterSessionOp(type, params, route, result) {
  const entry = route ? route.entry : null;
  const current = (result && typeof result.current === 'string' && result.current) ? result.current : '';
  if (!bgPool) {
    // 理论上走不到（没有池子就没有连接），但别让这里抛错把回执整条吞掉
    setUiSession(current);
    return;
  }
  if (current !== '' || type === 'sessionNew') {
    // adoptAsMain 之前刷新：它会把 entry.init 提为宿主的 lastInit。
    // 换个顺序就等于「先让宿主抓住旧快照，再把它换掉」，中间那一刻重建面板仍会翻车。
    await refreshEntryInit(entry);
  }
  if (type === 'sessionSwitch') {
    if (entry) {
      adoptAsMain(entry);
      // 后端回的 current 才是真名（子会话会带「父/子」前缀），优先用它；
      // 老后端不带该字段时才退回请求里给的名字
      bgPool.setSession(entry, current || route.rekeyTo || entry.session);
    }
    setUiSession(mainEntry ? mainEntry.session : current);
    return;
  }
  if (type === 'sessionNew') {
    if (entry) {
      adoptAsMain(entry);
      bgPool.setSession(entry, FREE_SESSION);
    }
    setUiSession(FREE_SESSION);
    rememberCurrentSession(null);
    return;
  }
  if (type === 'sessionExplore') {
    if (entry) {
      adoptAsMain(entry);
      if (current && current !== entry.session) {
        bgPool.setSession(entry, current);
      }
    }
    setUiSession(current || (entry ? entry.session : FREE_SESSION));
    return;
  }
  if (type === 'sessionDone') {
    if (entry) {
      adoptAsMain(entry);
      bgPool.setSession(entry, current || FREE_SESSION);
    }
    setUiSession(current);
    return;
  }
  if (type === 'sessionDelete') {
    const name = (params && typeof params.name === 'string') ? params.name : '';
    if (result && result.wasCurrent) {
      if (entry) {
        bgPool.setSession(entry, FREE_SESSION);
      }
      setUiSession(FREE_SESSION);
      rememberCurrentSession(null);
    }
    // 被删掉的会话若另有一条后台连接，它手里那份上下文已经不存在了：
    // 没跑轮次就回收（正在跑的绝不杀 —— 宁可让它跑完再由后端自己收尾）
    const other = name && bgPool ? bgPool.get(name) : null;
    if (other && other !== mainEntry && !other.turnActive) {
      await bgPool.release(other, 'session-deleted');
    }
    return;
  }
  if (type === 'sessionRename') {
    const from = (params && typeof params.name === 'string') ? params.name : '';
    const to = current || (params && typeof params.to === 'string' ? params.to : '');
    if (entry && to && from && entry.session === from) {
      bgPool.setSession(entry, to);
      setUiSession(to);
    }
    // 后台那条连接的内存里还叫旧名字，留着它保存时会写回旧文件名：没跑就回收
    const other = from && bgPool ? bgPool.get(from) : null;
    if (other && other !== mainEntry && !other.turnActive) {
      await bgPool.release(other, 'session-renamed');
    }
    return;
  }
}

/**
 * 把一条 webview 消息转成 RPC 请求。
 * @param {string} type
 * @param {string} method
 * @param {any} params
 */
async function dispatch(type, method, params) {
  // ① session/switch 打到**目标会话自己的连接**上：已有连接就复用它
  //    （连 session/switch 都不发，见 adoptSessionSwitch）。这是「切回 A 还能
  //    看到它这一路过程」的关键 —— 重新 spawn 只会得到一个空后端。
  if (type === 'sessionSwitch') {
    const target = switchTargetEntry(params);
    if (target) {
      await adoptSessionSwitch(target);
      return;
    }
  }

  // ② 其余类型按路由表选连接
  let route;
  try {
    route = await resolveRoute(type, params);
    // 一次补齐 route.cid（resolveRoute 里每条 return 都写一遍太容易漏，
    // 漏一条就等于那条请求的回执没有路由键）。补不出连接 cid 就退回 uiCid。
    route = normalizeRouteCid(route);
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    console.warn('[narnat] 无法为 ' + type + ' 分配后端连接：' + message);
    // 这里还不能用 emit：它是下面才定义的（池满/无法分配时连连接都没有，
    // 没有 sess 可盖，只能按当前界面会话说一句）
    broadcast({ type: 'notice', params: withSession({
      text: '⚠ ' + type + ' 没能发出：' + message
    }, uiSession, uiCid) });
    failReceipt(type, message, params, {}, null);
    return;
  }
  const client = route.client;
  if (!client || !client.isConnected()) {
    reportError('后端未连接，无法执行 ' + type);
    // 掉线时**必须**补该消息的类型专用回执。
    // 只发 rpc/error 会怎样（第五轮 R42 实测）：走专用回执通道的那几条消息，
    // 前端在等的是自己的回执类型，收不到就永久停在加载态 ——
    //   skillList      → 候选面板永远不出现，像「没有技能」
    //   configDescribe → 设置面板永远停在「正在读取配置…」
    //   narnatmdGet    → 同上
    //   narnatmdSet    → 永远停在「正在保存…」，用户以为保存没生效
    // 通用分支（RECEIPT_TYPES 那 14 个）在 catch 里各自补过回执，掉线这条
    // 早退路径却一条都没补 —— 这是比 catch 更早的出口，容易漏。
    failReceipt(type, '后端未连接，无法执行 ' + type, params, {}, route);
    // 用户此刻在等结果：顺手把重连排上，而不是让他干等到手动重载
    if (reconnectAttempt >= RECONNECT_MAX_TRIES && !reconnectTimer) {
      // 自动重连已经放弃过。用户主动发请求 = 明确的「再试一次」信号，
      // 这里重置计数重新起后端。不重置的话（实测）：重连 5 次放弃后，
      // 无论发消息还是点界面都不会再重连，只能改配置或重载窗口。
      reconnectAttempt = 0;
    }
    scheduleReconnect('请求时后端未连接');
    return;
  }
  /**
   * dispatch 内的统一回执出口：盖上「这条回执属于哪个会话」与「实际发给了谁」。
   * 直接 broadcast 的话，P03 无法把 A 的回执与 B 的分开画。
   */
  const emit = (receiptType, payload, routeOverride) => broadcast({
    type: receiptType,
    params: withRoute(payload, routeOverride || route)
  });
  // sess / routedTo 只对宿主有意义，别发给后端（后端一旦严格校验参数就是 -32602）
  const callParams = stripRouteParams(params);
  try {
    // chat 走 trackChat：握手最终失败时要靠「有多少条已经写出去」决定
    // 是否给界面补一条 chat/result，让它不要把这句话撤回输入框。
    const result = type === 'chat'
      ? await trackChat(() => client.request(method, callParams))
      : await client.request(method, callParams);
    if (!isLivePoolClient(client) && !isAuthorityClient(client)) {
      // 这条连接已经被回收（重启/关窗），回执送了也没人认
      return;
    }
    if (type === 'chat') {
      // accepted:true 时界面已在发送时进入运行态，无需额外通知；
      // 但非 accepted（后端拒绝）必须回执，否则界面永远卡在运行态。
      // handledAsCommand：后端把「以 / 开头的文本」当命令执行了（兜底路径），
      // 命令回执也要一起带给界面，否则用户看不到执行结果。
      emit('chat/result', Object.assign(
        { accepted: !!(result && result.accepted) }, result || {}));
      return;
    }
    if (type === 'cancel') {
      emit('cancel/result', result || {});
      return;
    }
    if (type === 'confirmReply') {
      // 用户已经应答过了，这条确认条不该再补发。不清会怎样（实测）：
      // 点了确认/取消、后端还在跑，这时关掉面板再打开 —— onWebviewReady
      // 会把 pendingConfirm 原样补发，界面上又出现一张已经消费过的确认条，
      // 点下去没有任何效果（后端早就不等了）。
      // 原来等后端发 confirm/result 通知来清，但后端从不发这个通知（那是
      // 宿主发给前端的），等于永远清不掉。
      pendingConfirm = null;
      // 池里那份缓存也要清：用户已经答过了，切回来再补发一张确认条，
      // 点下去后端早就不等了（与上面「原样补发」是同一个坑）。
      if (bgPool) {
        bgPool.clearPendingConfirm(client);
      }
      // 回执仅用于诊断；界面在点击时已本地收起确认条
      emit('confirm/result', result || { accepted: true });
      return;
    }
    if (type === 'command') {
      if (result && result.handled === false) {
        // 不是已知命令：告诉 webview「这不是命令」，由它把输入当普通对话渲染，
        // 然后这里再转成 chat/send。少了这条回执，用户输入 /xxx 会什么都不显示。
        emit('command/result', {
          command: params.command || '',
          args: params.args || '',
          text: params.text || '',
          handled: false
        });
        const text = typeof params.text === 'string' && params.text
          ? params.text
          : '/' + params.command + (params.args ? ' ' + params.args : '');
        // 内层 chat/send 失败（最常见是上一轮还在跑 → busy）必须回执。
        // 不回会怎样（实测）：界面已把这句话画成已发出并进入运行态，
        // 而这一轮永远不会有 turn/end —— 一直「运行中」等一个不会来的回答，
        // 界面上也没有任何提示说「上一轮还在跑」。
        try {
          await trackChat(() => client.request('chat/send', { text }));
        } catch (e2) {
          // 与主 catch 走同一个出口：写出去过就按「可能已执行」上报，
          // 确定没写出才回 accepted:false。两处逻辑分开写过一次，
          // 后来只改了其中一处，命令兜底路径就退回旧行为（R28 的教训）。
          if (settleChatFailure(client, e2)) {
            return;
          }
          emit('chat/result', {
            accepted: false,
            error: e2 && e2.message ? e2.message : String(e2)
          });
        }
        return;
      }
      // command/exec 的结果里没有命令名，必须由这里补上：
      // 否则 webview 拼出来只有 "/"，用户看不出执行了什么
      emit('command/result', Object.assign({
        command: params.command || '',
        args: params.args || '',
        text: params.text || '',
        // origin:'ui' = 用户点界面按钮触发的，不是自己敲的命令。
        // 界面据此显示「保存成功」而不是回显 /save xxx（用户没打过这行）。
        origin: params.origin || ''
      }, result));
      if (result && Array.isArray(result.stateChanged) && result.stateChanged.indexOf('session') >= 0) {
        await refreshSessions(client);
      }
      return;
    }
    if (type === 'sessionList') {
      emit('session/list', result);
      return;
    }
    if (type === 'sessionHistory') {
      /* 「用户进来看过了」也算一次状态变化 —— P08 现象 2 的那个洞。
         peek 是**只读**的：它不 adoptAsMain，所以池子不会被 pin、也就不会
         自己把 done/error 清成 idle。不在这里补一刀会怎样：用户点开那条
         绿点的会话看了内容、webview 本地把点消掉了，可池子仍是 done，
         下一次 sendBgSnapshot 又把 done 推回来 → 绿点复活。
         只在 `route.forced`（webview 用 cid 指名要看那条连接）时做：
         普通的「加载更早」也走这个分支，但它的 route 未必 forced。 */
      if (bgPool && route && route.forced && route.entry) {
        bgPool.markSeen(route.entry);
      }
      // 历史分页回执单独一条类型：它只有「更早一页」这一件事要说，
      // 混进 session/result 会被会话切换那套渲染路径接管（会走 enterSessionFrom
      // 整段清屏重画，用户刚点的「加载更早」反而把当前内容冲掉）。
      emit('history/result', result || {});
      // 偷看（params.sess 指定后台会话）时如果那条连接正卡在「等用户点确认」上，
      // 确认条必须一起回来 —— 否则用户看得到历史、却点不了那个按钮，
      // 而那一轮在后台永远等下去（后端 confirm/request 只发一次）。
      // 只在 `route.forced`（webview 指名道姓要那个会话）时补：普通的「加载更早」
      // 也会走到这里，每次都重发一张确认条会让界面上堆出重复的确认框。
      const waiting = (bgPool && route.entry && route.forced)
        ? bgPool.pendingConfirmOf(route.entry)
        : null;
      if (waiting) {
        forwardEvent({ type: 'confirm/request', params: withSession(waiting, route.sess, route.cid) });
      }
      return;
    }
    if (type === 'sessionSwitch' || type === 'sessionDelete' ||
        type === 'sessionRename' ||
        type === 'sessionExplore' || type === 'sessionDone' ||
        type === 'sessionNew') {
      // 先把池里的绑定键/主连接挪到位，再发回执：回执里的 sess 要用**切换后**
      // 的会话名，否则 P03 会把这句「已进入对话 B」画到 A 上。
      await afterSessionOp(type, params, route, result);
      const resultSess = (result && typeof result.current === 'string' && result.current)
        ? result.current
        : (type === 'sessionNew' ? FREE_SESSION : uiSession);
      // cid 必须是**afterSessionOp 之后**那条新连接的（不是请求发出去时那一条）：
      // webview 收到这条回执就把它吃成 CUR_CID，之后按它给事件分「前台/后台」。
      // 这个字段错了，新对话就会把旧连接正在跑的内容画进来（P07 的 P0）。
      const resultCid = (() => {
        if (mainEntry && typeof mainEntry.cid === 'string' && mainEntry.cid) {
          return mainEntry.cid;
        }
        const after = route && route.entry ? bgPool.getByClient(route.entry.client) : null;
        if (after && typeof after.cid === 'string' && after.cid) {
          return after.cid;
        }
        return route && typeof route.cid === 'string' ? route.cid : uiCid;
      })();
      emit('session/result', Object.assign({ action: type }, result),
        { sess: resultSess, routedTo: resultSess, cid: resultCid });
      await refreshSessions(client);
      // 全量快照：webview 只有从这里才知道 current 换成了谁（P03 画状态点用）
      sendBgSnapshot();
      return;
    }
    if (type === 'configSet') {
      // 设置面板用 configSet/result（带 ok:false 语义，界面据此显示"保存失败"），
      // 主界面的下拉仍收 config/result —— 两条都发，各自的既有消费者不受影响。
      // needRestart 必须一起透传：接口地址/密钥改了要重启后端才生效，
      // 界面据此提示，否则用户改完 key 直接提问拿到 401 会以为 key 错了。
      emit('config/result', result);
      emit('configSet/result', Object.assign({ ok: true }, result));
      return;
    }
    if (type === 'configDescribe') {
      emit('config/describe', result);
      return;
    }
    if (type === 'narnatmdGet') {
      emit('narnatmd/result', result);
      return;
    }
    if (type === 'narnatmdSet') {
      emit('narnatmd/saved', result);
      return;
    }
    if (isSkillListType(type)) {
      // /skill 的参数补全候选（后端 skill/list）。回执类型独立一条：
      // 混进任何既有 result 都会被那套渲染路径接管（比如 config/result
      // 会去刷新下拉框）。判定用 isSkillListType —— 前端两种拼写都发过，
      // 只认一种就会在这一步把回执丢掉（R45-3 P1-1 的第二个断点）。
      emit('skill/result', result);
      return;
    }
    /* 运行中插话的四条：请求成功必须把结果原样回给 webview。
       这张 switch 里没有「兜底回执」—— 没被任何分支接管的类型会**静默走完**，
       前端永远收不到返回值。对插话来说这正好是最要命的一处：
         · chatInsert 回 { inserted:false, reason:'idle' } 时，前端要据此改走
           普通发送（轮次刚好结束了），收不到回执那句话就凭空消失；
         · insertList 收不到，面板重建后队列条永远空白；
         · insertEdit / insertRemove 收不到，edited/removed:false 无从判断，
           界面上那一行会留在原地（用户以为删不掉）。
       回执类型统一用「webview 的消息类型 + /result」，与 configSet/result
       同一套命名，避免和 RPC 通知（insert/queued 等）撞名。 */
    if (type === 'chatInsert') {
      emit('chatInsert/result', result || {});
      return;
    }
    if (type === 'insertList') {
      emit('insertList/result', result || {});
      return;
    }
    if (type === 'insertEdit') {
      emit('insertEdit/result', result || {});
      return;
    }
    if (type === 'insertRemove') {
      emit('insertRemove/result', result || {});
      return;
    }
    /* 排队队列的四条回执。同上面的理由：没被任何分支接管的类型会静默走完 ——
       queueList 收不到则面板重建后排队条永远空白；queueEdit / queueRemove 收不到
       则 edited/removed:false 无从判断；queueSteer 收不到则「插话发送」点了没反应。 */
    if (type === 'queueList') {
      emit('queueList/result', result || {});
      return;
    }
    if (type === 'queueEdit') {
      emit('queueEdit/result', result || {});
      return;
    }
    if (type === 'queueRemove') {
      emit('queueRemove/result', result || {});
      return;
    }
    if (type === 'queueSteer') {
      emit('queueSteer/result', result || {});
      return;
    }
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    // 「这条连接还说不算数」：多连接之后「不是主连接」≠「已经过期」——
    // 后台会话那条连接失败也必须回它自己的回执（P03 按 sess 分画）。
    const known = isAuthorityClient(client) || isLivePoolClient(client);
    // 「请求已写出、只是没等到回执」不能回 chat/result accepted:false：
    // 前端收到它会把那条消息撤回输入框/标成「未发送」，用户重发 →
    // 后端再执行一遍（实测磁盘上出现两份同样的会话）。是否已写出只认账本
    // 上那一条（err.chatEntry），不靠「连接还是不是当前这个」来推断。
    if (type === 'chat' && settleChatFailure(client, err)) {
      return;
    }
    if (!known) {
      // 这条请求属于**已经被换掉的旧连接**（手动/自动重连换掉的实例）。
      // 它到底有没有执行，重连流程开始时已经如实交代过一次
      // （beginHandshake → flushUncertainReceipts）；这里再记一次账会让界面
      // 把一条消息数成两条（实测 count=2 而实际 1）。
      //
      // 【R29 关键】不能再用 `rpc !== client` 判「旧连接」：进程崩溃时 exit
      // 处理器会**同步**把 rpc 置空，而这里的 catch 是**之后**的微任务才跑，
      // 那时 rpc 恒为 null。按旧判据，崩溃路径永远走这一句 return ——
      // 「可能已在执行」的提示整条消失，气泡永久停在「发送中」（P0）。
      // 现在只看这个 client 是否曾经是权威连接（见 isAuthorityClient）。
      return;
    }
    // 按类型补专用回执（详见 failReceipt 的注释）。
    // 这里额外把 err.data 里的 retryable/canForce 透传出去 ——
    // 后端 -32010 拒绝切换时界面要据此弹「强制切换」，不带就只剩一句红字。
    failReceipt(type, message, params, (err && err.data) || {}, route);
    // 业务拒绝不是掉线：busy 表示「上一轮还在跑」，属于正常应答。
    // 把它当离线会挂一条「⚡离线：后端未连接」横幅，还会把运行态打成 false——
    // 停止按钮随之消失，那一轮明明还在跑却停不下来（实测）。
    // -32601「方法不存在」也不是掉线：那是后端版本不匹配（常见于 exe 过旧），
    // 报成离线会让用户去查网络，而真正要做的是升级后端。
    const isBusinessReject = (err && err.code === -32000) ||
      (err && err.code === -32601) ||
      /\bbusy\b/i.test(message) ||
      /上一轮还在运行/.test(message);
    if (known && !isBusinessReject) {
      // 后端还活着（这是它回的 JSON-RPC 错误）→ 只是这一条请求失败，
      // 绝不能挂「离线」横幅。实测：后端回 -32603 内部错误时界面写着
      // 「⚡离线：后端未连接」，用户会去查网络，而真正的原因在后端日志里。
      if (typeof client.isConnected === 'function' && client.isConnected()) {
        // 【不要重复报】下面这些类型在上面的分支里**已经回过专用回执**，
        // 而前端的专用回执本身就会画一行可见的说明（session/list 走
        // `{groups, error}` → 「读取会话列表失败」；chat 走
        // `accepted:false` → 「未发送」+ 原因）。这里再补一条通用 notice
        // 就会同屏出现两句话讲同一件事，而且连点 3 次「展开其余」会堆 3 行
        // （第 24 轮 Z1 实测 P1）。
        // 只有「没有专用回执通道」的类型才需要这条兜底通知。
        // 判据直接复用上面的 RECEIPT_TYPES —— 手工维护两份名单必然漂移：
        // 第 24 轮我手写了一份，漏掉 configSet 与 confirmReply，那两类失败
        // 就「专用回执 + 通用 notice」双报了。
        if (!RECEIPT_TYPES[type]) {
          emit('notice', {
            text: '⚠ 请求失败（' + type + '）：' + message
          });
        }
      } else if (client === rpc) {
        // 掉线横幅只属于主连接：后台会话的进程没了不该让整个界面进离线态
        reportError(message + '（' + type + '）');
      }
    }
  }
}

/**
 * webview 就绪：补发握手结果或离线原因。
 * @param {string} source
 */
function onWebviewReady(source) {
  webviewReady = true;
  console.log(`[narnat] webview ready (${source})`);
  // 补发路径同样要过 initHasContent：否则 requestInitialize 刚拦下的空包
  // 会在这里被原样送达 webview（第 24 轮 Z1 实测 P0，用户界面"已连接但全空"）。
  if (lastInit && initHasContent(lastInit)) {
    // cid 必须一起补发：新建的 webview 里 CUR_CID 是空串，只能从这里拿到
    // 「我现在挂在哪条连接上」。不补的话它会退回按会话名判断（老判据），
    // 而老判据正是 P07 要修掉的那个串台入口。
    broadcast({ type: 'initialize', params: withSession(lastInit, uiSession, uiCid) });
  } else if (lastInit) {
    // 快照是空包：当错误补发，别让前端以为已就绪
    broadcast({ type: 'rpc/error', params: { message: lastError || INIT_EMPTY_MSG } });
  } else if (lastError) {
    broadcast({ type: 'rpc/error', params: { message: lastError } });
  } else if (handshakeWaiting) {
    // 握手还在重试：既不能补 initialize（没有），也不能补 rpc/error（会判离线，
    // 面板会把待发消息退回输入框、写成「没发出去」，而消息可能已经执行了）。
    broadcast({ type: 'notice', params: { text:
      '· 后端正在启动（握手进行中），成功后本面板会自动就绪' } });
  }
  flushPendingEvents();
  // webview 重建后会话列表是空的（initialize 会清空），补拉一次
  if (rpc && rpc.isConnected() && !handshakeWaiting) {
    const conn = rpc;      // 记住发起这次请求时的连接
    refreshSessions(conn);
    // 补发的 lastInit 是「第一次握手那一刻」的快照，里面的 session.messages
    // 可能是空的（那时还没聊）——重建后的面板于是只剩一句「已连接后端」，
    // 用户以为记录丢了。这里重新问一次后端拿最新的会话状态。
    // 拿到后要覆盖 lastInit：缓存快照比它旧，留给下一次重建只会更旧。
    conn.request('initialize', {}).then((fresh) => {
      // 必须同时判 rpc === conn：上一次连接的回调可能在重启之后才回来，
      // 那时 rpc 已经指向新连接，只判 `rpc && fresh` 会把旧进程的快照
      // 写进 lastInit —— 界面于是拿到上一个后端（旧 cwd、旧会话、旧模型）。
      // 同样必须过 initHasContent（第三条补发路径）
      if (rpc && rpc === conn && fresh && initHasContent(fresh)) {
        lastInit = fresh;
        broadcast({ type: 'initialize', params: withSession(fresh, uiSession, uiCid) });
        refreshSessions(conn);
      }
    }).catch((err) => {
      console.warn('[narnat] 重建后重新握手失败：', err && err.message ? err.message : err);
    });
  }
  // 后端还在等确认：把那条确认条补发，否则用户眼前没有可点的按钮，
  // 这一轮永远不结束（实测死锁，之后所有消息被 busy 拒绝）。
  if (pendingConfirm) {
    // 补发时必须把 cid 换成**界面此刻那条连接**的：缓存的那条是「当时那条连接」
    // 发来的，中间可能已经重连过（cid 变了）—— 带着旧 cid 补发，webview 会把
    // 它判成「别人的确认」丢掉，用户眼前没有按钮，那一轮后端一直等下去。
    const pc = pendingConfirm;
    const pcParams = Object.assign({}, (pc && pc.params) || {}, { cid: uiCid });
    if (!uiCid) delete pcParams.cid;      // 还不知道自己是谁时退回 sess 判据
    broadcast({ type: pc.type, params: pcParams });
  }
  // 一轮正在跑：把运行态补回去，否则重建后的界面没有停止按钮，
  // 用户既停不下来也发不出去（实测）。
  // 同时带上后端给的权威起点，重建后这一轮的耗时才不会从 0 重算；
  // 取不到就不带（webview 退回自己的当前时间，与旧行为一致）。
  if (turnActive) {
    broadcast({ type: 'turn/begin', params: turnStartedAt
      ? { resumed: true, startedAt: turnStartedAt, sess: uiSession, cid: uiCid }
      : { resumed: true, sess: uiSession, cid: uiCid } });
  }
  // 多连接状态：面板重建后必须补一份全量快照 —— 增量事件是流式的、不会重放，
  // 不补的话会话列表上的状态点（P03）会全是空的，而后台明明还跑着几轮。
  sendBgSnapshot();
}

/**
 * 对话视图（辅助侧边栏）的 provider。
 *
 * 用 WebviewView 而不是 WebviewPanel：面板会占用一个编辑器标签（和打开的文件
 * 平级），而侧边栏视图是「文件目录」那种形态——固定在辅助侧边栏里、不挤占代码。
 * 这也是 Copilot Edits 的形态。
 */
class ChatViewProvider {
  /**
   * @param {vscode.Uri} extensionUri
   */
  constructor(extensionUri) {
    this.extensionUri = extensionUri;
  }

  /**
   * @param {vscode.WebviewView} view
   */
  resolveWebviewView(view) {
    chatView = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.extensionUri, 'media'),
        vscode.Uri.joinPath(this.extensionUri, 'src')
      ]
    };
    view.webview.html = getHtml(view.webview, this.extensionUri);
    webviews.add(view.webview);
    view.webview.onDidReceiveMessage((msg) => handleMessage(msg, 'view'));
    view.onDidChangeVisibility(() => {
      // 从隐藏切回可见时 webview 可能已被重建，补一次会话列表
      if (view.visible && rpc && rpc.isConnected()) {
        refreshSessions(rpc);
      }
      // context key 要跟着可见性走，不能只在 dispose 时置 false：
      // 用户点 × 隐藏侧边栏并不 dispose（只是不可见），于是「切换调度面板」
      // 这个按钮的 when 条件一直是 true，标题栏里那个按钮再也回不来（实测）。
      vscode.commands.executeCommand('setContext', 'narnatPanelVisible', !!view.visible);
    });
    view.onDidDispose(() => {
      webviews.delete(view.webview);
      if (chatView === view) {
        chatView = undefined;
      }
      vscode.commands.executeCommand('setContext', 'narnatPanelVisible', false);
    });
    vscode.commands.executeCommand('setContext', 'narnatPanelVisible', true);
  }
}

/**
 * 降级路径：宿主不支持辅助侧边栏容器时，退回编辑器区面板。
 *
 * 为什么留着：secondarySidebar 容器要 VSCode 1.106+。低于这个版本的宿主
 * 不会注册该容器，focus 命令也就不存在。此时若什么都不做，用户点图标后
 * 一片空白——比"旧形态"糟得多。宁可形态差一点，也要能用。
 *
 * @param {vscode.Uri} extensionUri
 * @param {vscode.ViewColumn} [column]
 */
function openChatPanelFallback(extensionUri, column) {
  if (panel) {
    try {
      panel.reveal();
      return panel;
    } catch (err) {
      panel = undefined;
    }
  }
  const created = vscode.window.createWebviewPanel(
    PANEL_TYPE,
    'Narnat',
    column || vscode.ViewColumn.Beside,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [
        vscode.Uri.joinPath(extensionUri, 'media'),
        vscode.Uri.joinPath(extensionUri, 'src')
      ]
    }
  );
  panel = created;
  const webview = created.webview;
  created.iconPath = vscode.Uri.joinPath(extensionUri, 'media', 'icon.svg');
  webview.html = getHtml(webview, extensionUri);
  webviews.add(webview);
  webview.onDidReceiveMessage((msg) => handleMessage(msg, 'panel'));
  created.onDidDispose(() => {
    webviews.delete(webview);
    if (panel === created) {
      panel = undefined;
    }
    vscode.commands.executeCommand('setContext', 'narnatPanelVisible', false);
  });
  vscode.commands.executeCommand('setContext', 'narnatPanelVisible', true);
  return created;
}

/**
 * 打开/聚焦对话视图。
 *
 * 三种宿主的实际情况（都实测过）：
 *   1. VSCode ≥ 1.106：`narnatSidePanel` 容器存在 → 视图在**右侧辅助侧边栏**
 *   2. VSCode < 1.106：不认 `viewsContainers.secondarySidebar`，VSCode 会把视图
 *      退化注册到 explorer 容器（实测日志 `Added views:narnat.chatView in
 *      workbench.view.explorer`）→ 视图仍在侧边栏形态，只是在左侧
 *   3. 连视图都没注册：退回编辑器区面板，至少能用
 *
 * @param {vscode.Uri} [extensionUri]
 * @returns {Promise<'secondary'|'explorer'|'panel'|'none'>} 实际使用的形态
 */
async function openChatView(extensionUri) {
  let secondary = false;
  // 第一步：展开辅助侧边栏（低版本没有这个容器，失败属正常）
  try {
    await vscode.commands.executeCommand('workbench.view.extension.narnatSidePanel');
    secondary = true;
  } catch (err) {
    console.warn('[narnat] 无辅助侧边栏容器，视图将退化到侧边栏：',
      err && err.message ? err.message : err);
  }
  // 第二步：聚焦视图本身。视图被退化注册到 explorer 时这条依然有效
  try {
    await vscode.commands.executeCommand(CHAT_VIEW_ID + '.focus');
    vscode.commands.executeCommand('setContext', 'narnatPanelVisible', true);
    surfaceKind = secondary ? 'secondary' : 'explorer';
    return surfaceKind;
  } catch (err) {
    console.warn('[narnat] 聚焦对话视图失败，退回编辑器面板：',
      err && err.message ? err.message : err);
  }
  // 第三步：降级为编辑器面板
  if (extensionUri) {
    openChatPanelFallback(extensionUri);
    surfaceKind = 'panel';
    return 'panel';
  }
  vscode.window.showWarningMessage(
    'Narnat: 无法打开对话界面，请把 VSCode 升级到 1.106 或更高版本。');
  surfaceKind = 'none';
  return 'none';
}

/**
 * @param {any} msg
 * @param {string} source
 */
function handleMessage(msg, source) {
  if (!msg || typeof msg.type !== 'string') {
    return;
  }
  if (msg.type === 'ready') {
    onWebviewReady(source);
    return;
  }
  if (msg.type === 'reconnect') {
    // webview 的「重新连接」入口（离线提示上的按钮/链接发这个）。
    // 与命令 narnat.restartBackend 等价：重置退避计数后重新拉起后端并重新握手。
    requestReconnect('webview');
    return;
  }
  if (msg.type === 'clipboard/write') {
    /* 网页里「选中 → 右键复制」拿不到内容的唯一可靠出路；面板里的
     * 「复制」按钮也走这条（webview 内 navigator.clipboard 会被沙箱权限
     * 拒绝，按钮就成了点了没反应的摆设）。
     *
     * 为什么 webview 内自己写不了：右键菜单是 Electron 的原生菜单，
     * 它调用的是 host 侧的复制动作；渲染进程 `copy` 事件里
     * `clipboardData.setData()` 写的只是一份临时数据，原生菜单读不到，
     * 结果就是「能选中、粘贴为空白」，且全程不报错（实测）。
     *
     * 所以改由宿主写：webview 只发原文，这里用 vscode.env.clipboard。
     * 这是官方 API，不受 iframe 沙箱的剪贴板权限限制。
     *
     * 带 id 的是「复制按钮」发起的，要回执（写失败必须让界面说失败，
     * 不能只在界面上点亮「已复制」）；不带 id 的是选中即复制，静默即可。 */
    const p = msg.params || {};
    const text = typeof p.text === 'string' ? p.text : '';
    const reqId = p.id;
    if (!text) {
      if (reqId !== undefined) {
        broadcast({ type: 'clipboard/written', params: { id: reqId, ok: false } });
      }
      return;
    }
    Promise.resolve()
      .then(() => vscode.env.clipboard.writeText(text))
      .then(
        () => true,
        (err) => {
          console.warn('[narnat] 写剪贴板失败：', err && err.message ? err.message : err);
          return false;
        }
      )
      .then((ok) => {
        if (reqId !== undefined) {
          broadcast({ type: 'clipboard/written', params: { id: reqId, ok: ok } });
        }
      });
    return;
  }
  if (msg.type === 'prompt') {
    // 用 VSCode 原生输入框，而不是 webview 里自绘的小表单：
    // 原生的跟随主题、居中、自带确定/取消、Esc 关闭、有校验提示位，
    // 也不受面板宽度挤压（窄侧边栏里自绘 input 会被挤得很难看）。
    showPrompt(msg.params || {});
    return;
  }
  if (msg.type === 'openSettings') {
    // 面板里的齿轮按钮：打开后端配置文件。
    // 与命令面板的 narnat.openSettings 走**同一个** openSettings()，
    // 不另写一份「找路径 + 打开」——两处各写一遍必然在「配置文件在哪」上漂移。
    Promise.resolve()
      .then(() => openSettings())
      .catch((err) => {
        console.warn('[narnat] 打开配置失败：', err && err.message ? err.message : err);
      });
    return;
  }
  // 附件四件事都只跟宿主交互，不走 RPC 后端：
  //   attach/pick  → attach/picked      （原生选择框，文件+文件夹）
  //   attach/check → attach/checked     （存在性与类型）
  //   attach/save  → attach/saved       （截图/剪贴板图片落临时目录）
  //   attach/thumb → attach/thumbResult （缩略图 dataURL，读不到回 null）
  if (msg.type === 'attach/pick') {
    pickAttachments(msg.params || {});
    return;
  }
  if (msg.type === 'attach/check') {
    const p = msg.params || {};
    broadcast({ type: 'attach/checked', params: { id: p.id, items: attachCheck(p.paths) } });
    return;
  }
  if (msg.type === 'attach/save') {
    const p = msg.params || {};
    const out = attachSave(p.name, p.dataB64);
    broadcast({ type: 'attach/saved', params: Object.assign({ id: p.id }, out) });
    return;
  }
  if (msg.type === 'attach/thumb') {
    const p = msg.params || {};
    broadcast({ type: 'attach/thumbResult', params: { id: p.id, dataURL: attachThumb(p.path) } });
    return;
  }
  if (msg.type === 'rendered') {
    lastRender = msg.params || {};
    renderLog.push(lastRender);
    renderTotal += 1;
    if (renderLog.length > 50) {
      renderLog.shift();
    }
    return;
  }
  if (msg.type === 'ui/result') {
    const r = msg.params || {};
    const waiter = uiWaiters.get(r.id);
    if (waiter) {
      clearTimeout(waiter.timer);
      uiWaiters.delete(r.id);
      if (r.ok === false) {
        waiter.reject(new Error(r.error || 'webview 操作失败'));
      } else {
        waiter.resolve(r);
      }
    }
    return;
  }
  const method = MESSAGE_METHODS[msg.type];
  if (!method) {
    return;
  }
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
  if (msg.type === 'command') {
    // 命令名的类型校验：不合法就**不转发**，直接回一条可读错误回执。
    // 原先直接 dispatch 下去：{type:'command', params:{cmd:123}} 会因为
    // params.command 是 undefined 而把 "/undefined" 当文本发给后端，回执
    // 里命令名/参数/文本全空（c11.log:10 实证），用户看到一条空失败。
    for (const key of ['cmd', 'command']) {
      if (params[key] !== undefined && typeof params[key] !== 'string') {
        const text = '命令不合法：' + key + ' 必须是字符串（收到 ' + typeof params[key] + '）';
        broadcast({ type: 'command/result', params: {
          command: '', args: '', text: '',
          ok: false, handled: true, noop: false, stateChanged: [], badParams: true,
          error: text, lines: [text]
        } });
        return;
      }
    }
    const name = typeof params.command === 'string'
      ? params.command
      : (typeof params.cmd === 'string' ? params.cmd : '');
    if (!name.trim()) {
      const text = '命令不合法：缺少命令名（command 必须是非空字符串）';
      broadcast({ type: 'command/result', params: {
        command: '', args: '', text: '',
        ok: false, handled: true, noop: false, stateChanged: [], badParams: true,
        error: text, lines: [text]
      } });
      return;
    }
    // cmd 是命令名的别名：归一化成 dispatch 认识的 command 字段
    if (params.command === undefined) {
      params.command = name;
    }
  }
  dispatch(msg.type, method, params);
}

/**
 * 切换调度面板：由 media/narnat.js 折叠/展开右侧面板。
 */
function toggleInspector() {
  for (const webview of webviews) {
    webview.postMessage({ type: 'toggleInspector' });
  }
}

/**
 * 左侧活动栏图标：平时只放一张引导卡（点一下就在右侧唤起面板）。
 * 活动栏图标本身不能绑定命令，所以靠视图被展开时立刻打开右侧面板实现
 * 「点左边图标 → 右边弹出来」。
 */
const LAUNCHER_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
  body{margin:0;padding:16px;font-family:var(--vscode-font-family);
    font-size:12px;color:var(--vscode-descriptionForeground);line-height:1.7}
  .t{color:var(--vscode-editor-foreground);font-size:13px;margin-bottom:6px}
  .k{font-family:var(--vscode-editor-font-family);font-size:11px;
    background:var(--vscode-textCodeBlock-background);padding:1px 4px;border-radius:3px}
</style></head><body>
<div class="t">对话在右侧辅助侧边栏</div>
<div>点一下这个图标，右侧辅助侧边栏会打开 Narnat 对话（和 Copilot Edits 同一位置）。</div>
<div style="margin-top:10px">也可以用命令
<span class="k">Narnat: 打开对话</span> 唤起。</div>
</body></html>`;

class NarnatLauncherProvider {
  /**
   * @param {vscode.Uri} extensionUri
   */
  constructor(extensionUri) {
    this.extensionUri = extensionUri;
  }

  /**
   * 视图被展开 → 聚焦对话视图，随后把左栏还给资源管理器。
   *
   * 只有视图确实在**右侧**辅助侧边栏时才切回 explorer：
   * 低版本宿主会把视图退化注册进 explorer 容器（左侧），
   * 这时切回资源管理器会把刚聚焦的对话视图顶掉。
   * @param {vscode.WebviewView} view
   */
  resolveWebviewView(view) {
    view.webview.options = { enableScripts: false };
    view.webview.html = LAUNCHER_HTML;
    // 视图可能被 VSCode 缓存：用户关掉面板后再点图标，不会重新走
    // resolveWebviewView，只会改变可见性。不监听就「点图标没反应」——
    // 而卡片上明明写着点一下就会打开（实测连点 10 次都不出现）。
    this._open();
    view.onDidChangeVisibility(() => {
      if (view.visible) {
        this._open();
      }
    });
  }

  /** 唤起右侧对话面板；在右侧时把左栏还给资源管理器 */
  _open() {
    setTimeout(async () => {
      try {
        const surface = await openChatView(this.extensionUri);
        if (surface === 'secondary') {
          // 对话在右侧，左栏还给文件树
          await vscode.commands.executeCommand('workbench.view.explorer');
        } else if (surface === 'explorer') {
          // 对话就在左侧侧边栏里，保持显示，不要再切走
          console.log('[narnat] 低版本宿主：对话视图位于左侧侧边栏');
        }
      } catch (err) {
        console.warn('[narnat] 唤起对话视图失败：', err && err.message ? err.message : err);
      }
    }, 0);
  }
}

/**
 * @param {vscode.ExtensionContext} context
 */
function activate(context) {
  const extensionUri = context.extensionUri;

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      'narnat.launcher',
      new NarnatLauncherProvider(extensionUri)
    )
  );

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      CHAT_VIEW_ID,
      new ChatViewProvider(extensionUri),
      { webviewOptions: { retainContextWhenHidden: true } }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('narnat.openChat', () => {
      openChatView(extensionUri);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('narnat.toggleInspector', () => {
      toggleInspector();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('narnat.openSettings', () => {
      openSettings();
    })
  );

  // 手动重启后端。
  // 为什么需要：后端代码/配置文件改了之后，只有重启进程才会重新读——
  // 而扩展原先没有任何重启入口，开发者只能去任务管理器杀 python.exe，
  // 普通用户改完配置更是一点办法都没有（实测：手改 narnat.json 后
  // 界面零提示、配置不生效，与「打开配置文件」这条引导正好矛盾）。
  context.subscriptions.push(
    vscode.commands.registerCommand('narnat.restartBackend', () => {
      // startRpc 是同步的（内部起子进程 + 异步握手），所以这里不能 await。
      // 用握手结果来判断成功与否更准确。
      // 走 requestReconnect：它额外把自动重连的退避计数清零，并停掉旧的握手重试
      // （否则「自动重连已放弃」的状态会让这次重启后仍不重连）。
      requestReconnect('命令');
    })
  );

  // 窗口重载后的恢复由 VSCode 负责：secondarySidebar 里的视图位置与可见性
  // 会被记住，不需要（也不能）自己注册 webview panel serializer。

  // 后端路径/参数改了就重连，避免必须重载窗口
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('narnat.rpc')) {
        console.log('[narnat] RPC 配置已变更，重启后端');
        startRpc('restart');
      }
    })
  );

  // 换工作区（打开另一个文件夹）必须重启后端。
  // 后端的 cwd / 配置路径 / 会话目录都是在启动时按「当时的工作区」定的，
  // 不重启会怎样（实测）：用户打开新项目，界面上路径、会话列表、对话内容
  // 全是旧项目的，agent 执行的读写也落在旧项目里 —— 用户以为在改新项目，
  // 实际改的是上一个项目。这比「没反应」严重得多。
  // 先判方法存在：宿主环境（含测试桩、极旧 VSCode）不一定实现它，
  // 直接调会让整个 activate 抛错，插件完全不可用（实测 bridge 测试全项失败）。
  if (typeof vscode.workspace.onDidChangeWorkspaceFolders === 'function') {
    context.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        console.log('[narnat] 工作区已切换，重启后端');
        if (rpc) {
          endTurnLocally('工作区已切换。');
        }
        startRpc('workspace');
        // 配置文件监视也要跟着挂到新项目。不重挂会怎样（实测）：
        // configWatcher 仍盯着旧项目的 narnat.json —— 旧文件被改时弹「需要重启
        // 后端」而那个文件已经不被后端使用；新项目的配置被改时一句话都没有。
        watchConfigFile();
      })
    );
  }

  // 监视后端配置文件（narnat.json）的手工修改。
  // 为什么要管：命令面板里那条「打开配置文件（填 API Key）」会把用户送到
  // 这个文件前，用户改完保存——但后端进程只在启动时读一次配置，
  // 于是「改了没反应、也没有任何提示」（实测）。这与那条引导正好矛盾。
  // 这里不自动重启（可能正在跑一轮任务，静默重启会打断），
  // 而是提示 + 给一个一键重启的按钮，把决定权留给用户。
  watchConfigFile();

  startRpc();

  const autoOpen = vscode.workspace.getConfiguration('narnat').get('autoOpen', true);
  if (autoOpen) {
    setTimeout(() => {
      if (!chatView && !panel) {
        openChatView(extensionUri);
      }
    }, 200);
  }

  // VSCode 的 extension.exports 取的是 activate() 的返回值（不是 module.exports）
  return { handleMessage, rpcState, uiQuery, uiClick, uiSetValue, uiAction };
}

/**
 * 只刷新「内容层配色」（改 narnat.json 的「界面.颜色/标注/代码块…」后用）。
 *
 * 为什么单独一条：配色是**热生效**的（后端 theme/get 现读磁盘），而其它配置
 * （接口地址、密钥、模型）改了必须重启后端。用户调色时最烦的就是每改一个
 * 十六进制值就重启一次，所以这里立刻推一次配色，不动进程。
 * @param {RpcClient} client
 */
async function refreshTheme(client) {
  if (!client || !client.isConnected || !client.isConnected()) return;
  try {
    const result = await client.request('theme/get', {});
    if (rpc === client) {
      broadcast({ type: 'theme/result', params: result || {} });
    }
  } catch (err) {
    // 配色刷新失败不影响任何功能（界面继续用上一份配色），只记日志
    console.warn('[narnat] theme/get 失败：',
      err && err.message ? err.message : String(err));
  }
}

/**
 * 监视后端配置文件的手工修改，改动后提示用户重启后端。
 *
 * 只在「文件确实变了」时提示一次，并且 3 秒内合并多次保存（编辑器
 * 保存时可能连写几次）。不自动重启：那一轮可能正在跑，静默重启会打断它。
 * 但**配色例外**：颜色是热生效的，改完立刻刷新，不必重启（见 refreshTheme）。
 */
let configWatcher = null;
let configNoticeTimer = null;
let themeRefreshTimer = null;
function watchConfigFile() {
  try {
    if (configWatcher) {
      configWatcher.dispose();
      configWatcher = null;
    }
    const settings = lastRpcSettings || rpcSettings();
    const cfgPath = resolveConfigPath(settings);
    if (!cfgPath) return;
    const folderUri = vscode.Uri.file(cfgPath);
    const pattern = new vscode.RelativePattern(
      vscode.Uri.file(require('path').dirname(cfgPath)),
      require('path').basename(cfgPath));
    configWatcher = vscode.workspace.createFileSystemWatcher(pattern);
    const onChange = () => {
      // 配色：800ms 合并连写后立刻刷新，不需要重启后端
      if (themeRefreshTimer) clearTimeout(themeRefreshTimer);
      themeRefreshTimer = setTimeout(() => {
        themeRefreshTimer = null;
        if (rpc) refreshTheme(rpc);
      }, 800);
      // 合并连写：3 秒内的多次保存只提示一次
      if (configNoticeTimer) clearTimeout(configNoticeTimer);
      configNoticeTimer = setTimeout(() => {
        configNoticeTimer = null;
        vscode.window.showInformationMessage(
          'Narnat: 配置文件已修改，需要重启后端才会生效（配色已自动刷新）',
          '立即重启'
        ).then((pick) => {
          if (pick === '立即重启') {
            vscode.commands.executeCommand('narnat.restartBackend');
          }
        });
      }, 3000);
    };
    configWatcher.onDidChange(onChange);
    configWatcher.onDidCreate(onChange);
    // 删除不会触发 onDidChange/onDidCreate：原先把 narnat.json 删掉后
    // 一句提示都没有，而后端仍用内存里的旧配置、用户以为配置已经不生效（实测）。
    // 这里只提示「怎么恢复」，不自动重启（可能正在跑一轮任务）。
    if (typeof configWatcher.onDidDelete === 'function') {
      configWatcher.onDidDelete(() => {
        forwardEvent({ type: 'notice', params: {
          text: '配置文件已被删除：' + cfgPath + '。后端仍在使用内存里的旧配置；' +
            '点「打开配置文件」会重新生成默认配置，改完需重启后端。'
        } });
      });
    }
    console.log('[narnat] 已监视配置文件: ' + folderUri.fsPath);
  } catch (e) {
    console.warn('[narnat] 配置监视启动失败：', e && e.message ? e.message : e);
  }
}

async function deactivate() {
  // 扩展停用/窗口关闭：必须取消重连，否则会在卸载后拉起孤儿后端
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  clearHandshakeTimer();
  handshakeWaiting = false;
  // 「行全集」重刷的定时器也要一起撤：扩展停用后再发 session/list 没有意义，
  // 而且那时 rpc 已经是 null（见下面两行），回调里会拿到一条死连接。
  if (liveRowsTimer) {
    clearTimeout(liveRowsTimer);
    liveRowsTimer = null;
  }
  const client = rpc;
  rpc = null;
  mainEntry = null;
  // 侧边栏视图由 VSCode 管理生命周期；降级面板需要自己释放
  chatView = undefined;
  if (panel) {
    panel.dispose();
    panel = undefined;
  }
  if (bgPool) {
    // 整个池子一起收：窗口关了还留着一堆后台进程就是孤儿
    try {
      await bgPool.shutdownAll();
    } catch (err) {
      console.warn('[narnat] 关闭后端连接池失败：', err && err.message ? err.message : err);
    }
  } else if (client) {
    try {
      await client.dispose();
    } catch (err) {
      console.warn('[narnat] 关闭后端失败：', err && err.message ? err.message : err);
    }
  }
}

/** 供宿主测试读取内部状态 */
function rpcState() {
  return {
    connected: !!(rpc && rpc.isConnected()),
    pid: rpc ? rpc.pid : undefined,
    webviewReady,
    lastInit,
    lastError,
    lastRender,
    renders: renderLog.slice(-50),
    /**
     * 渲染日志的累计总条数（不是渲染窗口长度，窗口只留最后 50 条）。
     * 测试用「基数 + 后续增量」取窗口，缺了总数就算不出窗口的全局起点，
     * 跑过 50 条后 slice(50) 恒为空 → 明明发生了却判没发生（实测 confirm/reply）。
     */
    renderTotal,
    webviewCount: webviews.size,
    panelVisible: !!(chatView && chatView.visible) || !!panel,
    /**
     * 握手状态：waiting=连接在但 initialize 还没成功（超时后正在退避重试，
     * 不能判离线、也不能把消息说成"未发送"）；attempt=已重试次数。
     */
    handshakeWaiting,
    handshakeAttempt,
    /**
     * 已写出、但还没交代给界面的 chat 条数。
     *
     * 【R29】不再单独维护：它就是账本里「写出去过、还没补过 uncertain 回执」
     * 的那些条目。字段名留给诊断与既有测试，语义以 chatJournal 为准。
     */
    uncertainChats: journalUnreported(),
    /** 还在等回执（或等收口）的 chat 条数 = 账本条目数 */
    inflightChats: chatJournal.size,
    /** 账本快照：一眼看出每条请求「写出去没有 / 交代过没有 / 提示过没有」 */
    chatJournal: Array.from(chatJournal).map((entry) => ({
      wrote: entryWrote(entry), reported: entry.reported, noticed: entry.noticed
    })),
    /**
     * 界面形态：secondary=右侧辅助侧边栏（1.106+）
     *          explorer=低版本退化到左侧侧边栏
     *          panel=降级为编辑器面板
     */
    surface: surfaceKind,
    rpcKind: lastRpcSettings ? lastRpcSettings.kind : null,
    rpcCommand: lastRpcSettings ? lastRpcSettings.executable : null,
    rpcArgs: lastRpcSettings ? lastRpcSettings.args : null,
    /**
     * 多连接状态（P02）。诊断与验收用：一眼看出池里有几条、各自什么状态、
     * 哪一条是界面当前会话（current=uiSession）。
     *
     * P07：`uiCid` 才是真正的路由键（`uiSession` 只是给人看的会话名）。
     * `pool.currentCid` 是池子自己那份（由 pin 同步），两者应当一致；
     * 不一致就说明「界面显示的会话」与「事件路由」已经分叉 —— 那正是串台的形态。
     */
    uiSession,
    uiCid,
    pool: bgPool ? {
      max: MAX_BG,
      activeCount: bgPool.activeCount(),
      current: bgPool.current,
      currentCid: bgPool.currentCid,
      sessions: bgPool.list().map((entry) => ({
        cid: entry.cid,
        sess: entry.session,
        status: entry.status,
        turnActive: !!entry.turnActive,
        pinned: !!entry.pinned,
        init: !!entry.init,
        pid: entry.client && entry.client.pid !== undefined ? entry.client.pid : null,
        connected: typeof entry.client.isConnected === 'function'
          ? !!entry.client.isConnected()
          : true
      }))
    } : null
  };
}

module.exports = {
  activate, deactivate, handleMessage, rpcState,
  uiQuery, uiClick, uiSetValue,
  /** 附件三个纯函数：scripts/verify-c-host.js 直接调它们做验收（不经过 webview） */
  attachCheck, attachSave, attachThumb,
  /**
   * P08 的「行全集」合并逻辑：纯函数，`scripts/verify-bg-live-rows.js` 直接喂
   * 假条目做验收（不必起后端、也不必起 webview）。导出它是为了「宿主演算」
   * 这件事有可执行的证据，而不是只在报告里叙述。
   */
  mergeLiveRows, LIVE_NAME_PREFIX
};

