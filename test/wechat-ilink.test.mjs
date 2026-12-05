// 微信 iLink 协议层测试：纯函数 + 假 fetch 传输，不打真实网络
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  encodeClientVersion, ILINK_APP_CLIENT_VERSION, requireHttpsUrl, redirectBaseUrl,
  randomWechatUin, responseErrorCode, IlinkTransport, parseInbound, parseUpdates,
  parseQrStatus, cleanOutgoing, QR, STALE_TOKEN_ERROR_CODE,
} from '../hub/adapters/wechat/ilink.js';
import { WechatStore, normalizeState } from '../hub/adapters/wechat/store.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (a !== b) throw new Error(`${w}：期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

await check('客户端版本编码 2.4.6 → 0x020406', () => {
  eq(encodeClientVersion('2.4.6'), 0x020406, '编码');
  eq(ILINK_APP_CLIENT_VERSION, 0x020406, '常量');
  eq(encodeClientVersion('x.y.z'), 0, '非数字退 0');
});

await check('URL 只收绝对 HTTPS；重定向 host 只收裸域名', () => {
  eq(requireHttpsUrl('https://ilinkai.weixin.qq.com').hostname, 'ilinkai.weixin.qq.com', 'https');
  let threw = false;
  try { requireHttpsUrl('http://evil.test'); } catch { threw = true; }
  ok(threw, 'http 必须拒绝');
  threw = false;
  try { redirectBaseUrl('evil.test:8443/x'); } catch { threw = true; }
  ok(threw, '带端口/路径的 host 必须拒绝');
  eq(redirectBaseUrl('new.ilink.qq.com'), 'https://new.ilink.qq.com', '裸 host');
});

await check('X-WECHAT-UIN 是 base64 的十进制 uint32', () => {
  const uin = randomWechatUin();
  const decoded = Buffer.from(uin, 'base64').toString('ascii');
  ok(/^\d+$/.test(decoded), `应是数字，实际 ${decoded}`);
  ok(Number(decoded) >= 0 && Number(decoded) <= 0xffffffff, '应在 uint32 范围');
});

await check('错误码优先 errcode，其次 ret', () => {
  eq(responseErrorCode({ errcode: -14, ret: 0 }), -14, 'errcode');
  eq(responseErrorCode({ ret: 7 }), 7, 'ret');
  eq(responseErrorCode({ errcode: 0 }), 0, '零');
});

await check('入站解析：文本/语音转写拼接 + 媒体占位 + 去重键', () => {
  const m = parseInbound({
    message_id: 'm1', from_user_id: 'peer1', context_token: 'ctx1', seq: 3,
    item_list: [
      { type: 1, text_item: { text: '你好' } },
      { type: 3, voice_item: { text: '语音内容' } },
      { type: 2, image_item: {} },
    ],
  });
  ok(m.text.includes('你好') && m.text.includes('语音内容'), '两段文字都要');
  ok(m.text.includes('图片'), '图片要有占位');
  eq(m.dedupeKey, ':m1', '去重键用 message_id');
  eq(m.contextToken, 'ctx1', '上下文 token');
  const m2 = parseInbound({ seq: 9, from_user_id: 'p', account_id: 'a', item_list: [] });
  eq(m2.dedupeKey, 'a:9:p', '无 id 时退 seq+from');
});

await check('getupdates 解析：-14 抛过期，游标与动态超时', () => {
  let stale = false;
  try { parseUpdates({ errcode: STALE_TOKEN_ERROR_CODE }); } catch (err) { stale = Boolean(err.stale); }
  ok(stale, '-14 要标 stale');
  const r = parseUpdates({ ret: 0, get_updates_buf: 'cur2', longpolling_timeout_ms: 20000, msgs: [{ message_id: 'x', item_list: [{ type: 1, text_item: { text: 'hi' } }] }] });
  eq(r.nextCursor, 'cur2', '游标');
  eq(r.timeoutMs, 20000, '超时');
  eq(r.messages.length, 1, '消息数');
});

