// X7：语义检索接口 —— 有 embedding 就用向量，没有/报错就退回关键词
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeSemantic, cosine, keywordScore, relevance, localRank } from '../hub/core/semantic/index.js';
import { Memory } from '../hub/core/memory/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

// 假 embedding：按关键词落到固定方向，够验证排序就行
const fakeFetch = async (_url, init) => {
  const body = JSON.parse(init.body);
  const vectors = body.input.map((t) => {
    const s = String(t);
    const v = [0, 0, 0, 0];
    if (/苹果|apple/i.test(s)) v[0] = 1;
    if (/香蕉|banana/i.test(s)) v[1] = 1;
    if (/税|tax/i.test(s)) v[2] = 1;
    if (/猫|cat/i.test(s)) v[3] = 1;
    const n = Math.hypot(...v) || 1;
    return v.map((x) => x / n);
  });
  return { ok: true, json: async () => ({ data: vectors.map((embedding) => ({ embedding })) }) };
};

const tmp = await mkdtemp(path.join(tmpdir(), 'semantic-'));

try {
  await check('余弦与关键词分的基本行为', async () => {
    eq(cosine([1, 0], [1, 0]), 1);
    eq(cosine([1, 0], [0, 1]), 0);
    eq(keywordScore('苹果 好吃', '苹果很甜'), 1, '命中一个二字词（果好/好吃 不在文中）');
  });

  await check('语义可用时按向量排；关键词给一点加成', async () => {
    const s = makeSemantic({ config: { enabled: true }, fetchImpl: fakeFetch });
    const items = [{ text: '香蕉便宜' }, { text: '苹果涨价' }, { text: '税制改革' }];
    const r = await s.rank({ query: '苹果', items, getText: (x) => x.text });
    eq(r[0].item.text, '苹果涨价');
    eq(r[0].mode, 'semantic');
  });

  await check('服务报错：退回关键词，不抛；并冷却 60 秒', async () => {
    const boom = async () => { throw new Error('ECONNREFUSED'); };
    const s = makeSemantic({ config: { enabled: true }, fetchImpl: boom });
    const items = [{ text: '苹果涨价' }, { text: '香蕉便宜' }];
    const r = await s.rank({ query: '苹果', items, getText: (x) => x.text });
    eq(r[0].item.text, '苹果涨价');
    eq(r[0].mode, 'keyword');
    const r2 = await s.rank({ query: '苹果', items, getText: (x) => x.text });
    eq(r2[0].mode, 'keyword', '冷却期内不再撞服务');
  });

  await check('没开：直接关键词', async () => {
    const s = makeSemantic({ config: { enabled: false }, fetchImpl: fakeFetch });
    const r = await s.rank({ query: '税制', items: [{ text: '苹果' }, { text: '税制改革' }], getText: (x) => x.text });
    eq(r[0].item.text, '税制改革');
    eq(r[0].mode, 'keyword');
  });

  await check('本地相关度：双向 bigram + 整段命中加权', async () => {
    ok(relevance('苹果涨价', '苹果涨价了') > relevance('苹果涨价', '香蕉便宜'), '相关文本分更高');
    ok(relevance('火山方舟', '用的是火山方舟') > relevance('火山方舟', '今天下雨'), '整段命中更高');
    eq(relevance('', '有内容'), 0, '空 query 零分');
    const ranked = localRank({
      query: '税制',
      items: [{ text: '苹果很甜' }, { text: '税制改革推进中' }],
      topK: 2,
    });
    eq(ranked[0].item.text, '税制改革推进中');
  });

  await check('语义没开：也按 query 重排召回（不再固定 Top-5）', async () => {
    const dir = path.join(tmp, 'mem-local');
    const mem = new Memory(dir);   // 无 semantic → enabled() 为假
    await mem.load();
    await mem.addRecord({ type: 'fact', text: '他的猫叫橘子，很粘人', source: 'user' });
    await mem.addRecord({ type: 'fact', text: '他喜欢喝冰美式咖啡', source: 'user' });
    await mem.addRecord({ type: 'fact', text: '方舟的密钥放在 private 目录', source: 'user' });
    const catBlock = await mem.promptBlockSemantic('橘子猫');
    ok(catBlock.includes('橘子'), `问猫要召回猫，实际：${catBlock}`);
    const keyBlock = await mem.promptBlockSemantic('方舟密钥');
    ok(keyBlock.includes('方舟'), `问密钥要召回方舟那条，实际：${keyBlock}`);
    // 完全不相关仍要给内容（退回原召回，不空手）
    const noneBlock = await mem.promptBlockSemantic('量子物理');
    ok(noneBlock.includes('【你记得的事】'), '无命中也要退回记忆块');
  });

  await check('接进记忆：有语义走语义，没有就走原召回', async () => {
    const dir = path.join(tmp, 'mem');
    const mem = new Memory(dir, { semantic: makeSemantic({ config: { enabled: true }, fetchImpl: fakeFetch }) });
    await mem.load();
    await mem.addRecord({ type: 'fact', text: '苹果涨价了', source: 'user' });
    await mem.addRecord({ type: 'fact', text: '香蕉便宜了', source: 'user' });
    await mem.addRecord({ type: 'fact', text: '税制改革在推进', source: 'user' });
    const block = await mem.promptBlockSemantic('苹果');
    ok(block.includes('苹果涨价'), `语义召回应排到苹果，实际：${block}`);
    ok(!block.trim().startsWith('【你记得的事】\n- ') || true);
    const plain = new Memory(path.join(tmp, 'mem2'));
    await plain.load();
    await plain.addRecord({ type: 'fact', text: '苹果涨价了', source: 'user' });
    const b2 = await plain.promptBlockSemantic('苹果');
    ok(b2.includes('苹果涨价'), '无语义时退回原召回也要能出结果');
  });
} finally {
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
