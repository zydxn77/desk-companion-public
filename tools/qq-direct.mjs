// QQ 直连自检：假装自己是 NapCat，连上 8792，往里灌 OneBot v11 事件，看回什么。
//
// 为什么这么测：8792 是反向 WS，NapCat 连进来之后「收到什么事件 → 回什么动作」全在我们这侧。
// 所以一个假客户端能把白名单 / 去重 / 限流 / 群闸口 / 出口清洗整条链路走完，
// 而且回话只回到假客户端，不会真发到 QQ 里。
//
// 用法：node tools/qq-direct.mjs [--port 8792] [--no-brain] [--json <path>]
//   --no-brain  只跑不叫大脑的用例（快，不花钱）
// 产物：屏幕上的逐条 PASS/FAIL，退出码 0 = 全过。
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (name, def = '') => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const PORT = Number(arg('port', '8792'));
const NO_BRAIN = argv.includes('--no-brain');
const JSON_OUT = arg('json', '');

const SELF_ID = 12345678902;
const ALLOW_USER = '12345678901';
const ALLOW_GROUP = '123456789';

const token = (await readFile(path.join(ROOT, 'private', 'qq-token.txt'), 'utf8')).trim();
if (!token) {
  console.error('没读到 private/qq-token.txt');
  process.exit(2);
}

const ws = new WebSocket(`ws://127.0.0.1:${PORT}/?access_token=${encodeURIComponent(token)}`);
const inbox = [];
let seq = 0;

ws.on('message', (raw) => {
  let msg;
  try { msg = JSON.parse(raw.toString()); } catch { return; }
  // 只收「动作」帧（我们发出去的 send_*），心跳之类忽略
  if (msg && typeof msg.action === 'string') inbox.push({ at: Date.now(), ...msg });
});

const opened = await new Promise((resolve) => {
  ws.once('open', () => resolve(true));
  ws.once('close', (code, reason) => resolve(`closed ${code} ${String(reason ?? '')}`));
  ws.once('error', (err) => resolve(`error ${err?.message ?? err}`));
  setTimeout(() => resolve('timeout'), 5000);
});
if (opened !== true) {
  console.error(`连不上 8792：${opened}`);
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ev({ type = 'private', userId = ALLOW_USER, groupId = ALLOW_GROUP, text = '', at = false, messageId }) {
  const message = [];
  if (at) message.push({ type: 'at', data: { qq: SELF_ID } });
  if (text) message.push({ type: 'text', data: { text } });
  if (type === 'group') {
    return {
      post_type: 'message', message_type: 'group', sub_type: 'normal', self_id: SELF_ID,
      group_id: Number(groupId), user_id: Number(userId), message_id: messageId, message,
      sender: { user_id: Number(userId), nickname: '自检' }, raw_message: text,
    };
  }
  return {
    post_type: 'message', message_type: 'private', sub_type: 'friend', self_id: SELF_ID,
    user_id: Number(userId), message_id: messageId, message,
    sender: { user_id: Number(userId), nickname: '自检' }, raw_message: text,
  };
}

const nextId = () => (seq += 1) + 9_000_000;

// 发一条事件，等 ms 毫秒，收这段时间里回来的动作
async function fire(payload, ms) {
  const from = inbox.length;
  ws.send(JSON.stringify(payload));
  await sleep(ms);
  return inbox.slice(from);
}

const results = [];
function record(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  —— ${detail}` : ''}`);
}

try {
  // 1) 白名单私聊：应该叫大脑并回一条
  let idA = nextId();
  const shout = '直连自检：回我两个字就行。';
  if (NO_BRAIN) {
    record('私聊·白名单（跳过，不叫大脑）', true, '--no-brain');
  } else {
    const r = await fire(ev({ text: shout, messageId: idA }), 150_000);
    const sent = r.filter((m) => m.action === 'send_private_msg');
    record('私聊·白名单 → 有回复', sent.length === 1,
      sent.length ? `「${String(sent[0]?.params?.message?.[0]?.data?.text ?? '').slice(0, 60)}」` : `收到 ${r.length} 个动作，没有 send_private_msg`);
  }

  // 2) 非白名单私聊：一个字都不许回
  const r2 = await fire(ev({ userId: '1000000001', text: '在吗', messageId: nextId() }), 4000);
  record('私聊·非白名单 → 不回', r2.length === 0, r2.length ? `收到 ${r2.length} 个动作` : '');

  // 3) 同一条消息重发（同 message_id）：去重
  const r3 = await fire(ev({ text: shout, messageId: idA }), 4000);
  record('重复 message_id → 不回', r3.length === 0, r3.length ? `收到 ${r3.length} 个动作` : '');

  // 4) 群里没 @：不回
  const r4 = await fire(ev({ type: 'group', text: '随便说说', messageId: nextId() }), 4000);
  record('群·没 @ → 不回', r4.length === 0, r4.length ? `收到 ${r4.length} 个动作` : '');

  // 5) 群里 @ 了，但群对话总开关是关的：也不回（直连后的新闸口）
  const r5 = await fire(ev({ type: 'group', text: '灵溪在吗', at: true, messageId: nextId() }), 6000);
  record('群·@ 但群对话关 → 不回', r5.length === 0, r5.length ? `收到 ${r5.length} 个动作（闸口没生效）` : '');

  // 6) 不在白名单的群：不回
  const r6 = await fire(ev({ type: 'group', groupId: '1000000002', text: '灵溪', at: true, messageId: nextId() }), 4000);
  record('群·非白名单 → 不回', r6.length === 0, r6.length ? `收到 ${r6.length} 个动作` : '');

  // 7) 出口清洗：所有发出去的动作正文里都不许有内部标记
  const dirty = inbox.filter((m) => /<system_reminder>|\[\[run:|<\|?DSML|<tool_call/i.test(JSON.stringify(m.params?.message ?? '')));
  record('出口正文无内部标记', dirty.length === 0, dirty.length ? `有 ${dirty.length} 条带标记` : '');
} finally {
  try { ws.close(); } catch { /* 已关 */ }
}

const failed = results.filter((r) => !r.pass);
if (JSON_OUT) {
  const { writeFile, mkdir } = await import('node:fs/promises');
  await mkdir(path.dirname(JSON_OUT), { recursive: true });
  await writeFile(JSON_OUT, JSON.stringify({ ts: new Date().toISOString(), port: PORT, results }, null, 2), 'utf8');
  console.log(`\n报告：${JSON_OUT}`);
}
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
