// 预测执行纯函数 + 编排器单测（重点是安全闸门）
import { mkdtemp, rm, readFile, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
  riskOf, confidenceOf, makeProposals, shouldAutoAct, rankProposals, hitRateOf,
  makeForecaster, HIGH_RISK_KINDS,
} from '../hub/core/forecast/index.js';

let passed = 0;
function check(name, fn) { try { fn(); console.log('✅', name); passed++; } catch (e) { console.error('❌', name, e.message); process.exitCode = 1; } }
async function checkAsync(name, fn) { try { await fn(); console.log('✅', name); passed++; } catch (e) { console.error('❌', name, e.message); process.exitCode = 1; } }

check('风险分级：发消息/付款/删除/外部写/权限/系统控制 = 高', () => {
  for (const k of HIGH_RISK_KINDS) assert.equal(riskOf(k), 'high', k);
});
check('风险分级：本地草稿/只读 = 低，未知 = 中', () => {
  assert.equal(riskOf('draft_local'), 'low');
  assert.equal(riskOf('routine_read'), 'low');
  assert.equal(riskOf('something_weird'), 'medium');
  assert.equal(riskOf(''), 'medium');
});

check('置信度：日程/任务比作息硬', () => {
  assert.ok(confidenceOf({ source: 'calendar' }) > confidenceOf({ source: 'dream' }));
  assert.ok(confidenceOf({ source: 'plan' }) > confidenceOf({ source: 'dream' }));
  assert.ok(confidenceOf({ source: 'goal', priority: 0 }) > confidenceOf({ source: 'goal', priority: 2 }));
  assert.ok(confidenceOf({ source: 'dream' }) <= 0.4);
});

check('makeProposals：每条带依据/风险/置信/审批建议', () => {
  const list = makeProposals({
    items: [
      { source: 'calendar', title: '站会', detail: '9点站会', evidence: '日程 start=... summary=站会' },
      { source: 'dream', title: '作息', detail: '昨晚……', evidence: '作息档案 x' },
    ],
    toolIdFor: (it) => (it.source === 'calendar' ? 'file_write' : 'routine_view'),
    now: 1000,
  });
  assert.equal(list.length, 2);
  assert.ok(list[0].id.startsWith('fc_'));
  assert.equal(list[0].evidence.includes('站会'), true);
  assert.equal(list[0].state, 'pending');
  assert.ok(list.every((p) => p.kind === 'draft_local' && p.risk === 'low'));
});

check('闸门：高风险永不自动做（就算能力矩阵放行）', () => {
  const p = { risk: 'high', confidence: 0.99, state: 'pending', toolId: 'send_qq' };
  const d = shouldAutoAct(p, { canAuto: () => true });
  assert.equal(d.auto, false);
  assert.ok(d.reason.includes('风险'));
});

check('闸门：能力矩阵默认 fail-closed（没注入就不自动）', () => {
  const p = { risk: 'low', confidence: 0.9, state: 'pending', toolId: 'file_write' };
  assert.equal(shouldAutoAct(p).auto, false);
  assert.equal(shouldAutoAct(p, { canAuto: () => false }).auto, false);
  assert.equal(shouldAutoAct(p, { canAuto: () => true }).auto, true);
});

check('闸门：置信度不够 / ask 的工具都不自动', () => {
  const base = { risk: 'low', confidence: 0.6, state: 'pending', toolId: 'x' };
  assert.equal(shouldAutoAct(base, { canAuto: () => true }).auto, false);
  assert.equal(shouldAutoAct({ ...base, confidence: 0.9 }, { canAuto: () => false }).auto, false);
});

check('闸门：命中率样本够了且偏低 → 收紧', () => {
  const p = { risk: 'low', confidence: 0.9, state: 'pending', toolId: 'x' };
  assert.equal(shouldAutoAct(p, { canAuto: () => true, hitRate: 0.4, samples: 8 }).auto, false);
  assert.equal(shouldAutoAct(p, { canAuto: () => true, hitRate: 0.4, samples: 2 }).auto, true); // 样本少不拦
});

