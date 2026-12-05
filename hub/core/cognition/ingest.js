// X4-B：资料批量入库（Source / Claim / Evidence / Relation）
//
// 为什么单独一层：抽取质量要能「先看一遍再落盘」。
//   - 先整体校验（引用是否都存在、字段是否合法），全部通过才写 —— 不许写一半；
//   - 幂等：已在库里的 id 跳过（批量重跑不会长出一堆重复行）；
//   - 默认 proposed；要 accepted 必须显式给 approval（谁、为什么），不许自己批准自己。
//
// 这里的「抽取」是**规则/人工整理**的产物（一份 JSON 包），不是模型自动抽：
// 首期宁可少而准，也不要把模型的转述当成证据（§7.3 的来源可信度排序）。

import { makeClaim, makeEvidence, makeRelation, makeSource } from './index.js';

export class IngestError extends Error {
  constructor(message, code = 'BAD_INGEST') {
    super(message);
    this.name = 'IngestError';
    this.code = code;
  }
}

function asArray(x) { return Array.isArray(x) ? x : []; }

// 校验 + 构造成「要写的行」。不落盘。
export function planIngest(existing, pkg, { status = null, approval = null } = {}) {
  const haveClaims = new Set(asArray(existing?.claims).map((c) => String(c.id)));
  const haveSources = new Set(asArray(existing?.sources).map((s) => String(s.id)));
  const haveEvidence = new Set(asArray(existing?.evidence).map((e) => String(e.id)));
  const haveRelations = new Set(asArray(existing?.relations).map((r) => String(r.id)));
  const sources = [];
  const claims = [];
  const evidence = [];
  const relations = [];

  for (const s of asArray(pkg?.sources)) {
    const obj = makeSource(s);
    if (haveSources.has(obj.id)) continue;
    sources.push(obj);
  }
  const sourceIds = new Set([...haveSources, ...sources.map((s) => s.id)]);

  for (const c of asArray(pkg?.claims)) {
    // 包里的 status 可以被调用方覆盖（--accept 时统一 accepted）
    const obj = makeClaim({ ...c, status: status ?? c.status ?? 'proposed', approval: status ? approval : (c.approval ?? null) });
    if (haveClaims.has(obj.id)) continue;
    for (const ref of obj.sourceRefs) {
      if (!sourceIds.has(String(ref))) throw new IngestError(`主张 ${obj.id} 引用了不存在的来源：${ref}`, 'MISSING_SOURCE');
    }
    claims.push(obj);
  }
  const claimIds = new Set([...haveClaims, ...claims.map((c) => c.id)]);

  for (const e of asArray(pkg?.evidence)) {
    const obj = makeEvidence(e);
    if (haveEvidence.has(obj.id)) continue;
    if (!claimIds.has(String(obj.claimId))) throw new IngestError(`证据 ${obj.id} 挂在不存在的主张上：${obj.claimId}`, 'MISSING_CLAIM');
    if (obj.sourceRef && !sourceIds.has(String(obj.sourceRef))) {
      throw new IngestError(`证据 ${obj.id} 引用了不存在的来源：${obj.sourceRef}`, 'MISSING_SOURCE');
    }
    evidence.push(obj);
  }

  for (const r of asArray(pkg?.relations)) {
    const obj = makeRelation(r);
    if (haveRelations.has(obj.id)) continue;
    if (!claimIds.has(String(obj.from)) || !claimIds.has(String(obj.to))) {
      throw new IngestError(`关系 ${obj.id} 的两端必须在库里：${obj.from} → ${obj.to}`, 'MISSING_CLAIM');
    }
    relations.push(obj);
  }

  // 重复 id 自检（同一个包里写两次同一个 id 是编辑错误，不是幂等）
  const dup = (rows) => rows.map((r) => r.id).filter((id, i, a) => a.indexOf(id) !== i);
  const dups = [...dup(sources), ...dup(claims), ...dup(evidence), ...dup(relations)];
  if (dups.length) throw new IngestError(`包里有重复 id：${[...new Set(dups)].slice(0, 5).join('、')}`, 'DUP_ID');

  return { sources, claims, evidence, relations };
}

// 写入：先 plan（全部校验），再逐类 append。中途失败不回滚已写的行（append-only，重跑幂等）。
export async function ingestPackage(cog, pkg, { status = null, approval = null, dryRun = false } = {}) {
  const existing = {
    claims: typeof cog?.listClaims === 'function' ? cog.listClaims() : [],
    sources: typeof cog?.listSources === 'function' ? cog.listSources() : [],
    evidence: typeof cog?.listEvidence === 'function' ? cog.listEvidence() : [],
    relations: typeof cog?.listRelations === 'function' ? cog.listRelations() : [],
  };
  const plan = planIngest(existing, pkg, { status, approval });
  if (dryRun) return { ...plan, written: false };
  for (const s of plan.sources) await cog.addSource(s);
  for (const c of plan.claims) await cog.addClaim(c);
  for (const e of plan.evidence) await cog.addEvidence(e);
  for (const r of plan.relations) await cog.link(r);
  return { ...plan, written: true };
}
