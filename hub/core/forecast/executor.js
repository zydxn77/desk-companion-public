// 预测执行器的「落地」半边 —— 2026-11-25
//
// forecast/index.js 只产提议与 decision.auto；这里才把它接进执行链。
// 唯一执行入口是 ActionManager.execTool —— 跟模型 [[run:...]] 走的是同一条路：
//   审计 → 幂等 → 契约校验 → 工具 danger 确认（若有）→ 终态。
// 因此「走审批链」不是另做一套 UI：ask/deny 的工具由原确认链处理，
// allow 的低风险工具则直接过（这正是 canAuto 的前置条件）。
//
// 四条硬约束：
//   1. 高风险提议永不执行（就算落盘文件被手改过，也再查一次 kind/risk）。
//   2. 一条提议只能执行一次：先 markExecuting 盖章，再发请求；幂等键带提议 id。
//   3. 命中率回流只由终态决定：done=hit，failed/cancelled/timeout/unknown=miss。
//   4. 本模块不判定权限、不碰工具实现；被 capability-matrix 拒了就如实回错。
//
// 纯编排，不 import hub 本体；依赖全部注入，便于单测。

const TERMINAL = Object.freeze(['done', 'failed', 'cancelled', 'timeout', 'unknown']);

function asArray(v) {
  return Array.isArray(v) ? v.map((x) => String(x ?? '')) : [];
}

/**
 * createForecastExecutor
 * @param {object} o
 * @param {object} o.forecaster makeForecaster 的实例（view/markExecuting/resolve/autoCandidates）
 * @param {object} o.actions    ActionManager 实例（execTool）
 * @param {object} [o.bus]      事件总线：监视 action 终态 + 需要确认时发一句提示
 * @param {object} [o.config]   完整 config（读 config.forecast）
 * @param {Function} [o.log]
 */
