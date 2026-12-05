// 团本指挥模块单测：机制档案 CRUD + 判断题 + 解析 + 播报门控。
// 重点：模型回答含糊时不喊（宁可漏报不可误报）、同一机制不连喊、不碰键鼠。
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
  normalizeCue, buildJudgePrompt, parseJudgement, shouldAnnounce,
  renderArchive, makeRaider, DEFAULT_GAP_MS, SAME_CUE_LOCK_MS,
} from '../hub/core/raid/index.js';

let passed = 0;
function check(name, fn) { try { fn(); console.log('✅', name); passed++; } catch (e) { console.error('❌', name, e.message); process.exitCode = 1; } }
async function checkAsync(name, fn) { try { await fn(); console.log('✅', name); passed++; } catch (e) { console.error('❌', name, e.message); process.exitCode = 1; } }

check('normalizeCue：缺 say 用 name，缺 id 自动生成，冷却钳制', () => {
  const c = normalizeCue({ name: '分散', hint: '红圈', cooldownMs: 999999999 }, 123);
  assert.equal(c.name, '分散');
  assert.equal(c.say, '分散');
  assert.equal(c.id, 'cue_123_分散');
  assert.equal(c.cooldownMs, 300000);
  assert.equal(c.enabled, true);
});

check('normalizeCue：enabled=false 保留停用态，超长字段截断', () => {
  const c = normalizeCue({ id: 'x', name: '很长'.repeat(30), say: '话'.repeat(200), hint: '看'.repeat(400), enabled: false });
  assert.equal(c.enabled, false);
  assert.ok(c.name.length <= 24);
  assert.ok(c.say.length <= 120);
  assert.ok(c.hint.length <= 300);
});

check('buildJudgePrompt：列出全部机制，要求只回一个 id 或 NONE', () => {
  const p = buildJudgePrompt({ name: '黑龙', cues: [
    normalizeCue({ id: 'c1', name: '分散', hint: '出现红圈' }),
    normalizeCue({ id: 'c2', name: '集合', hint: '出现蓝光', enabled: false }),
    normalizeCue({ id: 'c3', name: '打断', hint: '读条' }),
  ] });
  assert.ok(p.includes('[c1] 分散'));
  assert.ok(p.includes('[c3] 打断'));
  assert.ok(!p.includes('[c2]'), '停用的机制不该进 prompt');
  assert.ok(p.includes('NONE'));
  assert.ok(p.includes('只输出一个机制 id'));
});

check('buildJudgePrompt：带上 OCR 线索但声明只作参考', () => {
  const p = buildJudgePrompt({ name: 'x', cues: [normalizeCue({ id: 'c1', name: '分散' })] }, { ocr: '危险！快散开' });
  assert.ok(p.includes('危险！快散开'));
  assert.ok(p.includes('只作参考'));
});

check('parseJudgement：完全匹配 id / 名字', () => {
  const cues = [normalizeCue({ id: 'c1', name: '分散' }), normalizeCue({ id: 'c2', name: '集合' })];
  assert.equal(parseJudgement('c1', cues)?.id, 'c1');
  assert.equal(parseJudgement('集合', cues)?.id, 'c2');
});

check('parseJudgement：含糊提到多条时不喊；只有一条时宽松命中', () => {
  const cues = [normalizeCue({ id: 'c1', name: '分散' }), normalizeCue({ id: 'c2', name: '集合' })];
  assert.equal(parseJudgement('分散或者集合？', cues), null, '两条都提到 = 拿不准 = 不喊');
  assert.equal(parseJudgement('看起来是分散吧', cues)?.id, 'c1');
});

check('parseJudgement：NONE / 空 / 停用机制 = 不喊', () => {
  const cues = [normalizeCue({ id: 'c1', name: '分散', enabled: false })];
  assert.equal(parseJudgement('NONE', cues), null);
  assert.equal(parseJudgement('', cues), null);
  assert.equal(parseJudgement('分散', cues), null, '停用的机制不该被喊');
});

check('shouldAnnounce：首次必喊；同一机制锁 30s；不同机制过全局间隔', () => {
  const cue = normalizeCue({ id: 'c1', name: '分散' });
  const t = 1_000_000;
  assert.equal(shouldAnnounce({ cue, now: t, last: null }), true);
  assert.equal(shouldAnnounce({ cue, now: t + 1000, last: { cueId: 'c1', at: t } }), false);
  assert.equal(shouldAnnounce({ cue, now: t + SAME_CUE_LOCK_MS, last: { cueId: 'c1', at: t } }), true);
  const other = normalizeCue({ id: 'c2', name: '集合' });
  assert.equal(shouldAnnounce({ cue: other, now: t + 1000, last: { cueId: 'c1', at: t } }), false);
  assert.equal(shouldAnnounce({ cue: other, now: t + DEFAULT_GAP_MS, last: { cueId: 'c1', at: t } }), true);
});

