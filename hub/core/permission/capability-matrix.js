// 能力级策略矩阵 —— allow / ask / deny（2026-11-24）
//
// 借鉴 BaiShou-Next 的 AgentGate 能力矩阵，但**叠加**在灵溪已有的治理之上，不推翻它们：
//   - 三档（view/workspace/machine）+ 路径越界：硬基线，tool-guard.js 管，本模块绕不过去；
//   - danger 逐次确认：executor.js 管，本模块只改「这个工具要不要确认」的判定；
//   - featureManifest：配置总闸，checkRuntimeGate 管；
//   - 本模块：第 4 层，per-tool 的 allow / ask / deny 覆盖。
//
// 三种判定：
//   allow  显式放行（把默认要确认的降到不用确认，但锁定项不许）
//   ask    每次要确认（把默认放行的提升为要确认）—— 复用 danger 链，不另做确认 UI
//   deny   硬拒（任何档位都拒，包括 machine）
//
// 两类不可覆盖（对齐白守的 lockedToAsk / disallowAllow）：
//   lockedToAsk   记忆改写/撤回：永远至少 ask，不能设成 allow
//   disallowAllow 桌面动作/文件写改：不能整体设为不用确认（它们另有任务授权闸门）
//
// 托管规则（代码默认）与用户覆盖（data/capability-policy.json）分离：
//   用户只在覆盖表里写自己改的那几项；改默认策略不会冲掉用户设置。
//   fail-closed：非法覆盖值一律升为 ask 并告警，不静默放行。
//
// 外部目录：灵溪已有更完整的实现（files.roots + deny + realpath 双判，在 tool-guard.js 里委托），
//   本模块**不写第二套路径判定**；只把 file_* 声明为 external 类、呈现可信根清单，判定仍归 resolveIn。

import { CAPABILITIES } from '../../capabilities.js';
import { PATH_FIELDS } from './tool-guard.js';

export const EFFECTS = Object.freeze(['allow', 'ask', 'deny']);
export const DEFAULT_EFFECT = 'allow';
export const POLICY_VERSION = 1;

// 永远至少 ask：这类改动会污染「她记得的事」，一旦免确认，错记会悄悄扩散
// 2026-11-28 复核修 N2/R4：再加两类「收不回」的动作 ——
//   mcp_call：完全权限下原本会免确认，而它能把任意 MCP 工具（UiaAction 等）打到任意窗口，
//             等于绕过 win_* 的窗口授权；锁成恒 ask 后，完全权限也跳不过。
//   qq_voice：对外发语音消息，发出去就收不回。
export const LOCKED_TO_ASK = Object.freeze(['memory_correct', 'memory_retract', 'mcp_call', 'qq_voice', 'qq_allow_group', 'hub/qqAllowGroup', 'voice_delete', 'hub/deleteVoice']);

// 不许降为 allow：这些工具有各自的闸门（桌面任务授权 / codeSession），
// 整体免确认会绕过那两道闸的提示，让人以为「她怎么自己动了」
export const DISALLOW_ALLOW = Object.freeze([
  'desktop_click', 'desktop_type', 'desktop_scroll', 'desktop_drag',
  'desktop_open', 'desktop_focus', 'desktop_keys',
  // 2026-11-30：DOM 点击和桌面点击同构，不许配置层整体免确认（它有自己的 browser.click_element 授权闸门）
  'browser_click',
  'file_write', 'file_edit',
  // 2026-11-27：MCP 写操作有独立闸门（观察授权 + UiaAction 双确认），不许配置层整体免确认
  'win_act', 'win_type',
]);

// 带外部路径能力的声明（判定仍归 files.resolveIn，这里只做呈现/分类）
export const EXTERNAL_TOOLS = Object.freeze(Object.keys(PATH_FIELDS));

const CAP_BY_ID = new Map(CAPABILITIES.map((c) => [c.id, c]));

function defOf(toolId) {
  const id = String(toolId ?? '');
  const cap = CAP_BY_ID.get(id) ?? null;
  return {
    id,
    label: cap?.label ?? id,
    group: cap?.group ?? '其他',
    baseDanger: !!cap?.danger,
    external: EXTERNAL_TOOLS.includes(id),
    lockedToAsk: LOCKED_TO_ASK.includes(id),
    disallowAllow: DISALLOW_ALLOW.includes(id),
  };
}

// 托管默认：danger 的工具默认 ask，其余默认 allow。
// 用户没写覆盖时走这一层；改代码默认策略不会动用户的覆盖表。
function managedDefault(def) {
  return def.baseDanger || def.lockedToAsk ? 'ask' : DEFAULT_EFFECT;
}

