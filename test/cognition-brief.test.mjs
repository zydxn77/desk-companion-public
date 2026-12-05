// A-出口：判断材料（brief）、判断留痕（trace）、上下文里的证据与信任级
import { mkdtemp, rm, writeFile, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCognitiveAdapter } from '../hub/core/cognition/index.js';
import { buildBrief } from '../hub/core/cognition/brief.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const tmp = await mkdtemp(path.join(tmpdir(), 'cog-brief-'));
const dataDir = path.join(tmp, 'data');
await mkdir(path.join(dataDir, 'cognition'), { recursive: true });
const file = path.join(dataDir, 'cognition', 'graph.jsonl');
const claim = (id, text, extra = {}) => ({
  id, text, source: { kind: 'web', ref: 'BV1' }, sourceRefs: ['s1'],
  attribution: { kind: 'source', ref: 's1' }, stance: 'asserts', scope: '中国·税制',
  status: 'accepted', approval: { by: 'user', mode: 'batch', reason: 'test', at: '2026-11-17' },
  confidence: 0.8, memoryRefs: [], contextScope: [], createdAt: 1, invalidatedAt: null, ...extra,
});
await writeFile(file, [
  JSON.stringify({ kind: 'source', at: 1, source: { id: 's1', kind: 'video', ref: 'BV1', title: '信托与税', author: '内部看美国', publishedAt: '2026-08-05', trustLevel: 'low', meta: {} } }),
  JSON.stringify({ kind: 'claim', at: 2, claim: claim('c1', '税制要从累退走向累进，资本利得才是关键') }),
  JSON.stringify({ kind: 'claim', at: 3, claim: claim('c2', '税制与社保的联动要一起看', { approval: null }) }),   // 没批准记录 → 未审
  JSON.stringify({ kind: 'evidence', at: 4, evidence: { id: 'e1', claimId: 'c1', kind: 'web', ref: 'BV1', sourceRef: 's1', locator: '字幕 第5句', excerpt: '这里的原话是税制要从累退走向累进', contentHash: 'h', valid: true, createdAt: 4 } }),
  JSON.stringify({ kind: 'evidence', at: 5, evidence: { id: 'e2', claimId: 'c2', kind: 'web', ref: 'BV1', sourceRef: 's1', locator: '简介', excerpt: '简介里的转述', contentHash: 'h', valid: true, createdAt: 5 } }),
  JSON.stringify({ kind: 'relation', at: 6, relation: { id: 'r1', from: 'c1', to: 'c2', type: 'SUPPORTS', status: 'confirmed', evidenceRefs: [], confidence: 0.7, createdAt: 6, invalidatedAt: null } }),
  JSON.stringify({ kind: 'relation', at: 7, relation: { id: 'r2', from: 'c1', to: 'c2', type: 'CONTRADICTS', status: 'unresolved', scopeNote: '场景不同', evidenceRefs: [], confidence: 0.4, createdAt: 7, invalidatedAt: null } }),
].join('\n') + '\n', 'utf8');

try {
  const cog = createCognitiveAdapter({ dataDir });
  await cog.reload();

  await check('contextBlock：带信任级、未审标记、首条原句，按行裁不切半句', async () => {
    const block = cog.contextBlock({ query: '累进税制', maxChars: 400 });
    ok(block.includes('别人的话'), '要标明不是她的立场');
    ok(block.includes('[低]'), '要带信任级');
    ok(block.includes('（原句：'), '第一条要带字幕原句');
    ok(block.includes('·未审'), '没有批准记录的要标未审');
    ok(block.includes('累进'), '命中的观点要在');
    const cut = cog.contextBlock({ query: '累进税制', maxChars: 80 });
    ok(cut.length <= 82, `裁剪后不应超预算，实际 ${cut.length}`);
    ok(cut.endsWith('…'), '裁掉了要交代');
  });

  await check('brief：带 claim id、原句、来源日期、信任级、支持/未定案关系', async () => {
    const r = buildBrief(cog, { query: '累进税制', limit: 3, maxChars: 1200 });
    ok(r.text.includes('c1'), '要带 claim id，方便判断时引用');
    ok(r.text.includes('原句（字幕 第5句）：这里的原话是税制要从累退走向累进'), `要带原句与位置：${r.text}`);
    ok(r.text.includes('内部看美国 2026-08-05'), '要带来源与日期');
    ok(r.text.includes('[低]'), '要带信任级');
    ok(r.text.includes('支持 c2'), '要带支持关系');
    ok(r.text.includes('未定案'), '未定案关系要标出来（不进推理）');
    ok(r.text.includes('不是她的立场'), '要让读的人知道这是外部资料');
    eq(r.claimIds, ['c1', 'c2']);
  });

  await check('brief：预算截断有交代；没有命中返回空串', async () => {
    const small = buildBrief(cog, { query: '累进税制', limit: 3, maxChars: 200 });
    ok(small.trimmed, '要标记截断');
    ok(small.text.includes('按 --max'), '截断了要写清楚');
    ok(small.text.length <= 200, `正文不超过预算，实际 ${small.text.length}`);
    const none = buildBrief(cog, { query: '今天吃什么' });
    eq(none, { text: '', query: '今天吃什么', claimIds: [], trimmed: false });
  });

  await check('只读：brief 与 contextBlock 不改图谱', async () => {
    const before = await readFile(file, 'utf8');
    buildBrief(cog, { query: '税制', limit: 3 });
    cog.contextBlock({ query: '税制' });
    eq(await readFile(file, 'utf8'), before, '读操作不该写图');
    eq(cog.health().claims, 2);
  });

  await check('trace：判断留痕挂到已有 claim，重载后还在；不产生新 claim', async () => {
    const before = cog.health();
    const t = await cog.addTrace({
      claimId: 'c1',
      steps: [{ step: '第1步', detail: '看 c1 原句' }, { step: '第2步', detail: '排除 c2 的反驳：场景不同' }],
      conclusion: '税制要从累退走向累进',
    });
    ok(t.id && t.claimId === 'c1', 'trace 要带 id 与挂点');
    const after = cog.health();
    eq([after.claims, after.evidence], [before.claims, before.evidence], 'trace 不许改 claim/证据数量');
    eq(after.traces, before.traces + 1, 'trace 计数 +1');

    const again = createCognitiveAdapter({ dataDir });
    await again.reload();
    eq(again.tracesFor('c1').length, 1, '重载后 trace 还在');
    eq(again.tracesFor('c1')[0].conclusion, '税制要从累退走向累进');
    // 状态没被 trace 改掉；也不许挂到不存在的主张上
    eq(again.listClaims().find((c) => c.id === 'c1').status, 'accepted');
    const err = await again.addTrace({ claimId: 'nope', steps: [{ step: '1', detail: 'x' }], conclusion: 'y' }).catch((e) => e);
    eq(err.code, 'NO_CLAIM', '不存在的 claim 要拒');
  });
} finally {
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
