// 预测执行（proactive forecast）—— 第③步「选最可能的方向，主动帮一把」。
//
// 这是三步里最危险的一步，所以克制是全部设计的核心。借鉴 Claude Duet 的两条铁律：
//   * 只有用户能标记完成 / 高风险动作必须先批 / 用户不在就攒着等；
//   * 官方自己都说优先级判断还不可靠 —— 所以「主动做」必须有命中率闸门。
//
// 五条红线（一条都不能破）：
//   1. **本模块只产出「提议」与判定，绝不直接调工具**。落地的唯一路在中枢侧的
//      forecast/executor.js：它把 decision.auto 的提议交给 ActionManager 的同一条审批链。
//      这里仍不 import 中枢/审批模块，纯函数与落盘而已。
//   2. **高风险动作永不自动做**：对外发消息/付款/删除/外部写/改权限，一律 `autoAct:false`。
//   3. **能力矩阵判 ask / deny 的工具，永不自动做** —— 通过注入的 `canAuto(id)` 判定，
//      默认（没注入）时**全部拒绝自动做**（fail-closed）。
//   4. **命中率回流**：每条提议落盘，用户采纳=hit、忽略/否决=miss；滚动命中率低于门槛，
//      自动档自动收紧（门槛可抬，建议数可减少）。
//   5. **可溯源、可关、可查**：每条写清依据；config.forecast.enabled 关掉就彻底不产提议。
//
// 本文件只做纯函数与编排，不碰中枢/总线/模型/审批。接线在 hub/index.js。

import { readFile, writeFile, mkdir, access } from 'node:fs/promises';
import path from 'node:path';

export const RISK = Object.freeze(['low', 'medium', 'high']);

// 自动档的置信度门槛。定 0.78 时，最硬的日程（0.72+证据 0.05）也够不着，
// 结果「auto」永远是 false —— 闸门形同虚设。0.7 让硬来源能过、作息（0.3）仍过不了。
export const DEFAULT_MIN_CONFIDENCE = 0.7;

// 动作风险分级：白名单式的「低风险」——只有这些才可能自动做，其余一律高。
// 这些动作的共同点：只在他自己的机器上、可逆、不对外、不改他的决定。
const LOW_RISK_KINDS = Object.freeze(['brief_read', 'routine_read', 'draft_local', 'prepare_context']);

// 明确的高风险：碰了就是 ask/deny 的活，绝不自动。
export const HIGH_RISK_KINDS = Object.freeze([
  'send_message', 'payment', 'delete', 'external_write', 'permission_change', 'system_control',
]);

export function dateKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function riskOf(kind = '') {
  const k = String(kind ?? '');
  if (HIGH_RISK_KINDS.includes(k)) return 'high';
  if (LOW_RISK_KINDS.includes(k)) return 'low';
  return 'medium';   // 未知动作一律当中等风险，不自动做
}

// 置信度：基于简报条目的来源与优先级。作息（背景信息）不给高置信。
// 返回 0..1；不推测动机，只是「这条事实有多硬」。
export function confidenceOf(item = {}) {
  const src = String(item?.source ?? '');
  const prio = Number(item?.priority);
  let c = 0.4;
  if (src === 'calendar') c = 0.72;      // 日程是明确约定
  else if (src === 'plan') c = 0.68;      // 他自己列的手上的事
  else if (src === 'goal') c = prio === 0 ? 0.7 : 0.6;  // 过期目标比该看的目标硬
  else if (src === 'dream') c = 0.3;      // 作息只能当背景
  if (item?.evidence && String(item.evidence).length >= 12) c += 0.05;
  return Math.max(0, Math.min(0.95, Math.round(c * 100) / 100));
}

