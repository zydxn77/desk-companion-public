// X4-view：图谱视图的数据模型（节点/边/计数）
import { buildViewModel } from '../hub/core/cognition/view.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const sources = [
  { id: 's1', kind: 'video', ref: 'BV1', title: '来源一', author: 'UP', publishedAt: '2026-10-01', trustLevel: 'low' },
  { id: 's2', kind: 'video', ref: 'BV2', title: '来源二', author: 'UP' },
];
const claims = [
  { id: 'c1', text: '观点一', status: 'accepted', scope: '分配', sourceRefs: ['s1'], attribution: { kind: 'source', ref: 's1' } },
  { id: 'c2', text: '观点二', status: 'proposed', scope: 'AI' },
  { id: 'c3', text: '观点三', status: 'rejected' },
];
const evidence = [
  { id: 'e1', claimId: 'c1', kind: 'web', ref: 'BV1', sourceRef: 's1', locator: '简介', excerpt: '原文一' },
  { id: 'e2', claimId: 'c2', kind: 'web', ref: 'BV9' },                    // 来源不在库：应被跳过
];
const relations = [
  { id: 'r1', from: 'c1', to: 'c2', type: 'SUPPORTS', status: 'confirmed' },
  { id: 'r2', from: 'c2', to: 'c3', type: 'CONTRADICTS', status: 'unresolved', scopeNote: '场景不同' },
  { id: 'r3', from: 'c1', to: 'c9', type: 'SUPPORTS' },                    // 端点不在库：应被跳过
];

try {
  await check('节点：来源 + 观点，状态保留', async () => {
    const vm = buildViewModel({ sources, claims, evidence, relations });
    eq(vm.nodes.length, 5);
    eq(vm.nodes.filter((n) => n.kind === 'source').length, 2);
    eq(vm.nodes.filter((n) => n.kind === 'claim').map((n) => n.status), ['accepted', 'proposed', 'rejected']);
    eq(vm.counts, { sources: 2, claims: 3, evidence: 2, relations: 3 });
  });

  await check('边：证据挂到来源、关系带未定案标记，坏引用跳过', async () => {
    const vm = buildViewModel({ sources, claims, evidence, relations });
    const evs = vm.links.filter((l) => l.type === 'evidence');
    eq(evs.length, 1, '找不到来源的证据边要跳过');
    eq([evs[0].from, evs[0].to], ['cl:c1', 'src:s1']);
    const rels = vm.links.filter((l) => l.type === 'relation');
    eq(rels.length, 2, '端点缺失的关系要跳过');
    ok(rels.some((r) => r.status === 'unresolved' && r.relation === 'CONTRADICTS'), '未定案要保住');
  });

  await check('空图不炸', async () => {
    const vm = buildViewModel({});
    eq([vm.nodes.length, vm.links.length], [0, 0]);
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
