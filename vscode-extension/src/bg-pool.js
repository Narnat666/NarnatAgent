'use strict';

/**
 * 后台连接池：**一个会话一条后端进程**，后台最多 MAX_BG 条。
 *
 * 为什么要这一层：单连接时切换/新建会话都得先把正在跑的那一轮掐断
 * （后端 `session/switch` 会 `_settle_before_context_change`）。多进程之后，
 * 每个会话各自持有自己的 `narnat.exe --rpc`，切走只是把界面挂到另一条连接上，
 * 旧连接照旧跑完 —— 掐断逻辑因为「请求打到了另一个进程」而自然失效。
 *
 * ## 上限的语义（P06 改过，别再按旧版理解）
 *
 * `max` 只约束**后台**连接（`pinned === false`）。界面此刻挂着的那条
 * （`pinned === true`）不占名额，所以最坏情况是 **8 后台 + 1 前台 = 9 条**。
 * 这多出来的一条是有意留的出口：**新建对话 / 切换会话永远不被拒绝**。
 * 用户原话：「八个后，就打断不就好了……想进新对话，就打断这个第九个即可」。
 * 于是——没有任何一条路径会因为「池满」把用户挡在门外；池满的代价落在
 * 「刚被切走的那个会话」身上（`_demote`：打断它这一轮 + 回收它）。
 *
 * 这一层只管「谁在跑、状态如何、满了回收谁」；请求路由、事件转发、
 * 用户可见的提示全部留在 extension.js（宿主对 webview 说的话只该有一个出口，
 * 所以这里只调 `onNotice` 回调，不碰 webview）。
 */

const { RpcClient } = require('./rpc-client');

/** 后台连接上限（任务书 P02 定死 8；前台那条不占名额，见文件头 P06 那段） */
const MAX_BG = 8;
/**
 * 降级打断后等这一轮收口的上限。
 *
 * 后端响应 cancel 的速度实测在几十毫秒量级（`ToolDispatcher` 每 50ms 轮询一次
 * 取消标），3 秒是给「工具正卡在一次不可中断的阻塞里」留的余量。
 * 超时也要回收：留一条谁也管不到的僵尸连接，比少一段内容更糟。
 */
const DEMOTE_SETTLE_MS = 3000;
/** 游离态（还没被命名/保存的会话）用空串作占位键 */
const FREE_SESSION = '';
/** status 的合法取值，逐字照抄协议（多一个少一个 P03 都会认不出来） */
const STATUSES = ['running', 'waiting', 'done', 'error', 'idle'];

/**
 * 一条连接。
 * @typedef {object} PoolEntry
 * @property {string} cid 连接标识（路由键，**永不为空、终生不变**）
 * @property {string} session 绑定的会话名（游离态为 ''）—— 给人看的，会变
 * @property {any} client RpcClient（或测试注入的桩）
 * @property {any} init initialize 回执（握手前为 null）
 * @property {boolean} turnActive 收到 turn/begin 置 true、turn/end 置 false
 * @property {number} lastTurnEndAt 最近一次 turn/end 的时刻（0 = 从没跑完过一轮）
 * @property {string} status running / waiting / done / error / idle
 * @property {boolean} waitingConfirm 收到 confirm/request 且还没应答
 * @property {object | null} pendingConfirm 最后一条还没被应答的确认请求参数
 *           （后端 confirm/request 只发一次；用户切走之后那条事件就再也没人见过，
 *           切回来必须由宿主补发，否则这一轮永远停在等人、池子里那条连接白占一个名额）
 * @property {boolean} pinned 「当前界面会话」那条，回收时绕开它
 * @property {boolean} closing 正在被回收
 * @property {number} createdAt
 */

