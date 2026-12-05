// 睡眠整理：作息统计只认真实时间戳、不编造；档案幂等；上下文只桌面；坏数据不拖垮。
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  dateKey, bucketOfHour, summarizeDay, patternNotes, templateSummary,
  buildRoutinePrompt, parseRoutineText, buildRoutineBlock, makeDreamer,
} from '../hub/core/dream/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

// 造一天的发言（本地时间）；ts 用 ISO（带时区），summarizeDay 内部转本地小时
const at = (y, mo, d, h, mi = 0) => new Date(y, mo - 1, d, h, mi).toISOString();
const mk = (h, mi, role = 'user', channel = 'desktop', day = [2026, 11, 24]) => ({
  ts: at(day[0], day[1], day[2], h, mi), role, channel, text: `话 ${h}:${mi}`,
});

await check('时段划分覆盖全天，非法值空串', () => {
  eq(bucketOfHour(3), '凌晨'); eq(bucketOfHour(7), '早上'); eq(bucketOfHour(10), '上午');
  eq(bucketOfHour(13), '中午'); eq(bucketOfHour(16), '下午'); eq(bucketOfHour(20), '晚上');
  eq(bucketOfHour(23), '深夜'); eq(bucketOfHour(24), ''); eq(bucketOfHour('x'), '');
});

await check('只数他的发言、只算当天；最早最晚/峰值/时段统计正确', () => {
  const rows = [
    mk(9, 10), mk(9, 40), mk(14, 5), mk(20, 30), mk(23, 15),
    mk(1, 0, 'assistant'),                       // 助理的不算
    mk(8, 0, 'user', 'desktop', [2026, 11, 23]), // 别天的算
  ];
  const s = summarizeDay({ rows, day: '2026-11-24' });
  eq(s.count, 5, '只数当天 user 5 条');
  eq(s.firstAt, '09:10'); eq(s.lastAt, '23:15');
  eq(s.peakHour, 9); eq(s.peakBucket, '上午');
  eq(s.buckets['上午'], 2); eq(s.buckets['深夜'], 1); eq(s.buckets['下午'], 1);
  eq(s.channels.desktop, 5);
  ok(s.enough && s.confidence === 'medium');
  ok(s.spanMinutes > 840 && s.spanMinutes < 850, `跨度约 845 分，实际 ${s.spanMinutes}`);
});

await check('材料不足不够写；置信分档', () => {
  const rows = [mk(9, 0), mk(10, 0)];
  const s = summarizeDay({ rows, day: '2026-11-24' });
  ok(!s.enough, '2 条不该写');
  const many = Array.from({ length: 12 }, (_, i) => mk(8 + (i % 12), i));
  eq(summarizeDay({ rows: many, day: '2026-11-24' }).confidence, 'high');
});

await check('规律句子只说数字能支持的，不编造', () => {
  const rows = [mk(2, 0), mk(3, 0), mk(23, 0), mk(23, 30), mk(20, 0)];
  const s = summarizeDay({ rows, day: '2026-11-24' });
  const notes = patternNotes(s);
  ok(notes.some((n) => n.includes('深夜')), '应指出深夜还在说话');
  ok(notes.some((n) => n.includes('凌晨')), '应指出凌晨也醒着');
  ok(notes.every((n) => !/开心|难过|加班|心情/.test(n)), '不许编造事件或心情');
});

await check('模板兜底与 prompt：只喂统计，不许加戏', () => {
  const rows = [mk(9, 0), mk(20, 0), mk(23, 0)];
  const s = summarizeDay({ rows, day: '2026-11-24' });
  const t = templateSummary(s);
  ok(t.includes('09:00') && t.includes('23:00') && t.includes('3 次'), `模板含真实数字：${t}`);
  const p = buildRoutinePrompt({ day: '2026-11-24', stats: s, summary: t });
  ok(p.includes('不许编'), '提示词要有防编造约束');
  ok(p.includes('晚上') && p.includes('深夜'), '提示词带上活跃时段');
});

await check('解析模型输出：取首行、去前缀引号、限长', () => {
  eq(parseRoutineText('总结：你昨晚聊到挺晚。\n多余的话'), '你昨晚聊到挺晚。');
  eq(parseRoutineText('「你上午挺安静的。」'), '你上午挺安静的。');
  ok(parseRoutineText('长'.repeat(300)).length <= 200);
  eq(parseRoutineText('   '), '');
});