check('排序：置信度高的在前，同置信低风险在前', () => {
  const ranked = rankProposals([
    { confidence: 0.5, risk: 'low', id: 'a' },
    { confidence: 0.9, risk: 'high', id: 'b' },
    { confidence: 0.9, risk: 'low', id: 'c' },
  ]);
  assert.deepEqual(ranked.map((p) => p.id), ['c', 'b', 'a']);
});

check('命中率：无样本不误伤，hit/miss 正确统计', () => {
  assert.deepEqual(hitRateOf([]), { rate: 1, samples: 0, hits: 0 });
  const r = hitRateOf([{ outcome: 'hit' }, { outcome: 'hit' }, { outcome: 'miss' }]);
  assert.equal(r.rate, 0.67);
  assert.equal(r.samples, 3);
});

await checkAsync('编排器：propose 只产不执行，低风险在矩阵放行下才 auto', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fc-'));
  const items = [
    { source: 'calendar', title: '站会', detail: '9点站会', evidence: '日程 summary=站会 start=2026-11-24T09:00' },
    { source: 'dream', title: '作息', detail: '昨晚……', evidence: '作息档案 2026-11-23' },
  ];
  // 只放行 file_write；calendar 那条映射到它 → 可自动；dream 那条默认 draft_local 也映射不过（toolId 空）
  const f = makeForecaster({ dir, now: () => 1000, canAuto: (id) => id === 'file_write', minConfidence: 0.7 });
  const r = await f.propose({ items, toolIdFor: (it) => (it.source === 'calendar' ? 'file_write' : 'denied_tool') });
  assert.equal(r.ok, true);
  assert.equal(r.proposals.length, 2);
  const cal = r.proposals.find((p) => p.source === 'calendar');
  const dream = r.proposals.find((p) => p.source === 'dream');
  assert.equal(cal.decision.auto, true);
  assert.equal(dream.decision.auto, false);
  const saved = JSON.parse(await readFile(path.join(dir, 'proposals.json'), 'utf8'));
  assert.equal(saved.items.length, 2);
  await rm(dir, { recursive: true, force: true });
});

await checkAsync('编排器：resolve 回流命中率，view 可查', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fc-'));
  const f = makeForecaster({ dir, now: () => 1000 });
  const r = await f.propose({ items: [{ source: 'plan', title: '任务', detail: '做', evidence: '任务 写简报 1/3' }] });
  const id = r.proposals[0].id;
  assert.equal(r.hitRate.samples, 0);
  await f.resolve({ id, outcome: 'hit' });
  const v = await f.view();
  assert.equal(v.items[0].state, 'accepted');
  assert.equal(v.hitRate.rate, 1);
  assert.equal(v.hitRate.samples, 1);
  const bad = await f.resolve({ id, outcome: 'maybe' });
  assert.equal(bad.ok, false);
  await rm(dir, { recursive: true, force: true });
});

await checkAsync('编排器：命中率偏低后，新提议自动档收紧', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fc-'));
  // 先塞 6 条 miss 历史
  const hist = Array.from({ length: 6 }, (_, i) => ({
    id: `old${i}`, risk: 'low', confidence: 0.99, state: 'dismissed', outcome: 'miss', toolId: 'x',
  }));
  await (await import('node:fs/promises')).mkdir(dir, { recursive: true });
  await (await import('node:fs/promises')).writeFile(path.join(dir, 'proposals.json'), JSON.stringify({ items: hist }));
  const f = makeForecaster({ dir, now: () => 9999, canAuto: () => true, minConfidence: 0.7 });
  // 2026-11-25：没绑工具的提议现在在「没有绑定工具」那关就拒了，测不到命中率闸 —— 这里补上工具
  const r = await f.propose({
    items: [{ source: 'calendar', title: '会', detail: '会', evidence: '日程 summary=会 start=2026' }],
    toolIdFor: () => 'goal_add',
  });
  assert.ok(r.hitRate.samples >= 5);
  assert.equal(r.proposals.slice(-1)[0].decision.auto, false);
  assert.ok(r.proposals.slice(-1)[0].decision.reason.includes('命中率'));
  await rm(dir, { recursive: true, force: true });
});