class BgPool {
  /**
   * @param {object} options
   * @param {number} [options.max] 上限，默认 MAX_BG
   * @param {(clientOptions: object) => any} [options.createClient] 造 client（测试注入桩，默认用 rpc-client 里的类）
   * @param {() => object} [options.clientOptions] 每次 spawn 时现取的后端起法参数
   * @param {(entry: PoolEntry, message: {method: string, params: object}) => void} [options.onEvent] 每条后端通知
   * @param {(entry: PoolEntry, prev: string) => void} [options.onStatus] status 变化
   * @param {(entry: PoolEntry, oldName: string, newName: string) => void} [options.onRename] 会话名变化
   * @param {(entry: PoolEntry, info: object) => void} [options.onExit] 进程退出（主动回收的不报）
   * @param {(text: string) => void} [options.onNotice] 需要给用户看的一句话（宿主负责 broadcast）
   * @param {() => void} [options.onMembersChanged] **池子成员集合**变了
   *        （新增一条活连接 / 回收了一条）——宿主据此重刷会话列表的行全集
   *        （P08：行全集 = 磁盘会话 ∪ 池里的活连接，见 extension.js 的
   *        `mergeLiveRows`）。只在「成员增删」时报，改名报 `onRename`、
   *        状态变化报 `onStatus`，三件事互不重叠。
   */
  constructor(options) {
    const opts = options || {};
    this.max = typeof opts.max === 'number' && opts.max > 0 ? opts.max : MAX_BG;
    this._createClient = typeof opts.createClient === 'function'
      ? opts.createClient
      : (clientOptions) => new RpcClient(clientOptions);
    this._clientOptions = typeof opts.clientOptions === 'function'
      ? opts.clientOptions
      : () => ({});
    this._onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : null;
    this._onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : null;
    this._onRename = typeof opts.onRename === 'function' ? opts.onRename : null;
    this._onExit = typeof opts.onExit === 'function' ? opts.onExit : null;
    this._onNotice = typeof opts.onNotice === 'function' ? opts.onNotice : null;
    this._onMembersChanged = typeof opts.onMembersChanged === 'function'
      ? opts.onMembersChanged
      : null;
    /** @type {PoolEntry[]} */
    this._entries = [];
    /** 当前界面所处的会话名（决定 turn/end 之后是 done 还是 idle） */
    this.current = FREE_SESSION;
    /**
     * 当前界面所处的那条连接的 `cid`（'' = 还不知道 / 没有连接）。
     *
     * 与 `current`（会话名）是两件事：会话名会变（自动命名 / rename / merge），
     * 还可能撞名、游离态下更是空串；`cid` 只在 `_spawn` 时分配一次，终生不变。
     * 两者一起维护（`setCurrent` 管名字、`setCurrentCid` 管标识，`pin(x, true)`
     * 会顺手把 cid 也同步过来 —— 因为「被提为前台」就是「界面此刻挂在这条上」）。
     * @type {string}
     */
    this.currentCid = '';
    /**
     * `cid` 的单调递增计数器。**只增不减、永不复用**：
     * 一条连接被回收后它的 cid 就作废，绝不会被后来的连接重新拿到 ——
     * 否则界面上「上一个 cid 攒下来的事件」会被当成新连接的内容重放出来。
     * @type {number}
     */
    this._cidSeq = 0;
  }

  /* ------------------------------ 查询 ------------------------------ */

  /**
   * 取某会话的连接。
   * 同名多条时优先「当前界面会话」那条（rename/merge 撞名时可能出现）。
   * @param {string} sessionName
   * @returns {PoolEntry | null}
   */
  get(sessionName) {
    const name = typeof sessionName === 'string' ? sessionName : FREE_SESSION;
    let fallback = null;
    for (const entry of this._entries) {
      if (entry.session !== name || entry.closing) continue;
      if (entry.pinned) return entry;
      if (!fallback) fallback = entry;
    }
    return fallback;
  }

  /**
   * 按 `cid` 取连接（**路由键的正解**）。
   *
   * 为什么不按会话名路由（P07 的整个理由）：
   *   · 游离态（未保存）的会话名是空串，两条游离连接因此同键；
   *   · 自动命名 / `/save` / `/cd` / rename / merge 都会改名字；
   *   · 两条连接可能同名（`setSession` 的撞名回收就是为这个打的补丁）。
   * `cid` 没有这些问题：`_spawn` 分配一次，终生不变、绝不为空。
   * @param {string} cid
   * @returns {PoolEntry | null}
   */
  getByCid(cid) {
    const key = (typeof cid === 'string') ? cid : '';
    if (!key) return null;
    for (const entry of this._entries) {
      if (entry.cid !== key || entry.closing) continue;
      return entry;
    }
    return null;
  }

  /**
   * 按 client 反查条目（宿主判断「这条回执属于哪条连接」用）。
   * @param {any} client
   * @returns {PoolEntry | null}
   */
  getByClient(client) {
    if (!client) return null;
    for (const entry of this._entries) {
      if (entry.client === client && !entry.closing) return entry;
    }
    return null;
  }

  /** @returns {PoolEntry[]} */
  list() {
    return this._entries.slice();
  }

  /** 活着的连接数（含当前会话那条） */
  activeCount() {
    let n = 0;
    for (const entry of this._entries) {
      if (entry.closing) continue;
      if (this._alive(entry)) n += 1;
    }
    return n;
  }

  /**
   * 某条连接上还没被应答的确认请求（没有就 null）。
   * 用户切走再切回来时由宿主补发，否则这一轮永远停在等人。
   * @param {PoolEntry | string} target
   * @returns {object | null}
   */
  pendingConfirmOf(target) {
    const entry = this._entryOf(target);
    return (entry && entry.pendingConfirm) ? entry.pendingConfirm : null;
  }

  /**
   * 清掉某条连接上的确认缓存（用户在界面上答完了，或那一轮已经收口）。
   * @param {PoolEntry | string} target
   */
  clearPendingConfirm(target) {
    const entry = this._entryOf(target);
    if (entry) {
      entry.pendingConfirm = null;
      entry.waitingConfirm = false;
    }
  }

