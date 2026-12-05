// Gate 1 补测：中枢崩溃熔断（10 分钟 5 次 → 不再自动重启）
import { makeCrashFuse } from '../shell/crash-fuse.js';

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

await check('连崩 4 次不熔断，第 5 次熔断', async () => {
  let clock = 1_000_000;
  const fuse = makeCrashFuse({ now: () => clock });
  const out = [];
  for (let i = 0; i < 5; i++) {
    out.push(fuse.note());
    clock += 1000;
  }
  ok(out.slice(0, 4).every((v) => v === false), `前 4 次不该熔断，实际 ${JSON.stringify(out)}`);
  ok(out[4] === true, '第 5 次应熔断');
});

await check('窗口外的旧崩溃不算数（滚动 10 分钟）', async () => {
  let clock = 1_000_000;
  const fuse = makeCrashFuse({ now: () => clock });
  for (let i = 0; i < 4; i++) { fuse.note(); clock += 1000; }
  clock += 10 * 60 * 1000 + 1;        // 前 4 次全过期
  ok(fuse.note() === false, '过期后第 5 次不该熔断');
  ok(fuse.count() === 1, `窗口内应只剩 1 次，实际 ${fuse.count()}`);
});

await check('人工「重启中枢」才清零（连上不清零）', async () => {
  let clock = 1_000_000;
  const fuse = makeCrashFuse({ now: () => clock });
  for (let i = 0; i < 4; i++) { fuse.note(); clock += 100; }
  fuse.reset();
  ok(fuse.count() === 0, 'reset 后应为 0');
  ok(fuse.note() === false, 'reset 后第一次不该熔断');
});

const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(1);
}
console.log(`\n${results.length}/${results.length} 通过`);
process.exit(0);
