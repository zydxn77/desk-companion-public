// CognitiveGraph —— V2 T7.0–T7.4 最小切片
//
// 认知图谱要回答的是「她怎么理解这些经历」：一条记忆 → 一个主张 → 证据 → 与别的记忆的关系。
// 这一版只做**契约 + mock + 引用索引**，不做推理、不接 DSH（§15.5 就绪标准未满足）：
//
//   T7.0  契约：CognitiveAdapter 的方法、输入/输出、超时、成本、幂等键（走 B6 的口径）
//   T7.1  接口冻结：外部只通过 `createCognitiveAdapter(impl)` 拿能力，不 import 具体实现
//   T7.2  MemoryRef / EvidenceRef 引用契约 + 引用索引（记忆删了，能找出依赖它的全部 Claim）
//   T7.3  Claim / Evidence / Source 最小模型
//   T7.4  跨记忆关联：只做 SUPPORTS / CONTRADICTS
//
// 三条不变式（§15.4 级联语义，用例守着）：
//   1. 删一条记忆 → 索引找出引用它的**全部** Claim，相关 Evidence 不再算有效证据；
//   2. 失效**留痕**，不物理抹除（invalidatedAt / invalidReason），历史可查；
//   3. 备份恢复后（B1/B2）引用索引与原始数据一致 —— 所以落盘走统一存储，加载时重建索引。

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { store as defaultStore } from '../../store/index.js';

// —— T7.0/T7.1：契约（schema / 超时 / 成本 / 幂等） ——
// 与 B6 同一套字段口径：idempotency 沿用 correlationId+payloadHash；
// cost 只分 free/local/model/network（认知的实现可能是模型，先标 model）。
export const COGNITIVE_CONTRACT = Object.freeze({
  version: 'v1',
  ops: {
    addSource: { timeoutMs: 10_000, cost: 'free', idempotency: 'idemKey' },
    addClaim: { timeoutMs: 10_000, cost: 'free', idempotency: 'idemKey' },
    addEvidence: { timeoutMs: 10_000, cost: 'free', idempotency: 'idemKey' },
    link: { timeoutMs: 10_000, cost: 'free', idempotency: 'idemKey' },
    claimsForMemory: { timeoutMs: 5_000, cost: 'free', idempotency: 'none' },
    search: { timeoutMs: 5_000, cost: 'free', idempotency: 'none' },
    contextBlock: { timeoutMs: 5_000, cost: 'free', idempotency: 'none' },
    neighbors: { timeoutMs: 5_000, cost: 'free', idempotency: 'none' },
    health: { timeoutMs: 5_000, cost: 'free', idempotency: 'none' },
  },
});

export const RELATIONS = Object.freeze(['SUPPORTS', 'CONTRADICTS']);
export const SOURCE_KINDS = Object.freeze(['memory', 'observation', 'conversation', 'web', 'model']);
// X4（2026-11-16）：Source 升成一等对象 —— 它回答「这条观点是谁、在哪、可信到什么程度」。
// 信任级沿用计划 §20.1：外部资料 low，已授权观察 medium_low，人手写的 medium，她的亲身经历 high。
export const SOURCE_OBJECT_KINDS = Object.freeze(['video', 'article', 'pdf', 'conversation', 'web', 'observation']);
export const TRUST_LEVELS = Object.freeze(['low', 'medium_low', 'medium', 'high']);
// 进上下文时的信任级简称：外部资料一律 low；「未审」是状态兜底，不替代信任级。
export const TRUST_LABEL = Object.freeze({ low: '低', medium_low: '中低', medium: '中', high: '高' });
export const CLAIM_STATUSES = Object.freeze(['proposed', 'accepted', 'rejected']);
export const RELATION_STATUSES = Object.freeze(['confirmed', 'unresolved']);
export const STANCES = Object.freeze(['asserts', 'questions', 'denies']);

class CognitionError extends Error {
  constructor(message, code = 'BAD_COGNITION') {
    super(message);
    this.name = 'CognitionError';
    this.code = code;
  }
}