/**
 * createCapabilityMatrix
 * @param {object} o
 * @param {() => object} o.getOverrides 读用户覆盖表 { toolId: 'allow'|'ask'|'deny' }
 * @param {() => string[]} [o.getTrustedRoots] 可信外部根清单（从 config.files.roots 派生，只读呈现）
 */
export function createCapabilityMatrix({ getOverrides, getTrustedRoots } = {}) {
  const overridesOf = () => {
    const o = getOverrides?.();
    return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  };

  // 单项判定：返回 { decision, effectiveDanger, source, warning }
  // effectiveDanger 直接喂给 listTools 的 danger 字段，确认链不用改。
  function decide(toolId) {
    const def = defOf(toolId);
    const managed = managedDefault(def);
    const raw = overridesOf()[def.id];
    if (raw === undefined) {
      return {
        decision: managed,
        effectiveDanger: managed === 'ask',
        source: 'managed',
        warning: null,
        def,
      };
    }

    const effect = String(raw ?? '').trim().toLowerCase();
    if (!EFFECTS.includes(effect)) {
      // fail-closed：写错的值不许当放行；升 ask 并告警
      return {
        decision: 'ask', effectiveDanger: true, source: 'user',
        warning: `「${def.label}」的策略值 ${JSON.stringify(raw)} 不认识（只能 allow/ask/deny），已按 ask 处理`,
        def,
      };
    }
    if (!CAP_BY_ID.has(def.id)) {
      return {
        decision: managed, effectiveDanger: managed === 'ask', source: 'managed',
        warning: `覆盖表里有不存在的工具「${def.id}」，已忽略`,
        def,
      };
    }
    if (effect === 'allow' && def.lockedToAsk) {
      return {
        decision: 'ask', effectiveDanger: true, source: 'user',
        warning: `「${def.label}」不允许设为免确认，已按 ask 处理`,
        def,
      };
    }
    if (effect === 'allow' && def.disallowAllow) {
      return {
        decision: 'ask', effectiveDanger: true, source: 'user',
        warning: `「${def.label}」有独立闸门，不能整体免确认，已按 ask 处理`,
        def,
      };
    }
    return {
      decision: effect,
      effectiveDanger: effect === 'ask',
      source: 'user', warning: null, def,
    };
  }

  const isDenied = (toolId) => decide(toolId).decision === 'deny';
  const effectiveDanger = (toolId) => decide(toolId).effectiveDanger;

  function warnings() {
    const out = [];
    for (const id of Object.keys(overridesOf())) {
      const w = decide(id).warning;
      if (w) out.push(w);
    }
    return out;
  }

  // 给人看的总览：按组列，每项带当前判定、来源、锁定标记
  function view() {
    const groups = {};
    for (const c of CAPABILITIES) {
      const d = decide(c.id);
      (groups[d.def.group] ??= []).push({
        id: c.id, label: c.label, group: d.def.group,
        decision: d.decision, source: d.source, danger: d.effectiveDanger,
        lockedToAsk: d.def.lockedToAsk, disallowAllow: d.def.disallowAllow,
        external: d.def.external,
        warning: d.warning,
      });
    }
    return {
      groups,
      trustedRoots: Array.isArray(getTrustedRoots?.()) ? [...getTrustedRoots()] : [],
      warnings: warnings(),
    };
  }

  // 写一处覆盖：只改这一项，不动别的（托管/用户分离的关键）
  // 返回 { ok, warning }；不在这里落盘，调用方拿到新表去存
  function setOverride(overrides, toolId, effect) {
    const next = { ...overrides };
    const id = String(toolId ?? '');
    if (!CAP_BY_ID.has(id)) return { ok: false, warning: `没有这个工具：${id}`, overrides: next };
    const e = String(effect ?? '').trim().toLowerCase();
    if (e === 'default' || e === '') delete next[id];   // 收回覆盖，回到托管默认
    else if (EFFECTS.includes(e)) next[id] = e;
    else return { ok: false, warning: '策略只能是 allow / ask / deny / default', overrides: next };
    const w = decideWith(next, id).warning;
    return { ok: true, warning: w ?? null, overrides: next };
  }

  return { decide, isDenied, effectiveDanger, warnings, view, setOverride };
}

// 内部：拿一份显式覆盖表判定（给 setOverride 预检用，不读实时配置）
function decideWith(overrides, toolId) {
  const def = defOf(toolId);
  const managed = managedDefault(def);
  const raw = overrides[def.id];
  if (raw === undefined) return { decision: managed, warning: null, def };
  const effect = String(raw).trim().toLowerCase();
  if (!EFFECTS.includes(effect)) return { decision: 'ask', warning: '策略值不认识', def };
  if (effect === 'allow' && (def.lockedToAsk || def.disallowAllow)) {
    return { decision: 'ask', warning: '这一项不允许免确认', def };
  }
  return { decision: effect, warning: null, def };
}
