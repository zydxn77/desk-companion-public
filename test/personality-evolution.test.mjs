// V2.5 机制批测试：候选模型 / 分类范围 / 证据聚合 / 跨时间跨情境 / 矛盾 / 门槛 / 版本 / 审计 / 认知→候选
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../hub/store/index.js';
import {
  createPersonalityEvolution, makeCandidate, classifyScope, deriveContextScope,
  makeRef, addRef, summarize, evaluate, computeConfidence, thresholdsFor,
  MIN_CONFIDENCE, FRESH_DAYS, CATEGORIES, STATUS,
} from '../hub/core/personality-evolution/index.js';
import { createCognitiveAdapter } from '../hub/core/cognition/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };
const throws = async (p, code, w) => {
  try { await p; } catch (err) { eq(err?.code, code, `${w} 错误码`); return err; }
  throw new Error(`${w ?? ''} 应该抛错但没抛`);
};

const DAY = 86_400_000;
const T0 = Date.parse('2026-11-15T12:00:00Z');
const tmp = await mkdtemp(path.join(tmpdir(), 'p9-test-'));
const dataDir = path.join(tmp, 'data');
const store = new Store();
let clock = T0;
const now = () => clock;

// 造一条候选并塞入若干证据（times 数组控制跨天）
function withEvidence({ category = 'preference', feature = 'likes_coffee', times = [], sessionOf = () => 'desktop', ctxOf = () => [] } = {}) {
  const c = makeCandidate({ feature, category, source: { kind: 'reflection', ref: 'r1' }, description: '构造数据', at: now() });
  times.forEach((at, i) => {
    addRef(c, { kind: 'memory', ref: `m${i}`, session: sessionOf(i), at, contextScope: ctxOf(i) });
  });
  return c;
}

