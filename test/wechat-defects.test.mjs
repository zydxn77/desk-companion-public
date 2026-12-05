// 微信 iLink 缺陷回归（2026-11-28 第三方审查报告 1-9 / 16）
// 针对每条缺陷做「真实行为断言」，不 grep 源码字符串——报告明确指出源码 grep 会假绿。
import { createWechatAdapter } from '../hub/adapters/wechat/index.js';
import { WechatStore } from '../hub/adapters/wechat/store.js';
import {
  IlinkTransport, responseErrorCode, parseInbound, requireHttpsUrl,
} from '../hub/adapters/wechat/ilink.js';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (a !== b) throw new Error(`${w}：期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tmp = await mkdtemp(path.join(tmpdir(), 'wx-defects-'));

// ---------- 缺陷 9：错误码认字符串 ----------
await check('缺陷9：errcode 字符串 "-14" 要被认成过期码', () => {
  eq(responseErrorCode({ errcode: '-14' }), -14, '字符串码');
  eq(responseErrorCode({ ret: '7' }), 7, 'ret 字符串');
  eq(responseErrorCode({ errcode: '0' }), 0, '字符串 0 仍是成功');
});

// ---------- 缺陷 8：非 2xx 读 body errcode ----------
await check('缺陷8：非 2xx 响应解析 body 里的 errcode（如 401 带 -14）', async () => {
  const t = new IlinkTransport({
    fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({ errcode: -14, errmsg: 'token expired' }) }),
  });
  let code = 0;
  try { await t.notify({ token: 'x' }); } catch (err) { code = err.code; }
  eq(code, -14, '应带出 errcode');
});

// ---------- 缺陷 3：去重键无 id 时不退化成常量 ----------
await check('缺陷3：无 message_id/client_id/seq 时，不同正文有不同去重键', () => {
  const a = parseInbound({ from_user_id: 'p', item_list: [{ type: 1, text_item: { text: '甲' } }] });
  const b = parseInbound({ from_user_id: 'p', item_list: [{ type: 1, text_item: { text: '乙' } }] });
  const c = parseInbound({ from_user_id: 'p', item_list: [{ type: 1, text_item: { text: '甲' } }] });
  ok(a.dedupeKey !== b.dedupeKey, '不同正文不能同键');
  eq(a.dedupeKey, c.dedupeKey, '相同正文应同键');
  ok(!a.dedupeKey.endsWith(':0:p'), '不能退化成常量键');
  // seq 存在时保持原格式（向前兼容）
  const d = parseInbound({ seq: 9, from_user_id: 'p', account_id: 'a', item_list: [] });
  eq(d.dedupeKey, 'a:9:p', 'seq 分支保持原样');
});

// ---------- 缺陷 6：body 读取也要能超时 ----------
await check('缺陷6：响应头到但 body 停滞时，请求仍按超时中止', async () => {
  const t = new IlinkTransport({
    timeoutMs: 60,
    fetchImpl: async () => ({ ok: true, json: () => new Promise(() => {}) }),  // body 永不 resolve
  });
  let took = 0;
  const t0 = Date.now();
  try { await t.notify({ token: 'x' }); } catch { took = Date.now() - t0; }
  ok(took > 0 && took < 1500, `应约 60ms 超时，实际 ${took}ms`);
});

// ---------- 缺陷 1：stop 打断在途长轮询 ----------
await check('缺陷1：stop() 主动打断 35s 长轮询，远小于 registry 5s 上限', async () => {
  const file = path.join(tmp, 'stop-creds.json');
  const store = new WechatStore(file);
  await store.load();
  await store.bind({ accountId: 'a', token: 't', userId: 'u', baseUrl: 'https://ilinkai.weixin.qq.com' });
  let fetchAborted = false;
  const transport = {
    baseUrl: 'https://ilinkai.weixin.qq.com',
    getUpdates: ({ signal }) => new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => { fetchAborted = true; const e = new Error('aborted'); e.name = 'AbortError'; reject(e); }, { once: true });
    }),
    sendText: async () => {},
    notify: async () => {},
  };
  const a = createWechatAdapter({ transport, store });
  const ctx = {
    config: { allowUsers: ['p'], credentialsFile: file, longPollTimeoutMs: 35000 },
    dataDir: tmp, signal: new AbortController().signal,
    emit: () => {}, log: () => {}, ask: async () => 'ok',
  };
  await a.start(ctx);
  await sleep(40);
  const t0 = Date.now();
  await a.stop();
  const took = Date.now() - t0;
  ok(fetchAborted, '应把 signal 传到传输层并 abort');
  ok(took < 3000, `stop 应在 3s 内完成，实际 ${took}ms`);
});

// ---------- 缺陷 2：重启后 seen 从落盘读回 ----------
await check('缺陷2：重启后同一 message_id 不再回第二次', async () => {
  const file = path.join(tmp, 'seen-creds.json');
  const store = new WechatStore(file);
  await store.load();
  await store.bind({ accountId: 'a', token: 't', userId: 'u', baseUrl: 'https://ilinkai.weixin.qq.com' });
  // dedupeKey 由 parseInbound 生成：无 account_id 时是 ":message_id"
  await store.markSeen(':m-dup');   // 模拟上次崩溃前已落 seen、但游标没推进
  const sent = [];
  const batches = [];
  const transport = {
    baseUrl: 'https://ilinkai.weixin.qq.com',
    getUpdates: async () => batches.length ? batches.shift() : await sleep(20) || { ret: 0, msgs: [] },
    sendText: async (x) => { sent.push(x); },
    notify: async () => {},
  };
  const ctx = {
    config: { allowUsers: ['p'], credentialsFile: file, longPollTimeoutMs: 50, retryDelayMs: 10, backoffMs: 10 },
    dataDir: tmp, signal: new AbortController().signal,
    emit: () => {}, log: () => {}, ask: async (t) => `回:${t}`,
  };
  const a = createWechatAdapter({ transport, store });
  await a.start(ctx);
  batches.push({ ret: 0, get_updates_buf: 'c1', msgs: [{
    message_id: 'm-dup', from_user_id: 'p', item_list: [{ type: 1, text_item: { text: '又来' } }],
  }] });
  await sleep(120);
  eq(sent.length, 0, '落盘 seen 的同一条不该再回');
  await a.stop();
});

// ---------- 缺陷 4：白名单前不落盘 / peer 节流 ----------
await check('缺陷4：陌生人消息不写 contextToken，peer 落盘节流', async () => {
  const file = path.join(tmp, 'wl-creds.json');
  const store = new WechatStore(file);
  await store.load();
  await store.bind({ accountId: 'a', token: 't', userId: 'u', baseUrl: 'https://ilinkai.weixin.qq.com' });
  const batches = [];
  const transport = {
    baseUrl: 'https://ilinkai.weixin.qq.com',
    getUpdates: async () => batches.length ? batches.shift() : await sleep(20) || { ret: 0, msgs: [] },
    sendText: async () => {}, notify: async () => {},
  };
  const a = createWechatAdapter({ transport, store });
  const ctx = {
    config: { allowUsers: ['allowed'], credentialsFile: file, longPollTimeoutMs: 50, retryDelayMs: 10, backoffMs: 10 },
    dataDir: tmp, signal: new AbortController().signal,
    emit: () => {}, log: () => {}, ask: async (t) => `回:${t}`,
  };
  await a.start(ctx);
  batches.push({ ret: 0, get_updates_buf: 'c1', msgs: [{
    message_id: 'm1', from_user_id: 'stranger', context_token: 'SECRET_CTX',
    item_list: [{ type: 1, text_item: { text: 'hi' } }],
  }] });
  await sleep(120);
  eq(store.contextToken('stranger'), '', '白名单外的 contextToken 不该落盘');
  ok(store.state.peers.some((p) => p.id === 'stranger'), '但来源 ID 要记下');
  await a.stop();

  // peer 节流：同一 ID 立刻再记一次应返回 false、不重写
  const at = store.state.peers.find((p) => p.id === 'stranger').at;
  eq(await store.rememberPeer('stranger', { now: at + 1000 }), false, '一分钟内不重复落盘');
});

// ---------- 缺陷 7：外部改凭据后旧实例拒绝写回 ----------
await check('缺陷7：CLI 解绑改了文件后，旧 store 实例 save 抛 STALE，不覆盖新 token', async () => {
  const file = path.join(tmp, 'stale-creds.json');
  const old = new WechatStore(file);
  await old.load();
  await old.bind({ accountId: 'a', token: 'OLD_TOKEN', userId: 'u', baseUrl: 'https://x.test' });
  // 模拟另一个进程（CLI）解绑并写新凭据
  const cli = new WechatStore(file);
  await cli.load();
  await cli.bind({ accountId: 'b', token: 'NEW_TOKEN', userId: 'u2', baseUrl: 'https://x.test' });
  let code = '';
  try { await old.rememberPeer('p', { now: Date.now() }); } catch (err) { code = err.code; }
  eq(code, 'WECHAT_STORE_STALE', '旧实例应拒绝写回');
  const disk = JSON.parse(await readFile(file, 'utf8'));
  eq(disk.token, 'NEW_TOKEN', '磁盘上的新 token 不能被覆盖');
});

// ---------- 缺陷 16：凭据 baseUrl 必须 HTTPS ----------
await check('缺陷16：baseUrl 非 HTTPS 被拒，Bearer token 不会发往明文主机', () => {
  let threw = false;
  try { requireHttpsUrl('http://evil.test', 'baseUrl'); } catch { threw = true; }
  ok(threw, 'http baseUrl 必须拒绝');
});

// ---------- 缺陷 10：重复 start 不产生并发循环 ----------
await check('缺陷10：重复 start() 不覆盖 loopPromise、不并发', async () => {
  const file = path.join(tmp, 'dupstart-creds.json');
  const store = new WechatStore(file);
  await store.load();
  await store.bind({ accountId: 'a', token: 't', userId: 'u', baseUrl: 'https://ilinkai.weixin.qq.com' });
  let concurrent = 0, peak = 0, inFlight = 0;
  const transport = {
    baseUrl: 'https://ilinkai.weixin.qq.com',
    getUpdates: async () => { inFlight++; peak = Math.max(peak, inFlight); await sleep(20); inFlight--; concurrent++; return { ret: 0, msgs: [] }; },
    sendText: async () => {}, notify: async () => {},
  };
  const a = createWechatAdapter({ transport, store });
  const ctx = { config: { allowUsers: ['p'], credentialsFile: file, longPollTimeoutMs: 20 }, dataDir: tmp, signal: new AbortController().signal, emit: () => {}, log: () => {}, ask: async () => 'ok' };
  await a.start(ctx);
  await a.start(ctx);   // 第二次应被守卫挡住
  await sleep(80);
  await a.stop();
  eq(peak, 1, '并发峰值应为 1');
});

await rm(tmp, { recursive: true, force: true });

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
