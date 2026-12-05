// Gate 1：ack 等待器（超时 → null；命中 → 解除；断开 → 全部解除）
import { makeAckWaiter } from '../shell/ctl-ack.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

await check('ack 命中：onAck 解除等待并带原消息', async () => {
  const w = makeAckWaiter({ timeoutMs: 1000 });
  const p = w.wait('r1');
  w.onAck({ t: 'ack', rid: 'r1' });
  const got = await p;
  ok(got && got.rid === 'r1', '应拿到 ack');
  ok(w.size === 0, '等待表应清空');
});

await check('ack 超时：没有 ack 时返回 null（这就是 1.15 的判据）', async () => {
  const w = makeAckWaiter({ timeoutMs: 60 });
  const t0 = Date.now();
  const got = await w.wait('r2');
  const dt = Date.now() - t0;
  ok(got === null, '应为 null');
  ok(dt >= 50 && dt < 400, `应在 60ms 左右超时，实际 ${dt}ms`);
});

await check('无关 rid 的 ack 不影响等待', async () => {
  const w = makeAckWaiter({ timeoutMs: 200 });
  const p = w.wait('r3');
  w.onAck({ t: 'ack', rid: 'other' });
  ok(w.size === 1, 'r3 应还在等');
  w.onAck({ t: 'ack', rid: 'r3' });
  ok((await p).rid === 'r3', '应命中 r3');
});

await check('断线：rejectAll 把等待全部解除为 null', async () => {
  const w = makeAckWaiter({ timeoutMs: 5000 });
  const a = w.wait('a');
  const b = w.wait('b');
  w.rejectAll();
  ok((await a) === null && (await b) === null, '都应返回 null');
  ok(w.size === 0, '表应清空');
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