  /**
   * 存量状态（bg/status 形态一）。
   *
   * ⚠ 这里的 `sess` 是**被描述的那个会话**，不是「事件的来源连接」——
   * 与普通事件流上 `params.sess` 的语义不同。所以 bg/status 绝不能套
   * `withSession(...)`（那会把它变成「来源」语义，P03 会把整类状态通知
   * 当成别的会话的后台事件吞掉）。
   *
   * `cid` 是**被描述的那条连接**的标识（P07 新增）：界面靠它建立
   * 「这个会话名 → 哪条连接」的映射，从而在点开后台会话时发 `cid` 而不是 `sess`。
   * `sess` 保留不动（老界面按名字画点，两套字段并存、互不影响）。
   * @param {PoolEntry} entry
   * @returns {{sess: string, cid: string, status: string, turnActive: boolean, activeCount: number}}
   */
  statusPayload(entry) {
    return {
      sess: entry ? entry.session : FREE_SESSION,
      cid: (entry && typeof entry.cid === 'string') ? entry.cid : '',
      status: entry ? entry.status : 'idle',
      turnActive: !!(entry && entry.turnActive),
      activeCount: this.activeCount()
    };
  }

  /**
   * 全量快照（bg/status 形态二）。同名条目只报一次（优先 pinned）。
   *
   * `currentCid` 与 `current` 并列给出：`current` 是会话名（游离态为空串，
   * 撞名时也不唯一），`currentCid` 才是「界面此刻挂在哪条连接上」的唯一答案。
   * @returns {{current: string, currentCid: string, activeCount: number,
   *            items: {sess: string, cid: string, status: string, turnActive: boolean}[]}}
   */
  snapshot() {
    const items = [];
    const seen = new Set();
    const ordered = this._entries
      .filter((entry) => !entry.closing)
      .slice()
      .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
    for (const entry of ordered) {
      // 去重键用 cid 而不是会话名：两条游离连接（session===''）是两条不同的连接，
      // 按名字去重会把其中一条整个丢掉 —— 界面于是看不到它、也点不进去。
      if (seen.has(entry.cid)) continue;
      seen.add(entry.cid);
      items.push({
        sess: entry.session,
        cid: entry.cid,
        status: entry.status,
        turnActive: !!entry.turnActive
      });
    }
    return {
      current: this.current,
      currentCid: this.currentCid,
      activeCount: this.activeCount(),
      items
    };
  }

  /**
   * 当前界面会话名。宿主切换会话后必须调一次，否则 turn/end 之后
   * 会把当前会话那条也标成 done。
   *
   * P08：这一句同时也是「用户回来看过了」的一个入口 —— 界面挂到某个会话上，
   * 它那条连接上的 done / error 提醒就该到此为止（见 `markSeen`）。
   * @param {string} name
   */
  setCurrent(name) {
    this.current = typeof name === 'string' ? name : FREE_SESSION;
    for (const entry of this._entries) {
      if (!entry || entry.closing) continue;
      if (entry.session !== this.current) continue;
      // 游离态（会话名空串）下所有未命名连接同键：只认「界面此刻真挂着的」那条
      // （`currentCid` 由 pin / setCurrentCid 同步过来）。否则新建对话时
      // `setCurrent('')` 会把**别的**未命名连接的绿点一起抹掉 ——
      // 那条会话用户根本没看，提醒是欠着的。
      // currentCid 为空（还不知道挂在哪条上）时一条都不清：宁可留一个提醒，
      // 也不要凭空清掉一个用户没看过的会话。真正挂上去的那一刻（pin）会清。
      if (this.current === FREE_SESSION && entry.cid !== this.currentCid) {
        continue;
      }
      this._clearDoneNotice(entry);
    }
  }

  /**
   * 「用户已经进来看过了」——done / error 的提醒到此为止（改回 idle）。
   *
   * 为什么这件事必须归池子（P08 修的就是它）：
   * 绿点（done）和红点（error）的语义是**「用户还没回来看」**。原来只有 webview
   * 的 `clearBgNotice()` 在做清理：它删掉自己那份 `BG_STATUS[name]`，而池子里
   * 这条 entry 的 `status` 仍然是 `'done'`。紧接着任何一次 `sendBgSnapshot()`
   * （切会话 / 新建 / 删除都会发）把 `done` 原样推回去，本地刚清掉的又被写满 ——
   * 两个模块各存一份状态，谁也管不住对方。
   * 所以「用户进来看过了」这件事的结果是**状态变化**，而状态是池子的知识：
   * 由池子把 `done` / `error` 改回 `idle`，并走 `_setStatus` → `onStatus` →
   * 宿主广播 `bg/status` 增量，webview 那份本地副本跟着权威走
   * （它的 `clearBgNotice` 仍然保留，作用是让重绘**立刻**生效）。
   *
   * running / waiting **不清**：那是它此刻的真实状态，清了列表就看不出
   * 它还在跑、还在等用户确认 —— 提醒可以消，事实不能改。
   * `turnActive` 为真时同样不动：一条「idle 却在跑轮次」的 entry 会让随后
   * 的 turn/end 判错，也会被 `_pickVictim` 当成可回收的空闲连接。
   * @param {PoolEntry | string | any} target 条目 / 会话名 / client
   * @returns {boolean} 是否真的清了一次提醒（false = 本来就没提醒可清）
   */
  markSeen(target) {
    return this._clearDoneNotice(this._entryOf(target));
  }

