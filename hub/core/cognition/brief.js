// 判断材料（A-出口，2026-11-17）：把一次查询命中的「资料观点」整理成一段给人或给 DS 判断用的 Markdown。
//
// 为什么单独一层：`contextBlock` 只有 300 token（约 400 字）的预算，够「在对话里提一句」，
// 不够「对着几条观点做判断」。判断材料要带原句、来源日期、信任级、支持/反驳关系，
// 并且明确写清：这些是**别人说过的话**，不是她的立场；判断本身留给 trace（见 tools/cog-trace.mjs）。
//
// 只读：不写图、不写记忆、不产生 claim。

import { TRUST_LABEL } from './index.js';

const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

// 同一 claim 的证据优先用原话（字幕），其次简介 —— 判断看原话，不看二手转述。
function evidenceFor(claimId, allEvidence) {
  const rows = allEvidence.filter((e) => e.claimId === claimId && e.valid !== false && e.excerpt);
  const spoken = rows.filter((e) => String(e.locator ?? '').startsWith('字幕'));
  return (spoken.length ? spoken : rows).slice(0, 2);
}

function sourceOf(claim, sources) {
  return (claim.sourceRefs ?? []).map((id) => sources.get(String(id))).find(Boolean) ?? null;
}

export function buildBrief(cog, { query = '', limit = 3, maxChars = 600 } = {}) {
  const q = String(query ?? '').trim();
  if (!q) throw new Error('判断材料要一个查询（--query）');
  const n = Math.max(1, Math.min(8, Number(limit) || 3));
  const cap = Math.max(200, Number(maxChars) || 600);
  const rows = cog.search({ query: q, limit: n });
  if (!rows.length) return { text: '', query: q, claimIds: [], trimmed: false };

  const sources = new Map(cog.listSources().map((s) => [String(s.id), s]));
  const allEvidence = cog.listEvidence();
  const claimById = new Map(cog.listClaims().map((c) => [String(c.id), c]));
  const relations = cog.listRelations();

  const lines = [];
  rows.forEach((c, i) => {
    const src = sourceOf(c, sources);
    const trust = TRUST_LABEL[src?.trustLevel] ?? '低';
    const reviewed = c.approval ? '' : '·未审';
    const where = [src?.author || '资料', src?.publishedAt ? String(src.publishedAt).slice(0, 10) : ''].filter(Boolean).join(' ');
    const title = src?.title ? `《${src.title}》` : '';
    const meta = [c.scope, where].filter(Boolean).join(' · ');
    lines.push(`${i + 1}. ${c.id} [${trust}${reviewed}] ${meta}${title ? ` ${title}` : ''}`);
    lines.push(`   观点：${c.text}`);

    for (const e of evidenceFor(String(c.id), allEvidence)) {
      lines.push(`   原句（${e.locator || '未标位置'}）：${clip(e.excerpt, 90)}`);
    }

    const rels = [];
    for (const r of relations) {
      if (r.invalidatedAt) continue;
      const from = String(r.from); const to = String(r.to);
      if (from !== String(c.id) && to !== String(c.id)) continue;
      const other = from === String(c.id) ? to : from;
      const oc = claimById.get(other);
      const label = r.type === 'SUPPORTS' ? '支持' : '反驳';
      const pending = r.status === 'unresolved' ? '（未定案，不进推理）' : '';
      rels.push(`${label} ${other}${oc ? `「${clip(oc.text, 40)}」` : ''}${pending}`);
    }
    if (rels.length) lines.push(`   关系：${rels.join('；')}`);
  });

  const header = [
    `# 判断材料：${q}`,
    `> 命中 ${rows.length} 条（最多取 ${n}）；都是外部资料（别人说过的话），不是她的立场，也不是已核实的结论。`,
    '> 判断时请引用 claim id 与原句；判断结论请写进 trace（tools/cog-trace.mjs），不要写成 claim，也不要进记忆。',
    '',
  ];
  let text = `${header.join('\n')}${lines.join('\n')}`;
  let trimmed = false;
  if (text.length > cap) {
    // 按行裁，不切半句；先给「被裁掉」的说明留位置，别让它自己把预算顶爆。
    const note = `\n（按 --max ${cap} 字省了后面的；要全量就调大）`;
    const budget = Math.max(60, cap - note.length);
    const kept = [];
    let used = 0;
    for (const line of text.split('\n')) {
      if (used + line.length + 1 > budget) break;
      kept.push(line);
      used += line.length + 1;
    }
    text = `${kept.join('\n')}${note}`;
    if (text.length > cap) text = `${text.slice(0, cap - 1)}…`;
    trimmed = true;
  }
  return { text, query: q, claimIds: rows.map((c) => c.id), trimmed };
}
