// X4-view：把认知图谱换成「可画的」节点与边（纯函数，便于单测）
//
// 节点：source、claim（status 分色）
// 边：evidence（主张→来源，虚线细）与 relation（SUPPORTS/CONTRADICTS；unresolved 虚线）
//
// 不在这里做布局与绘制 —— 那些是 HTML 里的事。

export function buildViewModel({ sources = [], claims = [], evidence = [], relations = [] } = {}) {
  const nodes = [];
  const byId = new Map();

  for (const s of sources) {
    const n = {
      id: `src:${s.id}`,
      rawId: s.id,
      kind: 'source',
      label: s.title || s.ref || s.id,
      sub: [s.author, s.publishedAt].filter(Boolean).join(' · '),
      detail: {
        title: s.title,
        author: s.author,
        date: s.publishedAt,
        trust: s.trustLevel,
        ref: s.ref,
        kind: s.kind,
      },
    };
    nodes.push(n); byId.set(n.id, n);
  }

  for (const c of claims) {
    const status = c.status ?? 'proposed';
    const n = {
      id: `cl:${c.id}`,
      rawId: c.id,
      kind: 'claim',
      status,
      label: c.text,
      sub: [c.scope, status === 'accepted' ? '' : status].filter(Boolean).join(' · '),
      detail: {
        text: c.text,
        scope: c.scope,
        stance: c.stance,
        status,
        confidence: c.confidence,
        attribution: c.attribution,
        sourceRefs: c.sourceRefs ?? [],
        approval: c.approval ?? null,
        invalidatedAt: c.invalidatedAt ?? null,
      },
    };
    nodes.push(n); byId.set(n.id, n);
  }

  const links = [];
  // 有些老证据只写了 ref（BV 号）没写 sourceRef：按来源的 ref 反查回节点
  const refToSource = new Map(sources.map((s) => [`src:${s.ref}`, s.id]));
  for (const e of evidence) {
    const from = `cl:${e.claimId}`;
    const mapped = e.sourceRef ? `src:${e.sourceRef}` : refToSource.get(`src:${e.ref}`);
    const to = mapped && byId.has(mapped) ? mapped : null;
    if (!to || !byId.has(from)) continue;
    links.push({
      id: `ev:${e.id}`,
      from, to,
      type: 'evidence',
      locator: e.locator ?? '',
      excerpt: e.excerpt ?? e.quote ?? '',
      valid: e.valid !== false,
    });
  }

  for (const r of relations) {
    const from = `cl:${r.from}`;
    const to = `cl:${r.to}`;
    if (!byId.has(from) || !byId.has(to)) continue;
    links.push({
      id: `rel:${r.id}`,
      from, to,
      type: 'relation',
      relation: r.type,
      status: r.status ?? 'confirmed',
      scopeNote: r.scopeNote ?? '',
      confidence: r.confidence,
    });
  }

  const counts = { sources: sources.length, claims: claims.length, evidence: evidence.length, relations: relations.length };
  return { nodes, links, counts };
}