// —— T7.3：最小模型 ——
// X4 扩字段：attribution（谁说的）/ stance（陈述还是质疑）/ scope（讲的是哪一国哪一类）/
// status（proposed→accepted 要人点头）/ sourceRefs（指向 Source 对象）。
// **invalidatedAt 仍然优先于 status**：失效是级联语义，不是评审状态。
export function makeClaim({
  id = null, text, source, confidence = 0.5, memoryRefs = [], contextScope = [],
  attribution = null, stance = 'asserts', scope = '', sourceRefs = [], status = null, approval = null,
  validTime = null, at = Date.now(),
} = {}) {
  const t = String(text ?? '').trim();
  if (!t) throw new CognitionError('主张要有内容', 'EMPTY_CLAIM');
  if (!SOURCE_KINDS.includes(String(source?.kind ?? ''))) throw new CognitionError(`来源类别不认识：${source?.kind}`, 'BAD_SOURCE');
  if (!source?.ref) throw new CognitionError('来源要能指回去（ref）', 'BAD_SOURCE');
  const c = Number(confidence);
  if (!Number.isFinite(c) || c < 0 || c > 1) throw new CognitionError('置信度必须在 0–1', 'BAD_CONFIDENCE');
  if (!STANCES.includes(String(stance))) throw new CognitionError(`不认识的立场：${stance}`, 'BAD_STANCE');
  const st = status == null ? 'proposed' : String(status);
  if (!CLAIM_STATUSES.includes(st)) throw new CognitionError(`不认识的主张状态：${status}`, 'BAD_STATUS');
  const refs = (Array.isArray(memoryRefs) ? memoryRefs : []).map((r) => String(r)).filter(Boolean);
  const srcRefs = (Array.isArray(sourceRefs) ? sourceRefs : []).map((r) => String(r)).filter(Boolean);
  const att = attribution
    ? { kind: String(attribution.kind ?? 'source'), ref: String(attribution.ref ?? '') }
    : { kind: 'self', ref: '' };
  if (!['source', 'user', 'self'].includes(att.kind)) throw new CognitionError(`不认识的归属：${att.kind}`, 'BAD_ATTRIBUTION');
  // T7.7/T8.3：主张要带上「它在什么情境里出现」—— 否则人格候选的跨情境门槛永远数不出 2 种。
  // 只认规则/人工标签；模型标签不收（§16.3：门槛不能由模型判断模型）。
  const ctx = (Array.isArray(contextScope) ? contextScope : [])
    .map((x) => (typeof x === 'string' ? { label: x, from: 'human' } : x))
    .filter((x) => x?.label && x.from !== 'model')
    .map((x) => ({ label: String(x.label), from: x.from === 'rule' ? 'rule' : 'human' }));
  return {
    id: id ? String(id) : `cl_${randomUUID()}`,
    text: t,
    source: { kind: String(source.kind), ref: String(source.ref) },
    attribution: att,
    stance: String(stance),
    scope: String(scope ?? '').slice(0, 80),
    sourceRefs: [...new Set(srcRefs)],
    status: st,
    approval: approval ? { ...approval } : null,
    validTime: validTime ? { from: validTime.from ?? null, to: validTime.to ?? null } : null,
    confidence: c,
    memoryRefs: [...new Set(refs)],
    contextScope: ctx,
    createdAt: at,
    invalidatedAt: null,
    invalidReason: null,
  };
}

export function makeEvidence({ id = null, claimId, kind = 'memory', ref, quote = '', sourceRef = '', locator = '', excerpt = '', contentHash = '', at = Date.now() } = {}) {
  if (!claimId) throw new CognitionError('证据要挂在一条主张上', 'NO_CLAIM');
  if (!SOURCE_KINDS.includes(String(kind))) throw new CognitionError(`证据类别不认识：${kind}`, 'BAD_SOURCE');
  if (!ref) throw new CognitionError('证据要能指回去（ref）', 'BAD_SOURCE');
  return {
    id: id ? String(id) : `ev_${randomUUID()}`,
    claimId: String(claimId),
    kind: String(kind),
    ref: String(ref),
    // 外部资料的证据要能定位：哪个来源、哪一段（简介/热评/时间码）
    sourceRef: String(sourceRef ?? ''),
    locator: String(locator ?? '').slice(0, 80),
    excerpt: String(excerpt || quote || '').slice(0, 300),
    contentHash: String(contentHash ?? ''),
    quote: String(quote ?? excerpt ?? '').slice(0, 300),
    createdAt: at,
    valid: true,
    invalidatedAt: null,
  };
}