await check('扫码状态机：确认拿凭据 / 重定向 / 需要验证码', () => {
  const confirmed = parseQrStatus({ status: QR.CONFIRMED, ilink_bot_id: 'bot1', bot_token: 't', ilink_user_id: 'u1' });
  eq(confirmed.credentials.accountId, 'bot1', '账号');
  eq(confirmed.credentials.token, 't', 'token');
  const redirect = parseQrStatus({ status: QR.REDIRECT, redirect_host: 'new.host.qq.com' });
  eq(redirect.redirectHost, 'new.host.qq.com', '重定向 host');
  eq(parseQrStatus({ status: QR.NEED_CODE }).status, QR.NEED_CODE, '验证码');
  let threw = false;
  try { parseQrStatus({ status: 'unknown' }); } catch { threw = true; }
  ok(threw, '未知状态必须拒绝');
});

await check('出口清洗：内部标记不能漏进微信', () => {
  const out = cleanOutgoing('你好<system_reminder>secret</system_reminder>[[run:x]] <|DSML|> ok');
  ok(!out.includes('secret') && !out.includes('run:') && !out.includes('DSML'), '标记都该去掉');
  ok(out.includes('你好') && out.includes('ok'), '正文保留');
});

await check('传输层发文本：请求头/请求体/context_token 正确', async () => {
  const seen = [];
  const fakeFetch = async (url, init) => {
    seen.push({ url, init });
    return { ok: true, json: async () => ({ ret: 0 }) };
  };
  const t = new IlinkTransport({ fetchImpl: fakeFetch });
  const r = await t.sendText({ token: 'tok', peerId: 'peer1', text: '在吗', contextToken: 'ctx1' });
  ok(r.clientId.startsWith('lingxi-ilink-'), 'client_id');
  eq(seen.length, 1, '一次请求');
  eq(seen[0].url, 'https://ilinkai.weixin.qq.com/ilink/bot/sendmessage', '端点');
  const headers = seen[0].init.headers;
  eq(headers['iLink-App-Id'], 'bot', 'app id');
  eq(headers.Authorization, 'Bearer tok', '鉴权');
  eq(headers.AuthorizationType, 'ilink_bot_token', '鉴权类型');
  ok(headers['X-WECHAT-UIN'], 'uin 头');
  const body = JSON.parse(seen[0].init.body);
  eq(body.msg.to_user_id, 'peer1', '收件人');
  eq(body.msg.message_type, 2, 'BOT');
  eq(body.msg.item_list[0].type, 1, '文本段');
  eq(body.msg.context_token, 'ctx1', '上下文');
});

await check('传输层扫码请求：不带鉴权头', async () => {
  let captured = null;
  const t = new IlinkTransport({ fetchImpl: async (url, init) => { captured = { url, init }; return { ok: true, json: async () => ({ qrcode: 'q1', qrcode_img_content: 'https://x/qr.png' }) }; } });
  const s = await t.startQrLogin({ localTokens: ['a', '  ', 'b'] });
  eq(s.qrcode, 'q1', 'qrcode');
  ok(captured.url.includes('bot_type=3'), 'bot_type');
  eq(JSON.parse(captured.init.body).local_token_list.length, 2, '空 token 过滤');
  const p = await t.pollQrLogin({ qrcode: 'q1', baseUrl: 'https://ilinkai.weixin.qq.com' });
  eq(p.qrcode, 'q1', '轮询响应透传');
  ok(!captured.init.headers.Authorization, '扫码轮询不该带 token');
});

await check('store：绑定/游标/上下文/去重持久化且原子写', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wx-store-'));
  try {
    const file = path.join(dir, 'creds.json');
    const s = new WechatStore(file);
    await s.load();
    ok(!s.hasCredentials(), '初始未绑定');
    await s.bind({ accountId: 'a1', token: 't1', userId: 'u1', baseUrl: 'https://ilinkai.weixin.qq.com' });
    ok(s.hasCredentials(), '绑定后有凭据');
    await s.setCursor('cur1');
    await s.rememberContext('peer1', 'ctx1');
    await s.markSeen('a1:m1');
    const s2 = new WechatStore(file);
    await s2.load();
    eq(s2.state.cursor, 'cur1', '游标落盘');
    eq(s2.contextToken('peer1'), 'ctx1', '上下文落盘');
    ok(s2.seenSet().has('a1:m1'), '去重落盘');
    await s2.unbind();
    ok(!s2.hasCredentials(), '解绑清空');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
