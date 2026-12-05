// 反思（V2 T4.5）—— 从对话里提炼「事实」与「目标候选」
//
// V1 的反思只压扁平事实（一段对话 → 几条 text），没有出处、也不碰目标。
// T4.5 之后它产出两类东西：
//   1. 事实：带 evidence（哪段对话、什么时候），直接进记忆（这是从对话来的，不是观察推断）；
//   2. 目标候选：**只能造 PROPOSED**，等他点头才进 CONFIRMED —— 模型不能替他决定目标。
//
// 模型输出容错：可以是一个字符串数组（老格式），也可以是 {facts:[…], goals:[…]}。
// 这个文件不碰存储、不碰模型，只管「提示词长什么样」与「模型回的东西怎么读」。

export const REFLECT_SYSTEM = [
  '你负责从对话里提炼关于「他」的长期信息。只输出 JSON，不要别的。',
  '格式：{"facts":["一句话事实", ...], "goals":[{"title":"他可能在做的事","reason":"依据"}]}',
  'facts：最多 3 条，只写值得长期记住的（偏好、约定、重要日期、身份信息）。',
  'goals：最多 2 条，只在对话明确透露他在推进某件事时给；没有就给空数组。',
  '不确定的不要写；不要编造。',
].join('\n');

// 目标提示：让模型知道「已经在做的事」，避免重复提。
// 只列 ≥4 字的标题：短标题（「考研」）列出来容易被回吐成「他说的话」，
// 而按短词过滤事实又会误杀正常内容 —— 干脆不喂（复核 Phase4-全量 #2）。
export function reflectPrompt({ goals = [] } = {}) {
  const active = (Array.isArray(goals) ? goals : [])
    .filter((g) => g && ['CONFIRMED', 'ACTIVE', 'PAUSED'].includes(String(g.status)))
    .filter((g) => String(g.title ?? '').trim().length >= 4);
  const tail = active.length
    ? `\n他已经确认在做的：${active.slice(0, 5).map((g) => String(g.title ?? '').slice(0, 40)).join('；')}（别重复提）`
    : '';
  return REFLECT_SYSTEM + tail;
}

function textOf(v) {
  if (typeof v === 'string') return v.replace(/\s+/g, ' ').trim();
  if (v && typeof v === 'object') return String(v.text ?? v.fact ?? v.content ?? '').replace(/\s+/g, ' ').trim();
  return '';
}

// 读模型回的 JSON（允许外面裹着别的字，取第一个 {...} 或 [...]）。
// 两种形状都试：数组（老格式）/ 对象（facts+goals）；以能读出内容的那个为准。
export function parseReflection(raw) {
  const s = String(raw ?? '').trim();
  const candidates = [];
  const objM = s.match(/\{[\s\S]*\}/);
  const arrM = s.match(/\[[\s\S]*\]/);
  // 先试「看起来像什么」，再试另一种
  if (s.startsWith('[') || s.startsWith('`[')) { if (arrM) candidates.push(arrM[0]); if (objM) candidates.push(objM[0]); }
  else { if (objM) candidates.push(objM[0]); if (arrM) candidates.push(arrM[0]); }

  for (const c of candidates) {
    let data = null;
    try { data = JSON.parse(c); } catch { continue; }
    const out = normalizeReflection(data);
    if (out.facts.length || out.goals.length) return out;
  }
  return { facts: [], goals: [] };
}

function normalizeReflection(data) {
  const facts = [];
  const goals = [];
  if (Array.isArray(data)) {
    for (const item of data.slice(0, 5)) {
      const t = textOf(item);
      if (t) facts.push({ text: t });
    }
    return { facts: facts.slice(0, 3), goals };
  }
  if (Array.isArray(data?.facts)) {
    for (const item of data.facts.slice(0, 5)) {
      const t = textOf(item);
      if (t) facts.push({ text: t });
    }
  }
  if (Array.isArray(data?.goals)) {
    for (const item of data.goals.slice(0, 3)) {
      const title = typeof item === 'string' ? item : String(item?.title ?? '').replace(/\s+/g, ' ').trim();
      if (!title) continue;
      goals.push({ title: title.slice(0, 120), reason: String(item?.reason ?? '').slice(0, 200) });
    }
  }
  return { facts: facts.slice(0, 3), goals: goals.slice(0, 2) };
}

// 证据：这段对话是哪一段（会话键 + 条数 + 时间范围），不存原文。
// 复核 Phase4-4 #7：只记「反思时刻」定位不到原话；用这轮消息的 ts 范围才能回查 chat.jsonl。
export function conversationEvidence({ session, messages = [], now = Date.now() } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const times = list.map((m) => Number(m?.ts)).filter((n) => Number.isFinite(n) && n > 0);
  const since = times.length ? Math.min(...times) : null;
  const until = times.length ? Math.max(...times) : null;
  return [{
    kind: 'conversation',
    ref: String(session ?? 'desktop'),
    count: list.length,
    since,
    until,
    at: now,
  }];
}