// X4：Source 一等对象。id 可由调用方给（批量入库要幂等），否则按 kind+ref 派生稳定 id。
export function makeSource({
  id = null, kind = 'video', ref, title = '', author = '', publishedAt = null, capturedAt = Date.now(),
  trustLevel = 'low', contentHash = '', meta = {},
} = {}) {
  if (!SOURCE_OBJECT_KINDS.includes(String(kind))) throw new CognitionError(`不认识的来源类型：${kind}`, 'BAD_SOURCE');
  const r = String(ref ?? '').trim();
  if (!r) throw new CognitionError('来源要有 ref', 'BAD_SOURCE');
  if (!TRUST_LEVELS.includes(String(trustLevel))) throw new CognitionError(`不认识的信任级：${trustLevel}`, 'BAD_TRUST');
  return {
    id: id ? String(id) : `src_${stableHex(`${kind}|${r}`)}`,
    kind: String(kind),
    ref: r,
    title: String(title ?? '').slice(0, 200),
    author: String(author ?? '').slice(0, 80),
    publishedAt: publishedAt == null ? null : Number(publishedAt) || String(publishedAt),
    capturedAt: Number(capturedAt) || Date.now(),
    trustLevel: String(trustLevel),
    contentHash: String(contentHash ?? ''),
    meta: meta && typeof meta === 'object' ? { ...meta } : {},
  };
}

