'use strict';

/**
 * bg-pool 的单元测试（P02 验收第 2 条，P06 按新语义重写）。
 *
 * **一律用注入的桩 client**：真实 `narnat.exe --rpc` 跑一次要几十秒和真金白银，
 * 这里连一次都不 spawn。桩只需要实现池子用到的那几个方法
 * （on / start / isConnected / request / dispose / kill），
 * 外加一个 `push()` 用来模拟后端下发的通知。
 *
 * P06 改动后的口径（写在最前面，后面每个用例都对得上这几条）：
 *   · 上限 8 只约束**后台**连接（pinned === false）；前台那条不占名额，
 *     所以最坏是 8 后台 + 1 前台 = 9 条。
 *   · **任何**新建 / 切换都不再被拒绝（PoolLimitError 已删除）。
 *   · 池满的代价只落在「刚被切走的那个」：它被降级（`pin(entry,false)`）时
 *     若后台已满 8 条 → 打断它这一轮（chat/cancel）+ 回收它。
 *
 * 跑法：node tests/bg-pool.test.js
 */

const assert = require('assert');
const path = require('path');

const bgModule = require(path.join(__dirname, '..', 'src', 'bg-pool.js'));
const { BgPool, MAX_BG, DEMOTE_SETTLE_MS, FREE_SESSION, STATUSES } = bgModule;
/** 「等这一轮收口再回收」的上限，q) 那条超时兜底要按它等 */
const BG_POOL_DEMOTE_MS = DEMOTE_SETTLE_MS;

/**
 * 假 RpcClient：不发进程，只记账。
 */
class FakeClient {
  constructor(options) {
    this.options = options || {};
    this.handlers = new Map();
    this.started = 0;
    this.killed = 0;
    this.disposed = 0;
    this.requests = [];
    this.connected = true;
    this.initResult = { version: 'fake', protocol: 1, session: { current: null } };
  }

  on(name, handler) {
    if (!this.handlers.has(name)) this.handlers.set(name, []);
    this.handlers.get(name).push(handler);
    return this;
  }

  off(name, handler) {
    const list = this.handlers.get(name) || [];
    const idx = list.indexOf(handler);
    if (idx >= 0) list.splice(idx, 1);
    return this;
  }

  start() {
    this.started += 1;
    return this;
  }

  isConnected() {
    return this.connected;
  }

  request(method, params) {
    this.requests.push({ method, params });
    if (method === 'initialize') return Promise.resolve(this.initResult);
    return Promise.resolve({});
  }

  /** 这条连接上收到过几次某个方法（断言 chat/cancel 用） */
  count(method) {
    return this.requests.filter((r) => r.method === method).length;
  }

  dispose() {
    this.disposed += 1;
    this.connected = false;
    this.kill();               // 与 rpc-client 的「超时后强杀」同构，顺便验证 kill 被调用
    return Promise.resolve();
  }

  kill() {
    this.killed += 1;
    this.connected = false;
  }

  /** 模拟后端下发一条通知（池子透过 on('*') 收） */
  push(method, params) {
    const message = { method, params: params || {} };
    for (const handler of (this.handlers.get('*') || [])) {
      handler(message);
    }
    const named = this.handlers.get(method) || [];
    for (const handler of named) {
      handler(message.params, message);
    }
  }

  /** 模拟进程异常退出 */
  crash() {
    this.connected = false;
    for (const handler of (this.handlers.get('exit') || [])) {
      handler({ code: 1, signal: null, error: null });
    }
  }
}

/** 造一个带桩的池子；返回 { pool, clients, statuses, notices, events } */
function makePool(options) {
  const clients = [];
  const statuses = [];
  const events = [];
  const notices = [];
  const pool = new BgPool(Object.assign({
    createClient: (clientOptions) => {
      const client = new FakeClient(clientOptions);
      clients.push(client);
      return client;
    },
    clientOptions: () => ({ command: 'fake-narnat', args: ['--rpc'] }),
    onStatus: (entry, prev) => statuses.push({ sess: entry.session, from: prev, to: entry.status }),
    onEvent: (entry, message) => events.push({ sess: entry.session, method: message.method }),
    onNotice: (text) => notices.push(text)
  }, options || {}));
  return { pool, clients, statuses, notices, events };
}

/** 把某会话的连接推到 running（turn/begin） */
function beginTurn(pool, sess) {
  const entry = pool.get(sess);
  assert.ok(entry, '找不到会话 ' + sess + ' 的连接');
  entry.client.push('turn/begin', { startedAt: Date.now() });
}

/** 把某会话的连接收口（turn/end） */
function endTurn(pool, sess, reason) {
  const entry = pool.get(sess);
  assert.ok(entry, '找不到会话 ' + sess + ' 的连接');
  entry.client.push('turn/end', reason ? { reason } : {});
}

/** list() 里非 pinned（= 后台）的条目数 */
function bgCount(pool) {
  return pool.list().filter((e) => !e.pinned).length;
}

const results = [];
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      results.push({ name, ok: true });
      console.log('ok   ' + name);
    }, (err) => {
      results.push({ name, ok: false, err });
      console.log('FAIL ' + name + ' → ' + (err && err.message ? err.message : err));
    });
}

