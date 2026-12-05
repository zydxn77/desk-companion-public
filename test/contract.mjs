// 契约测试 —— 架构 §2.11（八条硬约束 + 断言 8）+ §13.9 的 C1。
//
// 为什么是手写 runner、不用 node:test：这台机器的沙箱里 `node --test` 会 spawn 子进程（EPERM），跑不起来。
// 直接 `node test/contract.mjs` 才可靠。零依赖，退出码 0 = 全绿。
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { createHub, isStaleHubLock } from '../hub/index.js';
import { mergeExternalAdapters, DEFAULT_EXTERNAL_NODES } from '../hub/external-health.js';
import { Bus, BusError, PAYLOAD_KEYS } from '../hub/bus.js';
import { resolveMenu } from '../hub/menu.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const REAL_ADAPTERS = path.resolve('hub/adapters');
const tmpRoot = await mkdtemp(path.join(tmpdir(), 'hub-contract-'));
const liveHubs = []; // 用例失败也要收尾，否则监听中的 hub 会把进程挂住
let seq = 0;
const newDir = async (tag) => { const d = path.join(tmpRoot, `${tag}-${++seq}`); await mkdir(d, { recursive: true }); return d; };

async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
function eq(actual, expected, what) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${what}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
  }
}
function ok(cond, what) { if (!cond) throw new Error(what); }

function adapterSrc({ id, apiVersion = 1, actions = [], body = '' }) {
  return `export default {
  apiVersion: ${JSON.stringify(apiVersion)},
  id: ${JSON.stringify(id)},
  configSchema: { type: 'object', additionalProperties: true },
  actions: ${JSON.stringify(actions)},
  async start(ctx) { this._ctx = ctx; ${body} },
  async stop() { this._ctx = null; },
  async onAction() {},
};`;
}

// adapters 传 null = 用仓库里真实的 hub/adapters（给 mock 用，避免相对 import 被搬到临时目录搬坏）
async function bootHub({ adapters = null, config } = {}) {
  const dataDir = await newDir('data');
  let adaptersDir = REAL_ADAPTERS;
  if (adapters) {
    adaptersDir = await newDir('adapters');
    for (const [name, src] of Object.entries(adapters)) {
      await mkdir(path.join(adaptersDir, name), { recursive: true });
      await writeFile(path.join(adaptersDir, name, 'index.js'), src);
    }
  }
  const hub = await createHub({
    dataDir, adaptersDir, port: 0, token: `tok-${++seq}`,
    skipLock: true, exitOnShutdown: false,
    // 测试不探真实 AstrBot/NapCat 端口：避免每用例起 socket / 拖慢收尾（2026-12-01）
    config: config ? { externalNodes: false, ...config } : { adapters: {}, externalNodes: false },
  });
  liveHubs.push(hub);
  return { hub, dataDir, adaptersDir };
}