  /**
   * `markSeen` 的实现：把一条连接的 done / error 清成 idle。
   * @param {PoolEntry | null} entry
   * @returns {boolean}
   */
  _clearDoneNotice(entry) {
    if (!entry || entry.closing) return false;
    if (entry.turnActive) return false;
    if (entry.status !== 'done' && entry.status !== 'error') return false;
    this._setStatus(entry, 'idle');
    return true;
  }

  /**
   * 当前界面所挂连接标识。宿主在 `adoptAsMain` / `startRpc` 里与
   * `setUiSession` 一起调（两处必须同时改，只改一处会让「界面显示的会话」
   * 与「事件按哪条连接路由」分叉）。
   * @param {string} cid
   */
  setCurrentCid(cid) {
    this.currentCid = (typeof cid === 'string') ? cid : '';
  }

  /**
   * 把某条连接标记为「当前界面会话」（回收时绕开它、不占那 8 个后台名额）。
   *
   * `pin(entry, true)` —— 提为前台。**不打断任何连接**：前台上限之外没有名额要占，
   * 不需要谁来让位；原先那条 pinned 只是就地变成后台（不套下面的打断规则，
   * 因为「池子」不该替宿主猜「谁刚刚被用户切走」，那件事由宿主在
   * `adoptAsMain()` 里显式调 `pin(旧, false)` —— 见任务书 P06 §①-4）。
   *
   * `pin(entry, false)` —— 降级成后台，**唯一**可能动刀的一刻：后台已经满 8 条时
   * 代价落在它自己身上（见 `_demote`）。
   * @param {PoolEntry | string} target
   * @param {boolean} [value]
   * @returns {PoolEntry | null} 降级时若被回收则返回 null（它已经不在 list() 里）
   */
  pin(target, value) {
    const entry = this._entryOf(target);
    if (!entry) return null;
    const next = value === undefined ? true : !!value;
    if (!next) {
      return this._demote(entry);
    }
    for (const other of this._entries) {
      if (other !== entry) other.pinned = false;
    }
    entry.pinned = true;
    // 「被提为前台」= 「界面此刻挂在这条连接上」：cid 顺手同步，
    // 宿主不再需要单独记一遍（它仍然可以在 adoptAsMain 里显式调 setCurrentCid，
    // 两条路都写同一个值，不会分叉）。
    this.setCurrentCid(entry.cid);
    // 「提为前台」还意味着**用户进来看过了**：这条连接上的 done / error 提醒
    // 到此为止（改回 idle 并广播）。不清的话，下一次 sendBgSnapshot 会把
    // done 原样推回 webview，绿点复活 —— 那正是 P08 要修的现象 2。
    // 状态归池子：webview 只镜像，不留第二份裁判。
    this._clearDoneNotice(entry);
    return entry;
  }

  /**
   * 前台下线：用户切走到别的会话去了，这条从此是后台连接。
   *
   * 这是「上限 8」唯一真正动刀的地方（任务书 P06 §①-4）：
   *   · 后台还有空位 → 老老实实变成一条普通后台连接，一个连接都不动；
   *   · 后台已经满 8 条 → **打断它自己**（发 chat/cancel，语义 = 用户点停止），
   *     然后回收它。为什么不杀别人：前 8 条里可能有用户正等着的长任务，
   *     而它是刚被切走的那个，用户投入最少、打断损失最小（用户原话：
   *     「想进新对话，就打断这个第九个即可」）。
   *     它上面没在跑轮次时就没什么可打断的，直接回收、**不打任何招呼**
   *     （「后台已满，这一轮已停止」对一个没在跑的会话来说是句假话）。
   * @param {PoolEntry} entry
   * @returns {PoolEntry | null} 被回收时 null
   */
  _demote(entry) {
    if (!entry || entry.closing) return null;
    if (!entry.pinned) return entry;      // 本来就是后台：没有「降级」这回事
    // 死连接不该继续占名额：先摘掉，再数后台还剩几条（否则会把已死的算成满员）
    this._pruneDead();
    if (entry.closing) {
      // 它自己就是那条死连接，已经被顺手摘掉了：没有「打断一轮」也没有「打招呼」可言
      return null;
    }
    // 名额判定必须在翻转 pinned **之前**取：此刻它自己还不算在 8 条里
    const bg = this._bgCount();
    entry.pinned = false;
    if (bg < this.max) {
      return entry;
    }
    if (entry.turnActive) {
      // 先 cancel、**等它收口**、再回收。
      // 不等就回收会怎样（P06 披露 4 实测暴露）：cancel 与 dispose 内部的
      // shutdown 几乎同时到达后端，而 `turn/end{cancelled}` 还没跑完、
      // `_finish()` 的 exit_flush 也没机会执行 —— 用户切回那个会话时
      // 最后一句提问没了正文，只留一行提示。这是数据丢失，不是体验取舍。
      // pin() 是同步 API 等不了，所以先把这条从「前台」翻成「后台」并在
      // **同一 tick** 摘出 list()（宿主那一刻就该看不到它），收尾挂异步。
      this._notify('后台已满 ' + this.max + ' 个，刚切走的那个会话这一轮已停止');
      this._retireAfterCancel(entry);
      return null;
    }
    // 没在跑轮次：没什么可打断的，直接回收、不打任何招呼
    this._drop(entry, 'demote-full');
    return null;
  }

