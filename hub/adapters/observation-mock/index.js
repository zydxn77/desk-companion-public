// Mock Observation 适配器 —— V2 T3.5
//
// 不接浏览器。它的唯一用途是把「授权 → 观察 → 解释 → 候选记忆 → 人确认/拒绝」
// 这条治理闭环先跑通 —— 计划里写死的门槛：**Mock 没通过，不许开 CDP**。
//
// 它一条数据都不编得像真的：来源标 'browser'，内容是假的示例页；
// 目的是验边界，不是装作看见了什么。

import { interpret, toCandidate } from '../../core/observation/interpretation.js';
import { assertCapability } from '../../core/permission/capabilities.js';

export default {
  apiVersion: 1,
  id: 'observation-mock',

  configSchema: {
    type: 'object',
    properties: {
      capability: { type: 'string', default: 'browser.read_active_tab' },
      scope: { type: 'string', default: 'active_tab' },
      ttlMs: { type: 'integer', minimum: 1000, default: 120000 },
      confidence: { type: 'number', minimum: 0, maximum: 1, default: 0.6 },
      hypothesis: { type: 'string', default: '他可能正在看这一页' },
    },
    additionalProperties: false,
  },

  actions: [
    {
      id: 'observation-mock.sample',
      label: '采一次假观察',
      danger: false,
      payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
  ],

  menu: [
    { petal: 'online', id: 'observation.last', label: '上次观察', icon: 'eye', kind: 'S', metricId: 'observation.last', order: 60 },
  ],

  _ctx: null,

  async start(ctx) {
    this._ctx = ctx;
    if (!ctx.permissions || !ctx.observations || !ctx.candidates) {
      ctx.log('warn', '观察治理没接上（permissions/observations/candidates 缺），本适配器只做摆设');
    }
    ctx.log('info', `观察 Mock 就绪：能力=${ctx.config.capability} 范围=${ctx.config.scope}`);
  },

  async stop() { this._ctx = null; },

  async onAction(action) {
    if (action.id !== 'observation-mock.sample') throw new Error(`observation-mock 只处理 observation-mock.sample，收到 ${action?.id}`);
    const ctx = this._ctx;
    if (!ctx) throw new Error('观察 Mock 没启动');

    // 1) + 2) 权限与观察都过门面：没授权会在门面里直接拒（连数据都不造），
    //    也不会让调用方自己填 permissionRef（2026-11-14 复核 #1/#2 的洞在这儿堵）。
    const cap = assertCapability(ctx.config.capability);
    const obs = ctx.observations.observe({
      source: 'browser',
      type: ctx.config.scope,
      data: { title: '示例页 · 不是真浏览器', url: 'https://example.com/mock', domain: 'example.com' },
      ttlMs: ctx.config.ttlMs,
    });

    // 3) 解释 → 候选记忆（不写 facts，等人确认）
    const inf = interpret({ observation: obs, hypothesis: ctx.config.hypothesis, confidence: ctx.config.confidence });
    const cand = toCandidate({ interpretation: inf, text: `（推断）${ctx.config.hypothesis}` });
    ctx.candidates.add(cand);

    ctx.emit({ type: 'metric', payload: { id: 'observation.last', label: '上次观察', value: `${cap.label} · ${ctx.config.scope}`, level: 'ok' } });
    ctx.log('info', `采到一条观察 ${obs.id.slice(0, 8)}（授权 ${obs.permissionRef.slice(0, 8)}），生成候选 ${cand.id.slice(0, 8)}`);

    return { observationId: obs.id, candidateId: cand.id, permissionRef: obs.permissionRef };
  },
};