check('shouldAnnounce：单条机制自己的冷却比全局更严格时按大的算', () => {
  const cue = normalizeCue({ id: 'c1', name: '分散', cooldownMs: 60_000 });
  const t = 1_000_000;
  assert.equal(shouldAnnounce({ cue, now: t + 10_000, last: { cueId: 'c2', at: t } }), false);
  assert.equal(shouldAnnounce({ cue, now: t + 60_000, last: { cueId: 'c2', at: t } }), true);
});

check('renderArchive：每条带 id / 喊什么 / 看什么，可溯源', () => {
  const text = renderArchive({ name: '黑龙', cues: [normalizeCue({ id: 'c1', name: '分散', say: '大家散开', hint: '红圈' })] });
  assert.ok(text.includes('黑龙'));
  assert.ok(text.includes('c1'));
  assert.ok(text.includes('大家散开'));
  assert.ok(text.includes('红圈'));
});

await checkAsync('makeRaider：录/列/读/删一条机制，落盘在独立目录', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'raid-test-'));
  try {
    const r = makeRaider({ dir, now: () => 1000, defaults: { intervalMs: 4321, minGapMs: 2345 } });
    assert.deepEqual(r.runtime, { bossId: '', watching: false, intervalMs: 4321, minGapMs: 2345 });
    assert.equal((await r.addCue({ boss: '黑龙', name: '分散', say: '所有人散开！', hint: '红圈' })).ok, true);
    assert.equal((await r.addCue({ boss: '黑龙', name: '分散', say: '重复' })).ok, false, '重名要挡住');
    const list = await r.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].count, 1);
    const a = await r.load('黑龙');
    assert.equal(a.cues[0].say, '所有人散开！');
    const raw = JSON.parse(await readFile(path.join(dir, '黑龙.json'), 'utf8'));
    assert.equal(raw.cues[0].id, 'cue_1000_分散');
    assert.equal((await r.removeCue({ boss: '黑龙', cue: '分散' })).ok, true);
    assert.equal((await r.load('黑龙')).cues.length, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

await checkAsync('makeRaider：未开启看图时 decide 永远返回 null（默认不擅自盯屏）', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'raid-test-'));
  try {
    const r = makeRaider({ dir, now: () => 1000 });
    await r.addCue({ boss: '黑龙', name: '分散', say: '散开', hint: '红圈' });
    await r.setActive({ boss: '黑龙', watching: false });
    assert.equal(await r.decide({ answer: 'cue_1000_分散' }), null);
    await r.setActive({ boss: '黑龙', watching: true });
    assert.equal((await r.decide({ answer: 'cue_1000_分散' }))?.name, '分散');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

await checkAsync('makeRaider：restore 恢复开关与间隔，重开不用重录', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'raid-test-'));
  try {
    const a = makeRaider({ dir, now: () => 1000 });
    await a.addCue({ boss: '黑龙', name: '分散', say: '散开' });
    await a.setActive({ boss: '黑龙', watching: true, intervalMs: 8000, minGapMs: 9000 });
    const b = makeRaider({ dir, now: () => 1000 });
    await b.restore();
    assert.deepEqual(b.runtime, { bossId: '黑龙', watching: true, intervalMs: 8000, minGapMs: 9000 });
    assert.equal((await b.view()).archive.cues.length, 1, '档案跟着存档一起恢复，不用重录');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

await checkAsync('makeRaider：重入锁防止截图/模型调用堆积', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'raid-test-'));
  try {
    const r = makeRaider({ dir, now: () => 1000 });
    assert.equal(r.beginTick(), true);
    assert.equal(r.beginTick(), false);
    r.endTick();
    assert.equal(r.beginTick(), true);
    r.endTick();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

await checkAsync('makeRaider：prompt 只从当前副本取机制，不含停用的', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'raid-test-'));
  try {
    const r = makeRaider({ dir, now: () => 1000 });
    await r.addCue({ boss: '黑龙', name: '分散', hint: '红圈' });
    await r.addCue({ boss: '黑龙', name: '集合', hint: '蓝光' });
    const a = await r.load('黑龙');
    a.cues[1].enabled = false;
    await r.save(a);
    await r.setActive({ boss: '黑龙' });
    const p = await r.prompt({ ocr: '危险' });
    assert.ok(p.includes('分散'));
    assert.ok(!p.includes('[cue_1000_集合]'));
    assert.ok(p.includes('危险'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

console.log(`raid: ${passed}/15 通过`);