try {
  await check('T8.1 候选模型：feature 定死、类别/来源/状态校验', async () => {
    eq(CATEGORIES.includes('preference'), true);
    eq(STATUS.includes('proposed'), true);
    const c = makeCandidate({ feature: 'likes_coffee', category: 'preference', source: { kind: 'reflection', ref: 'r' } });
    ok(c.id.startsWith('pc_'), 'id 前缀');
    ok('feature' in c && !('trait' in c), '字段名必须是 feature');
    await throws(Promise.resolve().then(() => makeCandidate({ feature: 'Like Coffee', category: 'preference', source: { kind: 'reflection', ref: 'r' } })), 'BAD_FEATURE');
    await throws(Promise.resolve().then(() => makeCandidate({ feature: 'ok_slug', category: 'nope', source: { kind: 'reflection', ref: 'r' } })), 'BAD_CATEGORY');
    await throws(Promise.resolve().then(() => makeCandidate({ feature: 'ok_slug', category: 'trait', source: { kind: 'x', ref: 'r' } })), 'BAD_SOURCE');
    // 模型自评只留档
    const m = makeCandidate({ feature: 'likes_tea', category: 'preference', source: { kind: 'reflection', ref: 'r' }, modelConfidence: 0.99 });
    eq(m.modelConfidence, 0.99);
    eq(m.confidence, 0, '模型自评不许直接当置信');
  });

  await check('T8.2 分类与范围：稳定/情境/短期，情境标签只认规则与人工', async () => {
    eq(classifyScope({ category: 'trait', spanDays: 30, independent: 6, contexts: 1 }), 'stable');
    eq(classifyScope({ category: 'trait', spanDays: 10, independent: 3, contexts: 2 }), 'situational');
    eq(classifyScope({ category: 'trait', spanDays: 2, independent: 1, contexts: 0 }), 'short_term');
    const ctx = deriveContextScope({ channel: 'desktop', text: '这个报错我查一下代码' });
    ok(ctx.some((x) => x.label === 'technical_analysis' && x.from === 'rule'), '规则标签');
    ok(deriveContextScope({ channel: 'qq:private:1', text: '' }).some((x) => x.label === 'qq_private'), '渠道算情境');
    // 模型标签不计门槛：makeRef 直接丢弃 model 来源
    const r = makeRef({ kind: 'memory', ref: 'm1', session: 'desktop', contextScope: [{ label: 'model_guess', from: 'model' }] });
    eq(r.contextScope, [], '模型标签不该进证据');
  });

  await check('T8.3 证据：只收 1 对 1、外部 ≤50%、identity/value 拒外部、独立性按会话+日期', async () => {
    const c = withEvidence({ times: [T0 - 10 * DAY, T0 - 5 * DAY, T0 - DAY] });
    const s = summarize(c, { now });
    eq([s.independent, s.spanDays, s.contexts], [3, 9, 0]);
    // 同会话同日 → 不独立
    const c2 = makeCandidate({ feature: 'likes_tea', category: 'preference', source: { kind: 'reflection', ref: 'r' } });
    addRef(c2, { kind: 'memory', ref: 'a', session: 'desktop', at: T0 - DAY });
    addRef(c2, { kind: 'memory', ref: 'b', session: 'desktop', at: T0 - DAY + 1000 });
    eq(summarize(c2, { now }).independent, 1, '同会话同日只算一条独立');
    // 群聊证据拒
    await throws(Promise.resolve().then(() => makeRef({ kind: 'memory', ref: 'g', session: 'qq:group:1' })), 'SESSION_NOT_ONE_TO_ONE');
    // 外部超过一半 → 拒
    const c3 = makeCandidate({ feature: 'likes_water', category: 'preference', source: { kind: 'reflection', ref: 'r' } });
    addRef(c3, { kind: 'memory', ref: 'x1', session: 'desktop', at: T0 - 2 * DAY });
    addRef(c3, { kind: 'web', ref: 'w1', session: 'desktop', at: T0 - DAY });
    await throws(Promise.resolve().then(() => addRef(c3, { kind: 'web', ref: 'w2', session: 'desktop', at: T0 - DAY })), 'EXT_RATIO_EXCEEDED');
    // identity 拒外部
    const id = makeCandidate({ feature: 'is_lingxi', category: 'identity', source: { kind: 'user', ref: 'u' } });
    await throws(Promise.resolve().then(() => addRef(id, { kind: 'web', ref: 'w', session: 'desktop', at: T0 })), 'EXT_EVIDENCE_FORBIDDEN');
  });

  await check('T8.4 跨时间：3 条 preference 跨 14 天且新鲜 → validated；跨度不够/过期 → rejected', async () => {
    const good = withEvidence({ times: [T0 - 16 * DAY, T0 - 9 * DAY, T0 - 1 * DAY] });
    const d1 = evaluate(good, { now });
    eq(d1.status, 'validated', `应 validated：${d1.reasons.join('；')}`);
    ok(d1.confidence >= MIN_CONFIDENCE, '置信要过 0.6');
    eq(d1.calibrated, false, 'G7 前只能是机制完成');

    const short = withEvidence({ times: [T0 - 3 * DAY, T0 - 2 * DAY, T0 - 1 * DAY] });
    const d2 = evaluate(short, { now });
    eq(d2.status, 'rejected');
    ok(d2.reasons.some((r) => r.includes('时间跨度')), '要说清跨度不够');

    const stale = withEvidence({ times: [T0 - 40 * DAY, T0 - 30 * DAY, T0 - 12 * DAY] });
    const d3 = evaluate(stale, { now });
    eq(d3.status, 'rejected');
    ok(d3.reasons.some((r) => r.includes('不新鲜')), `要说清不新鲜：${d3.reasons.join('；')}`);
    eq(FRESH_DAYS, 7);
  });

  await check('T8.5 跨情境：thinking_style 要 ≥2 种情境（门槛可配置）', async () => {
    const th = { thinking_style: { min: 3, spanDays: 14, contexts: 2 } };
    const one = withEvidence({ category: 'thinking_style', feature: 'evidence_first', times: [T0 - 15 * DAY, T0 - 8 * DAY, T0 - DAY], ctxOf: () => [{ label: 'technical_analysis', from: 'rule' }] });
    eq(evaluate(one, { now, thresholds: th }).status, 'rejected', '只有一种情境应拒');
    const two = withEvidence({ category: 'thinking_style', feature: 'evidence_first', times: [T0 - 15 * DAY, T0 - 8 * DAY, T0 - DAY], ctxOf: (i) => [{ label: i === 0 ? 'technical_analysis' : 'problem_solving', from: 'rule' }] });
    const d = evaluate(two, { now, thresholds: th });
    eq(d.status, 'validated', `两种情境应过：${d.reasons.join('；')}`);
    eq(d.evidence.contexts, 2);
  });

  await check('T8.6 矛盾检测：有效反证每条降置信', async () => {
    const cog = createCognitiveAdapter({ dataDir: path.join(tmp, 'cog'), store, now });
    const a = await cog.addClaim({ text: '他喜欢早起', source: { kind: 'memory', ref: 'm0' }, memoryRefs: ['m0'] });
    const b = await cog.addClaim({ text: '他其实起不来', source: { kind: 'memory', ref: 'm9' }, memoryRefs: ['m9'] });
    await cog.link({ from: a.id, to: b.id, type: 'CONTRADICTS' });
    const c = makeCandidate({ feature: 'likes_early', category: 'trait', source: { kind: 'reflection', ref: 'r' } });
    addRef(c, { kind: 'claim', ref: a.id, session: 'desktop', at: T0 - 9 * DAY });
    addRef(c, { kind: 'memory', ref: 'm1', session: 'desktop', at: T0 - 7 * DAY });
    addRef(c, { kind: 'memory', ref: 'm2', session: 'desktop', at: T0 - 6 * DAY });
    addRef(c, { kind: 'memory', ref: 'm3', session: 'desktop', at: T0 - 5 * DAY });
    addRef(c, { kind: 'memory', ref: 'm4', session: 'desktop', at: T0 - 1 * DAY });
    const d = evaluate(c, { now, cognition: cog });
    eq(d.conflicts.length, 1, '应发现一条反证');
    ok(d.confidence < computeConfidence({ evidence: d.evidence, thresholds: thresholdsFor('trait') }), '反证要降置信');
  });

  await check('T8.7 门槛与硬线：置信 <0.6 阻止批准；identity 永远人工', async () => {
    const low = withEvidence({ category: 'preference', feature: 'likes_cold', times: [T0 - 15 * DAY, T0 - 8 * DAY, T0 - DAY] });
    const d = evaluate(low, { now });
    eq(d.checks.confidence, true, '这个例子应过');
    // 把门槛拉高 → 拒
    const strict = evaluate(low, { now, thresholds: { preference: { min: 3, spanDays: 14, contexts: 0 } }, minConfidence: 0.95 });
    eq(strict.status, 'rejected');

    const evo = createPersonalityEvolution({ dataDir, store, now });
    const c = await evo.propose({ feature: 'likes_cold', category: 'preference', source: { kind: 'reflection', ref: 'r' }, description: '构造' });
    await evo.addEvidence(c.id, { kind: 'memory', ref: 'k1', session: 'desktop', at: T0 - 3 * DAY });
    const e = await throws(evo.approve(c.id), 'NOT_VALIDATED', '没过门槛不许批准');
    ok(e.decision.reasons.length > 0, '要带原因');

    const idc = makeCandidate({ feature: 'is_lingxi', category: 'identity', source: { kind: 'user', ref: 'u' } });
    const di = evaluate(idc, { now });
    eq(di.status, 'needs_approval');
    eq(di.checks.manualOnly, true);
  });

  await check('T8.8 版本：快照 / 查看 / 比较 / 回滚（回滚前先存档，且同步 AGENTS 两段）', async () => {
    const pdir = path.join(dataDir, 'personality');
    await mkdir(path.join(pdir, 'versions'), { recursive: true });
    const agents = path.join(tmp, 'AGENTS.md');
    await writeFile(agents, [
      '# 宿主指令', '<!-- persona:begin -->', '旧人格', '<!-- persona:end -->',
      '<!-- facts:begin -->', '旧必记', '<!-- facts:end -->', '',
    ].join('\n'), 'utf8');
    const cur = ['# 人格正本（灵溪）', '<!-- persona:begin -->', '清冷，话少。', '<!-- persona:end -->', '<!-- facts:begin -->', '称呼：阿锦。', '<!-- facts:end -->', ''].join('\n');
    await writeFile(path.join(pdir, 'current.md'), cur, 'utf8');
    // 造两版
    await writeFile(path.join(pdir, 'versions', '20261115-120000.md'), cur, 'utf8');
    const newer = cur.replace('清冷，话少。', '清冷，话少，护短。');
    await writeFile(path.join(pdir, 'versions', '20261115-130000.md'), newer, 'utf8');

    const evo = createPersonalityEvolution({ dataDir, store, now, agentsFile: agents });
    const list = await evo.versions.list();
    eq(list.map((v) => v.name), ['20261115-120000', '20261115-130000']);
    const d = await evo.versions.compare('20261115-120000', '20261115-130000');
    ok(d.added.some((l) => l.includes('护短')), 'diff 要能看出加了什么');

    const r = await evo.versions.rollback('20261115-120000', { why: '测试回滚', traceId: 'tr-rollback-1' });
    eq(r.ok, true);
    const nowText = await evo.versions.current();
    ok(nowText.includes('清冷，话少。') && !nowText.includes('护短'), '正本应回到旧版');
    const after = await evo.versions.list();
    ok(after.some((v) => v.name.includes('pre-rollback')), '回滚前要给当前版本存档');
    const agentsNow = await readFile(agents, 'utf8');
    ok(agentsNow.includes('清冷，话少。'), 'AGENTS.md 要同步');
    ok(r.syncedAgents, '应报同步成功');
  });

  await check('T8.9 审计：批准/应用都带 traceId、证据与批准来源', async () => {
    const evo = createPersonalityEvolution({ dataDir, store, now });
    const c = await evo.propose({ feature: 'likes_tea_hot', category: 'preference', source: { kind: 'reflection', ref: 'r' }, traceId: 'tr-propose-1' });
    for (const [i, days] of [[0, 16], [1, 9], [2, 1]]) {
      await evo.addEvidence(c.id, { kind: 'memory', ref: `t${i}`, session: 'desktop', at: T0 - days * DAY, traceId: 'tr-ev-1' });
    }
    const ap = await evo.approve(c.id, { by: 'user', traceId: 'tr-approve-1' });
    eq(ap.candidate.status, 'approved');
    const applied = await evo.apply(c.id, { traceId: 'tr-apply-1' });
    eq(applied.candidate.status, 'applied');
    const audit = await evo.latestAudit(20);
    const approve = audit.find((a) => a.action === 'candidate.approved');
    ok(approve && approve.traceId === 'tr-approve-1', '批准审计要带 traceId');
    ok(approve.evidence && approve.evidence.independent >= 3, '批准审计要带证据摘要');
    eq(approve.by, 'user');
    const done = audit.find((a) => a.action === 'candidate.applied');
    ok(done && done.version, '应用审计要记版本号');
    ok(done.traceId === 'tr-apply-1');
  });

  await check('T7.7 认知 → 候选：只提不改；群聊会话的认知不收证据', async () => {
    const cog = createCognitiveAdapter({ dataDir: path.join(tmp, 'cog2'), store, now });
    const claim = await cog.addClaim({ text: '他喜欢把事情先查清楚再说', source: { kind: 'memory', ref: 'm1' }, memoryRefs: ['m1'], confidence: 0.7 });
    const evo = createPersonalityEvolution({ dataDir, store, now });
    const before = await evo.versions.list();
    const [c] = await evo.proposeFromClaims({ claims: [claim], cognition: cog, session: 'desktop', traceId: 'tr-t77' });
    ok(c && c.status === 'proposed', '只应生成 proposed');
    ok(c.evidence.length === 1, '应把 claim 收成一条证据');
    eq((await evo.versions.list()).length, before.length, '不该动版本库（不自动改人格）');
    // 群聊会话：候选留下、证据不收
    const [c2] = await evo.proposeFromClaims({ claims: [claim], session: 'qq:group:1' });
    eq(c2.evidence.length, 0, '群聊证据不收');
    ok(c2.status === 'proposed');
  });

  await check('T7.6 推理轨迹：落盘、可查、重启后还在', async () => {
    const dir = path.join(tmp, 'cog3');
    const cog = createCognitiveAdapter({ dataDir: dir, store, now });
    const c = await cog.addClaim({ text: '他周三交论文', source: { kind: 'memory', ref: 'm1' }, memoryRefs: ['m1'] });
    await cog.addTrace({ claimId: c.id, steps: [{ step: '看记忆', detail: 'm1 提到周三' }, { step: '归纳', detail: '这周在赶论文' }], conclusion: '他在赶论文', traceId: 'tr-1' });
    eq(cog.tracesFor(c.id).length, 1);
    const again = createCognitiveAdapter({ dataDir: dir, store, now });
    await again.reload();
    const t = again.tracesFor(c.id)[0];
    ok(t && t.id === 'tr-1' && t.steps.length === 2, '重启后轨迹要还在');
    eq(again.health().traces, 1);
  });
} finally {
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