  /**
   * 「先 cancel、等收口、再回收」的异步收尾（P06 披露 4 的修法）。
   *
   * 顺序不能反：先 cancel 让后端把这一轮收口并落盘，再 dispose
   * （它内部会发 shutdown，后端收到 shutdown 才走 `_finish()` 的 exit_flush）。
   * 上限 `DEMOTE_SETTLE_MS`：收口不了也不能永远挂在池外 —— 超时后照样回收，
   * 宁可少一段内容，也不留一条谁也管不到的僵尸连接。
   * @param {PoolEntry} entry
   */
  _retireAfterCancel(entry) {
    entry.closing = true;
    const idx = this._entries.indexOf(entry);
    if (idx >= 0) this._entries.splice(idx, 1);
    this._forgetCid(entry);
    // 它已经不在这台会话的名单里了 —— 列表上那一行（若是宿主补的活连接行）
    // 必须跟着消失，否则会留下一条点进去报「会话不存在」的幽灵行。
    this._membersChanged();
    // 收口信号：池子在 turn/end 时叫醒它（见 _onNotification），或超时兜底
    const settled = new Promise((resolve) => {
      entry.awaitSettle = resolve;
      setTimeout(resolve, DEMOTE_SETTLE_MS);
    });
    this._cancelTurn(entry)
      .then(() => settled)
      .then(() => this._retire(entry, 'demote-full'))
      .catch(() => {});
  }

  /**
   * 让这条连接上正在跑的那一轮停下来（等价用户点「停止」，协议见 §3.3）。
   * 不抛：连接可能已经死了，那种情况下进程回收会兜住。
   * @param {PoolEntry} entry
   * @returns {Promise<boolean>} true = 请求确实发出去了
   */
  _cancelTurn(entry) {
    const client = entry && entry.client;
    if (!client || typeof client.request !== 'function') {
      return Promise.resolve(false);
    }
    try {
      // 不 await：rpc-client 的 request 会立刻把字节写进 stdin，而 pin() 是同步的。
      return Promise.resolve(client.request('chat/cancel', {})).then(
        () => true,
        () => false
      );
    } catch (err) {
      return Promise.resolve(false);
    }
  }

  /* ------------------------------ 分配 / 回收 ------------------------------ */

  /**
   * 拿一条连接（同步：只 spawn，不握手）。
   *
   * 已存在同名且活着的直接复用（**这是「切回去看完整过程」的前提**：
   * 重新 spawn 会得到一个空后端，后台那一轮的上下文与流式正文全丢）。
   * 已死/正在关闭的先回收；后台已满时按 lastTurnEndAt 最旧且非 running 的先回收。
   *
   * **这里不会因为「没位置」拒绝用户**（P06 删掉了原来的 PoolLimitError 分支）：
   * 上限只约束后台连接，要当前台用的（`pin: true`）永远给一条新进程 ——
   * 那正是「8 条都在跑时新建对话也进得去」的实现。代价不在这一步付，
   * 而在旧前台被切走的那一刻（见 `_demote`）。
   *
   * `fresh: true` 表示「不要复用，必须给我一条新进程」：切换/新建会话时，
   * 若当前主连接正在跑轮次，就绝不能把那条连接再借出去当新会话用
   * （那等于在它的进程上发 session/switch，后端会掐断它自己这一轮）。
   * 此时游离态会有两条（主连接 + 新连接），get('') 优先返回 pinned 的主连接。
   *
   * @param {string} sessionName
   * @param {{pin?: boolean, fresh?: boolean}} [options]
   * @returns {PoolEntry}
   */
  acquire(sessionName, options) {
    const name = typeof sessionName === 'string' ? sessionName : FREE_SESSION;
    const opts = options || {};
    if (!opts.fresh) {
      const existing = this.get(name);
      if (existing && this._alive(existing) && !existing.closing) {
        if (opts.pin) this.pin(existing, true);
        return existing;
      }
      if (existing) {
        // 死连接：占着名字没意义，先摘掉（dispose 是异步的，不必等）
        this._drop(existing, 'reuse-dead');
      }
    }
    this._pruneDead();
    // 后台已满、且这条要当**后台**用 → 有机会就回收一条空闲的（旧语义保留）。
    // 一个都回收不了也照常 spawn：宁可暂时超编，也绝不把用户挡在新对话外面。
    // 要当前台用（pin: true）时干脆不回收 —— 前台不占这 8 个名额，
    // 没有任何理由为了它去动别人的连接（任务书 P06 §①-3「不打断任何已有连接」）。
    if (!opts.pin && this._bgCount() >= this.max) {
      const victim = this._pickVictim();
      if (victim) {
        this._drop(victim, 'recycle');
      }
    }
    const entry = this._spawn(name);
    if (opts.pin) this.pin(entry, true);
    return entry;
  }