// 由简报条目产提议。每条都带：依据、置信度、风险、建议动作、要不要审批。
// toolId 是「真要执行时该走哪个工具」，仅用于问能力矩阵，不在本模块执行。
export function makeProposals({ items = [], toolIdFor = () => '', argsFor = () => [], now = Date.now() } = {}) {
  const out = [];
  for (const it of (Array.isArray(items) ? items : [])) {
    if (!it || !it.source) continue;
    const kind = String(it.kind ?? 'draft_local'); // 默认只生成草稿（低风险）
    const risk = riskOf(kind);
    const confidence = confidenceOf(it);
    const toolId = String(toolIdFor(it) ?? '');
    // 真要执行时用的位置参数。默认空数组 —— 没有绑定工具时也不该凭空造参数。
    const args = (() => {
      try {
        const raw = argsFor(it, { toolId, kind });
        return (Array.isArray(raw) ? raw : []).map((x) => String(x ?? ''));
      } catch { return []; }
    })();
    out.push({
      id: `fc_${String(now)}_${out.length}`,
      source: it.source,
      kind,
      risk,
      confidence,
      toolId,
      args,
      title: String(it.title ?? '').slice(0, 80),
      detail: String(it.detail ?? '').slice(0, 160),
      evidence: String(it.evidence ?? '').slice(0, 240),
      createdAt: new Date(Number(now)).toISOString(),
      state: 'pending',        // pending | accepted | dismissed
      outcome: null,           // hit | miss（回流用，用户采纳/忽略时写）
    });
  }
  return out;
}

/**
 * 该不该自动做这条？—— 闸门，纯函数。
 * canAuto(toolId) 由中枢注入（读 capability-matrix 的 effectiveDanger）：
 *   allow → true，ask → false，deny → false。默认全部 false（fail-closed）。
 * 只有「低风险 + 置信度达标 + 能力矩阵允许 + 命中率达标」四者全满足才 autoAct。
 */
export function shouldAutoAct(p = {}, { minConfidence = DEFAULT_MIN_CONFIDENCE, canAuto = () => false, hitRate = 1, minHitRate = 0.6, samples = 0 } = {}) {
  if (!p || p.risk !== 'low') return { auto: false, reason: '风险不是低' };
  if (Number(p.confidence) < Number(minConfidence)) return { auto: false, reason: '置信度不够' };
  if (String(p.state ?? 'pending') !== 'pending') return { auto: false, reason: '已处理过' };
  // 2026-11-25 复核 B1：没有绑定工具就没有可执行的东西；再往下问能力矩阵只会得到
  // 「不认识的 id → allow」这种假阳性。
  if (!String(p.toolId ?? '')) return { auto: false, reason: '没有绑定工具' };
  if (typeof canAuto !== 'function') return { auto: false, reason: '没有能力矩阵' };
  try {
    if (!canAuto(String(p.toolId ?? ''))) return { auto: false, reason: '能力矩阵不允许自动做' };
  } catch { return { auto: false, reason: '能力矩阵判定失败' }; }
  // 样本太少时不拿命中率当拦路虎（默认放行靠上面三关）；样本够了才用命中率收紧。
  if (Number(samples) >= 5 && Number(hitRate) < Number(minHitRate)) {
    return { auto: false, reason: '最近命中率偏低' };
  }
  return { auto: true, reason: '低风险+高置信+已授权+命中率达标' };
}

// 提议排序：置信度高的在前；同置信度低风险在前。
export function rankProposals(list = []) {
  const riskScore = { low: 0, medium: 1, high: 2 };
  return (Array.isArray(list) ? list : []).slice().sort((a, b) => {
    const c = Number(b.confidence) - Number(a.confidence);
    if (Math.abs(c) > 0.001) return c;
    return (riskScore[a.risk] ?? 9) - (riskScore[b.risk] ?? 9);
  });
}

