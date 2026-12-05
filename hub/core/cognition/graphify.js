// X5（契约验证）：Graphify 导出 → 中枢认知对象
//
// 定位：Graphify（或任何结构图工具）负责「实体-关系」的可靠底图；
// **观点层语义**（谁说的、支持/反对/限定、证据在哪一句）由这一层补。
//
// 这一版是**规则映射**，故意只做它敢做的：
//   - statement → Claim（proposed，必须人批；不自动 accepted）
//   - SAID_IN / AUTHORED_BY / ABOUT → 来源、归属、范围
//   - EVIDENCE → 证据（locator + excerpt）
//   - SUPPORTS / OPPOSES → SUPPORTS / CONTRADICTS(**unresolved**，不进推理)
//
// 不做、也不假装做的：
//   - 不从正文/实体关系**推断**新的支持或反对 —— 那要模型判断 + 人工批准（§7/§9）；
//   - 不认识的关系类型只记警告，不当成边；
//   - 不直接写 memory / Personality（只产出认知对象）。

import { createCognitiveAdapter, makeClaim, makeEvidence, makeRelation, makeSource } from './index.js';

export const GRAPHIFY_MAP = Object.freeze({
  version: 'v0',
  entityKinds: { video: 'source', article: 'source', statement: 'claim', person: 'author', topic: 'scope' },
  relationKinds: { SAID_IN: 'attribution', AUTHORED_BY: 'author', ABOUT: 'scope', EVIDENCE: 'evidence', SUPPORTS: 'supports', OPPOSES: 'opposes', IN_TOPIC: 'ignore' },
});

