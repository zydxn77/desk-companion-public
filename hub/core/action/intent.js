// Intent —— V2 T2.1
//
// 模型「想做什么」的表达。它**没有执行权限**：能不能做、谁授权、要不要确认，
// 都不看这个对象（那是 ActionRequest / Permission / ActionManager 的事）。
//
// 与 `core/conversation/intent.js` 的分工：
//   - conversation/intent.js：从**文本**里认出 `[[run:工具|参数]]`，管解析、管抹标记；
//   - action/intent.js：把认出来的东西变成**域对象**，管形状、管稳定键。
// 后者不碰文本，前者不碰权限。

export const BAD_INTENT = 'BAD_INTENT';

export class IntentError extends Error {
  constructor(message, code = BAD_INTENT) {
    super(message);
    this.name = 'IntentError';
    this.code = code;
  }
}

// json：模型用 JSON 形式给参数时原样留着 —— 参数该按**契约名**取，不能按键序（2026-11-21）
export function createIntent({ toolId, args = [], raw = '', rest = '', json = null } = {}) {
  const id = String(toolId ?? '').trim();
  if (!id) throw new IntentError('意图里没有工具 id');
  if (!Array.isArray(args)) throw new IntentError('意图参数必须是数组');
  return {
    kind: 'tool',
    toolId: id,
    args: args.map((a) => String(a ?? '').trim()),
    raw: String(raw ?? ''),
    rest: String(rest ?? ''),
    json: json && typeof json === 'object' && !Array.isArray(json) ? json : null,
  };
}

// 稳定键：同一次意图生成同一个键（用来派生幂等键、做审计归并）。
// 参数分隔用 \u0001，避免 'ab|c' 与 'a|bc' 撞成同一个键。
export function intentKey(intent) {
  const id = String(intent?.toolId ?? '');
  const args = Array.isArray(intent?.args) ? intent.args : [];
  return `tool:${id}${args.length ? `|${args.join('\u0001')}` : ''}`;
}

// 从对话文本造意图：把 conversation/intent 的解析结果包成域对象（rest 留着给回话用）
export function intentFromText(text, parseFn) {
  const parsed = parseFn(String(text ?? ''));
  if (!parsed) return null;
  return createIntent({ toolId: parsed.toolId, args: parsed.args, raw: parsed.raw, rest: parsed.rest, json: parsed.json });
}