// 滚动命中率：只看最近 N 条有 outcome 的；没有样本返回 {rate:1, samples:0}（不误伤）。
export function hitRateOf(list = [], window = 20) {
  const done = (Array.isArray(list) ? list : [])
    .filter((p) => p && (p.outcome === 'hit' || p.outcome === 'miss'))
    .slice(-Math.max(1, Number(window) || 20));
  const samples = done.length;
  if (!samples) return { rate: 1, samples: 0, hits: 0 };
  const hits = done.filter((p) => p.outcome === 'hit').length;
  return { rate: Math.round((hits / samples) * 100) / 100, samples, hits };
}

export const FORECAST_SYSTEM = [
  '你是桌面灵溪，替他预判「现在最可能想做的一件事」。',
  '只依据给出的条目，不许编造他没说过的意图。判断要保守：拿不准就说没有。',
  '只输出一句话建议，或「暂时不用」。不要分点、不要解释。',
].join('\n');

export function buildForecastPrompt({ items = [] } = {}) {
  const lines = (Array.isArray(items) ? items : []).map((it, i) => `${i + 1}. [${it.source}] ${it.detail}`);
  lines.push('', '说一句他现在最可能想做的事（要保守），或「暂时不用」。');
  return lines.join('\n');
}

// —— 编排器 ——
// 提议保鲜期：超过这个时长的 pending 提议不再自动执行（2026-11-25 复核 B3）。
// 一天产 3 条、自动只领 1 条，积压久了就会出现「给三天前的晨会建目标」。
export const DEFAULT_MAX_AGE_MS = 36 * 3600_000;