export function createForecastExecutor({
  forecaster,
  actions,
  bus = null,
  config = {},
  log = () => {},
} = {}) {
  const cfg = () => (config?.forecast && typeof config.forecast === 'object' ? config.forecast : {});
  const enabled = () => cfg().enabled !== false && cfg().autoExecute !== false;
  const maxPerRun = () => {
    const n = Number(cfg().autoMaxPerRun ?? 1);
    return Number.isFinite(n) ? Math.max(1, Math.min(3, Math.floor(n))) : 1;
  };

  // 终态回流：只写一次。bus 事件与直接返回的 result 都可能到达，用 settled 去重。
  function watchTerminal({ correlationId, proposalId, immediateState = null }) {
    if (!proposalId) return;
    let settled = false;
    let unsub = null;
    const settle = (state) => {
      if (settled || !TERMINAL.includes(state)) return;
      settled = true;
      try { unsub?.(); } catch { /* 取消订阅失败不影响回流 */ }
      const outcome = state === 'done' ? 'hit' : 'miss';
      Promise.resolve(forecaster.resolve({ id: proposalId, outcome }))
        .then((r) => { if (!r?.ok) log('warn', `预测回流失败（${proposalId}）：${r?.error ?? '未知'}`); })
        .catch((e) => log('warn', `预测回流抛错（${proposalId}）：${String(e?.message ?? e)}`));
    };

    if (typeof bus?.subscribe === 'function') {
      unsub = bus.subscribe((env) => {
        if (env?.type !== 'action' || env.correlationId !== correlationId) return;
        settle(env.payload?.state);
      });
    }
    if (immediateState) settle(immediateState);
  }

  /**
   * 执行一条提议。force 只跳过「这条提议自己的 auto 判据」（decision.auto，给人手动点名用），
   * **不跳过总闸**：config.forecast.enabled / autoExecute 关着时一律不执行。
   * 以前 force 连 enabled() 都跳过 —— 模型一句 [[run:forecast_exec|id|1]] 就绕过用户关掉的开关
   * （2026-11-25 复核 A2）。高风险那道永不跳过，那是红线，不是开关。
   */
  async function executeProposal({ id, force = false } = {}) {
    if (!forecaster || !actions) return { ok: false, error: '执行器没接上（缺 forecaster/actions）' };
    if (!enabled()) return { ok: false, error: '预测执行已关闭（config.forecast.enabled / autoExecute）' };
    const idStr = String(id ?? '').trim();
    if (!idStr) return { ok: false, error: '缺提议 id' };

    const list = (await forecaster.view({ limit: 100 })).items ?? [];
    const p = list.find((x) => String(x?.id) === idStr);
    if (!p) return { ok: false, error: '没有这条提议' };
    // 高风险永不自动 —— 就算落盘被改过也拦得住。
    if (p.risk === 'high' || ['send_message', 'payment', 'delete', 'external_write', 'permission_change', 'system_control'].includes(String(p.kind))) {
      return { ok: false, error: '高风险提议不执行，先走人确认' };
    }
    if (!force && p.decision?.auto !== true) return { ok: false, error: '这条不满足自动执行条件' };
    if (!String(p.toolId ?? '')) return { ok: false, error: '这条没有绑定可执行的工具' };

    // 盖章：同一条并发再来会自动档落空（state 已不是 pending）。
    const claimed = await forecaster.markExecuting(idStr);
    if (!claimed.ok) return claimed;

    const args = asArray(p.args);
    const meta = {
      requestId: `forecast:${idStr}`,
      idempotencyKey: `forecast:${idStr}`,
      intentKey: `forecast:${idStr}`,
      dropped: [],
      traceId: `forecast:${idStr}`,
      // 审计里能看出这次不是模型/壳发起的，而是预测提议落地
      forecast: { id: idStr, kind: p.kind, confidence: p.confidence, title: p.title, source: p.source },
    };

    let out;
    try {
      // 唯一的执行入口：等价模型 [[run:toolId|args...]]，原审批链照常生效。
      out = await actions.execTool(p.toolId, args, 'hub', meta);
    } catch (err) {
      await forecaster.resolve({ id: idStr, outcome: 'miss' }).catch(() => {});
      return { ok: false, error: `执行器拒绝了：${String(err?.message ?? err)}`, code: err?.code ?? null };
    }

    if (out?.needConfirm) {
      // danger 工具（被人手工 force，或策略后来改成 ask）：confirming 提示由壳的确认条负责，
      // 这里只补一句人话，告诉他为什么突然蹦出一条确认。
      try {
        bus?.emitFromHub?.({
          type: 'notice',
          payload: {
            title: '预测提议',
            text: `「${String(p.title ?? '').slice(0, 40)}」要动手了，等你确认。`,
            level: 'info',
          },
        });
      } catch { /* 提示失败不影响动作 */ }
      watchTerminal({ correlationId: out.correlationId, proposalId: idStr });
      return { ok: true, state: 'confirming', needConfirm: true, correlationId: out.correlationId, proposalId: idStr, toolId: p.toolId };
    }

    watchTerminal({ correlationId: out?.correlationId, proposalId: idStr, immediateState: out?.state });
    const state = out?.state ?? 'done';
    return {
      ok: state === 'done',
      state,
      error: out?.error ?? null,
      correlationId: out?.correlationId ?? null,
      proposalId: idStr,
      toolId: p.toolId,
    };
  }

  // 自动消费：最多取 maxPerRun 条已判 auto 的提议；逐条串行走链，失败不挡下一条。
  async function runAuto({ limit } = {}) {
    if (!enabled()) return { ok: false, error: '主动执行已关闭', executed: [] };
    const candidates = await forecaster.autoCandidates({ limit: limit ?? maxPerRun() });
    const executed = [];
    for (const p of candidates) {
      const r = await executeProposal({ id: p.id });
      executed.push({ id: p.id, toolId: p.toolId, ...r });
      log('info', `预测自动执行 ${p.id} → ${p.toolId}：${r.ok ? r.state ?? 'ok' : r.error}`);
    }
    return { ok: true, executed };
  }

  return { executeProposal, runAuto, enabled, maxPerRun };
}

export default createForecastExecutor;