  /**
   * 拿一条**已握手**的连接（不存在就 spawn 并 initialize）。
   * @param {string} sessionName
   * @param {{pin?: boolean, handshake?: boolean, fresh?: boolean}} [options]
   * @returns {Promise<PoolEntry>}
   */
  async ensure(sessionName, options) {
    const opts = options || {};
    const entry = this.acquire(sessionName, opts);
    if (opts.handshake === false) {
      return entry;
    }
    if (!entry.init) {
      try {
        entry.init = await entry.client.request('initialize', {});
      } catch (err) {
        // 握手失败的连接留着只会占名额（而且后续请求也发不出去）
        await this.release(entry, 'handshake-failed');
        throw err;
      }
    }
    return entry;
  }

  /**
   * 回收一条连接（会等 dispose，必要时由 client 自己 kill）。
   * @param {PoolEntry | string} target 条目或会话名
   * @param {string} [why] 诊断用
   * @returns {Promise<boolean>} true = 确实回收了一条
   */
  async release(target, why) {
    const entry = this._entryOf(target);
    if (!entry) return false;
    entry.closing = true;
    const idx = this._entries.indexOf(entry);
    if (idx >= 0) this._entries.splice(idx, 1);
    this._forgetCid(entry);
    this._membersChanged();
    await this._retire(entry, why || 'release');
    return true;
  }

  /** 全部回收（扩展停用 / 切工作区 / 改配置重启） */
  async shutdownAll() {
    const all = this._entries.slice();
    for (const entry of all) {
      entry.closing = true;
    }
    this._entries = [];
    // 一条都不剩了：界面此刻不挂任何连接，cid 一起清掉
    this.setCurrentCid('');
    if (all.length) this._membersChanged();
    await Promise.all(all.map((entry) => this._retire(entry, 'shutdown')));
  }

  /**
   * 改绑定键（游离态自动命名、切换/合并后会话名变了都要跟着改）。
   *
   * 改完若与另一条连接撞名：那条（**非运行中**的）就是已经不被界面承认的
   * 旧上下文，回收掉 —— 否则两条连接会用同一个 sess 各发一路事件，
   * 界面无法分辨谁是谁。正在跑的那条绝不杀，宁可暂时同名（见任务书
   * 「禁止为了腾位置去杀 running 的连接」）。
   * @param {PoolEntry | string} target
   * @param {string} newName
   * @returns {PoolEntry | null}
   */
  setSession(target, newName) {
    const entry = this._entryOf(target);
    if (!entry) return null;
    const next = typeof newName === 'string' ? newName : FREE_SESSION;
    const old = entry.session;
    if (old === next) return entry;
    entry.session = next;
    let clash = null;
    for (const other of this._entries) {
      if (other === entry || other.closing) continue;
      if (other.session !== next) continue;
      if (other.turnActive || other.status === 'running' || other.status === 'waiting') continue;
      clash = other;
      break;
    }
    if (clash) {
      this._drop(clash, 'session-clash');
    }
    if (this._onRename) {
      try {
        this._onRename(entry, old, next);
      } catch (err) {
        /* 宿主的回调出问题不该让池子状态停在半路 */
      }
    }
    return entry;
  }

  /* ------------------------------ 内部 ------------------------------ */

  /**
   * @param {string} name
   * @returns {PoolEntry}
   */
  _spawn(name) {
    const clientOptions = this._clientOptions() || {};
    const client = this._createClient(clientOptions);
    if (!client || typeof client.on !== 'function') {
      throw new Error('BgPool: createClient 返回的 client 不可用（缺少 on()）');
    }
    /** @type {PoolEntry} */
    const entry = {
      // 路由键：**这里分配，之后永不改动**。会话改名（setSession）只动 session，
      // 一条连接的 cid 从生到死都是这一个（改名/合并/撞名都不影响它）。
      cid: 'c' + (++this._cidSeq),
      session: name,
      client,
      init: null,
      turnActive: false,
      lastTurnEndAt: 0,
      status: 'idle',
      waitingConfirm: false,
      pendingConfirm: null,
      pinned: false,
      closing: false,
      exited: false,
      createdAt: Date.now()
    };
    this._entries.push(entry);
    client.on('*', (message) => this._onNotification(entry, message));
    client.on('exit', (info) => this._onClientExit(entry, info));
    if (typeof client.start === 'function') {
      client.start();
    }
    // 成员集合多了一条：会话列表的行全集变了（这台会话还没落盘，磁盘列表里
    // 没有它 —— 宿主必须补一行，否则用户在列表里看不到自己正在用的对话）。
    this._membersChanged();
    return entry;
  }