export function makeForecaster({
  dir,
  now = () => Date.now(),
  canAuto = null,            // (toolId) => boolean；由中枢注入，默认 null = 全部不自动
  minConfidence = DEFAULT_MIN_CONFIDENCE,
  minHitRate = 0.6,
  maxProposals = 3,
  maxAgeMs = DEFAULT_MAX_AGE_MS,   // autoCandidates 的保鲜期；测试可以传小值
  log = () => {},
  readText = (p) => readFile(p, 'utf8'),
  writeJson = async (p, obj) => { await mkdir(path.dirname(p), { recursive: true }); await writeFile(p, `${JSON.stringify(obj, null, 2)}\n`, 'utf8'); },
} = {}) {
  if (!dir) throw new Error('预测执行需要 dir');
  const file = path.join(dir, 'proposals.json');

  async function load() {
    try {
      const raw = JSON.parse(await readText(file));
      return Array.isArray(raw?.items) ? raw.items : [];
    } catch { return []; }
  }

  async function save(items) {
    await writeJson(file, { version: 1, updatedAt: new Date(Number(now())).toISOString(), items });
  }

  // 2026-11-25 复核 B2：propose / markExecuting / resolve 都是「读文件 → 改内存 → 写回」，
  // 无锁并发会丢写（新提议被旧快照覆盖）、也会让同一条提议被领两次（都读到 pending）。
  // 这里把**所有**读写排成一条队列：简单、够用，不用为它引入锁文件。
  let chain = Promise.resolve();
  function serial(fn) {
    const run = chain.then(fn, fn);      // 上一步失败也要接着跑，队列不能断
    chain = run.then(() => {}, () => {}); // 吞掉结果/错误，只负责串行
    return run;
  }

  // 产提议：只产出、落盘，不执行。decision.auto 只是「中枢可以把这条交给执行器」，
  // 真正的执行权仍在中枢那边（走 ActionManager 审计/审批链，而且高风险那条恒为 false）。
  async function propose(opts = {}) {
    return serial(() => proposeInner(opts));
  }
  async function proposeInner({ items = [], toolIdFor = () => '', argsFor = () => [] } = {}) {
    const history = await load();
    const { rate, samples } = hitRateOf(history);
    const all = makeProposals({ items, toolIdFor, argsFor, now: Number(now()) });
    const decisions = all.map((p) => ({
      ...p,
      decision: shouldAutoAct(p, { minConfidence, canAuto: canAuto ?? (() => false), hitRate: rate, minHitRate, samples }),
    }));
    const ranked = rankProposals(decisions).slice(0, Math.max(1, Number(maxProposals) || 3));
    const merged = [...history, ...ranked].slice(-100);   // 只留最近 100 条
    await save(merged);
    log('info', `预测执行：产出 ${ranked.length} 条提议（可自动 ${ranked.filter((p) => p.decision.auto).length} 条，交中枢执行器走审批链）`);
    return { ok: true, proposals: ranked, hitRate: { rate, samples } };
  }

  // 执行器领条目前先盖章：state=executing，防止同一条被并发跑两次。
  // 只认 pending；失败也把错说清楚，不静默吞。
  async function markExecuting(id) {
    return serial(() => markExecutingInner(id));
  }
  async function markExecutingInner(id) {
    const items = await load();
    const p = items.find((x) => String(x?.id) === String(id));
    if (!p) return { ok: false, error: '没有这条提议' };
    if (String(p.state ?? 'pending') !== 'pending') return { ok: false, error: '这条已经处理过' };
    p.state = 'executing';
    p.executingAt = new Date(Number(now())).toISOString();
    await save(items);
    return { ok: true, proposal: p };
  }

  // 保鲜判定：没有时间戳 = 判不出新旧，按不新鲜处理（fail-closed，别让手改文件绕过 TTL）
  function freshEnough(p, t) {
    const created = Date.parse(String(p?.createdAt ?? ''));
    if (!Number.isFinite(created)) return false;
    return t - created <= maxAgeMs;
  }

  // 给执行器取候选：只看已存盘的结果，再按风险/置信排一次。
  // 双重保险 —— 就算落盘文件被人手改过，高风险也不会混进来。
  // 2026-11-25 复核 B3：加保鲜期。maxProposals 每天 3 条、autoMaxPerRun 每天 1 条会积压，
  // 积压久了会出现「给三天前的晨会建目标」——过期的提议不该再自动执行。
  async function autoCandidates({ limit = 1 } = {}) {
    return serial(() => autoCandidatesInner({ limit }));
  }
  async function autoCandidatesInner({ limit = 1 } = {}) {
    const items = await load();
    const t = Number(now());
    return rankProposals(items)
      .filter((p) => p && p.decision?.auto === true && p.state === 'pending'
        && p.risk === 'low' && riskOf(p.kind) === 'low' && String(p.toolId ?? '')
        && freshEnough(p, t))
      .slice(0, Math.max(1, Number(limit) || 1));
  }

  // 命中回流：采纳=hit，忽略=miss。只有用户/中枢明确调用，不由本模块猜。
  async function resolve({ id, outcome } = {}) {
    return serial(() => resolveInner({ id, outcome }));
  }
  async function resolveInner({ id, outcome }) {
    const items = await load();
    const o = outcome === 'hit' ? 'hit' : (outcome === 'miss' ? 'miss' : null);
    if (!o) return { ok: false, error: 'outcome 只能是 hit/miss' };
    let found = false;
    for (const p of items) {
      if (String(p.id) === String(id)) { p.outcome = o; p.state = o === 'hit' ? 'accepted' : 'dismissed'; found = true; }
    }
    if (!found) return { ok: false, error: '没有这条提议' };
    await save(items);
    return { ok: true, id: String(id), outcome: o, hitRate: hitRateOf(items) };
  }

  // 读也排队：save 是「整份覆盖写」，读的一方正好撞在写中间会 JSON.parse 失败、
  // load() 兜成空数组 —— 那就等于把历史读没了（propose 会拿空 history 覆盖回去）。
  async function view(opts = {}) {
    return serial(() => viewInner(opts));
  }
  async function viewInner({ limit = 10 } = {}) {
    const items = await load();
    return { ok: true, items: items.slice(-Math.max(1, Number(limit) || 10)), hitRate: hitRateOf(items) };
  }

  return { propose, resolve, view, load, markExecuting, autoCandidates, dir, makeProposals, shouldAutoAct, rankProposals, hitRateOf };
}

export default makeForecaster;