// 纯映射：不吃 IO，便于单测与干跑
export function mapGraphifyExport(exp) {
  const warnings = [];
  const entities = Array.isArray(exp?.entities) ? exp.entities : [];
  const relations = Array.isArray(exp?.relations) ? exp.relations : [];
  const byId = new Map(entities.map((e) => [String(e.id), e]));

  const sources = new Map();      // graphity entity id -> source object
  const claims = new Map();       // statement id -> claim object
  const evidence = [];
  const rels = [];
  const scopeOf = new Map();      // statement id -> [scope labels]
  const authorOf = new Map();     // video id -> person label
  const saidIn = new Map();       // statement id -> video id

  // 第一遍：来源（video/article）
  for (const e of entities) {
    if (!['video', 'article'].includes(String(e.kind))) continue;
    if (!e.ref) { warnings.push(`来源 ${e.id} 没有 ref，跳过`); continue; }
    sources.set(String(e.id), makeSource({
      id: `g_${e.id}`,
      kind: String(e.kind),
      ref: String(e.ref),
      title: String(e.label ?? ''),
      author: String(e.props?.author ?? ''),
      publishedAt: e.props?.publishedAt ?? null,
      trustLevel: 'low',
      meta: { via: 'graphify', graph: String(exp?.graph ?? '') },
    }));
  }

  // 第二遍：关系（归属 / 范围 / 作者）
  for (const r of relations) {
    const map = GRAPHIFY_MAP.relationKinds[String(r.type)];
    if (!map || map === 'ignore') continue;
    if (map === 'attribution' && byId.get(String(r.from))?.kind === 'statement') {
      saidIn.set(String(r.from), String(r.to));
    } else if (map === 'author') {
      const p = byId.get(String(r.to));
      if (p?.kind === 'person' && sources.has(String(r.from))) {
        sources.get(String(r.from)).author = String(p.label ?? sources.get(String(r.from)).author ?? '');
        authorOf.set(String(r.from), String(p.label ?? ''));
      }
    } else if (map === 'scope') {
      const t = byId.get(String(r.to));
      if (t?.kind === 'topic') {
        const arr = scopeOf.get(String(r.from)) ?? [];
        arr.push(String(t.label ?? ''));
        scopeOf.set(String(r.from), arr);
      }
    }
  }

  // 第三遍：statement → Claim（proposed；只有明确证据边才收证据）
  for (const e of entities) {
    if (String(e.kind) !== 'statement') continue;
    const vid = saidIn.get(String(e.id));
    if (vid == null || !sources.has(vid)) {
      warnings.push(`观点 ${e.id} 找不到它出自哪一期（SAID_IN），跳过`);
      continue;
    }
    const src = sources.get(vid);
    const author = authorOf.get(vid) || src.author || '';
    const scope = (scopeOf.get(String(e.id)) ?? []).join(' / ');
    const c = makeClaim({
      id: `g_${e.id}`,
      text: String(e.label ?? ''),
      source: { kind: 'web', ref: src.ref },
      sourceRefs: [src.id],
      attribution: { kind: 'source', ref: src.id },
      stance: String(e.props?.stance ?? 'asserts'),
      scope,
      status: 'proposed',
      confidence: Number(e.props?.confidence ?? 0.5),
      contextScope: scope ? [{ label: scope, from: 'rule' }] : [],
    });
    claims.set(String(e.id), c);
  }

  // 第四遍：证据与显式观点关系
  for (const r of relations) {
    const map = GRAPHIFY_MAP.relationKinds[String(r.type)];
    if (map === 'evidence') {
      const c = claims.get(String(r.from));
      if (!c) continue;
      const srcId = saidIn.get(String(r.from));
      const src = sources.get(srcId);
      if (!src) continue;
      evidence.push(makeEvidence({
        id: `g_${r.id}`,
        claimId: c.id,
        kind: 'web',
        ref: src.ref,
        sourceRef: src.id,
        locator: String(r.props?.locator ?? 'graphify 导出'),
        excerpt: String(r.props?.excerpt ?? ''),
      }));
    } else if (map === 'supports' || map === 'opposes') {
      const a = claims.get(String(r.from));
      const b = claims.get(String(r.to));
      if (!a || !b) { warnings.push(`关系 ${r.id} 的端点不是观点，跳过`); continue; }
      rels.push(makeRelation({
        id: `g_${r.id}`,
        from: a.id,
        to: b.id,
        type: map === 'supports' ? 'SUPPORTS' : 'CONTRADICTS',
        // 反对即使被图工具标了，也不能自动当定案 —— 观点层面要人/模型复核
        status: map === 'opposes' ? 'unresolved' : 'confirmed',
        scopeNote: map === 'opposes' ? 'Graphify 标了 OPPOSES，观点层未复核' : '',
        confidence: 0.5,
      }));
    }
  }

  // 不认识的实体/关系，记警告
  for (const e of entities) {
    if (!GRAPHIFY_MAP.entityKinds[String(e.kind)]) warnings.push(`不认识的实体类型：${e.kind}（${e.id}）`);
  }
  for (const r of relations) {
    if (!GRAPHIFY_MAP.relationKinds[String(r.type)]) warnings.push(`不认识的关系类型：${r.type}（${r.id}）`);
  }

  return {
    sources: [...sources.values()],
    claims: [...claims.values()],
    evidence,
    relations: rels,
    warnings,
  };
}

// 落盘：走中枢的适配器契约（同一套原子写/幂等）
export async function applyGraphifyExport(exp, { dataDir, dryRun = false } = {}) {
  const plan = mapGraphifyExport(exp);
  if (dryRun) return { ...plan, written: false };
  if (!dataDir) throw new Error('applyGraphifyExport 需要 dataDir');
  const cog = createCognitiveAdapter({ dataDir });
  await cog.reload();
  // 幂等：已在库里的 id 跳过（Graphify 导出会反复跑）
  const have = new Set([
    ...cog.listSources().map((x) => x.id),
    ...cog.listClaims().map((x) => x.id),
    ...cog.listEvidence().map((x) => x.id),
    ...cog.listRelations().map((x) => x.id),
  ]);
  const fresh = (rows) => rows.filter((r) => !have.has(r.id));
  const plan2 = {
    sources: fresh(plan.sources), claims: fresh(plan.claims),
    evidence: fresh(plan.evidence), relations: fresh(plan.relations),
  };
  for (const s of plan2.sources) await cog.addSource(s);
  for (const c of plan2.claims) await cog.addClaim(c);
  for (const e of plan2.evidence) await cog.addEvidence(e);
  for (const r of plan2.relations) await cog.link(r);
  return { ...plan, ...plan2, written: true, health: cog.health() };
}