  /**
   * 池子成员集合变了（增删各一处调用）。
   * 宿主据此重刷会话列表；回调出问题不该让池子状态停在半路。
   */
  _membersChanged() {
    if (!this._onMembersChanged) return;
    try {
      this._onMembersChanged();
    } catch (err) {
      /* 宿主的回调失败不影响池子 */
    }
  }

  /**
   * @param {PoolEntry} entry
   * @param {{method: string, params?: object}} message
   */
  _onNotification(entry, message) {
    if (!message || typeof message.method !== 'string') return;
    const method = message.method;
    const params = message.params && typeof message.params === 'object' ? message.params : {};

    // 会话名变了：游离态被自动命名、/save、/cd、rename 都会走这条。
    // 绑定键不跟着改，后续事件的 sess 就会指向一个已经不存在的会话。
    if (method === 'session/saved') {
      const cur = (typeof params.current === 'string' && params.current)
        ? params.current
        : ((typeof params.name === 'string' && params.name) ? params.name : '');
      if (cur) {
        this.setSession(entry, cur);
      }
    }

    if (method === 'turn/begin') {
      entry.turnActive = true;
      entry.waitingConfirm = false;
      entry.pendingConfirm = null;
      this._setStatus(entry, 'running');
    } else if (method === 'turn/end') {
      entry.turnActive = false;
      entry.waitingConfirm = false;
      entry.pendingConfirm = null;
      entry.lastTurnEndAt = Date.now();
      // 降级打断的收尾在等这一条：等到它，后端才把这一轮真正落盘，
      // 之后 dispose 里的 shutdown 触发的 exit_flush 才有东西可存。
      if (entry.awaitSettle) {
        const wake = entry.awaitSettle;
        entry.awaitSettle = null;
        wake();
      }
      // 已经在回收途中的连接不再报状态：它马上要从 list() 里消失，
      // 这时广播一条 done，抽屉里会闪出一个绿点（P06 披露 7）。
      if (entry.closing) {
        return;
      }
      const reason = typeof params.reason === 'string' ? params.reason : '';
      if (reason === 'error') {
        this._setStatus(entry, 'error');
      } else {
        // 当前界面会话跑完 → idle；别的会话跑完 → done（用户回来看了才清）
        this._setStatus(entry, this._isCurrent(entry) ? 'idle' : 'done');
      }
    } else if (method === 'confirm/request') {
      // 后端在等用户点确认：优先级高于 running（这一轮是「等人」不是「在跑」）
      entry.waitingConfirm = true;
      entry.pendingConfirm = params;
      this._setStatus(entry, 'waiting');
    } else if (method === 'confirm/result') {
      entry.waitingConfirm = false;
      entry.pendingConfirm = null;
      this._setStatus(entry, entry.turnActive ? 'running' : this._restStatus(entry));
    }

    if (this._onEvent) {
      try {
        this._onEvent(entry, { method, params });
      } catch (err) {
        /* 宿主转发失败不该影响池子自己的状态机 */
      }
    }
  }

  /**
   * @param {PoolEntry} entry
   * @param {any} info
   */
  _onClientExit(entry, info) {
    entry.exited = true;
    entry.turnActive = false;
    if (entry.closing) return;   // 主动回收：不是错误，也不该再报状态
    // 进程异常退出（含被外部杀掉）：这条连接上的一轮已经没了，界面要能看见
    this._setStatus(entry, 'error');
    if (this._onExit) {
      try {
        this._onExit(entry, info || {});
      } catch (err) {
        /* 同上 */
      }
    }
  }

  /**
   * @param {PoolEntry} entry
   * @returns {string}
   */
  _restStatus(entry) {
    if (entry.turnActive) return 'running';
    if (this._isCurrent(entry)) return 'idle';
    return entry.lastTurnEndAt > 0 ? 'done' : 'idle';
  }

  /**
   * @param {PoolEntry} entry
   * @returns {boolean}
   */
  _isCurrent(entry) {
    return entry.session === this.current;
  }

  /**
   * @param {PoolEntry} entry
   * @param {string} next
   */
  _setStatus(entry, next) {
    if (STATUSES.indexOf(next) < 0) return;
    const prev = entry.status;
    if (prev === next) return;
    entry.status = next;
    if (this._onStatus) {
      try {
        this._onStatus(entry, prev);
      } catch (err) {
        /* 同上 */
      }
    }
  }

