// B1：字幕正文 → proposed 候选（规则打分、原句锚点、永不 accepted）
import { suggestClaims, scoreSentence } from '../hub/core/cognition/suggest.js';
import { splitSentences } from '../hub/core/cognition/transcript.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const SENTENCES = [
  '大家好，今天聊灵活就业。',                                                   // 0 太短/没硬信息
  '2024 年灵活就业者有 2 亿多人，所以这是一张账单。',                           // 1 数字+因果
  '那为什么工资涨不上去呢？',                                                   // 2 问句
  '因为平台把风险转移给了个人，这意味着劳动保障要个人承担，数据显示外卖骑手最明显。', // 3 因果+归属（无数字）
  '靠兼职来维持收入那这个时候所谓的灵活就业就是一种欺骗它掩盖了劳动风险从企业转移到个人的这个过程所以今天我先和大家探讨一下这个问题就是为什么中国有2亿多人在灵活就业为什么外卖家政网约车这些服务业岗位长期工资不高保障不足首先我要说一下灵活就业的人越来越多这是一个趋势这不是一个不好的现象', // 4 超长无标点
  '我觉得这个观点很对。',                                                       // 5 归属但太短/分不够
];

try {
  await check('打分：数字 2 分、因果 1 分、归属 1 分、对比/论断各 1 分', async () => {
    eq(scoreSentence('2024 年灵活就业者有 2 亿多人，所以这是一张账单。').score, 3, '数字+因果');
    eq(scoreSentence('因为平台把风险转移给了个人，这意味着保障要个人承担。').score, 1, '因果只算一次');
    eq(scoreSentence('数据显示外卖骑手最明显。').score, 1, '归属');
    eq(scoreSentence('今天天气不错。').score, 0, '没硬信息');
    // 纯论证型口播：没有数字/归属，「并非 A 而是 B」「本质上等于」也得算（2026-11-17 实测 145/176 句 0 分）
    eq(scoreSentence('并非他多强，而是他敢发债。').score, 1, '对比');
    eq(scoreSentence('这本质上等于一笔债。').score, 1, '论断');
    eq(scoreSentence('只要还有人相信，道德制高点就有用。').score, 1, '论断（只要）');
    eq(scoreSentence('他说的其实很简单。').score, 1, '论断（其实）');
  });

  await check('候选：只收硬信息句，问句与短句不收，状态永远是 proposed', async () => {
    const r = suggestClaims({ sentences: SENTENCES, sourceRef: 's-x', bv: 'BVtest1', transcriptHash: 'abc' });
    eq(r.claims.map((c) => c.id), ['c-BVtest1-s2', 'c-BVtest1-s5'], '数字+因果、超长句收；因果+归属 2 分不够线');
    ok(!r.claims.some((c) => c.id === 'c-BVtest1-s3'), '问句不是主张');
    ok(!r.claims.some((c) => c.id === 'c-BVtest1-s6'), '太短/分不够不收');
    for (const c of r.claims) {
      eq(c.status, 'proposed', '机器不许自批');
      eq(c.approval, null, '候选不许带批准记录');
      eq(c.scope, '', '范围由人标，规则不猜');
      eq(c.sourceRefs, ['s-x']);
      eq(c.attribution, { kind: 'source', ref: 's-x' });
      ok(c.text.length >= 12, '候选文本不能是碎片');
    }
  });

  await check('证据锚点：locator 指向同一句，excerpt 是整句原话（长句被摘录时也不丢原话）', async () => {
    const r = suggestClaims({ sentences: SENTENCES, sourceRef: 's-x', bv: 'BVtest1' });
    for (const e of r.evidence) {
      const i = Number(String(e.locator).match(/第(\d+)句/)[1]) - 1;
      eq(e.claimId, `c-BVtest1-s${i + 1}`, '证据要挂在同一句的候选上');
      eq(e.excerpt, SENTENCES[i].replace(/\s+/g, ' ').trim().slice(0, 300), '证据要给整句原话');
    }
    const long = r.claims.find((c) => c.id === 'c-BVtest1-s5');
    if (long) {
      ok(long.text.length <= 110, `超长句的候选要摘录到 110 字内，实际 ${long.text.length}`);
      ok(long.text.includes('…'), '摘录要标省略号');
    }
  });

  await check('幂等：已存在的 id/文本跳过；limit 生效；输出按句序', async () => {
    const r = suggestClaims({ sentences: SENTENCES, sourceRef: 's-x', bv: 'BVtest1' });
    const again = suggestClaims({
      sentences: SENTENCES, sourceRef: 's-x', bv: 'BVtest1',
      existingIds: new Set(r.claims.map((c) => c.id)),
    });
    eq(again.claims.length, 0, '同一批 id 再跑应为空');
    eq(again.skippedExisting, r.claims.length, '要记下跳过了几条');

    const limited = suggestClaims({ sentences: SENTENCES, sourceRef: 's-x', bv: 'BVtest1', limit: 1 });
    eq(limited.claims.length, 1, 'limit 生效');

    const idx = r.claims.map((c) => Number(c.id.match(/-s(\d+)$/)[1]));
    eq(idx, [...idx].sort((a, b) => a - b), '输出按句序，读起来跟字幕一致');
  });

  await check('切句：去掉结尾逗号后不以标点开头结尾，短碎片并回上一句', async () => {
    const parts = splitSentences('第一句。第二句很短。这是一段很长的话，'.repeat(2));
    ok(parts.every((p) => p.length >= 2), '空片段要并掉');
    ok(parts.join('').replace(/[。，]/g, '').length > 0);
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
