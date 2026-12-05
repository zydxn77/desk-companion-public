// 结构化输出通道 —— V2 B7 试点
//
// 目的不是换掉文本协议，而是先回答一个问题：**「要求 JSON + 校验」这条路走不走得通**。
// 这一版只做到「提示词约束 + 解析 + 校验 + 失败可退化」，不碰 provider 的原生 tool-calling
// （port 的 `complete()` 目前只有 messages，没有 tools 字段；真接要改 port 契约）。
//
// 用法：
//   const r = await structuredAsk({ provider, model, messages, kind: 'array', item: {...} });
//   if (r.ok) …用 r.value… else …退回文本协议或重问…
//
// 结论（2026-11-15）：通道可用，但**暂不切换**。原因写在 docs/V2-B7-结构化输出评估-2026-11-15.md。

const FENCE = /```(?:json)?\s*([\s\S]*?)```/i;

export function extractJson(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return { ok: false, error: '空输出' };
  const fenced = FENCE.exec(raw);
  const body = fenced ? fenced[1].trim() : raw;
  const start = body.search(/[[{]/);
  if (start < 0) return { ok: false, error: '没有 JSON 起点' };
  // 从第一个 { 或 [ 起，按括号配对截一段（模型常在 JSON 前后带解释）
  const open = body[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < body.length; i++) {
    const ch = body[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) {
        try { return { ok: true, value: JSON.parse(body.slice(start, i + 1)) }; } catch (err) { return { ok: false, error: `JSON 解析失败：${err.message}` }; }
      }
    }
  }
  return { ok: false, error: 'JSON 没闭合' };
}

// 轻校验：形状对、必填字段在。故意不做完整 JSON Schema（那是 B6 契约层的事，别两套）
export function validateShape(value, { kind = 'array', fields = [] } = {}) {
  if (kind === 'array') {
    if (!Array.isArray(value)) return { ok: false, error: '要的是数组' };
    for (const [i, item] of value.entries()) {
      if (!item || typeof item !== 'object') return { ok: false, error: `第 ${i} 项不是对象` };
      for (const f of fields) if (item[f] == null || String(item[f]).trim() === '') return { ok: false, error: `第 ${i} 项缺 ${f}` };
    }
    return { ok: true, value };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: '要的是对象' };
  for (const f of fields) if (value[f] == null || String(value[f]).trim() === '') return { ok: false, error: `缺 ${f}` };
  return { ok: true, value };
}

export function jsonHint({ kind = 'array', fields = [], note = '' } = {}) {
  const shape = kind === 'array' ? `[{"${fields[0] ?? 'text'}": "…"}]` : `{"${fields[0] ?? 'text'}": "…"}`;
  return [
    '只输出 JSON，不要解释、不要 Markdown 围栏。',
    `形状：${shape}`,
    fields.length ? `每条必须有这些字段：${fields.join('、')}。` : '',
    note,
    '没有内容就输出 [] 或 {}。',
  ].filter(Boolean).join('\n');
}

// 一次结构化请求：提示词约束 → 解析 → 形状校验。任何一步不过都返回 { ok:false, error }，不抛
export async function structuredAsk({ provider, model, messages = [], kind = 'array', fields = [], note = '', maxTokens = 512, timeoutMs }) {
  const hint = { role: 'system', content: jsonHint({ kind, fields, note }) };
  const out = await provider.complete({
    messages: [hint, ...messages],
    model,
    temperature: 0.1,
    maxTokens,
    timeoutMs,
  });
  const text = String(out?.text ?? '').trim();
  const parsed = extractJson(text);
  if (!parsed.ok) return { ok: false, error: parsed.error, raw: text };
  const shaped = validateShape(parsed.value, { kind, fields });
  if (!shaped.ok) return { ok: false, error: shaped.error, raw: text, value: parsed.value };
  return { ok: true, value: shaped.value, raw: text, usage: out?.usage ?? null };
}