  /**
   * 回收候选：非 running、非 waiting、没在跑轮次、不是当前界面会话、
   * 且**跑完过至少一轮**（lastTurnEndAt > 0）。按 lastTurnEndAt 升序取最旧的。
   *
   * 为什么「从没跑完过一轮」的不算候选：那种连接上没有任何一轮已经收口的内容，
   * 但它同样没有任何「可以安全丢弃」的证据 —— 用户刚点开的那几个会话就长这样。
   * 所以它只用来「腾一条后台连接的位置」（`acquire` 里），一个都挑不出来时
   * 照常 spawn、宁可暂时超编，也绝不为了腾位置去杀 running 的连接。
   * @returns {PoolEntry | null}
   */
  _pickVictim() {
    const candidates = [];
    for (const entry of this._entries) {
      if (!entry || entry.closing) continue;
      if (entry.pinned) continue;
      if (entry.turnActive) continue;
      if (entry.status === 'running' || entry.status === 'waiting') continue;
      if (!(typeof entry.lastTurnEndAt === 'number' && entry.lastTurnEndAt > 0)) continue;
      candidates.push(entry);
    }
    candidates.sort((a, b) => a.lastTurnEndAt - b.lastTurnEndAt);
    return candidates[0] || null;
  }

  /**
   * 后台（非当前界面）的活连接数。上限 max 只看这个数 ——
   * 前台那条不占名额，这正是「最长 8 后台 + 1 前台 = 9」的来源。
   * @returns {number}
   */
  _bgCount() {
    let n = 0;
    for (const entry of this._entries) {
      if (!entry || entry.closing || entry.pinned) continue;
      if (this._alive(entry)) n += 1;
    }
    return n;
  }

  /**
   * 给用户一行话。池子不碰 webview：出口由宿主传进来（extension.js 的 broadcast）。
   * @param {string} text
   */
  _notify(text) {
    if (!this._onNotice) return;
    try {
      this._onNotice(text);
    } catch (err) {
      /* 提示发不出去不该让池子状态停在半路 */
    }
  }

  /** 摘掉已经退出的条目（死连接不能复用，也不该继续占名额） */
  _pruneDead() {
    const dead = this._entries.filter((entry) => !this._alive(entry) && !entry.closing);
    for (const entry of dead) {
      this._drop(entry, 'prune');
    }
    return dead.length;
  }

  /**
   * 同步摘除 + 异步收尾。
   * @param {PoolEntry} entry
   * @param {string} why
   * @returns {Promise<void>}
   */
  _drop(entry, why) {
    if (!entry || entry.closing) return Promise.resolve();
    entry.closing = true;
    const idx = this._entries.indexOf(entry);
    if (idx >= 0) this._entries.splice(idx, 1);
    this._forgetCid(entry);
    this._membersChanged();
    return this._retire(entry, why);
  }

  /**
   * 这条连接被摘掉之后，「界面当前 cid」不能还指着它 —— 指着一条已经不存在的
   * 连接，界面会以为「现在的 cid 是 cN」，于是把新连接的事件全当成别人的丢掉。
   * @param {PoolEntry} entry
   */
  _forgetCid(entry) {
    if (entry && this.currentCid && this.currentCid === entry.cid) {
      this.setCurrentCid('');
    }
  }

  /**
   * @param {PoolEntry} entry
   * @param {string} why
   * @returns {Promise<void>}
   */
  async _retire(entry, why) {
    const client = entry && entry.client;
    if (!client) return;
    try {
      if (typeof client.dispose === 'function') {
        // dispose 自己会先发 shutdown、超时再 kill（见 rpc-client.js）
        await Promise.resolve(client.dispose());
        return;
      }
      if (typeof client.kill === 'function') {
        client.kill();
        return;
      }
      if (typeof client.stop === 'function') {
        client.stop();
      }
    } catch (err) {
      /* 回收失败只影响诊断：进程由 client 自己的 kill 兜底 */
      void why;
    }
  }

  /**
   * 把「条目 / 会话名 / client」统一解析成条目。
   * 收 client 是因为宿主手里经常只有那条连接（比如 confirmReply 成功后
   * 要清掉这条连接上的确认缓存），没有会话名也没有条目引用。
   * @param {PoolEntry | string | any | null | undefined} target
   * @returns {PoolEntry | null}
   */
  _entryOf(target) {
    if (!target) return null;
    if (typeof target === 'string') return this.get(target);
    if (typeof target === 'object') {
      if (this._entries.indexOf(target) >= 0) return target;
      return this.getByClient(target);
    }
    return null;
  }

  /**
   * @param {PoolEntry} entry
   * @returns {boolean}
   */
  _alive(entry) {
    const client = entry && entry.client;
    if (!client) return false;
    if (typeof client.isConnected === 'function') {
      return !!client.isConnected();
    }
    return !entry.exited;
  }
}

module.exports = { BgPool, MAX_BG, DEMOTE_SETTLE_MS, FREE_SESSION, STATUSES };
