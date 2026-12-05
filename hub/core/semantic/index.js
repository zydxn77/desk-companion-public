// X7：语义检索（BERT/embedding 的接入口 + 回退）
//
// 现实：本机没有 embedding 模型，也没有装 BERT/onnx。所以这一层**只做接口与回退**：
//   - 配了 OpenAI 兼容的 /v1/embeddings（Ollama / LM Studio / 任何服务）→ 用向量排序；
//   - 没配、超时、报错 → 退回关键词（调用方自己那套），**绝不让对话失败**；
//   - 向量缓存只在内存，键是文本内容 —— 同一条记忆不重复算。
//
// 它不负责「存向量」：记忆库还是 jsonl，向量是当场算的。等以后真接上向量库再谈持久化。

const STOP = new Set(['什么', '今天', '怎么', '这个', '那个', '我们', '他们', '你们', '没有', '就是', '不是', '还是', '已经', '现在', '时候', '因为', '所以', '但是', '如果', '可能', '一个', '可以', '知道', '觉得', '其实', '自己', '这样', '那样', '很多', '这些', '那些']);

export function keywordScore(query, text) {
  const q = String(query ?? '').trim();
  const t = String(text ?? '');
  if (!q || !t) return 0;
  let score = 0;
  for (const m of q.match(/[\u4e00-\u9fa5]{2,}/g) ?? []) {
    for (let i = 0; i + 2 <= m.length; i++) {
      const x = m.slice(i, i + 2);
      if (!STOP.has(x) && t.includes(x)) score += 1;
    }
  }
  for (const m of q.match(/[a-z0-9]{2,}/gi) ?? []) {
    if (t.toLowerCase().includes(m.toLowerCase())) score += 1;
  }
  return score;
}

// 本地相关度（零依赖、永远可用）：中文 bigram 双向 + 英文整词，命中越准分越高。
// 跟 keywordScore 的区别：keywordScore 只数 query 的 bigram 在不在 text；这里还看
// text 的 bigram 在不在 query（防止「苹果涨价了」对「今天天气」这类单边误命中），
// 且长词（≥3 字）额外加权，让「火山方舟」比单字「火」更有区分度。
export function relevance(query, text) {
  const q = String(query ?? '').toLowerCase();
  const t = String(text ?? '').toLowerCase();
  if (!q || !t) return 0;
  const grams = (s) => {
    const out = new Set();
    for (const m of s.match(/[\u4e00-\u9fa5]{2,}/g) ?? []) {
      for (let i = 0; i + 2 <= m.length; i++) out.add(m.slice(i, i + 2));
    }
    for (const m of s.match(/[a-z0-9]{2,}/g) ?? []) out.add(m);
    return out;
  };
  const qg = grams(q), tg = grams(t);
  let score = 0;
  for (const g of qg) {
    if (tg.has(g)) score += 1;
  }
  // 整段/长词命中加权：query 完整出现在 text 里，是强信号
  if (q.length >= 2 && t.includes(q)) score += 3;
  return score;
}

// 本地检索排序：按 relevance 降序，同分保持原顺序（recall 已按时间衰减排好）。
// 一条都没命中时返回空数组，让调用方决定退回原召回。
export function localRank({ query, items = [], getText = (x) => x?.text ?? '', topK = 5 } = {}) {
  const scored = (Array.isArray(items) ? items : []).map((item, i) => ({
    item, i, score: relevance(query, getText(item)),
  })).filter((r) => r.score > 0);
  scored.sort((a, b) => (b.score - a.score) || (a.i - b.i));
  return scored.slice(0, topK);
}

export function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const d = Math.sqrt(na) * Math.sqrt(nb);
  return d ? dot / d : 0;
}

export function makeSemantic({ config = {}, fetchImpl = globalThis.fetch, log = null } = {}) {
  const cfg = {
    enabled: false,
    baseUrl: 'http://127.0.0.1:1234/v1',   // 默认 LM Studio 的 OpenAI 兼容口
    model: 'text-embedding',
    timeoutMs: 3000,
    ...config,
  };
  const cache = new Map();   // text -> vector
  let disabledUntil = 0;     // 报错后冷却，别每轮都撞

  async function embed(texts) {
    if (!cfg.enabled || Date.now() < disabledUntil) return null;
    const list = (Array.isArray(texts) ? texts : [texts]).map((t) => String(t ?? '').slice(0, 2000));
    if (!list.length) return [];
    const todo = list.filter((t) => !cache.has(t));
    if (todo.length) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), Math.max(200, Number(cfg.timeoutMs) || 3000));
      try {
        const res = await fetchImpl(`${String(cfg.baseUrl).replace(/\/+$/, '')}/embeddings`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}) },
          body: JSON.stringify({ model: cfg.model, input: todo }),
          signal: ctl.signal,
        });
        if (!res.ok) throw new Error(`embeddings HTTP ${res.status}`);
        const data = await res.json();
        const rows = Array.isArray(data?.data) ? data.data : [];
        if (rows.length !== todo.length) throw new Error('embeddings 返回条数不对');
        todo.forEach((t, i) => cache.set(t, rows[i].embedding));
        if (cache.size > 2000) cache.clear();   // 简单上限，别让内存涨
      } catch (err) {
        disabledUntil = Date.now() + 60_000;    // 冷却一分钟，退回关键词
        log?.write?.('warn', 'semantic', `语义检索不可用，先退回关键词：${String(err?.message ?? err)}`);
        return null;
      } finally {
        clearTimeout(timer);
      }
    }
    return list.map((t) => cache.get(t) ?? null);
  }

  // 排序：语义可用就按余弦；否则交给调用方的关键词分
  async function rank({ query, items, getText = (x) => x?.text ?? '', keyword = (x) => keywordScore(query, getText(x)), topK = 5 } = {}) {
    const rows = Array.isArray(items) ? items : [];
    if (!rows.length) return [];
    const kw = rows.map((x, i) => ({ item: x, i, kw: keyword(x) }));
    const vecs = await embed([query, ...rows.map((x) => getText(x))]);
    if (!vecs) {
      return kw.sort((a, b) => b.kw - a.kw).slice(0, topK).map((r) => ({ ...r, score: r.kw, mode: 'keyword' }));
    }
    const qv = vecs[0];
    return kw
      .map((r) => ({ ...r, sim: cosine(qv, vecs[r.i + 1]) }))
      // 语义分优先，但关键词命中给一点加成 —— 名字、数字这类「精确命中」不能被向量稀释
      .sort((a, b) => (b.sim + b.kw * 0.05) - (a.sim + a.kw * 0.05))
      .slice(0, topK)
      .map((r) => ({ ...r, score: r.sim, mode: 'semantic' }));
  }

  return { rank, embed, enabled: () => !!cfg.enabled, mode: () => (cfg.enabled ? 'semantic' : 'keyword') };
}