async function main() {
  /* ---------- a) ensure('A') 后 get('A') 返回同一实例 ---------- */
  await check('a) ensure + get 复用同一实例', async () => {
    const { pool, clients } = makePool();
    const entry = await pool.ensure('A');
    assert.strictEqual(clients.length, 1, 'ensure 应该只 spawn 一个 client');
    assert.strictEqual(pool.get('A'), entry, 'get(A) 必须返回 ensure 建的那一条');
    assert.strictEqual(pool.get('A').client, clients[0]);
    // 再 ensure 一次还是同一条（不重新 spawn 空后端）
    const again = await pool.ensure('A');
    assert.strictEqual(again, entry);
    assert.strictEqual(clients.length, 1, '重复 ensure 不该再 spawn');
    // 握手结果记在条目上
    assert.ok(entry.init && entry.init.version === 'fake', 'init 要存 initialize 回执');
    assert.ok(entry.client.requests.some((r) => r.method === 'initialize'), 'ensure 必须调 initialize');
    assert.strictEqual(entry.client.options.command, 'fake-narnat', 'clientOptions 要透传给 createClient');
  });

  /* ---------- b) 【P06 · 验收 a】后台 8 条时新建前台照样成功 ---------- */
  await check('b) 后台已满 8 条时 ensure(...,{pin:true}) 成功、list() 变 9', async () => {
    const { pool, clients } = makePool();
    for (let i = 1; i <= MAX_BG; i++) {
      await pool.ensure('A' + i);
    }
    assert.strictEqual(pool.activeCount(), MAX_BG, '8 条后台都要活着');
    assert.strictEqual(bgCount(pool), MAX_BG, '这 8 条都是后台（pinned=false）');
    // 第 9 条：前台。绝不许再抛 PoolLimitError —— 那个类已经整条删掉了，
    // 留着它就是「用户还被挡在门外」的另一条退路。
    assert.strictEqual(bgModule.PoolLimitError, undefined,
      'PoolLimitError 必须已删除（P06 ①-1：这条路径要从用户操作上彻底消失）');
    let err = null;
    let entry9 = null;
    try {
      entry9 = await pool.ensure('X', { pin: true });
    } catch (e) {
      err = e;
    }
    assert.strictEqual(err, null, '第 9 条前台不许被拒绝：' + (err && err.message));
    assert.ok(entry9 && entry9.session === 'X', '要真的拿到一条 X 连接');
    assert.strictEqual(entry9.pinned, true, '第 9 条必须是 pinned（它是前台）');
    assert.strictEqual(pool.list().length, MAX_BG + 1, 'list() 长度应该是 9（8 后台 + 1 前台）');
    assert.strictEqual(bgCount(pool), MAX_BG, '后台仍然是 8 条，没有被多算');
    assert.strictEqual(clients.length, MAX_BG + 1, '真的 spawn 了第 9 条进程');
    // 建第 9 条时不许动任何已有连接
    for (let i = 0; i < MAX_BG; i++) {
      assert.strictEqual(clients[i].disposed, 0, 'A' + (i + 1) + ' 不该被回收');
      assert.strictEqual(clients[i].count('chat/cancel'), 0, 'A' + (i + 1) + ' 不该收到 chat/cancel');
      assert.strictEqual(clients[i].connected, true, 'A' + (i + 1) + ' 必须还活着');
    }
  });

  /* ---------- c) 【P06 · 验收 a 的极端版】8 条后台全在 running 也不拒绝 ---------- */
  await check('c) 8 条后台全 running 时第 9 条前台照样成功，且不杀任何连接', async () => {
    const { pool, clients } = makePool();
    for (let i = 1; i <= MAX_BG; i++) {
      await pool.ensure('A' + i);
      beginTurn(pool, 'A' + i);
    }
    for (let i = 1; i <= MAX_BG; i++) {
      assert.strictEqual(pool.get('A' + i).status, 'running', 'A' + i + ' 该是 running');
      assert.strictEqual(pool.get('A' + i).turnActive, true);
    }
    let err = null;
    try {
      await pool.ensure('X', { pin: true });
    } catch (e) {
      err = e;
    }
    assert.strictEqual(err, null, '8 条都在跑时也不许拒绝用户：' + (err && err.message));
    assert.strictEqual(pool.list().length, MAX_BG + 1, '9 条连接（8 后台 + 1 前台）');
    for (const client of clients) {
      assert.strictEqual(client.killed, 0, '不许为了腾位置去杀正在跑的连接（含新建那条）');
      assert.strictEqual(client.disposed, 0);
      assert.strictEqual(client.count('chat/cancel'), 0, '一个 chat/cancel 都不该发');
      assert.strictEqual(client.connected, true);
    }
    assert.strictEqual(pool.activeCount(), MAX_BG + 1, '9 条都必须还活着');
  });

  /* ---------- d) 【P06 · 验收 b】后台回收逻辑还在：_pickVictim 能选中空闲的那条 ---------- */
  await check('d) 第 9 条是 pinned；把另 8 条之一置 idle 后 _pickVictim 能选中它', async () => {
    const { pool } = makePool();
    for (let i = 1; i <= MAX_BG; i++) {
      await pool.ensure('A' + i);
      beginTurn(pool, 'A' + i);
    }
    const entry9 = await pool.ensure('X', { pin: true });
    assert.strictEqual(entry9.pinned, true, '第 9 条是前台');
    // A1 是当前界面会话，跑完一轮 → idle（当前会话跑完就是 idle，不是 done）
    pool.setCurrent('A1');
    endTurn(pool, 'A1');
    const a1 = pool.get('A1');
    assert.strictEqual(a1.status, 'idle', 'A1 该是 idle');
    assert.strictEqual(a1.turnActive, false);
    assert.ok(a1.lastTurnEndAt > 0, 'lastTurnEndAt 要记下来');
    // 其余 7 条仍在 running
    for (let i = 2; i <= MAX_BG; i++) {
      assert.strictEqual(pool.get('A' + i).status, 'running');
    }
    const victim = pool._pickVictim();
    assert.strictEqual(victim, a1, '回收候选必须是跑完过一轮的那条（A1），不能是 pinned 的 X');
    assert.notStrictEqual(victim, entry9, 'pinned 的前台永远不是回收候选');
  });

  /* ---------- e) 【P06 · 验收 c】降级撞满：打断它自己这一轮 + 回收 ---------- */
  await check('e) 后台满 8 条时降级前台 → chat/cancel 一次 + 回收 + 一行提示', async () => {
    const { pool, clients, notices } = makePool();
    for (let i = 1; i <= MAX_BG; i++) {
      await pool.ensure('A' + i);
      beginTurn(pool, 'A' + i);
    }
    const fg = await pool.ensure('FG', { pin: true });
    beginTurn(pool, 'FG');
    assert.strictEqual(fg.turnActive, true, '前台这一轮在跑');
    assert.strictEqual(bgCount(pool), MAX_BG, '后台已经满 8 条');
    const fgClient = fg.client;
    // 用户切走到别处：前台降级成后台
    const returned = pool.pin(fg, false);
    assert.strictEqual(returned, null, '被回收时 pin() 返回 null');
    assert.strictEqual(fgClient.count('chat/cancel'), 1,
      '降级撞满时必须发且只发一次 chat/cancel，实际：' + JSON.stringify(fgClient.requests));
    assert.deepStrictEqual(fgClient.requests.filter((r) => r.method === 'chat/cancel')[0].params, {},
      'chat/cancel 的参数是空对象（协议 §3.3）');
    assert.strictEqual(pool.get('FG'), null, 'list() 里不该再有它');
    assert.strictEqual(pool.list().indexOf(fg), -1, '条目必须已经从池子里摘掉');
    assert.strictEqual(pool.list().length, MAX_BG, '回收后回到 8 条后台');
    // 回收是异步的：先 cancel、等它这一轮收口（turn/end）、再 dispose。
    // 同步断言 disposed 会永远等不到 —— 那正是「cancel 和 shutdown 撞车导致
    // 最后一段内容没落盘」那个缺陷的修法。
    assert.strictEqual(fgClient.disposed, 0, 'cancel 之后不能立刻 dispose（要等这一轮收口）');
    fgClient.push('turn/end', { reason: 'cancelled' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(fgClient.disposed > 0, '收口之后必须真的回收（dispose）');
    assert.strictEqual(notices.length, 1, '必须给用户一行提示，实际：' + JSON.stringify(notices));
    assert.strictEqual(notices[0], '后台已满 8 个，刚切走的那个会话这一轮已停止');
    // 前 8 条一条都不能被动
    for (let i = 0; i < MAX_BG; i++) {
      assert.strictEqual(clients[i].count('chat/cancel'), 0,
        'A' + (i + 1) + ' 是用户可能正等着的长任务，绝不能被 cancel');
      assert.strictEqual(clients[i].disposed, 0, 'A' + (i + 1) + ' 不该被回收');
      assert.strictEqual(clients[i].connected, true);
    }
  });

  /* ---------- f) 【P06 · 验收 d】降级撞满但没在跑：不 cancel、只回收、不打任何招呼 ---------- */
  await check('f) 降级撞满但没在跑轮次 → 不发 chat/cancel、只回收、不提示', async () => {
    const { pool, clients, notices } = makePool();
    for (let i = 1; i <= MAX_BG; i++) {
      await pool.ensure('A' + i);
      beginTurn(pool, 'A' + i);
    }
    const fg = await pool.ensure('FG', { pin: true });
    assert.strictEqual(fg.turnActive, false, '这条前台没在跑轮次');
    assert.strictEqual(bgCount(pool), MAX_BG, '后台已经满 8 条');
    const fgClient = fg.client;
    const returned = pool.pin(fg, false);
    assert.strictEqual(returned, null, '没跑轮次也一样要回收（后台满了，没它的位置）');
    assert.strictEqual(fgClient.count('chat/cancel'), 0,
      '没在跑轮次就不该发 chat/cancel，实际：' + JSON.stringify(fgClient.requests));
    assert.strictEqual(pool.list().indexOf(fg), -1, '它必须已被摘除');
    assert.strictEqual(pool.list().length, MAX_BG);
    assert.ok(fgClient.disposed > 0, '仍然要回收进程');
    assert.strictEqual(notices.length, 0,
      '没打断任何东西就不该说话（「这一轮已停止」在没跑的时候是假话）');
    for (let i = 0; i < MAX_BG; i++) {
      assert.strictEqual(clients[i].disposed, 0);
      assert.strictEqual(clients[i].count('chat/cancel'), 0);
    }
  });

  /* ---------- g) 【P06 · 验收 e】后台未满时降级：不打断、正好补成第 8 条 ---------- */
  await check('g) 后台 7 条时降级 → 不 cancel、不 release，成为第 8 条后台', async () => {
    const { pool, clients, notices } = makePool();
    for (let i = 1; i <= MAX_BG - 1; i++) {
      await pool.ensure('A' + i);
      beginTurn(pool, 'A' + i);
    }
    const fg = await pool.ensure('FG', { pin: true });
    beginTurn(pool, 'FG');
    assert.strictEqual(bgCount(pool), MAX_BG - 1, '后台只有 7 条，没满');
    const fgClient = fg.client;
    const returned = pool.pin(fg, false);
    assert.strictEqual(returned, fg, '还有位置：降级成功，pin() 返回它自己');
    assert.strictEqual(fg.pinned, false, '它现在是一条后台连接');
    assert.strictEqual(fgClient.count('chat/cancel'), 0, '有位置就不许打断它这一轮');
    assert.strictEqual(fgClient.disposed, 0, '也不许回收');
    assert.strictEqual(fgClient.connected, true);
    assert.strictEqual(pool.get('FG'), fg, '它还在池子里');
    assert.strictEqual(pool.list().length, MAX_BG, '8 条（7 后台 + 它）');
    assert.strictEqual(bgCount(pool), MAX_BG, '它正好补成第 8 条后台');
    assert.strictEqual(notices.length, 0, '什么都没打断，不该有提示');
    assert.strictEqual(fg.turnActive, true, '它这一轮照旧跑着');
  });

  /* ---------- h) 【P06 · 验收 f】前台不受限：连续 10 次 pin 全部成功 ---------- */
  await check('h) 连续 ensure(...,{pin:true}) 10 次：每次都成功、list() 长度 10', async () => {
    const { pool, clients } = makePool();
    const made = [];
    for (let i = 1; i <= 10; i++) {
      const entry = await pool.ensure('P' + i, { pin: true });
      assert.ok(entry, '第 ' + i + ' 次前台必须成功');
      assert.strictEqual(entry.pinned, true, '第 ' + i + ' 次拿到的是前台');
      made.push(entry);
      assert.strictEqual(pool.list().length, i, '第 ' + i + ' 次之后应有 ' + i + ' 条');
    }
    assert.strictEqual(pool.list().length, 10, '10 条连接一条都没被回收');
    assert.strictEqual(clients.length, 10, '真的 spawn 了 10 条');
    for (const client of clients) {
      assert.strictEqual(client.killed, 0, '前台再多也不许动别人的连接');
      assert.strictEqual(client.disposed, 0);
      assert.strictEqual(client.count('chat/cancel'), 0);
    }
    const pinned = pool.list().filter((e) => e.pinned);
    assert.strictEqual(pinned.length, 1, '任何时刻只有一条 pinned（= 当前界面那条）');
    assert.strictEqual(pinned[0], made[9], '最后提的那条是 pinned');
  });

  /* ---------- i) 后台满时「后台」连接仍走旧的回收语义（_pickVictim） ---------- */
  await check('i) 后台满时再要一条后台连接：回收掉跑完过一轮的那条', async () => {
    const { pool, clients } = makePool();
    for (let i = 1; i <= MAX_BG; i++) {
      await pool.ensure('A' + i);
      beginTurn(pool, 'A' + i);
    }
    pool.setCurrent('A1');
    endTurn(pool, 'A1');            // A1 → idle，成为可回收候选
    const recycledClient = pool.get('A1').client;
    const entry9 = await pool.ensure('A9');   // 注意：不是 pin，是普通后台连接
    assert.ok(entry9 && entry9.session === 'A9', 'A9 必须建立成功（不再拒绝）');
    assert.strictEqual(entry9.pinned, false, 'A9 是后台连接');
    assert.strictEqual(pool.get('A1'), null, '空闲的 A1 被回收，给 A9 腾位置');
    assert.ok(recycledClient.disposed > 0, 'A1 的桩 client 要被 dispose');
    assert.ok(recycledClient.count('chat/cancel') === 0, '回收空闲连接不需要 chat/cancel');
    assert.strictEqual(pool.list().length, MAX_BG, '回收后仍然是 8 条');
    assert.strictEqual(clients.length, MAX_BG + 1, '总共 spawn 过 9 条（A1 回收后才有 A9）');
  });

  /* ---------- j) release 之后 list 长度减一 ---------- */
  await check('j) release(A2) 后 list() 长度减 1', async () => {
    const { pool, clients } = makePool();
    await pool.ensure('A1');
    await pool.ensure('A2');
    await pool.ensure('A3');
    const before = pool.list().length;
    assert.strictEqual(before, 3);
    const ok = await pool.release('A2');
    assert.strictEqual(ok, true, 'release 要返回 true');
    assert.strictEqual(pool.list().length, before - 1, 'list() 长度要减 1');
    assert.strictEqual(pool.get('A2'), null);
    assert.strictEqual(clients[1].disposed, 1, '第二条的桩 client 要被 dispose 一次');
    // 释放不存在的会话是安全的空操作
    assert.strictEqual(await pool.release('不存在'), false);
    assert.strictEqual(pool.list().length, before - 1);
  });

  /* ---------- k) shutdownAll 清空，且每个桩的 kill 都被调用过 ---------- */
  await check('k) shutdownAll() 后 list() 为空且每个 client 的 kill 都调过', async () => {
    const { pool, clients } = makePool();
    for (let i = 1; i <= 4; i++) {
      await pool.ensure('A' + i);
      beginTurn(pool, 'A' + i);
    }
    await pool.shutdownAll();
    assert.strictEqual(pool.list().length, 0, 'shutdownAll 后 list() 必须为空');
    assert.strictEqual(pool.activeCount(), 0);
    assert.strictEqual(clients.length, 4);
    for (let i = 0; i < clients.length; i++) {
      assert.ok(clients[i].killed >= 1, '第 ' + (i + 1) + ' 个 client 的 kill 必须被调用过');
      assert.ok(clients[i].disposed >= 1, '第 ' + (i + 1) + ' 个 client 的 dispose 必须被调用过');
      assert.strictEqual(clients[i].connected, false, '第 ' + (i + 1) + ' 个连接要断掉');
    }
    // 关掉之后还能重新建（重启后端 / 切工作区后的正常路径）
    const entry = await pool.ensure('A1');
    assert.strictEqual(pool.list().length, 1);
    assert.strictEqual(entry.session, 'A1');
  });

  /* ---------- 额外：状态机与 sess 携带（协议正确性的前置） ---------- */
  await check('l) status 只出现五个约定取值，且确认等待优先于 running', async () => {
    const { pool, statuses, events } = makePool();
    await pool.ensure('A');
    pool.setCurrent('A');           // A 是当前界面会话
    beginTurn(pool, 'A');
    assert.strictEqual(pool.get('A').status, 'running');
    pool.get('A').client.push('confirm/request', { id: 1, text: '允许写文件吗？' });
    assert.strictEqual(pool.get('A').status, 'waiting', '等确认时状态是 waiting');
    pool.get('A').client.push('confirm/result', { accepted: true });
    assert.strictEqual(pool.get('A').status, 'running', '应答后回到 running');
    endTurn(pool, 'A');
    assert.strictEqual(pool.get('A').status, 'idle', '当前会话收口是 idle');
    for (const item of statuses) {
      assert.ok(STATUSES.indexOf(item.to) >= 0, '非法状态值：' + item.to);
    }
    assert.ok(events.some((e) => e.method === 'turn/begin' && e.sess === 'A'), '事件要带 sess');
    // 后台会话跑完 → done
    await pool.ensure('B');
    beginTurn(pool, 'B');
    endTurn(pool, 'B');
    assert.strictEqual(pool.get('B').status, 'done', '非当前会话收口是 done');
    // 异常退出 → error
    pool.get('B').client.crash();
    assert.strictEqual(pool.get('B').status, 'error', '进程异常退出是 error');
    // 增量 / 全量载荷的形状（P07：多了 cid，见 r) 那组用例）
    const payload = pool.statusPayload(pool.get('A'));
    assert.deepStrictEqual(Object.keys(payload).sort(),
      ['activeCount', 'cid', 'sess', 'status', 'turnActive']);
    const snap = pool.snapshot();
    assert.strictEqual(snap.current, 'A', '快照要带当前界面会话');
    assert.strictEqual(typeof snap.activeCount, 'number');
    assert.ok(Array.isArray(snap.items) && snap.items.length >= 1);
    for (const item of snap.items) {
      assert.deepStrictEqual(Object.keys(item).sort(),
        ['cid', 'sess', 'status', 'turnActive']);
    }
  });

  /* ---------- 额外：游离态自动命名要改绑定键 ---------- */
  await check('m) session/saved 自动命名后 sess 跟着改', async () => {
    const renamed = [];
    const { pool } = makePool({
      onRename: (entry, from, to) => renamed.push({ from, to, sess: entry.session })
    });
    const entry = await pool.ensure(FREE_SESSION);
    assert.strictEqual(entry.session, FREE_SESSION);
    entry.client.push('session/saved', { name: '自动命名', current: '自动命名' });
    assert.strictEqual(entry.session, '自动命名', '绑定键要跟着改成正式会话名');
    assert.deepStrictEqual(renamed, [{ from: '', to: '自动命名', sess: '自动命名' }]);
    assert.strictEqual(pool.get('自动命名'), entry);
    assert.strictEqual(pool.get(''), null);
  });

  /* ---------- 额外：确认缓存 / 也接受直接给 client ---------- */
  await check('n) 待确认缓存可存可清，release/pin 也接受直接给 client', async () => {
    const { pool, clients } = makePool();
    await pool.ensure('A');
    await pool.ensure('B');
    const clientA = clients[0];
    assert.strictEqual(pool.pendingConfirmOf(clientA), null, '一开始没有待确认');
    pool.get('A').client.push('confirm/request', { id: 1, text: '允许写文件吗？' });
    assert.deepStrictEqual(pool.pendingConfirmOf(clientA), { id: 1, text: '允许写文件吗？' },
      'confirm/request 之后要能按 client 取到');
    assert.strictEqual(pool.get('A').status, 'waiting');
    pool.clearPendingConfirm(clientA);
    assert.strictEqual(pool.pendingConfirmOf('A'), null, '清掉之后按名字也取不到');
    // release 直接给 client（宿主持有的往往就是那条连接）
    assert.strictEqual(await pool.release(clients[1]), true, 'release 接受 client');
    assert.strictEqual(pool.list().length, 1);
    assert.strictEqual(pool.get('B'), null);
    // pin 也接受 client：后台没满，降级放行
    assert.strictEqual(pool.pin(clientA, true), pool.get('A'), 'pin(client) 要能解析到条目');
    assert.strictEqual(pool.get('A').pinned, true);
    assert.strictEqual(pool.pin(clientA, false), pool.get('A'), '后台没满 → 降级放行');
    assert.strictEqual(pool.get('A').pinned, false);
  });

  /* ---------- 额外：降级不存在的条目是安全空操作 ---------- */
  await check('o) pin(不存在) / pin(closing) / pin(崩溃的前台) 都是安全空操作', async () => {
    const { pool, clients } = makePool();
    const entry = await pool.ensure('A');
    assert.strictEqual(pool.pin('不存在', false), null, '找不到条目返回 null，不抛');
    assert.strictEqual(pool.pin(null, false), null);
    await pool.release(entry);
    assert.strictEqual(pool.pin(entry, false), null, '已经在关闭的条目再降级也不抛');
    assert.strictEqual(clients[0].count('chat/cancel'), 0);

    // 前台进程已经崩了才被降级：连接早就没了，不许再往死人身上发 chat/cancel，
    // 更不许给用户一句「这一轮已停止」（它那一轮是崩掉的，不是被我们停的）。
    const p2 = makePool();
    const dead = await p2.pool.ensure('B', { pin: true });
    beginTurn(p2.pool, 'B');
    dead.client.crash();
    assert.strictEqual(dead.turnActive, false, '崩溃后 turnActive 已被收口');
    assert.strictEqual(p2.pool.pin(dead, false), null, '崩溃的前台降级返回 null');
    assert.strictEqual(p2.notices.length, 0, '什么都不该说');
    assert.strictEqual(p2.pool.list().length, 0, '那条死连接被顺手摘掉了');
  });

  /* ---------- 额外：照 extension.js 的真实顺序走一遍「用户点新对话」 ---------- */
  await check('p) 真实顺序（先降旧前台、再提新前台）：8 后台跑满时进新对话 → 只打断第九个', async () => {
    const { pool, clients, notices } = makePool();
    // 用户已经有 8 个会话在后台各跑一轮
    for (let i = 1; i <= MAX_BG; i++) {
      await pool.ensure('A' + i);
      beginTurn(pool, 'A' + i);
    }
    // 第九个：用户此刻正在看的那个会话（前台），也在跑
    const prevMain = await pool.ensure('FG', { pin: true });
    beginTurn(pool, 'FG');
    assert.strictEqual(pool.list().length, MAX_BG + 1, '此刻就是「8 后台 + 1 前台 = 9」');
    // —— 用户点了「新对话」——
    // resolveRoute('sessionNew') 这一步：主连接在跑 → 另起一条游离连接（后台态，暂未 pin）
    const fresh = await pool.ensure(FREE_SESSION, { fresh: true });
    // afterSessionOp → adoptAsMain(entry) 的两步，顺序与 extension.js:590/592 一致
    const prev = pool.pin(prevMain, false);      // ① 先把被切走的那个降级
    pool.pin(fresh, true);                       // ② 再提新前台
    assert.strictEqual(prev, null, '第九个被回收了');
    assert.strictEqual(prevMain.client.count('chat/cancel'), 1, '只打断它自己这一轮');
    // 回收要等它这一轮收口（见 e) 的说明）——不能与 cancel 同时下发 shutdown
    prevMain.client.push('turn/end', { reason: 'cancelled' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(prevMain.client.disposed > 0, '并且真的回收掉它');
    assert.strictEqual(pool.list().indexOf(prevMain), -1, '它已经不在池子里');
    assert.strictEqual(fresh.pinned, true, '新对话拿到前台');
    assert.strictEqual(pool.list().length, MAX_BG + 1, '总数仍然是 9（8 后台 + 新前台）');
    assert.strictEqual(bgCount(pool), MAX_BG, '后台始终是 8 条，没涨到 9');
    assert.strictEqual(clients.length, MAX_BG + 2, 'spawn 过 10 条（含被回收的那条）');
    // 前 8 条一条都没被打断
    for (let i = 0; i < MAX_BG; i++) {
      assert.strictEqual(pool.get('A' + (i + 1)).turnActive, true, 'A' + (i + 1) + ' 该跑的还是跑着');
      assert.strictEqual(clients[i].count('chat/cancel'), 0, 'A' + (i + 1) + ' 的长任务不受影响');
      assert.strictEqual(clients[i].disposed, 0);
      assert.strictEqual(clients[i].connected, true);
    }
    assert.deepStrictEqual(notices, ['后台已满 8 个，刚切走的那个会话这一轮已停止']);
  });

  /* ---------- q) 收口迟迟不来时，超时兜底照样回收（不留僵尸连接） ---------- */
  await check('q) 降级打断后一直不 turn/end → 超时仍回收，不留僵尸连接', async () => {
    const { pool } = makePool();
    for (let i = 1; i <= MAX_BG; i++) {
      await pool.ensure('A' + i);
      beginTurn(pool, 'A' + i);
    }
    const fg = await pool.ensure('FG', { pin: true });
    beginTurn(pool, 'FG');
    const fgClient = fg.client;
    pool.pin(fg, false);
    assert.strictEqual(fgClient.count('chat/cancel'), 1, 'cancel 发出去了');
    assert.strictEqual(fgClient.disposed, 0, '刚 cancel 完还没回收');
    await new Promise((resolve) => setTimeout(resolve, BG_POOL_DEMOTE_MS + 120));
    assert.ok(fgClient.disposed > 0, '超时后必须兜底回收，否则那条进程谁也管不到');
  });

  /* ==========================================================================
     P07：路由键从「会话名」换成「连接标识 cid」
     --------------------------------------------------------------------------
     用户报的两个现象（同一根因）：① 一个对话在跑时点「新建对话」弹「会停止
     当前回答」；② 确认后旧对话的工作内容串进了新对话。根因是路由键用会话名，
     而游离态（未保存）的会话名是空串 —— 两条连接同键。
     下面 r1~r4 是任务书 ③-2 要求的新增用例。
     ========================================================================== */

  /* ---------- r1) 验收 2-a：两条游离连接的 cid 不相等 ---------- */
  await check('r1) 两条游离态（sess===""）连接的 cid 不相等', async () => {
    const { pool } = makePool();
    // 两条都是「未保存对话」：session 都是空串，正是 P0 串台的那个起点
    const a = await pool.ensure(FREE_SESSION);
    const b = await pool.ensure(FREE_SESSION, { fresh: true });
    assert.strictEqual(a.session, '', '第一条是游离态');
    assert.strictEqual(b.session, '', '第二条也是游离态');
    assert.notStrictEqual(a, b, '必须是两条不同的连接');
    assert.strictEqual(typeof a.cid, 'string');
    assert.strictEqual(typeof b.cid, 'string');
    assert.ok(a.cid.length > 0, 'cid 不能是空串（空串就等于「没有路由键」）：' + a.cid);
    assert.ok(b.cid.length > 0, 'cid 不能是空串：' + b.cid);
    assert.notStrictEqual(a.cid, b.cid,
      '游离态两条连接的 cid 必须不同（相同就等于按会话名路由，P0 原样复现）');
    // 名字相同、cid 不同 —— 这正是「按名字找不到正确那条，按 cid 找得到」的证明
    assert.strictEqual(pool.get(''), pool.get(''), 'get("") 永远只能给一条（所以它不能当路由键）');
  });

  /* ---------- r2) 验收 2-b：getByCid ---------- */
  await check('r2) getByCid(cid) 取回正确那条；getByCid("不存在") 返回 null', async () => {
    const { pool } = makePool();
    const a = await pool.ensure('A');
    const b = await pool.ensure(FREE_SESSION, { fresh: true });
    assert.strictEqual(pool.getByCid(a.cid), a, '按 cid 要能取回 A 那条');
    assert.strictEqual(pool.getByCid(b.cid), b, '按 cid 要能取回游离态那条');
    assert.notStrictEqual(pool.getByCid(a.cid), b);
    assert.strictEqual(pool.getByCid('不存在'), null);
    assert.strictEqual(pool.getByCid(''), null, '空 cid 一律 null（不当成「任意一条」）');
    assert.strictEqual(pool.getByCid(null), null, 'null 不抛');
    assert.strictEqual(pool.getByCid(undefined), null, 'undefined 不抛');
    assert.strictEqual(pool.getByCid(123), null, '非字符串不抛');
    // 回收之后按 cid 也取不到（不会指向一条已经死掉的连接）
    await pool.release(a);
    assert.strictEqual(pool.getByCid(a.cid), null, '回收后 getByCid 必须返回 null');
    // 计数器单调：回收掉的那条 cid 绝不重用
    const c = await pool.ensure('C');
    assert.notStrictEqual(c.cid, a.cid, 'cid 永不复用（复用会让旧缓冲被当成新连接的内容）');
  });

  /* ---------- r3) 验收 2-c：改名不影响路由键 ---------- */
  await check('r3) setSession 改名后 entry.cid 不变（改名不影响路由键）', async () => {
    const renamed = [];
    const { pool } = makePool({
      onRename: (entry, from, to) => renamed.push({ from, to, cid: entry.cid })
    });
    const entry = await pool.ensure(FREE_SESSION);
    const cid0 = entry.cid;
    assert.strictEqual(pool.getByCid(cid0), entry);
    // ① 游离态被自动命名（session/saved）
    entry.client.push('session/saved', { name: '自动命名', current: '自动命名' });
    assert.strictEqual(entry.session, '自动命名', '会话名要跟着改');
    assert.strictEqual(entry.cid, cid0, '自动命名之后 cid 必须一个字都不变');
    // ② 手动改名
    pool.setSession(entry, '改名之后');
    assert.strictEqual(entry.session, '改名之后');
    assert.strictEqual(entry.cid, cid0, '改名之后 cid 仍然不变');
    assert.strictEqual(pool.getByCid(cid0), entry, '按老 cid 照样能找到这条连接');
    assert.strictEqual(pool.get('自动命名'), null, '按老名字已经找不到了 —— 这就是名字不能当路由键的原因');
    // ③ 改回游离态（merge / done 之后可能发生）
    pool.setSession(entry, FREE_SESSION);
    assert.strictEqual(entry.cid, cid0, '变回游离态 cid 也不变');
    assert.strictEqual(pool.getByCid(cid0), entry, '游离态下按 cid 依然唯一指向它');
    // 岔路：两条同名连接，按 cid 才能分清
    const twin = await pool.ensure(FREE_SESSION, { fresh: true });
    assert.strictEqual(twin.session, entry.session, '两条现在同名（都是游离态）');
    assert.notStrictEqual(twin.cid, entry.cid);
    assert.strictEqual(pool.getByCid(entry.cid), entry, '同名时按 cid 仍能精确取回');
    assert.strictEqual(pool.getByCid(twin.cid), twin);
    // 三次改名（自动命名 / 手动改名 / 变回游离态）回调里带出去的 cid 全都是同一个
    assert.strictEqual(renamed.length, 3, '三次改名都要报 onRename：' + JSON.stringify(renamed));
    assert.deepStrictEqual(renamed.map((x) => x.cid), [cid0, cid0, cid0],
      'onRename 回调里 cid 同样不变');
  });

  /* ---------- r4) 验收 2-d：snapshot / statusPayload 每项都有非空 cid ---------- */
  await check('r4) snapshot() 与 statusPayload() 的每一项都含非空 cid', async () => {
    const { pool } = makePool();
    // 混着来：两条游离态（同名）+ 一条有名 + 一条 pin 的
    await pool.ensure(FREE_SESSION);
    await pool.ensure(FREE_SESSION, { fresh: true });
    await pool.ensure('beta');
    pool.setCurrent('beta');
    const fg = await pool.ensure('gamma', { pin: true });

    const payload = pool.statusPayload(pool.get('beta'));
    assert.ok(typeof payload.cid === 'string' && payload.cid.length > 0,
      'statusPayload 必须带非空 cid：' + JSON.stringify(payload));
    assert.strictEqual(payload.cid, pool.get('beta').cid, 'cid 必须是被描述那条连接的');
    assert.strictEqual(pool.statusPayload(null).cid, '', '没有条目时 cid 是空串（不是 undefined）');

    const snap = pool.snapshot();
    assert.ok(Array.isArray(snap.items) && snap.items.length >= 4,
      '四条连接都要出现在快照里（游离态两条也不例外）：' + snap.items.length);
    const cids = [];
    for (const item of snap.items) {
      assert.ok(typeof item.cid === 'string' && item.cid.length > 0,
        '每一项都要有非空 cid：' + JSON.stringify(item));
      cids.push(item.cid);
    }
    assert.strictEqual(new Set(cids).size, cids.length, '快照里的 cid 必须互不相同');
    // 两条游离态都要在（按会话名去重的旧实现会把其中一条整个丢掉）
    const free = snap.items.filter((x) => x.sess === FREE_SESSION);
    assert.strictEqual(free.length, 2, '两条游离连接必须各占一项，不能被名字去重吃掉');
    assert.strictEqual(snap.currentCid, fg.cid, '快照的 currentCid = 前台那条（pin 时同步）');
    assert.strictEqual(pool.currentCid, fg.cid, '池子的 currentCid 与 pin 保持一致');
    // setCurrentCid 能单独改（宿主 adoptAsMain 显式调的那条路）
    pool.setCurrentCid(pool.get('beta').cid);
    assert.strictEqual(pool.currentCid, pool.get('beta').cid);
    pool.setCurrentCid(undefined);
    assert.strictEqual(pool.currentCid, '', '非字符串一律归零成空串');
  });

  /* ==========================================================================
     P08：状态权威归池子（现象 2「绿点永远不消失」）
     --------------------------------------------------------------------------
     「用户进来看过了」这件事的结果是**状态变化**，而状态是池子的知识。
     原来只有 webview 的 clearBgNotice 在删本地副本，池子里仍是 done，
     下一次 sendBgSnapshot 又把 done 推回去 → 绿点复活。
     下面 s1~s4 是任务书 ③-2 要求的 a)/b)/c)/d) 四条。
     ========================================================================== */

  /* ---------- s1) 验收 2-a：pin(entry,true) 把 done 清成 idle，且只报一次 ---------- */
  await check('s1) 【P08 · 2-a】pin(entry,true)：done → idle，onStatus 恰好被调用一次', async () => {
    const { pool, statuses } = makePool();
    await pool.ensure('A');
    await pool.ensure('B');
    pool.setCurrent('A');                     // A 是界面当前会话
    beginTurn(pool, 'B');
    endTurn(pool, 'B');                       // B 在后台跑完 → done
    const b = pool.get('B');
    assert.strictEqual(b.status, 'done', '前置：B 必须是 done（后台跑完）');
    const before = statuses.length;
    assert.strictEqual(pool.pin(b, true), b, 'pin 要返回条目自己');
    assert.strictEqual(b.status, 'idle', '用户进来看过了：done 必须改回 idle');
    assert.strictEqual(statuses.length, before + 1,
      '必须触发一次 _setStatus → onStatus，实际新增 ' + (statuses.length - before) + ' 次：' +
      JSON.stringify(statuses));
    assert.deepStrictEqual(statuses[statuses.length - 1], { sess: 'B', from: 'done', to: 'idle' },
      'onStatus 报的必须是 done → idle');
  });

  /* ---------- s2) 验收 2-b：error 同样清成 idle ---------- */
  await check('s2) 【P08 · 2-b】pin(entry,true)：error → idle', async () => {
    const { pool, statuses } = makePool();
    await pool.ensure('A');
    await pool.ensure('B');
    pool.setCurrent('A');
    beginTurn(pool, 'B');
    pool.get('B').client.crash();             // 进程异常退出 → error
    const b = pool.get('B');
    assert.strictEqual(b.status, 'error', '前置：B 必须是 error');
    const before = statuses.length;
    pool.pin(b, true);
    assert.strictEqual(b.status, 'idle', 'error 的提醒同样算「用户看过就消」');
    assert.strictEqual(statuses.length, before + 1, '要报一次状态变化');
    assert.deepStrictEqual(statuses[statuses.length - 1], { sess: 'B', from: 'error', to: 'idle' });
  });

  /* ---------- s3) 验收 2-c：running / waiting 不许被清 ---------- */
  await check('s3) 【P08 · 2-c】pin 之后 running / waiting 仍是 running / waiting', async () => {
    const { pool, statuses } = makePool();
    await pool.ensure('A');
    await pool.ensure('R');
    await pool.ensure('W');
    // R：正在跑
    beginTurn(pool, 'R');
    assert.strictEqual(pool.get('R').status, 'running');
    // W：卡在等用户点确认
    beginTurn(pool, 'W');
    pool.get('W').client.push('confirm/request', { id: 1, text: '允许写文件吗？' });
    assert.strictEqual(pool.get('W').status, 'waiting');
    const before = statuses.length;
    pool.pin(pool.get('R'), true);
    assert.strictEqual(pool.get('R').status, 'running',
      'running 是真实状态，promote 不许把它清掉（清了列表就看不出它还在跑）');
    pool.pin(pool.get('W'), true);
    assert.strictEqual(pool.get('W').status, 'waiting',
      'waiting 同理：清了就看不见「还在等用户确认」');
    assert.strictEqual(statuses.length, before, '这两条不该产生任何状态变化广播：' +
      JSON.stringify(statuses.slice(before)));
  });

  /* ---------- s4) 验收 2-d：setCurrent(name) 同样清匹配会话名的 done ---------- */
  await check('s4) 【P08 · 2-d】setCurrent(name)：会话名匹配的 done 条目清成 idle', async () => {
    const { pool, statuses } = makePool();
    await pool.ensure('alpha');
    await pool.ensure('beta');
    pool.setCurrent('beta');                  // 起点：界面在 beta
    beginTurn(pool, 'alpha');
    endTurn(pool, 'alpha');                   // alpha 后台跑完 → done
    const alpha = pool.get('alpha');
    assert.strictEqual(alpha.status, 'done', '前置：alpha 必须是 done');
    const beta0 = pool.get('beta').status;
    const before = statuses.length;
    pool.setCurrent('alpha');                 // 用户切回 alpha
    assert.strictEqual(alpha.status, 'idle', 'setCurrent 匹配到它 → done 清成 idle');
    assert.strictEqual(pool.get('beta').status, beta0, '别的会话一个字节都不动');
    assert.strictEqual(statuses.length, before + 1, '恰好一次状态广播');
    assert.deepStrictEqual(statuses[statuses.length - 1], { sess: 'alpha', from: 'done', to: 'idle' });
    // 游离态（空串）不能一把抓：只清「界面此刻真挂着的那条」
    const p2 = makePool();
    const f1 = await p2.pool.ensure(FREE_SESSION);
    const f2 = await p2.pool.ensure(FREE_SESSION, { fresh: true });
    p2.pool.pin(f2, true);                    // 界面挂到 f2 上（currentCid 跟着变）
    assert.strictEqual(p2.pool.currentCid, f2.cid);
    // 造两条「后台跑完过一轮」的未命名连接
    f1.status = 'done';
    f1.lastTurnEndAt = Date.now();
    f2.status = 'done';
    f2.lastTurnEndAt = Date.now();
    p2.pool.setCurrent('');
    assert.strictEqual(f2.status, 'idle', 'currentCid 指向的那条（界面真挂着的）要被清');
    assert.strictEqual(f1.status, 'done',
      '另一条未命名连接的 done 不能跟着被抹掉 —— 用户根本没看过它，提醒是欠着的');
  });

  /* ---------- s5) 补充：markSeen 的公开入口（偷看后台会话也走它） ---------- */
  await check('s5) 【P08 · 补充】markSeen(entry) 只清 done/error，且返回是否清了', async () => {
    const { pool, clients } = makePool();
    await pool.ensure('A');
    pool.setCurrent('other');
    beginTurn(pool, 'A');
    endTurn(pool, 'A');
    const a = pool.get('A');
    assert.strictEqual(a.status, 'done');
    assert.strictEqual(pool.markSeen(a), true, 'done → 真的清了一次');
    assert.strictEqual(a.status, 'idle');
    assert.strictEqual(pool.markSeen(a), false, '已经是 idle：没有可清的，返回 false');
    assert.strictEqual(pool.markSeen(clients[0]), false, '也接受 client（宿主手里常常只有它）');
    assert.strictEqual(pool.markSeen('不存在的会话'), false, '找不到条目返回 false，不抛');
  });

  /* ---------- s6) 补充：onMembersChanged 只在成员增删时报 ---------- */
  await check('s6) 【P08 · 补充】onMembersChanged：spawn / 回收各报一次，状态变化不报', async () => {
    const calls = [];
    const { pool } = makePool({ onMembersChanged: () => calls.push(pool.list().length) });
    await pool.ensure('A');
    assert.deepStrictEqual(calls, [1], 'spawn 一条 → 报一次，实际：' + JSON.stringify(calls));
    beginTurn(pool, 'A');
    endTurn(pool, 'A');
    pool.setSession(pool.get('A'), 'A2');
    pool.pin(pool.get('A2'), true);
    assert.deepStrictEqual(calls, [1], '状态变化 / 改名 / pin 都不该报成员变化');
    await pool.release('A2');
    assert.deepStrictEqual(calls, [1, 0], '回收一条 → 报一次，实际：' + JSON.stringify(calls));
    await pool.ensure('B');
    await pool.ensure('C');
    assert.deepStrictEqual(calls, [1, 0, 1, 2], '两次 spawn 各报一次：' + JSON.stringify(calls));
    await pool.shutdownAll();
    assert.deepStrictEqual(calls, [1, 0, 1, 2, 0], 'shutdownAll 报一次：' + JSON.stringify(calls));
  });

  const failed = results.filter((r) => !r.ok);
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' 项通过');
  if (failed.length) {
    for (const item of failed) {
      console.log('\n[' + item.name + ']');
      console.log(item.err && item.err.stack ? item.err.stack : item.err);
    }
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('测试脚本自身崩了：', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
