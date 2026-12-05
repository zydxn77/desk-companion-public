// IntentResolver —— V2 T2.1
//
// 把「模型提出的意图」变成「中枢签发的请求」。这一层只做三件事：
//   1. 来源盖章（origin 只认 shell / brain / hub，模型说什么都不算）；
//   2. 目标存在性（工具不在白名单里 = 直接拒，不往下走）；
//   3. 形状规范化（参数收成对象，超长/空值在这里截断）。
//
// **它不判断权限、不判断危险等级、不执行。** 那些在 ActionManager / Permission（T2.3 / T3.2）。

import { ORIGINS, createActionRequest, RequestError } from './request.js';
import { intentKey } from './intent.js';

export const DEFAULT_ACTION = 'exec.run';

export function resolveIntent({
  intent,
  source,
  hasTool,
  action = DEFAULT_ACTION,
  now = Date.now(),
  ttlMs,
  idempotencyKey,
} = {}) {
  if (!ORIGINS.includes(source)) {
    throw new RequestError(`非法 origin：${source}`, 'ORIGIN_REJECTED');
  }
  if (!intent || intent.kind !== 'tool' || !intent.toolId) {
    throw new RequestError('不是可解析的意图', 'BAD_INTENT');
  }
  if (typeof hasTool === 'function' && !hasTool(intent.toolId)) {
    throw new RequestError(`没有这个工具：${intent.toolId}`, 'UNKNOWN_TOOL');
  }

  // 位置参数**保留空位**：以前在这里滤掉空串，可选参数夹在必填中间时后面的值整体前移
  // （`[[run:watch_add|沪深300|||2500]]` 的 2500 会从第 4 位掉到第 2 位，2026-11-21 异源复核 #2）。
  // 空串交给执行层当「没给」处理（各工具用 `s(i) || 默认值`），位置才是契约的真相。
  const args = (Array.isArray(intent.args) ? intent.args : []).map((a) => String(a ?? '').trim());

  const request = createActionRequest({
    action,
    params: { tool: intent.toolId, args },
    source,
    idempotencyKey: idempotencyKey ?? intentKey(intent),
    now,
    ttlMs,
    intent,
  });

  // 审计用：这次请求是从哪个意图书来的（不含模型给的任何安全字段）
  return { request, intentKey: intentKey(intent) };
}
