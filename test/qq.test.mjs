// QQ 适配器测试：假 OneBot 客户端连上来，验白名单/群 @/回发
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import WebSocket from 'ws';
import { createHub } from '../hub/index.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const PORT = 8899;
const TOKEN = 'qq-test-token';
const tmpRoot = await mkdtemp(path.join(tmpdir(), 'qq-test-'));
let hub = null;
let conn = null;

try {
  hub = await createHub({
    dataDir: path.join(tmpRoot, 'data'),
    adaptersDir: path.resolve('hub/adapters'),
    port: 0,
    token: 't',
    skipLock: true,
    exitOnShutdown: false,
    config: {
      adapters: {
        brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmpRoot, 'brain') } },
        qq: {
          enabled: true,
          config: { port: PORT, token: TOKEN, allowUsers: ['10001'], allowGroups: ['20001'], atOnly: true, ratePerMinute: 5 },
        },
      },
    },
  });
  await sleep(800);

  const got = [];
  conn = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  await new Promise((res, rej) => { conn.on('open', res); conn.on('error', rej); });
  conn.on('message', (raw) => got.push(JSON.parse(raw.toString())));

  const send = (ev) => conn.send(JSON.stringify(ev));
  const base = { post_type: 'message', self_id: 99999, message_id: String(Date.now()) };

  await check('白名单私聊：收到并回 send_private_msg', async () => {
    send({ ...base, message_type: 'private', user_id: 10001, sender: { user_id: 10001 }, message: [{ type: 'text', data: { text: '在吗' } }] });
    for (let i = 0; i < 40 && !got.some((g) => g.action === 'send_private_msg'); i++) await sleep(100);
    const reply = got.find((g) => g.action === 'send_private_msg');
    ok(reply, '应回一条私聊');
    ok(reply.params.user_id === 10001, '回给同一个人');
    ok(String(reply.params.message?.[0]?.data?.text ?? '').includes('在吗'), '回话里应带原话（mock）');
  });

  await check('白名单外的人：不回', async () => {
    const before = got.length;
    send({ ...base, message_id: String(Date.now() + 1), message_type: 'private', user_id: 55555, sender: { user_id: 55555 }, message: [{ type: 'text', data: { text: '你好' } }] });
    await sleep(800);
    ok(got.length === before, '不该有回包');
  });

  await check('群里没 @ 她：不回', async () => {
    const before = got.length;
    send({ ...base, message_id: String(Date.now() + 2), message_type: 'group', group_id: 20001, sender: { user_id: 10001 }, message: [{ type: 'text', data: { text: '大家好' } }] });
    await sleep(600);
    ok(got.length === before, '没 @ 不该回');
  });

  // 2026-11-13 直连之后，群对话总开关的闸口搬进了 registry.askBrain
  // （直连适配器不走 openai.js，之前那个开关只管得住 AstrBot 那条路）。
  await check('群里 @ 了她、但群对话开关是关的：不回', async () => {
    const before = got.length;
    send({ ...base, message_id: String(Date.now() + 3), message_type: 'group', group_id: 20001, sender: { user_id: 10001 }, message: [{ type: 'at', data: { qq: 99999 } }, { type: 'text', data: { text: ' 她说啥' } }] });
    await sleep(900);
    ok(got.length === before, '群对话关着，@ 了也不该回');
  });

  await check('打开群对话后，@ 了她：回 group', async () => {
    await hub.settings.set('qqGroupChat', true);
    send({ ...base, message_id: String(Date.now() + 4), message_type: 'group', group_id: 20001, sender: { user_id: 10001 }, message: [{ type: 'at', data: { qq: 99999 } }, { type: 'text', data: { text: ' 她说啥' } }] });
    for (let i = 0; i < 40 && !got.some((g) => g.action === 'send_group_msg'); i++) await sleep(100);
    const gr = got.find((g) => g.action === 'send_group_msg');
    ok(gr, '应回一条群消息');
    ok(gr.params.group_id === 20001, '回同一个群');
    await hub.settings.set('qqGroupChat', false);
  });

  // 2026-11-24：真机 @ 全被挡，isAtMe 放宽格式。四种常见 at 写法都要认。
  await check('群 @ 兼容多种格式：data.user_id / data.id / 数字 qq / CQ 字符串', async () => {
    await hub.settings.set('qqGroupChat', true);
    const variants = [
      [{ type: 'at', data: { user_id: 99999 } }, { type: 'text', data: { text: ' A' } }],
      [{ type: 'at', data: { id: '99999' } }, { type: 'text', data: { text: ' B' } }],
      [{ type: 'at', data: { qq: 99999 } }, { type: 'text', data: { text: ' C' } }],
    ];
    for (let v = 0; v < variants.length; v++) {
      const before = got.filter((g) => g.action === 'send_group_msg').length;
      send({ ...base, message_id: String(Date.now() + 200 + v), message_type: 'group', group_id: 20001, sender: { user_id: 10001 }, message: variants[v] });
      for (let i = 0; i < 30 && got.filter((g) => g.action === 'send_group_msg').length === before; i++) await sleep(100);
      ok(got.filter((g) => g.action === 'send_group_msg').length > before, `格式 ${v + 1} 应回群消息`);
    }
    await hub.settings.set('qqGroupChat', false);
  });

  await check('主动消息：sendText 能直接发出去', async () => {
    const inst = hub.registry.get('qq').instance;
    const r = inst.sendText('qq:private:10001', '她主动说一句');
    ok(r.ok === true, '应报告发送成功');
    for (let i = 0; i < 20 && !got.some((g) => g.params?.message?.[0]?.data?.text === '她主动说一句'); i++) await sleep(100);
    ok(got.some((g) => g.params?.message?.[0]?.data?.text === '她主动说一句'), '客户端应收到');
  });

  // 2026-11-25 实测 bug：用户让「群里发一句」，她调 send_qq 却发不出去 ——
  // 原来 send_qq 只走 AstrBot(6185)，路没开就是死路。改成走 sendToQQ（直连优先）。
  // 这项锁住 send_qq|群号|内容 能经 registry.runTool 走直连 NapCat 发出去。
  await check('send_qq 工具：群号|内容 走直连发到群（不经 AstrBot）', async () => {
    const r = await hub.registry.runTool('send_qq', ['20001', '群里发一句测试']);
    ok(r?.ok === true, `send_qq 应成功：${JSON.stringify(r)}`);
    for (let i = 0; i < 20 && !got.some((g) => g.action === 'send_group_msg' && g.params?.message?.[0]?.data?.text === '群里发一句测试'); i++) await sleep(100);
    const sent = got.find((g) => g.action === 'send_group_msg' && g.params?.message?.[0]?.data?.text === '群里发一句测试');
    ok(sent, '假 NapCat 客户端应收到 send_group_msg');
    ok(sent.params.group_id === 20001, '发到指定群');
  });

  // 2026-11-29：白名单只有一个群时，"群里发一句"省略群号应直接发那个群，
  // 不再因为"省略=默认私聊"的旧口径去反问用户是哪个群。
  await check('send_qq 工具：单群省略群号 → 发到那个群，不再反问', async () => {
    const r = await hub.registry.runTool('send_qq', ['单群省略测试']);
    ok(r?.ok === true, `send_qq 省略群号应成功：${JSON.stringify(r)}`);
    for (let i = 0; i < 20 && !got.some((g) => g.action === 'send_group_msg' && g.params?.message?.[0]?.data?.text === '单群省略测试'); i++) await sleep(100);
    const sent = got.find((g) => g.action === 'send_group_msg' && g.params?.message?.[0]?.data?.text === '单群省略测试');
    ok(sent, '省略群号应发成群消息，而不是私聊或不发');
    ok(sent.params.group_id === 20001, '应发到唯一白名单群 20001');
  });

  await check('发语音：sendVoice 发 OneBot record 段，本地路径转 file URI', async () => {
    const inst = hub.registry.get('qq').instance;
    const r = inst.sendVoice('qq:group:20001', 'C:\\voice\\ spoken.wav'.replace(' ', ''));
    ok(r.ok === true, '应报告发送成功');
    for (let i = 0; i < 20 && !got.some((g) => g.action === 'send_group_msg' && g.params?.message?.[0]?.type === 'record'); i++) await sleep(100);
    const rec = got.find((g) => g.action === 'send_group_msg' && g.params?.message?.[0]?.type === 'record');
    ok(rec, '应收到 record 段');
    ok(rec.params.group_id === 20001, '发到指定群');
    ok(String(rec.params.message[0].data.file).startsWith('file:///C:/'), 'Windows 路径要转 file:/// URI');
  });

  await check('发语音：会话格式不对时明确拒绝', () => {
    const inst = hub.registry.get('qq').instance;
    const r = inst.sendVoice('bad-session', 'C:\\a.wav');
    ok(r.ok === false && /格式/.test(r.error), '应拒绝坏 session');
  });

  await check('图片：下载到 data/images 并把路径交给大脑', async () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000154a24f5d0000000049454e44ae426082','hex');
    const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'image/png' }); res.end(png); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${srv.address().port}/a.png`;
    send({ ...base, message_id: String(Date.now() + 11), message_type: 'private', user_id: 10001, sender: { user_id: 10001 }, message: [{ type: 'image', data: { url } }] });
    for (let i = 0; i < 40 && !got.some((g) => String(g.params?.message?.[0]?.data?.text ?? '').includes('图片')); i++) await sleep(100);
    const replies = got.filter((g) => g.action === 'send_private_msg').map((g) => String(g.params?.message?.[0]?.data?.text ?? ''));
    ok(replies.some((x) => x.includes('图片')), '应回一句带图片路径的话');
    const files = await readdir(path.join(tmpRoot, 'data', 'images')).catch(() => []);
    ok(files.length >= 1, '图片应落盘');
    srv.close();
  });

  await check('去重：同一个 message_id 只回一次', async () => {
    const id = String(Date.now() + 9);
    send({ ...base, message_id: id, message_type: 'private', user_id: 10001, sender: { user_id: 10001 }, message: [{ type: 'text', data: { text: '重复测试' } }] });
    const hasReply = () => got.some((g) => g.action === 'send_private_msg' && String(g.params?.message?.[0]?.data?.text ?? '').includes('重复测试'));
    for (let i = 0; i < 30 && !hasReply(); i++) await sleep(100);
    ok(hasReply(), '第一次应回');
    send({ ...base, message_id: id, message_type: 'private', user_id: 10001, sender: { user_id: 10001 }, message: [{ type: 'text', data: { text: '重复测试' } }] });
    await sleep(700);
    ok(got.filter((g) => g.action === 'send_private_msg' && String(g.params?.message?.[0]?.data?.text ?? '').includes('重复测试')).length === 1, '重复的 message_id 不该再回');
  });
  await check('限流：一分钟超过 ratePerMinute 的消息被丢掉', async () => {
    // ratePerMinute=5；前面已经用过几次额度，这里再连发 8 条
    const marker = '限流测试';
    for (let i = 0; i < 8; i++) {
      send({ ...base, message_id: String(Date.now() + 100 + i), message_type: 'private', user_id: 10001, sender: { user_id: 10001 }, message: [{ type: 'text', data: { text: `${marker}${i}` } }] });
    }
    await sleep(1500);
    const replies = got.filter((g) => g.action === 'send_private_msg' && String(g.params?.message?.[0]?.data?.text ?? '').includes(marker)).length;
    ok(replies < 8, `8 条里应丢掉一些，实际回了 ${replies}`);
  });
  await check('不限流：ratePerMinute=0 时连续消息全放行', async () => {
    const qq = (await import('../hub/adapters/qq/index.js')).default;
    const ctx = { _cfg: { ratePerMinute: 0 }, _rate: new Map() };
    for (let i = 0; i < 30; i++) ok(qq._rateOk.call(ctx, 'qq:group:20001') === true, `第 ${i + 1} 条被限流了`);
    ok(ctx._rate.size === 0, '不限流时不该往记账表里塞数据');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  try { conn?.close(); } catch {}
  try { await hub?.shutdown(0, 'test'); } catch {}
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