// 2026-11-25 复核 B1：没绑工具的提议不该被算成 auto（能力矩阵对不认识的 id 默认 allow）
check('shouldAutoAct：没有绑定工具一律不自动', () => {
  const base = { risk: 'low', confidence: 0.95, state: 'pending', toolId: '' };
  const r = shouldAutoAct(base, { canAuto: () => true, minConfidence: 0.7 });
  assert.equal(r.auto, false);
  assert.ok(r.reason.includes('工具'), r.reason);
  const ok = shouldAutoAct({ ...base, toolId: 'goal_add' }, { canAuto: () => true, minConfidence: 0.7 });
  assert.equal(ok.auto, true);
});

// 2026-11-25 复核 B2：propose / markExecuting 现在串行，并发不再丢写、不再双领
await checkAsync('并发 propose：两次同时写，两条提议都在盘上', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fc-serial-'));
  let t = 1000;
  const f = makeForecaster({ dir, now: () => (t += 1), canAuto: () => true, minConfidence: 0.7 });
  await Promise.all([
    f.propose({ items: [{ source: 'calendar', title: '甲', detail: '甲', evidence: '日程 甲' }], toolIdFor: () => 'goal_add' }),
    f.propose({ items: [{ source: 'plan', title: '乙', detail: '乙', evidence: '任务 乙 1/1' }], toolIdFor: () => 'goal_add' }),
  ]);
  const v = await f.view({ limit: 100 });
  const titles = v.items.map((x) => x.title);
  assert.ok(titles.includes('甲') && titles.includes('乙'), `丢写了：${JSON.stringify(titles)}`);
  await rm(dir, { recursive: true, force: true });
});

await checkAsync('并发领同一条：只有一次成功', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fc-claim-'));
  const f = makeForecaster({ dir, now: () => 1000, canAuto: () => true, minConfidence: 0.7 });
  await f.propose({ items: [{ source: 'calendar', title: '会', detail: '会', evidence: '日程 会 start=2026' }], toolIdFor: () => 'goal_add' });
  const id = (await f.view()).items[0].id;
  const [a, b] = await Promise.all([f.markExecuting(id), f.markExecuting(id)]);
  assert.equal([a, b].filter((r) => r.ok).length, 1, `应当只成功一次：${JSON.stringify([a.ok, b.ok])}`);
  await rm(dir, { recursive: true, force: true });
});

// 2026-11-25 复核 B3：保鲜期。积压的旧提议不该在几天后被自动执行
await checkAsync('保鲜期：超过 36h 的 pending 自动提议不再被领走', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fc-ttl-'));
  await mkdir(dir, { recursive: true });
  const nowT = Date.parse('2026-11-25T12:00:00Z');
  const mk = (id, hoursAgo) => ({
    id, source: 'calendar', kind: 'draft_local', risk: 'low', confidence: 0.9, toolId: 'goal_add',
    title: id, detail: '', evidence: '', createdAt: new Date(nowT - hoursAgo * 3600_000).toISOString(),
    state: 'pending', outcome: null, decision: { auto: true, reason: '低风险+高置信+已授权+命中率达标' },
  });
  await writeFile(path.join(dir, 'proposals.json'), JSON.stringify({ version: 1, items: [mk('old', 48), mk('fresh', 2)] }), 'utf8');
  const f = makeForecaster({ dir, now: () => nowT, canAuto: () => true, minConfidence: 0.7 });
  const got = await f.autoCandidates({ limit: 5 });
  assert.deepEqual(got.map((x) => x.id), ['fresh']);
  await rm(dir, { recursive: true, force: true });
});

console.log(`forecast: ${passed} 通过`);