await check('上下文块：按日排序、最多 7 天、限长、只摘要', () => {
  const days = Array.from({ length: 9 }, (_, i) => ({ day: `2026-11-${String(i + 1).padStart(2, '0')}`, summary: `第${i + 1}天的话` }));
  const b = buildRoutineBlock({ days, maxChars: 300 });
  ok(b.includes('第3天'), '09 天里取最近 7 天，应含第3天');
  ok(!b.includes('第1天'), '第1天该被挤掉');
  ok(b.length <= 310, `限长，实际 ${b.length}`);
  eq(buildRoutineBlock({ days: [{ day: '2026-11-24' }] }), '', '没摘要的不进上下文');
});

// —— 编排器落盘 ——
const dir = await mkdtemp(path.join(tmpdir(), 'dream-test-'));
const logPath = path.join(dir, 'chat.jsonl');
const noise = await mkdtemp(path.join(tmpdir(), 'dream-log-'));
const generate = async ({ prompt }) => `模型：${/最多话的时段：(\S+)/.exec(prompt)?.[1] ?? 'x'}话多。`;

try {
  await writeFile(logPath, [
    JSON.stringify(mk(9, 0)), JSON.stringify(mk(9, 30)),
    JSON.stringify(mk(20, 0)), JSON.stringify(mk(23, 0)),
    JSON.stringify(mk(9, 0, 'assistant')),
  ].join('\n'), 'utf8');

  await check('run：落日档 + latest 快照，摘要可来自模型', async () => {
    const d = makeDreamer({ dir: path.join(dir, 'a'), logPath, generate, now: () => at(2026, 11, 25, 0, 20) && Date.parse(at(2026, 11, 25, 0, 20)) });
    const r = await d.run({ day: '2026-11-24' });
    ok(r.ok && r.byModel, `应成功且走模型：${JSON.stringify(r)}`);
    const row = JSON.parse(await readFile(path.join(dir, 'a', '2026-11-24.json'), 'utf8'));
    eq(row.day, '2026-11-24'); eq(row.signals.count, 4); ok(row.summary.length > 0);
    const latest = JSON.parse(await readFile(path.join(dir, 'a', 'latest.json'), 'utf8'));
    eq(latest.days.length, 1); eq(latest.days[0].day, '2026-11-24');
  });

  await check('幂等：同一天已有不覆盖', async () => {
    const d = makeDreamer({ dir: path.join(dir, 'a'), logPath, generate });
    const r = await d.run({ day: '2026-11-24' });
    ok(r.skipped === 'already', `应跳过：${JSON.stringify(r)}`);
  });

  await check('模型没接上 → 模板句仍落档；材料不够 → 跳过不落盘', async () => {
    const d2 = makeDreamer({ dir: path.join(dir, 'b'), logPath, generate: null });
    const r = await d2.run({ day: '2026-11-24' });
    ok(r.ok && !r.byModel && r.summary.includes('09:00'), `模板兜底：${JSON.stringify(r)}`);
    const fewLog = path.join(noise, 'few.jsonl');
    await writeFile(fewLog, JSON.stringify(mk(9, 0)) + '\n', 'utf8');
    const d3 = makeDreamer({ dir: path.join(dir, 'c'), logPath: fewLog, generate });
    const r3 = await d3.run({ day: '2026-11-24' });
    ok(r3.skipped === 'few', `材料少应跳过：${JSON.stringify(r3)}`);
    let exists = true; try { await readFile(path.join(dir, 'c', '2026-11-24.json')); } catch { exists = false; }
    ok(!exists, '跳过的那天不该有档案');
  });

  await check('上下文只桌面：QQ 不给；坏档跳过不拖垮', async () => {
    const d = makeDreamer({ dir: path.join(dir, 'a'), logPath, generate });
    ok((await d.contextBlock({ channel: 'desktop' })).includes('他的作息'));
    eq(await d.contextBlock({ channel: 'qq:private:1' }), '');
    await writeFile(path.join(dir, 'a', '2026-11-22.json'), '{坏档', 'utf8');
    const rows = await d.recent({ days: 3 });
    ok(rows.every((r) => r.summary), `坏档应跳过，实际 ${rows.length} 条`);
  });
} finally {
  await rm(dir, { recursive: true, force: true }).catch(() => {});
  await rm(noise, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
