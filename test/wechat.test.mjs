// 微信适配器端到端：假 iLink 传输 + 假 store + 假大脑，验收发全链路与安全边界
import { createWechatAdapter } from '../hub/adapters/wechat/index.js';
import { WechatStore } from '../hub/adapters/wechat/store.js';
import { mkdtemp, rm } from 'node:fs/promises';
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

const tmp = await mkdtemp(path.join(tmpdir(), 'wechat-adapter-'));
let adapter = null;

try {
  // 假传输：getupdates 按脚本给批次，sendText 记录发出去的文本
  const sent = [];
  const batches = [];
  let notifyLog = [];
  const transport = {
    baseUrl: 'https://ilinkai.weixin.qq.com',
    async getUpdates() {
      if (batches.length) {
        const b = batches.shift();
        if (b.throw) throw b.throw;
        return b.payload;
      }
      await sleep(30);
      return { ret: 0, get_updates_buf: '', msgs: [] };
    },
    async sendText(args) { sent.push(args); return { clientId: 'fake' }; },
    async notify(args) { notifyLog.push(args); },
  };
  const store = new WechatStore(path.join(tmp, 'creds.json'));
  await store.load();
  await store.bind({ accountId: 'bot1', token: 'tok1', userId: 'u1', baseUrl: 'https://ilinkai.weixin.qq.com' });

  const events = [];
  const asks = [];
  const ctx = {
    config: { credentialsFile: path.join(tmp, 'creds.json'), allowUsers: ['peer1'], logicQq: '99999', ratePerMinute: 20, maxReplyChars: 400, longPollTimeoutMs: 100, retryDelayMs: 20, backoffMs: 20, failuresBeforeBackoff: 3 },
    dataDir: tmp,
    signal: new AbortController().signal,
    emit: (e) => events.push(e),
    log: () => {},
    ask: async (text, meta) => { asks.push({ text, meta }); return `回：${text}`; },
  };

  adapter = createWechatAdapter({ transport, store });
  await adapter.start(ctx);

  await check('start 上报已绑定并通知上线', async () => {
    await sleep(80);
    const s = events.find((e) => e.type === 'metric' && e.payload.id === 'wechat.state');
    ok(s && s.payload.value === '已绑定', `应报已绑定，实际 ${JSON.stringify(s)}`);
    ok(notifyLog.some((n) => n.start === true), 'notify start');
    ok(adapter.connected(), 'connected');
  });

  await check('收消息 → 问大脑（channel=wechat / session=wechat:private:逻辑QQ）→ 原路回发', async () => {
    batches.push({ payload: { ret: 0, get_updates_buf: 'c1', msgs: [{
      message_id: 'm1', from_user_id: 'peer1', context_token: 'ctx1',
      item_list: [{ type: 1, text_item: { text: '在吗' } }],
    }] } });
    for (let i = 0; i < 40 && !sent.length; i++) await sleep(20);
    eq(sent.length, 1, '应回一条');
    eq(sent[0].peerId, 'peer1', '回给同一人');
    eq(sent[0].text, '回：在吗', '回话内容');
    eq(sent[0].contextToken, 'ctx1', '带回 context_token');
    eq(asks.length, 1, '问一次大脑');
    eq(asks[0].meta.channel, 'wechat', '渠道');
    eq(asks[0].meta.session, 'wechat:private:99999', '逻辑 QQ 会话');
  });

  await check('游标与 context_token 落盘', async () => {
    await sleep(40);
    eq(store.state.cursor, 'c1', '游标');
    eq(store.contextToken('peer1'), 'ctx1', '上下文');
  });

  await check('白名单外的人：不回，但记下来源 ID 供填白名单', async () => {
    const before = sent.length;
    batches.push({ payload: { ret: 0, get_updates_buf: 'c2', msgs: [{
      message_id: 'm2', from_user_id: 'stranger',
      item_list: [{ type: 1, text_item: { text: '你好' } }],
    }] } });
    await sleep(80);
    eq(sent.length, before, '不该回');
    ok(store.state.peers.some((p) => p.id === 'stranger'), '应记下来源 ID');
    ok(!JSON.stringify(store.state.peers).includes('你好'), '绝不记正文');
  });

  await check('重复 message_id：只处理一次', async () => {
    const before = sent.length;
    batches.push({ payload: { ret: 0, get_updates_buf: 'c3', msgs: [{
      message_id: 'm1', from_user_id: 'peer1',
      item_list: [{ type: 1, text_item: { text: '在吗' } }],
    }] } });
    await sleep(80);
    eq(sent.length, before, '重复不回');
  });

  await check('大脑回话里的内部标记被清洗后再发', async () => {
    const before = sent.length;
    ctx.ask = async () => '正常<system_reminder>secret</system_reminder>';
    batches.push({ payload: { ret: 0, get_updates_buf: 'c4', msgs: [{
      message_id: 'm4', from_user_id: 'peer1',
      item_list: [{ type: 1, text_item: { text: '再来' } }],
    }] } });
    for (let i = 0; i < 30 && sent.length === before; i++) await sleep(20);
    ok(sent.length > before, '应回一条');
    ok(!sent[sent.length - 1].text.includes('secret'), '内部标记不能漏出去');
  });

  await check('token 过期（-14）：暂停轮询不崩', async () => {
    const err = new Error('token 过期'); err.stale = true; err.code = -14;
    batches.push({ throw: err });
    await sleep(60);
    ok(store.pauseRemaining() > 0, '应设暂停');
    const st = events.filter((e) => e.type === 'metric' && e.payload.id === 'wechat.state').pop();
    eq(st.payload.value, 'token 过期', '状态');
  });

  await check('stop 幂等且通知下线', async () => {
    await adapter.stop();
    ok(notifyLog.some((n) => n.start === false), 'notify stop');
    await adapter.stop();
    ok(true, '第二次 stop 不抛');
  });

  await check('未绑定时只报未绑定、不发网络请求', async () => {
    const empty = new WechatStore(path.join(tmp, 'empty.json'));
    await empty.load();
    let called = 0;
    const t = { baseUrl: '', getUpdates: async () => { called++; return { ret: 0, msgs: [] }; }, sendText: async () => {}, notify: async () => {} };
    const a = createWechatAdapter({ transport: t, store: empty });
    const e2 = [];
    await a.start({ ...ctx, config: { ...ctx.config, credentialsFile: path.join(tmp, 'empty.json') }, emit: (e) => e2.push(e) });
    await sleep(80);
    ok(e2.some((e) => e.type === 'metric' && e.payload.value === '未绑定'), '报未绑定');
    eq(called, 0, '不该轮询');
    await a.stop();
  });

} finally {
  try { await adapter?.stop(); } catch {}
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  await rm(tmp, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}