async function connect(hub, { seqMap = {} } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${hub.port}`, { headers: { 'x-hub-token': hub.token } });
  const msgs = [];
  ws.on('message', (raw) => msgs.push(JSON.parse(raw.toString())));
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  ws.send(JSON.stringify({ t: 'hello', want: 'snapshot', seqMap }));
  await sleep(150);
  const closed = new Promise((r) => ws.on('close', r));
  return { ws, msgs, close: async () => { ws.close(); await closed; } };
}

const MOCK_CFG = { adapters: { mock: { enabled: true, config: { tickMs: 300 } } } };

try {
  // —— A. 封套（§2.6 硬约束 1/5、§2.5.1）——
  await check('封套：未知事件类型被拒', () => {
    const bus = new Bus({ startedAt: Date.now(), onEvent: () => {}, log: { warn() {} } });
    let threw = false;
    try { bus.emitFromAdapter('x', { type: 'message', payload: {} }); } catch (e) { threw = e instanceof BusError; }
    ok(threw, '未知 type 应抛 BusError');
  });

  await check('封套：payload 夹私货被拒', () => {
    const bus = new Bus({ startedAt: Date.now(), onEvent: () => {}, log: { warn() {} } });
    let threw = false;
    try { bus.emitFromAdapter('x', { type: 'metric', payload: { id: 'a', value: 1, secret: 'k' } }); }
    catch (e) { threw = e instanceof BusError; }
    ok(threw, 'metric.payload.secret 应被拒');
  });

  await check('封套：适配器不许自己填 seq', () => {
    const bus = new Bus({ startedAt: Date.now(), onEvent: () => {}, log: { warn() {} } });
    let threw = false;
    try { bus.emitFromAdapter('x', { type: 'metric', payload: { id: 'a', value: 1 }, seq: 9 }); }
    catch (e) { threw = e instanceof BusError; }
    ok(threw, '带 seq 的 emit 应被拒');
  });

  await check('封套：source 强制覆盖（硬约束 5）', () => {
    const bus = new Bus({ startedAt: Date.now(), onEvent: () => {}, log: { warn() {} } });
    const e = bus.emitFromAdapter('real', { type: 'metric', source: 'hub', payload: { id: 'a', value: 1 } });
    eq(e.source, 'real', 'source 应被覆盖');
  });

  await check('封套：metric 不许带 correlationId', () => {
    const bus = new Bus({ startedAt: Date.now(), onEvent: () => {}, log: { warn() {} } });
    let threw = false;
    try { bus.emitFromAdapter('x', { type: 'metric', payload: { id: 'a', value: 1 }, correlationId: 'c' }); }
    catch (e) { threw = e instanceof BusError; }
    ok(threw, 'metric 带 correlationId 应被拒');
  });

  await check('封套：per-source seq 从 1 起、各源独立（§2.5.1）', () => {
    const bus = new Bus({ startedAt: Date.now(), onEvent: () => {}, log: { warn() {} } });
    const s = [];
    for (let i = 0; i < 3; i++) s.push(bus.emitFromAdapter('a', { type: 'metric', payload: { id: 'm', value: i } }).seq);
    eq(s, [1, 2, 3], 'a 的 seq');
    eq(bus.emitFromAdapter('b', { type: 'metric', payload: { id: 'm', value: 0 } }).seq, 1, 'b 独立从 1 起');
  });

  await check('契约：payload 白名单不许漂', () => {
    eq(PAYLOAD_KEYS.session, ['id', 'kind', 'title', 'app', 'playing', 'prog', 'durationMs', 'positionMs', 'vol', 'systemVol', 'cover', 'gone'], 'session 字段');
    eq(PAYLOAD_KEYS.metric, ['id', 'label', 'value', 'unit', 'level', 'fix', 'fixLabel'], 'metric 字段');
    ok(PAYLOAD_KEYS.notice.includes('chat'), 'notice 应含 chat');
    // 2026-11-13：改成精确比对 —— 少一个字段（比如 alarm）广播会被 BusError 吞掉，只靠 includes 抓不到
    // 2026-11-21：补上 openUrl / webAsk（「让壳去做一件事」的随行指令，bus.js 已放行；期望表没跟上）
    // 2026-11-25：补上 mood / stream（壳端 live2d 表情和播放队列已在读，白名单漏了会让 tts.speak 合成完却广播失败）
    // 2026-11-26：补上 turnId（话轮标记，壳端据此在 F3 静音待命时区分原话后续句 vs 插话回应）
    // 2026-11-29：补上 session（会话键 qq:group:xxx / qq:private:xxx，中枢据此判定群聊不本地出声）
    eq(
      PAYLOAD_KEYS.notice,
      ['title', 'text', 'level', 'source', 'ts', 'chat', 'droppedCount', 'voice', 'durationMs', 'channel', 'session', 'userText', 'proactive', 'deskSound', 'playAudio', 'quiet', 'alarm', 'openUrl', 'webAsk', 'mood', 'stream', 'turnId'],
      'notice 字段',
    );
  });

  await check('契约：便笺闹钟的 payload 能广播（白名单漏 alarm 会抛 BusError）', () => {
    const b = new Bus({ log: { info() {}, warn() {}, error() {} } });
    const ev = b.emitFromHub({
      type: 'notice',
      payload: { title: '便笺', text: '该做了：测一下', level: 'warn', voice: true, alarm: true, durationMs: 0 },
    });
    ok(ev && ev.type === 'notice', '闹钟通知应能进总线');
  });

  // —— B. 适配器接口（§2.6 八条 + §2.11 断言 5/6/7/8）——
  await check('适配器：apiVersion 不匹配被拒（断言 5）', async () => {
    const { hub } = await bootHub({
      adapters: { bad: adapterSrc({ id: 'bad', apiVersion: 9 }) },
      config: { adapters: { bad: { enabled: true } } },
    });
    const snap = hub.state.snapshot();
    eq(snap.state.hub.metric.find((r) => r.value.id === 'adapter.bad')?.value.value, 'down', 'adapter.bad 应 down');
    await hub.shutdown(0, 'test');
  });

  await check('适配器：id 占保留字 hub 被拒（断言 7）', async () => {
    const { hub } = await bootHub({
      adapters: { fake: adapterSrc({ id: 'hub' }) },
      config: { adapters: { fake: { enabled: true } } },
    });
    ok(!hub.registry.get('hub'), '不许注册 id=hub');
    await hub.shutdown(0, 'test');
  });

  await check('适配器：非 brain 声明 chat 被拒（断言 7）', async () => {
    const { hub } = await bootHub({
      adapters: { nope: adapterSrc({ id: 'nope', actions: [{ id: 'chat', label: 'x' }] }) },
      config: { adapters: { nope: { enabled: true } } },
    });
    ok(!hub.registry.get('nope'), '非 brain 不许声明 chat');
    await hub.shutdown(0, 'test');
  });

  await check('适配器：config 不合法被拒（断言 3/5）', async () => {
    const { hub } = await bootHub({
      adapters: {
        picky: `export default {
          apiVersion: 1, id: 'picky',
          configSchema: { type: 'object', properties: { n: { type: 'integer', minimum: 10 } }, additionalProperties: false },
          actions: [], async start() {}, async stop() {}, async onAction() {},
        }`,
      },
      config: { adapters: { picky: { enabled: true, config: { n: 1 } } } },
    });
    const snap = hub.state.snapshot();
    eq(snap.state.hub.metric.find((r) => r.value.id === 'adapter.picky')?.value.value, 'down', 'picky 应 down');
    await hub.shutdown(0, 'test');
  });

  await check('适配器：stop() 幂等（断言 6）', async () => {
    const { default: mock } = await import(pathToFileURL(path.join(REAL_ADAPTERS, 'mock/index.js')).href);
    const ctx = { config: { tickMs: 200, sessionIds: ['a:1', 'b:2'] }, emit() {}, log() {}, signal: new AbortController().signal };
    await mock.start(ctx);
    await mock.stop();
    await mock.stop();
  });

  await check('适配器：start() 不阻塞（断言 2 / C1 粗测 < 100ms）', async () => {
    const { default: mock } = await import(pathToFileURL(path.join(REAL_ADAPTERS, 'mock/index.js')).href);
    const ctx = { config: { tickMs: 200, sessionIds: ['a:1', 'b:2'] }, emit() {}, log() {}, signal: new AbortController().signal };
    const t0 = performance.now();
    await mock.start(ctx);
    const ms = performance.now() - t0;
    await mock.stop();
    ok(ms < 100, `start 耗时 ${ms.toFixed(1)}ms，应 < 100ms`);
  });

  await check('适配器：start() 主动 emit 初值（断言 8）', async () => {
    const { hub } = await bootHub({ config: MOCK_CFG });
    const snap = hub.state.snapshot();
    ok(snap.state.mock.metric.some((r) => r.value.id === 'brain'), '快照里应有 mock 初值');
    await hub.shutdown(0, 'test');
  });

  // —— C. 端到端 ——
  await check('端到端：快照带 system.actions + 菜单分组（§13.9/§13.1）', async () => {
    const { hub } = await bootHub({ config: MOCK_CFG });
    const c = await connect(hub);
    const snap = c.msgs.find((m) => m.t === 'snapshot');
    ok(snap, '应收到快照');
    ok(snap.system?.actions?.some((a) => a.id === 'hub/reloadAdapters'), '快照应带 hub/reloadAdapters');
    ok(snap.adapters?.some((a) => a.id === 'mock' && a.status === 'online'), '应含 mock online');
    // 菜单：mock 的项按瓣分组，中枢内建项也在
    ok(snap.menu?.fix?.some((i) => i.id === 'mock.nudge'), 'fix 瓣应有 mock.nudge');
    ok(snap.menu?.fix?.some((i) => i.id === 'hub.diag'), 'fix 瓣应有中枢内建的 diag');
    ok(snap.menu?.game?.some((i) => i.danger === true), 'game 瓣的项应带 danger');
    await c.close();
    await hub.shutdown(0, 'test');
  });

  await check('菜单：坏 petal / 未声明 action 的项被丢弃，不拖垮整瓣（C2/C3）', async () => {
    const bad = `export default {
      apiVersion: 1, id: 'menu-bad',
      configSchema: { type: 'object', additionalProperties: true },
      actions: [{ id: 'ok.act', label: 'OK', danger: false, payloadSchema: { type: 'object' } }],
      menu: [
        { petal: 'nope', id: 'x1', label: '未知瓣', kind: 'S', metricId: 'a' },
        { petal: 'fix', id: 'x2', label: 'C 类不该由适配器声明', kind: 'C' },
        { petal: 'fix', id: 'x3', label: '没声明的动作', kind: 'A', actionId: 'nope.act' },
        { petal: 'fix', id: 'x4', label: '合法的', kind: 'A', actionId: 'ok.act' },
      ],
      async start() {}, async stop() {}, async onAction() {},
    };`;
    const { hub } = await bootHub({ adapters: { 'menu-bad': bad }, config: { adapters: { 'menu-bad': { enabled: true } } } });
    const items = hub.registry.menuItems();
    eq(items.map((i) => i.id), ['x4'], '只应保留合法项');
    await hub.shutdown(0, 'test');
  });

  await check('菜单：变化时推 t:menu（不只首次连接有）', async () => {
    const { hub } = await bootHub({ config: MOCK_CFG });
    const c = await connect(hub);
    ok(c.msgs.some((m) => m.t === 'snapshot'), '先要有快照');
    // 模拟「适配器上线/重载」触发的那次通知
    hub.registry.onChanged?.();
    await sleep(150);
    const pushed = c.msgs.find((m) => m.t === 'menu');
    ok(pushed, '应收到 t:menu 推送');
    ok(pushed.menu?.fix?.length > 0, 't:menu 里应带全量菜单');
    await c.close();
    await hub.shutdown(0, 'test');
  });

  await check('菜单：快照带 menuMeta（瓣数/上限/半径/渲染器，§13.1 预留）', async () => {
    const { hub } = await bootHub({ config: MOCK_CFG });
    const c = await connect(hub);
    const meta = c.msgs.find((m) => m.t === 'snapshot')?.menuMeta;
    ok(meta, '快照应带 menuMeta');
    eq(meta.petals.length, 8, '默认八瓣');
    eq(meta.itemsPerPetal, 10, '默认每瓣 10 项（hub/menu.js DEFAULT_MENU）');
    eq(meta.layout, { rIn: 118, rOut: 300 }, '默认半径');
    eq(meta.style, 'radial', '默认渲染器');
    await c.close();
    await hub.shutdown(0, 'test');
  });

  await check('菜单：改配置就能改瓣数，未在瓣表里的项被丢弃', async () => {
    const cfg = {
      menu: {
        style: 'radial',
        itemsPerPetal: 3,
        petals: [
          { id: 'online', label: '在线', order: 10 },
          { id: 'fix', label: '修', order: 20 },
          { id: 'custom', label: '自定瓣', order: 30 },
        ],
      },
      adapters: MOCK_CFG.adapters,
    };
    const { hub } = await bootHub({ config: cfg });
    const c = await connect(hub);
    const snap = c.msgs.find((m) => m.t === 'snapshot');
    eq(snap.menuMeta.petals.length, 3, '应是三瓣');
    eq(snap.menuMeta.petals.map((p) => p.id), ['online', 'fix', 'custom'], '瓣 id 按 order 排');
    // mock 声明了 game/memory/voice，这三瓣不在新表里 → 那些项被丢弃
    ok(!snap.menu.game && !snap.menu.memory && !snap.menu.voice, '不在瓣表里的项应被丢弃');
    ok(snap.menu.fix?.some((i) => i.id === 'hub.diag'), '中枢内建项挂的 fix 仍在');
    ok(!snap.menu.memory, 'memory 瓣不在新表里 → 整个瓣不出现');
    await c.close();
    await hub.shutdown(0, 'test');
  });

  await check('菜单：resolveMenu 兜底与去重', async () => {
    const a = resolveMenu();
    eq(a.petals.length, 8, '空配置 → 默认八瓣');
    const b = resolveMenu({ petals: [{ id: 'x', label: 'X' }, { id: 'x', label: '重名' }] });
    eq(b.petals.length, 1, '重名只留一个');
    const d = resolveMenu({ layout: { rIn: 200, rOut: 100 } });
    ok(d.layout.rOut > d.layout.rIn, 'rOut 必须大于 rIn');
  });

  await check('菜单：容器把多个类别并进同一瓣（积木模型，§13.1）', async () => {
    const cfg = {
      menu: {
        style: 'radial',
        containers: [
          { id: 'status', label: '状态', order: 10, accepts: ['online', 'fix', 'game'] },
          { id: 'me', label: '我', order: 20, accepts: ['self', 'more'] },
        ],
      },
      adapters: MOCK_CFG.adapters,
    };
    const { hub } = await bootHub({ config: cfg });
    const c = await connect(hub);
    const snap = c.msgs.find((m) => m.t === 'snapshot');
    eq(snap.menuMeta.containers.length, 2, '两个容器');
    eq(snap.menuMeta.petals.map((p) => p.id), ['status', 'me'], '瓣就是容器');
    ok(snap.menu.status.some((i) => i.id === 'mock.nudge'), 'fix 的项进了 status');
    ok(snap.menu.status.some((i) => i.id === 'hub.diag'), '中枢内建项也进了 status');
    ok(snap.menu.status.some((i) => i.id === 'mock.game_on'), 'game 的项也进了 status');
    ok(!snap.menu.memory, '没有容器接 memory → 整类不出现');
    await c.close();
    await hub.shutdown(0, 'test');
  });

  await check('菜单：一个类别没有容器接时被丢弃', async () => {
    const cfg = {
      menu: { containers: [{ id: 'only', label: '只有这个', accepts: ['nothing'] }] },
      adapters: MOCK_CFG.adapters,
    };
    const { hub } = await bootHub({ config: cfg });
    const c = await connect(hub);
    const snap = c.msgs.find((m) => m.t === 'snapshot');
    eq(Object.keys(snap.menu), ['only'], '只该有 only 这个容器');
    eq(snap.menu.only.length, 0, '没有类别匹配 → 空');
    await c.close();
    await hub.shutdown(0, 'test');
  });

  await check('菜单：style 与 layout.nodes 能下发（预留给魔法阵/星座/树）', async () => {
    const cfg = {
      menu: {
        style: 'magic',
        layout: { nodes: [{ petalId: 'online', x: 120, y: 200 }, { petalId: 'fix', x: 400, y: 420 }] },
      },
      adapters: {},
    };
    const { hub } = await bootHub({ config: cfg });
    const c = await connect(hub);
    const meta = c.msgs.find((m) => m.t === 'snapshot')?.menuMeta;
    eq(meta.style, 'magic', 'style 应透传');
    eq(meta.layout.nodes.length, 2, 'nodes 应透传两条');
    eq(meta.layout.nodes[0], { petalId: 'online', x: 120, y: 200 }, '坐标原样');
    await c.close();
    await hub.shutdown(0, 'test');
  });

  await check('菜单：resolveMenu 丢弃坏坐标', async () => {
    const r = resolveMenu({ layout: { nodes: [{ petalId: 'x', x: 1 }, { petalId: 'y', x: 1, y: 2 }] } });
    eq(r.layout.nodes.length, 1, '缺 y 的坐标应被丢掉');
  });

  await check('端到端：快照后事件 seq 连续（H1 的轻量版）', async () => {
    const { hub } = await bootHub({ config: MOCK_CFG });
    const c = await connect(hub);
    await sleep(1000);
    const snap = c.msgs.find((m) => m.t === 'snapshot');
    const perSource = new Map(Object.entries(snap.lastSeq));
    let bad = null;
    for (const m of c.msgs) {
      if (!m.type || m.seq === null || m.seq === undefined) continue;
      const expect = (perSource.get(m.source) ?? 0) + 1;
      if (m.seq !== expect) { bad = `${m.source}: 期望 ${expect}，收到 ${m.seq}`; break; }
      perSource.set(m.source, m.seq);
    }
    ok(!bad, `快照后 seq 应连续：${bad}`);
    await c.close();
    await hub.shutdown(0, 'test');
  });

  await check('端到端：危险动作 confirming → done，白名单外 failed', async () => {
    const { hub } = await bootHub({ config: MOCK_CFG });
    const c = await connect(hub);
    c.ws.send(JSON.stringify({ t: 'action', id: 'mock.game_on', correlationId: 'd1' }));
    await sleep(120);
    const first = c.msgs.filter((m) => m.type === 'action' && m.correlationId === 'd1').map((m) => m.payload.state);
    eq(first.slice(0, 2), ['pending', 'confirming'], '危险动作应先 pending 再 confirming');
    c.ws.send(JSON.stringify({ t: 'confirm', correlationId: 'd1' }));
    await sleep(250);
    const done = c.msgs.filter((m) => m.type === 'action' && m.correlationId === 'd1').map((m) => m.payload.state);
    ok(done.includes('done'), `确认后应 done，实际 ${done.join(',')}`);

    c.ws.send(JSON.stringify({ t: 'action', id: 'open_folder', correlationId: 'd2' }));
    await sleep(150);
    ok(c.msgs.some((m) => m.type === 'action' && m.correlationId === 'd2' && m.payload.state === 'failed'),
      '白名单外动作应 failed');
    await c.close();
    await hub.shutdown(0, 'test');
  });

  await check('端到端：payload 校验拒收坏参数（断言 4）', async () => {
    const { hub } = await bootHub({ config: MOCK_CFG });
    const c = await connect(hub);
    const snap = c.msgs.find((m) => m.t === 'snapshot');
    const sid = snap.state.mock.session[0].value.id;
    c.ws.send(JSON.stringify({ t: 'action', id: 'mock.setVolume', correlationId: 'v1', payload: { session: sid, vol: 999 } }));
    await sleep(200);
    const st = c.msgs.filter((m) => m.type === 'action' && m.correlationId === 'v1').map((m) => m.payload.state);
    eq(st.at(-1), 'failed', `vol=999 应 failed，实际 ${st.join(',')}`);
    await c.close();
    await hub.shutdown(0, 'test');
  });

  // —— D. 断连重连（修 §5.2 第 2 个缺陷 + §2.5.4 缺口）——
  await check('便笺：增删改查 + 原子写落盘（§13.5）', async () => {
    const { hub, dataDir } = await bootHub({ config: MOCK_CFG });
    hub.memos.add('还交通卡的钱');
    hub.memos.add('买电池');
    const items = hub.memos.list();
    eq(items.length, 2, '应有两条');
    const first = items[0];
    hub.memos.toggle(first.id);
    ok(hub.memos.list()[0].done, 'toggle 应置 done');
    hub.memos.update(first.id, '还交通卡（4 日）');
    eq(hub.memos.list()[0].text, '还交通卡（4 日）', 'update 生效');
    hub.memos.remove(items[1].id);
    eq(hub.memos.list().length, 1, '删除后剩一条');
    await hub.memos.flush();
    const raw = JSON.parse(await readFile(path.join(dataDir, 'memos.json'), 'utf8'));
    eq(raw.items.length, 1, '磁盘上应有一条');
    eq(raw.items[0].text, '还交通卡（4 日）', '磁盘内容');
    await hub.shutdown(0, 'test');
  });

  await check('便笺：走控制消息（快照带 memos，改动推 memos）', async () => {
    const { hub } = await bootHub({ config: MOCK_CFG });
    const c = await connect(hub);
    const snap = c.msgs.find((m) => m.t === 'snapshot');
    ok(Array.isArray(snap.memos), '快照应带 memos 数组');
    c.ws.send(JSON.stringify({ t: 'memo:add', text: '测一条' }));
    await sleep(150);
    const pushed = c.msgs.find((m) => m.t === 'memos');
    ok(pushed, '改动后应收到 t:memos');
    eq(pushed.items.length, 1, '推回来的应有一条');
    eq(pushed.items[0].text, '测一条', '内容');
    // 空文本要被拒
    c.ws.send(JSON.stringify({ t: 'memo:add', text: '   ' }));
    await sleep(120);
    const bad = c.msgs.filter((m) => m.t === 'ack').at(-1);
    ok(bad && bad.ok === false, '空便笺应 ack 失败');
    await c.close();
    await hub.shutdown(0, 'test');
  });

  await check('重连：补发通知 seq = null、60 条压成摘要', async () => {
    const { hub } = await bootHub({ config: MOCK_CFG });
    const c1 = await connect(hub);
    await c1.close();
    await sleep(80);
    for (let i = 1; i <= 60; i++) hub.bus.emitFromHub({ type: 'notice', payload: { title: `离线${i}`, text: 'x', level: 'info' } });
    const c2 = await connect(hub, { seqMap: {} });
    const notices = c2.msgs.filter((m) => m.type === 'notice');
    ok(notices.length > 0, '应收到补发通知');
    ok(notices.every((m) => m.seq === null), `补发件 seq 应全为 null，实际 ${notices.map((m) => m.seq).join(',')}`);
    ok(notices.some((m) => m.payload.title === '离线期间的通知'), '60 条应压成摘要');
    await c2.close();
    await hub.shutdown(0, 'test');
  });

  await check('重连：stream 缓冲挤满后报 gap（§2.5.4）', async () => {
    const burst = `export default {
      apiVersion: 1, id: 'burst',
      configSchema: { type: 'object', additionalProperties: true },
      actions: [],
      async start(ctx) {
        for (let i = 0; i < 260; i++) ctx.emit({ type: 'stream', payload: { id: 'b', sample: { i }, ts: Date.now() + i * 120 } });
      },
      async stop() {}, async onAction() {},
    };`;
    const { hub } = await bootHub({ adapters: { burst }, config: { adapters: { burst: { enabled: true } } } });
    const c = await connect(hub, { seqMap: {} });
    ok(c.msgs.some((m) => m.type === 'metric' && String(m.payload.id).startsWith('stream.b.gap')), '应报 stream.b.gap');
    await c.close();
    await hub.shutdown(0, 'test');
  });

  await check('重连：startedAt 随快照下发（§2.5.1）', async () => {
    const { hub } = await bootHub({ config: MOCK_CFG });
    const c = await connect(hub);
    eq(c.msgs.find((m) => m.t === 'snapshot').startedAt, hub.startedAt, 'startedAt');
    await c.close();
    await hub.shutdown(0, 'test');
  });

  await check('外部节点：AstrBot/NapCat 探活并入 health.adapters（2026-12-01 星图星体）', () => {
    eq(DEFAULT_EXTERNAL_NODES, { astrbot: 6199, napcat: 6099 }, '探活端口');
    const merged = mergeExternalAdapters({ qq: 'online' }, { astrbot: true, napcat: false, evil: true });
    eq(merged, { qq: 'online', astrbot: 'online', napcat: 'offline' }, '只并白名单节点、状态映射正确');
  });

  await check('中枢锁：pid 被复用（老锁 + 无 runtime）判为残留，真中枢不抢', async () => {
    const now = 1_800_000_000_000;
    const lock = { pid: 20848, startedAt: now - 300_000 };
    const rt = { pid: 20848, port: 8790 };
    eq(isStaleHubLock(lock, now, null, false), true, 'pid 复用应由新实例抢占');
    eq(isStaleHubLock(lock, now, rt, false), true, '端口不通也算残留');
    eq(isStaleHubLock(lock, now, rt, true), false, '真中枢不能被抢');
    eq(isStaleHubLock({ ...lock, startedAt: now - 3_000 }, now, null, false), false, '30 秒宽限防并发双开');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  // 收尾：用例中途失败也不许把 hub 留成监听状态（否则进程退不掉）
  for (const h of liveHubs) await h.shutdown(0, 'contract end').catch(() => {});
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  process.exitCode = failed.length ? 1 : 0;
}
