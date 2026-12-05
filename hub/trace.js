// traceId —— V2 B4
//
// 一句话：**入口生成、内部串联**。对外的五类事件封套不动（对外仍只有 correlationId），
// traceId 只出现在内部日志与审计里，用来回答「这一整趟发生了什么」。
//
// 为什么不能拿 correlationId 顶：一个 correlationId 对一次动作执行；
// 一趟对话里可能扇出多个动作（1 对 N），它们各自有自己的 correlationId，但共享同一个 traceId。
//
// 生成点（B4 只做这三处）：
//   1. 对话入口：brain.reply() 每轮一个 `turn-…`；
//   2. 壳的动作请求：gateway 收到 action 时没有就补一个 `act-…`；
//   3. 测试/工具可直接传。
// 透传路径：intent → executor.requestMeta → ActionManager.entry → 审计行（B1 已预留字段）。

import { randomUUID } from 'node:crypto';

export function newTraceId(prefix = 'tr') {
  return `${prefix}-${randomUUID()}`;
}
