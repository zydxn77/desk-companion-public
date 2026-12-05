// IntentExecutor —— V2 T2.2
//
// 把「意图」变成「执行」的唯一一条路：解析 → 盖章 → 查存在性 → 查过期 → 交给 ActionManager。
// 适配器只提供两样东西：白名单（tools）和一个能执行的函数（execTool）。
//
// 为什么要有这一层：以前适配器里是「拿到工具 id 直接 execTool」，
// 意图与请求之间没有可检查的中间态；现在过期、拒收、审计身份都在这条路上过一遍。
//
// 它**仍然没有权限判定** —— 危险动作要不要确认、能力有没有被授权，是 ActionManager 与
// Permission 的事（T2.3 / T3.2）。这里只负责「这次请求合不合法、还赶不赶得上」。

import { resolveIntent } from './resolver.js';
import { isExpired, RequestError } from './request.js';
import { validateArgs } from './contract.js';

export async function executeIntent({
  intent,
  source,
  tools = [],
  execTool,
  now = Date.now(),      // 请求「签发时刻」
  at = Date.now(),       // 「执行时刻」——正常同一回路里两者只差几毫秒，分开是为了让门可测
  ttlMs,
  allowDanger = true,    // 判不出会话时传 false：危险动作连「排确认」都不排
} = {}) {
  if (typeof execTool !== 'function') throw new RequestError('executor 缺 execTool', 'BAD_REQUEST');

  // B6：契约层先挡非法参数 —— 不合法就**不签发请求**（进不了 ActionManager，也就没有审计噪音）
  const verdict = validateArgs(intent?.toolId, intent?.args ?? []);
  if (!verdict.ok) {
    const err = new RequestError(verdict.error.message, 'BAD_ARGS');
    err.detail = verdict.error.message;
    throw err;
  }

  const { request, intentKey } = resolveIntent({
    intent,
    source,
    hasTool: (id) => tools.some((t) => t.id === id),
    now,
    ttlMs,
  });

  // 过期的不许执行（同一回路里几乎不可能，但门要在这儿，将来异步/排队才拦得住）
  if (isExpired(request, at)) {
    throw new RequestError('请求已过期，不执行', 'REQUEST_EXPIRED');
  }

  const tool = tools.find((t) => t.id === request.params.tool) ?? null;

  // 判不出会话（QQ 私聊/群混在一个键里）时不许排危险动作：
  // 否则 A 会话提的危险动作，B 会话一句「确认」就能替它执行（2026-11-14 交叉验证 #4）。
  if (tool?.danger && allowDanger === false) {
    throw new RequestError('这个会话判不出是谁，危险动作不排确认', 'DANGER_NOT_ALLOWED');
  }
  const result = await execTool(request.params.tool, request.params.args, {
    requestId: request.id,
    idempotencyKey: request.idempotencyKey,
    intentKey,
    expiresAt: request.expiresAt,
    dropped: request.dropped,
    // B4：整趟对话的 traceId 从意图带进来（模型伪造不了：它在 resolver 之前就被抽到 requestMeta 里）
    traceId: intent.traceId ?? null,
  });

  return { request, intentKey, tool, result };
}
