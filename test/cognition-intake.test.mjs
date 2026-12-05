// B1 入口收口：一条 BV → 候选包（找文稿、元信息、Source、proposed 候选）
import { mkdtemp, rm, writeFile, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createCognitiveAdapter } from '../hub/core/cognition/index.js';
import {
  parseBv, pickTranscript, stripTimestamps, buildIntakePackage,
  cueLines, sentencesFromCues, sentencesFromTranscript,
} from '../hub/core/cognition/intake.js';
import { splitSentences } from '../hub/core/cognition/transcript.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const tmp = await mkdtemp(path.join(tmpdir(), 'cog-intake-'));
const BV = 'BV1test00001';
const SENTENCES = [
  '这条视频说，2024 年灵活就业者有 2 亿多人，所以这是一张账单。',
  '我的结论是：平台把风险转移给了个人，这意味着劳动保障要个人承担。',
  '今天天气不错，随便聊聊。',
];
const transcriptText = `${SENTENCES.join('')}\n`;

try {
  await check('BV 解析：号、链接都认；认不出要报错', async () => {
    eq(parseBv('BV1DVHA62EpB'), 'BV1DVHA62EpB');
    eq(parseBv('https://www.bilibili.com/video/BV1DVHA62EpB/?spm_id_from=333'), 'BV1DVHA62EpB');
    let err = null;
    try { parseBv('https://example.com/x'); } catch (e) { err = e; }
    ok(err && /认不出 BV/.test(err.message), '要明确报错');
  });

  await check('文稿：直读 <BV>-文字稿.txt；退回 <BV>*.txt；指定优先；没有返回 null', async () => {
    const dir = path.join(tmp, 'm1');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `${BV}-文字稿.txt`), transcriptText, 'utf8');
    const r = await pickTranscript({ dir, bv: BV });
    ok(r && r.text.includes('2 亿多人'), '要读到正文');
    eq((await pickTranscript({ dir, bv: 'BV1none00000' })), null, '没有就是 null');

    const dir2 = path.join(tmp, 'm2');
    await mkdir(dir2, { recursive: true });
    await writeFile(path.join(dir2, `${BV}-plain.txt`), transcriptText, 'utf8');
    const r2 = await pickTranscript({ dir: dir2, bv: BV });
    ok(r2 && r2.file.endsWith(`${BV}-plain.txt`), '要能退回同前缀的 txt');

    const explicit = path.join(dir2, `${BV}-plain.txt`);
    const r3 = await pickTranscript({ dir: dir2, bv: BV, explicit });
    eq(r3.file, path.resolve(explicit), '显式指定优先');
  });

  await check('官方字幕去时间戳：保留正文，去掉 [mm:ss] / 序号 / SRT 时间轴', async () => {
    const srtish = [
      '1', '00:00:01,000 --> 00:00:03,500', '[00:01] 第一句话。',
      '2', '00:00:03,500 --> 00:00:06,000', '[00:03] 第二句话。',
    ].join('\n');
    eq(stripTimestamps(srtish), '第一句话。\n第二句话。');
  });

  await check('官方字幕：去页眉/时间戳；短 cue 合并成句，证据定位到 cue 区间', async () => {
    const subs = [
      '标题不该进正文',
      'UP主  BV1test00001  600s',
      '[00:01] 最近有一个理论很火',
      '[00:03] 它由某位大佬提出',
      '[00:06] 说是可以用道德来记账',
      '[00:09] 这就意味着人人都在放贷',
      '[00:12] 而女人手里的债权只是纸面富贵',
      '[00:15] 数据显示九成的人没看懂',
    ].join('\n');
    const cues = cueLines(subs, { title: '标题不该进正文' });
    eq(cues.length, 6, '标题/UP/时长行要去掉');
    ok(!cues.some((c) => c.includes('00:01')), '时间戳要去掉');

    const merged = sentencesFromCues(subs, { target: 20, title: '标题不该进正文' });
    ok(merged.sentences.length >= 3, `要合并成句，实际 ${merged.sentences.length}`);
    eq(merged.sentences.length, merged.locators.length, '句与定位一一对应');
    ok(merged.locators.every((l) => /^字幕 第\d+(–\d+)?句$/.test(l)), `定位要能指回 cue：${merged.locators}`);
    ok(merged.sentences.every((s) => s.length <= 100), '单句不许超 100 字');
  });

  await check('切法选择：ASR 一段走 splitSentences；多行短 cue 走合并', async () => {
    const asr = '这是一段很长的口播，没有句号，只有逗号，一路说下去，说了很多很多内容，还带数字 2024 年和 2 亿人，所以可以切出句子。';
    const a = sentencesFromTranscript(asr, { splitSentences });
    eq(a.sentences.length, 1, 'ASR 单行按标点切');
    eq(a.locators, ['字幕 第1句']);

    const cues = ['一句短话', '两句短话', '三句短话', '四句短话', '五句短话'].join('\n');
    const b = sentencesFromTranscript(cues, { splitSentences });
    ok(b.locators.every((l) => l.startsWith('字幕 第')), 'cue 模式也要定位');
  });

  await check('组包：locators 传给证据；一条都够不到线时按 2 分放宽并标 relaxed', async () => {
    const built = buildIntakePackage({
      bv: BV, meta: {}, sentences: ['这条只有数字 95% 的句子。'], locators: ['字幕 第3–5句'],
      existing: { sources: [], claims: [], evidence: [] },
    });
    eq(built.package.evidence[0].locator, '字幕 第3–5句', '证据用传进来的定位');
    ok(built.relaxed, '0 条够线要放宽');
    ok(built.findings.taken >= 1, '放宽后才能出候选');
  });

  await check('组包：新来源低信任；候选全 proposed；证据锚到原句', async () => {
    const built = buildIntakePackage({
      bv: BV,
      meta: { title: '标题', author: 'UP', publishedAt: '2026-01-01' },
      transcript: { file: 'C:/x.txt', hash: 'abcd' },
      sentences: SENTENCES,
      existing: { sources: [], claims: [], evidence: [] },
      limit: 5,
    });
    eq(built.package.sources.length, 1, '没有来源要建一个');
    const src = built.package.sources[0];
    eq([src.ref, src.title, src.author, src.publishedAt, src.trustLevel], [BV, '标题', 'UP', '2026-01-01', 'low']);
    ok(src.id.startsWith('src_'), '来源 id 按 kind+ref 派生');
    ok(built.findings.taken >= 1, '至少一条候选');
    for (const c of built.package.claims) {
      eq(c.status, 'proposed');
      eq(c.approval, null);
      eq(c.scope, '');
      eq(c.sourceRefs, [src.id]);
    }
    for (const e of built.package.evidence) {
      ok(e.locator.startsWith('字幕 第'), '证据要能定位到句号');
      ok(e.claimId.startsWith('c-'), '证据挂在候选上');
    }
  });

  await check('组包：来源已存在就不重复写；已有 id 跳过', async () => {
    const src = { id: 's1', kind: 'video', ref: BV, title: 'T', author: 'A', trustLevel: 'low' };
    const existingClaim = { id: `c-${BV}-s1`, text: SENTENCES[0] };
    const built = buildIntakePackage({
      bv: BV, meta: {}, sentences: SENTENCES,
      existing: { sources: [src], claims: [existingClaim], evidence: [] },
    });
    eq(built.package.sources, [], '来源别重复写');
    eq(built.sourceRef, 's1');
    ok(!built.package.claims.some((c) => c.id === existingClaim.id), '同 id 要跳过');
  });

  await check('CLI：不 --apply 只出包；--apply 只写 proposed（真图不动）', async () => {
    const material = path.join(tmp, 'm3');
    const data = path.join(tmp, 'data');
    await mkdir(material, { recursive: true });
    await mkdir(path.join(data, 'cognition'), { recursive: true });
    await writeFile(path.join(material, `${BV}-文字稿.txt`), transcriptText, 'utf8');
    const out = path.join(tmp, 'pkg.json');
    const cli = path.join(root, 'tools', 'cog-intake.mjs');

    const dry = spawnSync(process.execPath, [cli, BV, '--dir', material, '--data', data, '--out', out,
      '--title', 'T', '--author', 'A', '--date', '2026-01-01', '--json'], { encoding: 'utf8', cwd: root });
    eq(dry.status, 0, `CLI 应成功：${dry.stderr}`);
    const pkg = JSON.parse(await readFile(out, 'utf8'));
    ok(pkg.claims.length >= 1 && pkg.claims.every((c) => c.status === 'proposed'), '包里全是 proposed');

    const cog0 = createCognitiveAdapter({ dataDir: data });
    await cog0.reload();
    eq(cog0.health().claims, 0, '不 --apply 不许写图');

    const applied = spawnSync(process.execPath, [cli, BV, '--dir', material, '--data', data, '--out', out,
      '--title', 'T', '--author', 'A', '--date', '2026-01-01', '--apply', '--json'], { encoding: 'utf8', cwd: root });
    eq(applied.status, 0, `CLI --apply 应成功：${applied.stderr}`);
    const cog = createCognitiveAdapter({ dataDir: data });
    await cog.reload();
    eq(cog.health().claims, pkg.claims.length, '只写候选条数');
    eq(cog.health().sources, 1, '来源写一条');
    ok(cog.listClaims().every((c) => c.status === 'proposed' && c.approval === null), 'CLI 不许批 accepted');
  });
} finally {
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
