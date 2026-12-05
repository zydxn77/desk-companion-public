// 晨间简报纯函数 + 编排器单测
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
  collectItems, PRIORITY, buildBriefPrompt, parseBriefText, templateBrief,
  renderEvidence, makeBriefer, dateKey,
} from '../hub/core/brief/index.js';

let passed = 0;
function check(name, fn) { try { fn(); console.log('✅', name); passed++; } catch (e) { console.error('❌', name, e.message); process.exitCode = 1; } }
async function checkAsync(name, fn) { try { await fn(); console.log('✅', name); passed++; } catch (e) { console.error('❌', name, e.message); process.exitCode = 1; } }

const NOW = new Date(2026, 10, 24, 8, 0);

check('空输入 → 无条目', () => {
  assert.equal(collectItems({ now: NOW }).length, 0);
});

check('过期目标排最前，带依据', () => {
  const items = collectItems({
    now: NOW,
    goals: {
      overdue: [{ id: 'g1', title: '交报表', status: 'active', dueAt: '2026-11-20T00:00:00Z' }],
      due: [], active: [],
    },
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].priority, PRIORITY.overdue);
  assert.equal(items[0].source, 'goal');
  assert.ok(items[0].evidence.includes('g1'));
  assert.ok(items[0].detail.includes('交报表'));
});

check('日程只收今天/明天，昨天的不收', () => {
  const items = collectItems({
    now: NOW,
    calendar: [
      { start: new Date(2026, 10, 24, 9, 30), summary: '站会' },
      { start: new Date(2026, 10, 25, 14, 0), summary: '面试' },
      { start: new Date(2026, 10, 22, 10, 0), summary: '旧会' },
    ],
  });
  assert.equal(items.length, 2);
  assert.ok(items.some((i) => i.detail.includes('站会')));
  assert.ok(items.some((i) => i.detail.includes('面试')));
  assert.ok(!items.some((i) => i.detail.includes('旧会')));
});

check('日程支持字符串日期与全天', () => {
  const items = collectItems({
    now: NOW,
    calendar: [{ start: '2026-11-24T00:00:00+08:00', allDay: true, summary: '休假' }],
  });
  assert.equal(items.length, 1);
  assert.ok(items[0].title.includes('全天'));
});

check('任务表只取未完成那一步', () => {
  const items = collectItems({
    now: NOW,
    plan: { title: '写简报', total: 3, done: 1, step: { i: 2, text: '接中枢', status: 'todo' } },
  });
  assert.equal(items.length, 1);
  assert.ok(items[0].detail.includes('接中枢'));
  assert.ok(items[0].evidence.includes('1/3'));
});

check('作息最近一条作背景，不催不判断', () => {
  const items = collectItems({
    now: NOW,
    routine: [{ day: '2026-11-23', summary: '你在 20:00 到 23:00 之间跟我说过话，一共 5 次。' }],
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].source, 'dream');
  assert.equal(items[0].priority, PRIORITY.routine);
});

check('排序：过期目标 < 今天日程 < 任务 < 作息', () => {
  const items = collectItems({
    now: NOW,
    goals: { overdue: [{ id: 'g', title: '目标' }], due: [], active: [] },
    calendar: [{ start: new Date(2026, 10, 24, 9, 0), summary: '会' }],
    plan: { title: '任务', step: { i: 1, text: '做', status: 'todo' } },
    routine: [{ day: '2026-11-23', summary: '你昨天……' }],
  });
  assert.deepEqual(items.map((i) => i.source), ['goal', 'calendar', 'plan', 'dream']);
});

check('buildBriefPrompt 给依据，parseBriefText 去前缀压长度', () => {
  const items = collectItems({ now: NOW, goals: { overdue: [{ id: 'g', title: '目标' }] } });
  const prompt = buildBriefPrompt({ items, now: NOW });
  assert.ok(prompt.includes('依据：'));
  assert.equal(parseBriefText('早上好：\n今天有件事。\n还有一件。'), '今天有件事。\n还有一件。');
  assert.ok(parseBriefText('甲'.repeat(900)).length <= 480);
});

check('templateBrief 无模型时只列真实条目', () => {
  const items = collectItems({ now: NOW, calendar: [{ start: new Date(2026, 10, 24, 9, 0), summary: '站会' }] });
  const text = templateBrief({ items, now: NOW });
  assert.ok(text.includes('站会'));
  assert.ok(text.includes('早上好'));
});

check('renderEvidence 每条带来源与依据', () => {
  const items = collectItems({ now: NOW, goals: { overdue: [{ id: 'g1', title: '目标' }] } });
  const out = renderEvidence(items);
  assert.ok(out.includes('[goal]'));
  assert.ok(out.includes('依据：'));
});

await checkAsync('makeBriefer：落档、幂等、只桌面工具查看、可带依据', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'brief-'));
  const collect = async () => ({ now: NOW, calendar: [{ start: new Date(2026, 10, 24, 9, 0), summary: '站会' }] });
  const briefer = makeBriefer({ dir, now: () => NOW.getTime(), collect, generate: null });

  const r1 = await briefer.run({ day: '2026-11-24' });
  assert.equal(r1.ok, true);
  assert.equal(r1.byModel, false);
  assert.ok(r1.text.includes('站会'));
  const row = JSON.parse(await readFile(path.join(dir, '2026-11-24.json'), 'utf8'));
  assert.equal(row.day, '2026-11-24');
  assert.ok(Array.isArray(row.items));

  const r2 = await briefer.run({ day: '2026-11-24' });
  assert.equal(r2.skipped, 'already');

  const view = await briefer.view();
  assert.ok(view.text.includes('站会'));
  const withEvidence = await briefer.view({ includeEvidence: true });
  assert.ok(withEvidence.text.includes('【依据】'));
  await rm(dir, { recursive: true, force: true });
});

await checkAsync('makeBriefer：空材料跳过，不落空档', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'brief-'));
  const briefer = makeBriefer({ dir, now: () => NOW.getTime(), collect: async () => ({}) });
  const r = await briefer.run({ day: '2026-11-24' });
  assert.equal(r.skipped, 'empty');
  await rm(dir, { recursive: true, force: true });
});

await checkAsync('makeBriefer：模型接上用模型输出，失败退回模板', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'brief-'));
  const collect = async () => ({ calendar: [{ start: new Date(2026, 10, 24, 9, 0), summary: '站会' }] });
  const ok = makeBriefer({ dir, now: () => NOW.getTime(), collect, generate: async () => '早上好，今天九点站会，别忘了。' });
  assert.equal((await ok.run({ day: '2026-11-24' })).byModel, true);
  const bad = makeBriefer({ dir, now: () => NOW.getTime(), collect, generate: async () => { throw new Error('断线'); } });
  const r = await bad.run({ day: '2026-11-24', force: true });
  assert.equal(r.byModel, false);
  assert.ok(r.text.includes('站会'));
  await rm(dir, { recursive: true, force: true });
});

console.log(`brief: ${passed} 通过`);
