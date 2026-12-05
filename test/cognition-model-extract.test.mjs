// B1 模型版：行号协议、解析校验、分组、入库包（不联网）
import {
  buildUnits, chunkUnits, buildPrompt, parseCandidates, dedupeCandidates,
  buildThemePrompt, parseThemes, buildAssignPrompt, parseAssignments, buildPackage, END_THINK,
} from '../hub/core/cognition/model-extract.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const CUES = [
  '最近在性别舆论场有个理论火了',
  '那便是著名的道德资产论',
  '这个理论由某贴吧大佬在今年早些时候所创',
  '这套理论之所以能火出圈得益于其解释力',
  '它能用一套账本逻辑解释看似违背常理的事',
  '女频作品里报仇点到为止报恩家破人亡',
  '这不是作者心软而是舍不得核销道德资产',
  '只要仇人活着受害者身份就永远有效',
].join('\n');

const UNITS = buildUnits(CUES);

try {
  await check('buildUnits：多行短句按 cue 切；ASR 一段按标点切', async () => {
  eq(UNITS.length, 8);
  eq(UNITS[0].i, 1);
  const asr = buildUnits('第一句话。第二句话很长，里面有逗号，还有数字 2024 年和 2 亿人，所以能切开。');
  ok(asr.length >= 2, `ASR 要按标点切，实际 ${asr.length}`);
});

await check('chunkUnits 与 buildPrompt：块内带行号、ChatML、结束思考标记', async () => {
  const chunks = chunkUnits(UNITS, 3);
  eq(chunks.map((c) => c.length), [3, 3, 2]);
  const p = buildPrompt(chunks[0], { maxItems: 2 });
  ok(p.includes('1| 最近在性别舆论场有个理论火了'), '要有行号');
  ok(p.includes('<|im_start|>user') && p.includes('<|im_end|>'), 'ChatML 封套');
  ok(p.includes(END_THINK), '要能截断思考');
  ok(p.includes('0-2 条'), '条数上限');
});

await check('parseCandidates：合法 JSON、代码块、思考前缀都能解析', async () => {
  const good = JSON.stringify([{ lines: [3, 4], text: '道德资产论由某贴吧大佬所创，解释力强。' }]);
  eq(parseCandidates(good, { units: UNITS }).candidates.length, 1);
  eq(parseCandidates('```json\n' + good + '\n```', { units: UNITS }).candidates.length, 1);
  eq(parseCandidates('<think>乱七八糟 [1,2]</think>' + END_THINK + good, { units: UNITS }).candidates.length, 1);
});

await check('parseCandidates：越界、倒序、太短、数字对不上、重复区间都要丢', async () => {
  const bad = JSON.stringify([
    { lines: [0, 2], text: '越界行号' },
    { lines: [5, 3], text: '倒序行号' },
    { lines: [1, 2], text: '短' },
    { lines: [1, 2], text: '这条声称有 95% 的人相信。' },
    { lines: [1, 2], text: '最近在性别舆论场有个理论火了，那便是道德资产论。' },
    { lines: [1, 2], text: '最近在性别舆论场有个理论火了，那便是道德资产论。' },
  ]);
  const r = parseCandidates(bad, { units: UNITS });
  eq(r.candidates.length, 1, '只有一条合法');
  eq(r.dropped, 5);
  eq(r.candidates[0].quote, UNITS[0].text + UNITS[1].text, 'quote 按行号取原文');
});

await check('dedupe：同区间/同文本只留一条', async () => {
  const list = [
    { lines: [1, 2], text: 'a'.repeat(20) },
    { lines: [1, 2], text: 'b'.repeat(20) },
    { lines: [3, 4], text: 'a'.repeat(20) },
  ];
  eq(dedupeCandidates(list).length, 1, '同区间与同文本都只留一条');
});

await check('分组：主题词解析 + 逐条归组，重复/漏项/乱造都退回 null', async () => {
  eq(parseThemes('人口\n制度\n经济\n叙事'), ['人口', '制度', '经济', '叙事']);
  eq(parseThemes('1. 人口\n2. 制度\n- 经济\n叙事'), ['人口', '制度', '经济', '叙事'], '序号要去掉');
  eq(parseThemes('一个词'), null, '主题太少要拒');
  const themes = ['人口', '制度', '经济'];
  const groups = parseAssignments('1|人口\n2|制度\n3|经济\n4|人口', 4, themes);
  eq(groups.length, 3);
  eq(groups[0], { label: '人口', items: [1, 4] });
  eq(parseAssignments('1|人口\n2|人口\n3|制度', 4, themes), null, '漏项要拒');
  eq(parseAssignments('1|人口\n1|制度\n2|人口\n3|经济\n4|制度', 4, themes), null, '重复要拒');
  eq(parseAssignments('1|瞎编\n2|人口\n3|制度\n4|经济', 4, themes), null, '乱造主题要拒');
  ok(buildThemePrompt([{ text: 'x' }]).includes(END_THINK), '主题调用也要截断思考');
  ok(buildAssignPrompt([{ text: 'x' }], themes).includes('只许用原词'), '归组要用原词');
});

await check('buildPackage：proposed、证据=原句、定位=行号区间', async () => {
  const pkg = buildPackage({
    bv: 'BVtest00001', sourceRef: 's1', hash: 'h',
    candidates: [{ lines: [3, 4], text: '一句完整的观点，里面有 2024 年。', quote: '原文 2024 年' }],
    scope: '测试',
  });
  eq(pkg.claims[0].status, 'proposed');
  eq(pkg.claims[0].approval, null);
  eq(pkg.claims[0].scope, '测试');
  eq(pkg.claims[0].sourceRefs, ['s1']);
  eq(pkg.evidence[0].locator, '字幕 第3–4句');
  eq(pkg.evidence[0].excerpt, '原文 2024 年');
  eq(pkg.evidence[0].claimId, pkg.claims[0].id);
});

} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
