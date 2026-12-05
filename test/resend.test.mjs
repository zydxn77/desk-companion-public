// Gate 1 补测：控制消息的重连补发队列（§2.2-2）
import { makeResendQueue } from '../shell/ctl-resend.js';

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ ok: true, name });
    console.log(`✅ ${name}`);
  } catch (err) {
    results.push({ ok: false, name, error: String(err?.stack ?? err) });
    console.log(`❌ ${name}\n   ${err?.message ?? err}`);
  }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

await check('发出去的消息进队，ack 之后就出队', async () => {
  const q = makeResendQueue();
  q.add('r1', '{"t":"confirm"}', 'confirm');
  ok(q.size() === 1, '进队失败');
  ok(q.done('r1') === true, 'done 应返回 true');
  ok(q.size() === 0, '出队失败');
  ok(q.drain().length === 0, '出队后不该再补发');
});

await check('断线重连：未 ack 的按原 rid 补发，直到收到 ack 为止', async () => {
  const q = makeResendQueue();
  q.add('r2', '{"t":"cancel","rid":"r2"}', 'cancel');
  const first = q.drain();
  ok(first.length === 1, `应补发 1 条，实际 ${first.length}`);
  ok(first[0].includes('"rid":"r2"'), '补发的帧必须带原 rid');
  // 还没 ack：下次重连仍要补（反复重连不该把帧弄丢）
  ok(q.drain().length === 1, '未 ack 的应在下次重连继续补发');
  q.done('r2');
  ok(q.drain().length === 0, 'ack 之后不该再补发');
});

await check('反复 drain 不给旧帧续命：过期就从第一次发出算', async () => {
  let clock = 1_000_000;
  const q = makeResendQueue({ maxAgeMs: 30000, now: () => clock });
  q.add('r4', '{"rid":"r4"}');
  for (let i = 0; i < 5; i++) {          // 每 10 秒重连一次，但一直没 ack
    clock += 10_000;
    q.drain();
  }
  ok(q.size() === 0, '40 秒后再 drain 应该已过期清掉');
  ok(q.drain().length === 0, '过期后不该再补发');
});

await check('超过 30 秒的旧消息自动丢弃，不补发', async () => {
  let clock = 1_000_000;
  const q = makeResendQueue({ maxAgeMs: 30000, now: () => clock });
  q.add('r3', '{"t":"memory:list","rid":"r3"}', 'memory:list');
  clock += 31_000;
  ok(q.drain().length === 0, '超时的不该补发');
  ok(q.size() === 0, '超时的应被清掉');
});

await check('多条消息各自按自己的时间戳判超时', async () => {
  let clock = 1_000_000;
  const q = makeResendQueue({ maxAgeMs: 30000, now: () => clock });
  q.add('old', '{"rid":"old"}');
  clock += 20_000;
  q.add('fresh', '{"rid":"fresh"}');
  clock += 15_000;      // old 已 35s，fresh 才 15s
  const out = q.drain();
  ok(out.length === 1 && out[0].includes('fresh'), `只该补发 fresh，实际 ${JSON.stringify(out)}`);
});

const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(1);
}
console.log(`\n${results.length}/${results.length} 通过`);