function stableHex(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function makeRelation({ id = null, from, to, type, evidenceRefs = [], scopeNote = '', status = 'confirmed', confidence = 0.5, at = Date.now() } = {}) {
  if (!from || !to) throw new CognitionError('关系要两端', 'BAD_RELATION');
  if (from === to) throw new CognitionError('不能自己和自己连', 'BAD_RELATION');
  if (!RELATIONS.includes(String(type))) throw new CognitionError(`关系只做 ${RELATIONS.join('/')}`, 'BAD_RELATION');
  const st = String(status);
  if (!RELATION_STATUSES.includes(st)) throw new CognitionError(`不认识的关系状态：${status}`, 'BAD_STATUS');
  const c = Number(confidence);
  return {
    id: id ? String(id) : `rel_${randomUUID()}`,
    from: String(from),
    to: String(to),
    type: String(type),
    // X4：关系也要有依据与适用范围。`unresolved` 是「看起来冲突、但可能只是场景不同」，
    // 它**不进推理**（neighbors 会过滤），等人工或后续证据定案。
    evidenceRefs: (Array.isArray(evidenceRefs) ? evidenceRefs : []).map(String).filter(Boolean),
    scopeNote: String(scopeNote ?? '').slice(0, 200),
    status: st,
    confidence: Number.isFinite(c) ? Math.max(0, Math.min(1, c)) : 0.5,
    createdAt: at,
    invalidatedAt: null,
  };
}

// —— X4-A1（2026-11-17）：检索词与同义词 ——
// 中文没有分词器：2 字滑窗负责「写法有重叠」，同义词表负责「换了说法」。
// 同义词组按通用说法写，组内任一词出现即整组生效；权重比原词低，别让它盖过原词。
// 依据：交接文档 P0-1 ——「她怎么看分配」取不到 c-flex-*，以及「税」「税制」这种短词偏弱。
const STOP_WORDS = new Set(['什么', '今天', '明天', '昨天', '怎么', '怎样', '可以', '能不能', '一个', '这个', '那个', '我们', '他们', '你们', '没有', '就是', '不是', '还是', '已经', '现在', '时候', '东西', '其实', '因为', '所以', '但是', '如果', '可能', '感觉', '觉得', '知道', '喜欢', '问题', '事情', '告诉', '看看', '一下']);
const STOP_CHARS = new Set(['的', '了', '是', '在', '我', '你', '他', '她', '它', '吗', '呢', '吧', '啊', '和', '与', '就', '都', '也', '很', '太', '又', '再', '还', '把', '被', '给', '对', '从', '向', '让', '有', '没', '不']);
const SYNONYM_GROUPS = Object.freeze([
  ['分配', '再分配', '分蛋糕', '红利', '谁拿红利', '归谁', '收入分配'],
  ['ai', '人工智能', '生成式ai', '大模型'],
  ['税', '税收', '税制', '缴税', '交税', '纳税', '税率', '征税'],
  ['反腐', '腐败', '贪腐', '监察', '处分', '落马', '纪委'],
  ['就业', '灵活就业', '零工', '打工人', '打工', '用工', '岗位', '外包', '派遣'],
  ['社保', '社会保障', '参保', '缴费', '养老金', '退休金'],
  ['退休', '养老', '退休金', '退休收入', '离休'],
  ['福利', '社会保障', '待遇', '补贴', '社会保护'],
  ['资本', '资本利得', '资本收益', '投资', '估值', '资产', '杠杆'],
  ['教育', '学生', '孩子', '学校', '成绩', 'pisa', '学习'],
  ['信托', '离岸信托', '避税', '财产'],
  ['工厂', '关厂', '裁员', '解雇', '下岗', '关停', '破产'],
  ['收入', '工资', '薪水', '月薪', '薪酬'],
  ['监管', '监督', '治理', '权力'],
  ['亏损', '亏钱', '烧钱', '净亏损', '经营亏损', '烧掉'],
  ['贫富差距', '收入差距', '财富集中', '有钱人', '富人', '少数人'],
]);
const isLatinTerm = (t) => /^[a-z0-9]+$/i.test(t);
function containsTerm(hay, term) {
  if (!isLatinTerm(term)) return hay.includes(term);
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(hay);
}
function queryTokens(input) {
  const text = String(input ?? '').toLowerCase();
  const exact = new Map();     // token -> 基础权重
  for (const run of text.match(/[\u4e00-\u9fa5]+/g) ?? []) {
    if (run.length === 1) { if (!STOP_CHARS.has(run)) exact.set(run, 1); continue; }
    for (let i = 0; i + 2 <= run.length; i++) {
      const t = run.slice(i, i + 2);
      if (!STOP_WORDS.has(t) && !exact.has(t)) exact.set(t, 2);
    }
  }
  for (const m of text.match(/[a-z0-9]{2,}/g) ?? []) if (!exact.has(m)) exact.set(m, 2);
  const synonym = new Map();
  for (const group of SYNONYM_GROUPS) {
    if (!group.some((t) => containsTerm(text, t))) continue;
    // 单字只作为「开关」（比如查询里有「税」），不作为扩展词：单字在语料里到处是，扩出去只会拉低精度。
    for (const t of group) if (t.length > 1 && !exact.has(t) && !synonym.has(t)) synonym.set(t, 1);
  }
  return { exact, synonym };
}

// —— T7.2：引用索引 + 持久化 ——
// 落盘：<dataDir>/cognition/graph.jsonl，一行一条（claim / evidence / relation），走统一存储。
export function createCognitiveAdapter({ impl = null, dataDir = null, store = defaultStore, now = () => Date.now() } = {}) {
  if (impl) {
    // T7.1：接口冻结 —— 外部实现必须提供这五个方法
    for (const m of ['addClaim', 'addEvidence', 'link', 'claimsForMemory', 'neighbors', 'health']) {
      if (typeof impl[m] !== 'function') throw new CognitionError(`认知适配器缺方法：${m}`, 'BAD_ADAPTER');
    }
    return impl;
  }

  const file = dataDir ? path.join(dataDir, 'cognition', 'graph.jsonl') : null;
  const claims = new Map();          // id -> claim
  const evidence = new Map();        // id -> evidence
  const relations = new Map();       // id -> relation
  const sources = new Map();         // id -> source（X4）
  const byMemory = new Map();        // memoryRef -> Set<claimId>   ← T7.2 引用索引
  const byClaimEvidence = new Map(); // claimId -> Set<evidenceId>
  const byClaimRel = new Map();      // claimId -> Set<relationId>
  const traces = new Map();          // traceId -> trace（T7.6：推理轨迹，跟 claim 关联）
  let loaded = false;

  const indexClaim = (c) => {
    claims.set(c.id, c);
    // 引用索引要把三处都收：memoryRefs + source.ref（当来源就是记忆）+ 证据里的 ref。
    // 只收 memoryRefs 的话，「没填 memoryRefs、只写了 source.ref」的主张在删记忆时找不到（2026-11-15 审核抓到）。
    const refs = new Set(c.memoryRefs ?? []);
    if (c.source?.kind === 'memory' && c.source?.ref) refs.add(String(c.source.ref));
    for (const ref of refs) {
      if (!byMemory.has(ref)) byMemory.set(ref, new Set());
      byMemory.get(ref).add(c.id);
    }
  };
  const indexEvidence = (e) => {
    evidence.set(e.id, e);
    if (!byClaimEvidence.has(e.claimId)) byClaimEvidence.set(e.claimId, new Set());
    byClaimEvidence.get(e.claimId).add(e.id);
    // 证据直接指向某条记忆时，那条记忆也要能反查到这条主张
    if (e.kind === 'memory' && e.ref) {
      if (!byMemory.has(String(e.ref))) byMemory.set(String(e.ref), new Set());
      byMemory.get(String(e.ref)).add(String(e.claimId));
    }
  };
  const indexRelation = (r) => {
    relations.set(r.id, r);
    for (const id of [r.from, r.to]) {
      if (!byClaimRel.has(id)) byClaimRel.set(id, new Set());
      byClaimRel.get(id).add(r.id);
    }
  };

  async function load() {
    if (!file || loaded) return claims.size;
    try {
      for (const row of await store.readJsonl(file)) {
        try {
          if (row?.kind === 'claim') indexClaim(row.claim);
          else if (row?.kind === 'evidence') indexEvidence(row.evidence);
          else if (row?.kind === 'relation') indexRelation(row.relation);
          else if (row?.kind === 'source') sources.set(String(row.source.id), row.source);
          else if (row?.kind === 'trace') traces.set(String(row.trace.id), row.trace);
          else if (row?.kind === 'invalidate') applyInvalidate(row, false);
        } catch { /* 坏行跳过：不能因为一行坏数据整个认知层起不来 */ }
      }
    } catch (err) {
      // 读失败不许假装「加载成功但是空的」—— 让调用方显式降级并吵出来
      loaded = false;
      throw err;
    }
    loaded = true;   // 读成功之后才置位（原来先置位，失败一次就整个会话都是空图谱）
    return claims.size;
  }

  async function persist(kind, payload) {
    if (!file) return;
    await store.appendJsonl(file, { kind, at: now(), ...payload });
  }

  // 失效只留痕：标记时间与原因，不删行
  function applyInvalidate({ claimIds = [], evidenceIds = [], reason = '', at = now() }, persistIt = true) {
    for (const id of claimIds) {
      const c = claims.get(id);
      if (c && !c.invalidatedAt) { c.invalidatedAt = at; c.invalidReason = String(reason); }
    }
    for (const id of evidenceIds) {
      const e = evidence.get(id);
      if (e) { e.valid = false; e.invalidatedAt = at; }
    }
    if (persistIt && file) {
      return persist('invalidate', { claimIds, evidenceIds, reason, at });
    }
    return null;
  }

  const api = {
    contract: COGNITIVE_CONTRACT,

    async addClaim(input) {
      const c = makeClaim({ ...input, at: now() });
      indexClaim(c);
      await persist('claim', { claim: c });
      return { ...c };
    },

    async addEvidence(input) {
      if (!claims.has(String(input?.claimId ?? ''))) throw new CognitionError('没有这条主张', 'NO_CLAIM');
      const e = makeEvidence({ ...input, at: now() });
      indexEvidence(e);
      await persist('evidence', { evidence: e });
      return { ...e };
    },

    async link(input) {
      if (!claims.has(String(input?.from ?? '')) || !claims.has(String(input?.to ?? ''))) throw new CognitionError('两端都要是已有的主张', 'NO_CLAIM');
      const r = makeRelation({ ...input, at: now() });
      indexRelation(r);
      await persist('relation', { relation: r });
      return { ...r };
    },

    async addSource(input) {
      const s = makeSource({ ...input, capturedAt: input?.capturedAt ?? now() });
      // 幂等：同 id 再来一次就覆盖（批量入库会重跑）
      sources.set(s.id, s);
      await persist('source', { source: s });
      return { ...s };
    },

    getSource(id) {
      const s = sources.get(String(id ?? ''));
      return s ? { ...s } : null;
    },

    listSources() {
      return [...sources.values()].map((s) => ({ ...s }));
    },

    listEvidence() {
      return [...evidence.values()].map((e) => ({ ...e }));
    },

    listRelations() {
      return [...relations.values()].map((r) => ({ ...r }));
    },

    // T7.2 的核心：一条记忆被哪些主张引用
    claimsForMemory(memoryRef) {
      const ids = byMemory.get(String(memoryRef ?? '')) ?? new Set();
      return [...ids].map((id) => ({ ...claims.get(id) }));
    },

    // X4：关键词检索。只给上下文用，不承担语义检索的职责（那是将来 Graphify/向量库的事）。
    // 过滤顺序：失效的不取 → 状态不在允许集合里的不取（默认只 accepted）→ 按命中分排序。
    // 打分（A1，2026-11-17 加同义词与单字）：
    //   - 词表：中文 2 字滑窗（STOP 里的是口头语，丢掉）+ 英文/数字整词；
    //   - 同义词：查询里出现组内任一词，就把同组词一起当查询词（换了说法也能捞到）；同义词权重低于原词；
    //   - 单字：只在整个查询就是单字时启用（「税」），权重也低 —— 中文单字歧义大，2 字滑窗已经够用；
    //   - 语料里少见的词（df ≤ 30%）权重 ×2，总分 ≥2 才算命中 ——
    //   否则「今天」「什么」这种词会把不相干的观点全捞进来（实测过）。
    // 返回值多带 score / matched：调检索权重时不用猜为什么这条排前面。
    search({ query = '', limit = 3, statuses = ['accepted'], includeInvalidated = false } = {}) {
      const q = String(query ?? '').trim();
      const { exact, synonym } = queryTokens(q);
      const allow = new Set(statuses);
      const rows = [];
      for (const c of claims.values()) {
        if (!includeInvalidated && c.invalidatedAt) continue;
        if (!allow.has(c.status ?? 'proposed')) continue;
        rows.push({ claim: c, hay: `${c.text} ${c.scope ?? ''}`.toLowerCase(), score: 0, matched: [] });
      }
      const N = Math.max(1, rows.length);
      const commonCut = Math.max(1, Math.floor(N * 0.3));
      const all = [...exact, ...synonym];   // [token, baseWeight]
      const df = new Map();
      for (const [t] of all) df.set(t, rows.filter((r) => r.hay.includes(t)).length);
      for (const r of rows) {
        for (const [t, base] of all) {
          if (!r.hay.includes(t)) continue;
          r.score += base * (df.get(t) <= commonCut ? 2 : 1);
          r.matched.push(t);
        }
      }
      // 同分时先看「命中几个词」再看时间：只被一个滑窗碰巧撞上的（比如「一年」里的「人交」）
      // 排在真的命中两个词的前面会很难看，A1 加了同义词之后这种平局更多。
      rows.sort((a, b) => (b.score - a.score)
        || (b.matched.length - a.matched.length)
        || ((b.claim.createdAt ?? 0) - (a.claim.createdAt ?? 0)));
      const n = Math.max(1, Math.min(10, Number(limit) || 3));
      // 给了查询就只回命中的（总分 ≥2）；没给查询才按时间给最近的几条兜底。
      const picked = q ? rows.filter((r) => r.score >= 2) : rows;
      return picked.slice(0, n).map((r) => ({ ...r.claim, score: r.score, matched: r.matched }));
    },

    // X4-C：进上下文的人话。只写「谁说的、说了什么、哪一天」，并明确标注这是外部资料、不是她的立场。
    // A-出口（2026-11-17）：补三样判断要用的东西 —— 信任级（外部资料一律低）、未审标记、
    // 以及**原句**（有字幕证据时截 50 字）。预算还是 300 token，所以每行都短，靠 limit 控制条数。
    contextBlock({ query = '', limit = 3, maxChars = 400, statuses = ['accepted'] } = {}) {
      const rows = api.search({ query, limit, statuses });
      if (!rows.length) return '';
      const lines = rows.map((c, i) => {
        const src = (c.sourceRefs ?? []).map((id) => sources.get(String(id))).find(Boolean);
        const who = src ? `${src.author || '来源'}${src.publishedAt ? ` ${String(src.publishedAt).slice(0, 10)}` : ''}` : (c.attribution?.kind === 'self' ? '她自己' : '资料');
        const title = src?.title ? `《${src.title}》` : '';
        const trust = `[${TRUST_LABEL[src?.trustLevel] ?? '低'}${c.approval ? '' : '·未审'}]`;
        // 原句只给最相关的一条：400 字预算里塞三条带原话会挤掉一条观点；
        // 要全量原句走 tools/cog-brief.mjs，那里不带预算。
        const ev = i === 0
          ? [...(byClaimEvidence.get(String(c.id)) ?? [])]
            .map((id) => evidence.get(id))
            .find((e) => e && e.valid !== false && e.excerpt && String(e.locator ?? '').startsWith('字幕'))
          : null;
        const quote = ev && String(ev.excerpt).trim() !== c.text
          ? `（原句：${String(ev.excerpt).replace(/\s+/g, ' ').slice(0, 50)}${String(ev.excerpt).length > 50 ? '…' : ''}）`
          : '';
        return `- ${title}${title ? '·' : ''}${who}${trust}：${c.text}${quote}`;
      });
      let text = `【资料里的观点（别人的话，不是你的立场；要用先核对）】\n${lines.join('\n')}`;
      if (text.length > maxChars) {
        // 按行裁，别把一句观点切一半；省掉的条数不占预算，用省略号交代。
        const kept = [];
        let used = 0;
        for (const line of text.split('\n')) {
          if (used + line.length + 1 > maxChars) break;
          kept.push(line);
          used += line.length + 1;
        }
        text = `${kept.join('\n')}…`;
      }
      return text;
    },

    neighbors(claimId) {
      const key = String(claimId ?? '');
      const out = { SUPPORTS: [], CONTRADICTS: [], evidence: [] };
      for (const rid of byClaimRel.get(key) ?? []) {
        const r = relations.get(rid);
        if (!r) continue;
        if (r.invalidatedAt) continue;                 // 失效的关系不再参与推理
        if (r.status === 'unresolved') continue;        // 未定案的关系也不进推理（X4）
        const other = r.from === key ? r.to : r.from;   // 用 String 归一后的 key 比，别拿原始入参比
        const c = claims.get(other);
        out[r.type].push({ id: other, text: c?.text ?? '', invalidated: Boolean(c?.invalidatedAt) });
      }
      out.evidence = [...(byClaimEvidence.get(String(claimId ?? '')) ?? [])]
        .map((id) => evidence.get(id))
        .filter(Boolean)
        .map((e) => ({ id: e.id, kind: e.kind, ref: e.ref, valid: e.valid }));
      return out;
    },

    // 手动作废（B1 重做/换抽取口径时用）：把一组主张标失效，证据/关系一并失效；留痕不删行。
    // 和 invalidateByMemory 的区别只是「找谁」：这里由调用方给 claim ids（人/CLI 决定）。
    async invalidate({ claimIds = [], reason = '' } = {}) {
      const ids = [...new Set((Array.isArray(claimIds) ? claimIds : []).map(String))];
      const hit = ids.filter((id) => claims.has(id));
      const missing = ids.filter((id) => !claims.has(id));
      if (!hit.length) return { claims: 0, evidence: 0, relations: 0, missing };
      const evidenceIds = new Set();
      for (const id of hit) for (const eid of byClaimEvidence.get(id) ?? []) evidenceIds.add(eid);
      const relationIds = [];
      for (const id of hit) {
        for (const rid of byClaimRel.get(id) ?? []) {
          const r = relations.get(rid);
          if (r && !r.invalidatedAt) { r.invalidatedAt = now(); r.invalidReason = String(reason); relationIds.push(rid); }
        }
      }
      await applyInvalidate({ claimIds: hit, evidenceIds: [...evidenceIds], reason, at: now() });
      return { claims: hit.length, evidence: evidenceIds.size, relations: relationIds.length, missing };
    },

    // 删除级联（§15.4）：记忆被删 → 引用它的主张全部失效，相关证据不再有效；留痕不抹除。
    // 2026-11-15 审核补了三处漏：证据直接指向这条记忆的、关系两端的、以及去重。
    async invalidateByMemory(memoryRef, { reason = 'memory deleted' } = {}) {
      const ref = String(memoryRef ?? '');
      const hit = api.claimsForMemory(ref);
      const claimIds = [...new Set(hit.map((c) => c.id))];
      // 证据集合 = 这些主张名下的全部证据 + 任何「ref 就是这条记忆」的证据（哪怕主张没失效）
      const evidenceIds = new Set();
      for (const id of claimIds) for (const eid of byClaimEvidence.get(id) ?? []) evidenceIds.add(eid);
      for (const e of evidence.values()) {
        if (e.kind === 'memory' && String(e.ref) === ref) evidenceIds.add(e.id);
      }
      // 关系：任一端失效，这条关系也失效（不能让它继续参与 CONTRADICTS 扣分）
      const relationIds = [];
      for (const id of claimIds) {
        for (const rid of byClaimRel.get(id) ?? []) {
          const r = relations.get(rid);
          if (r && !r.invalidatedAt) { r.invalidatedAt = now(); r.invalidReason = String(reason); relationIds.push(rid); }
        }
      }
      if (!claimIds.length && !evidenceIds.size) return { claims: 0, evidence: 0, relations: 0 };
      await applyInvalidate({ claimIds, evidenceIds: [...evidenceIds], reason, at: now() });
      return { claims: claimIds.length, evidence: evidenceIds.size, relations: relationIds.length };
    },

    health() {
      return {
        ok: true,
        version: COGNITIVE_CONTRACT.version,
        claims: claims.size,
        evidence: evidence.size,
        relations: relations.size,
        sources: sources.size,
        memoryRefs: byMemory.size,
        traces: traces.size,
      };
    },

    // —— T7.6：ReasoningTrace（推理轨迹）——
    // 认知结论要能回答「凭什么是这个结论」：步骤、用到的证据、结论、traceId 都在这里。
    async addTrace({ claimId = '', steps = [], conclusion = '', traceId = null, at = now() } = {}) {
      if (!claimId) throw new CognitionError('轨迹要挂在一条主张上', 'NO_CLAIM');
      if (!claims.has(String(claimId))) throw new CognitionError('没有这条主张', 'NO_CLAIM');   // 别挂到不存在的主张上
      if (!Array.isArray(steps) || !steps.length) throw new CognitionError('轨迹要有步骤', 'BAD_TRACE');
      const id = String(traceId || `tr_${randomUUID()}`);
      const trace = {
        id,
        claimId: String(claimId),
        steps: steps.map((s) => ({ step: String(s?.step ?? ''), detail: String(s?.detail ?? '').slice(0, 500) })),
        conclusion: String(conclusion ?? '').slice(0, 500),
        at,
      };
      traces.set(id, trace);
      await persist('trace', { trace });
      return { ...trace };
    },

    tracesFor(claimId) {
      return [...traces.values()].filter((t) => t.claimId === String(claimId ?? '')).map((t) => ({ ...t }));
    },

    // 给 T7.7 用：所有主张（含失效标记，调用方自己过滤）
    listClaims() {
      return [...claims.values()].map((c) => ({ ...c }));
    },

    // 给 B2 恢复演练/测试用：从盘上重建索引
    async reload() {
      claims.clear(); evidence.clear(); relations.clear(); traces.clear(); sources.clear();
      byMemory.clear(); byClaimEvidence.clear(); byClaimRel.clear();
      loaded = false;
      return load();
    },

    file,
  };

  return api;
}
