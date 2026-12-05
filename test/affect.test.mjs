// X6：情绪状态（记下来的）—— 衰减、渠道门、持久化、不参与决策
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeAffect } from '../hub/core/affect/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const tmp = await mkdtemp(path.join(tmpdir(), 'affect-'));
const H = 3600_000;

try {
  await check('记录 + 汇总：只写事实，标签可读', async () => {
    const a = makeAffect({ now: () => 1_000_000 });
    await a.record({ kind: 'praise', cause: '他说今天辛苦' });
    await a.record({ kind: 'long', cause: '聊了两小时' });
    const s = a.summary({ at: 1_000_000 });
    ok(s.includes('被夸了'), `应带上标签，实际：${s}`);
    ok(s.includes('聊了很久'), '应带上长对话');
    ok(s.includes('记下来的，不是演的'), '要标明来源性质');
  });

  await check('衰减：两个半衰期后明显变淡，很久以后清空', async () => {
    const t0 = 2_000_000;
    const a = makeAffect({ now: () => t0, halfLifeHours: 8 });
    await a.record({ kind: 'praise' });
    const fresh = a.current({ at: t0 });
    const later = a.current({ at: t0 + 8 * H });
    const muchLater = a.current({ at: t0 + 8 * 24 * H });
    ok(fresh[0].value > later[0].value, '8 小时后应更淡');
    ok(muchLater.length === 0, '八天后应清空');
  });

  await check('渠道门：QQ 群/私聊不给；桌面给', async () => {
    const a = makeAffect({});
    await a.record({ kind: 'turn' });
    eq(a.blockFor('qq:group:1'), '');
    eq(a.blockFor('qq:private:1'), '');
    ok(a.blockFor('desktop').length > 0);
  });

  await check('持久化：新实例读得回来（写失败也不抛）', async () => {
    const dir = path.join(tmp, 'p');
    const a = makeAffect({ dataDir: dir, now: () => 1_000_000 });
    await a.record({ kind: 'rebuke', cause: '他凶了一句' });
    const b = makeAffect({ dataDir: dir, now: () => 1_000_000 });
    const n = await b.load();
    ok(n >= 1, `应读回至少 1 条，实际 ${n}`);
    ok(b.summary({}).includes('被怼了'), '读回后汇总要对');
  });

  await check('上限：moment 太多时只留最近的一批', async () => {
    const a = makeAffect({ maxMoments: 50 });
    for (let i = 0; i < 80; i++) await a.record({ kind: 'turn' });
    ok(a.count() <= 50, `应裁到 50 以内，实际 ${a.count()}`);
  });
} finally {
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
