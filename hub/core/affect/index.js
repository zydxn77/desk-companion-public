// X6：情绪状态（**记下来的**，不是演出来的）
//
// 原则（跟人格那条线一致）：
//   1. 情绪是**状态记录**，不是人格改动 —— 它不写 current.md、不进候选、不需要批准；
//   2. 每条状态都有来源：谁触发的、什么时候、权重多少；可按时间衰减重算；
//   3. 只读进上下文（小预算），**不参与决策**，也不触发动作 —— 她想不想说话由主动行为那层决定；
//   4. 只桌面渠道给（QQ 群里不给：那是别人能看见的地方）。
//
// 它回答的是「她现在是什么状态」，不是「她现在应该是什么心情」。
// 后者的边界是人格；这一层故意不碰。

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { store as defaultStore } from '../../store/index.js';

export const AFFECT_KINDS = Object.freeze(['praise', 'rebuke', 'brief', 'long', 'night', 'error', 'turn']);

// 标签权重：一句话被冷落/被夸，不能和「聊了很久」一个分量
const WEIGHT = { praise: 2, rebuke: 2, brief: 0.6, long: 0.8, night: 0.5, error: 1.2, turn: 0.15 };
const LABEL = { praise: '被夸了', rebuke: '被怼了', brief: '被一句带过', long: '聊了很久', night: '还在夜里', error: '碰上出错了', turn: '说了话' };

export function makeAffect({ dataDir = null, store = defaultStore, now = () => Date.now(), halfLifeHours = 8, maxMoments = 500 } = {}) {
  const file = dataDir ? path.join(dataDir, 'affect', 'state.jsonl') : null;
  const moments = [];          // {id, kind, label, weight, cause, at}
  let loaded = false;

  async function load() {
    if (loaded) return moments.length;
    loaded = true;             // 读失败也没关系：情绪记不下来，不该拖垮对话
    if (!file) return 0;
    for (const row of await store.readJsonl(file).catch(() => [])) {
      if (row?.kind) moments.push(row);
    }
    moments.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
    return moments.length;
  }

  async function record({ kind = 'turn', cause = '', weight = null, at = now() } = {}) {
    const k = AFFECT_KINDS.includes(String(kind)) ? String(kind) : 'turn';
    const m = {
      id: `af_${randomUUID()}`,
      kind: k,
      label: LABEL[k] ?? LABEL.turn,
      // weight 为 null 是「用默认权重」；显式 0 才真是 0（别把 null 当 0 吃掉）
      weight: weight == null
        ? (WEIGHT[k] ?? 0.2)
        : (Number.isFinite(Number(weight)) ? Number(weight) : (WEIGHT[k] ?? 0.2)),
      cause: String(cause ?? '').slice(0, 120),
      at: Number(at) || now(),
    };
    await load();
    moments.push(m);
    if (file) await store.appendJsonl(file, m).catch(() => {});   // 情绪写失败只丢一条，不抛
    if (moments.length > maxMoments) moments.splice(0, moments.length - maxMoments);
    return m;
  }

  // 当前状态：各标签按半衰期衰减后求和；分值越高，这条越「还在身上」
  function current({ at = now() } = {}) {
    const by = new Map();
    const half = Math.max(1, Number(halfLifeHours) || 8) * 3600_000;
    for (const m of moments) {
      const age = at - (m.at ?? 0);
      if (age < 0) continue;
      const v = (Number(m.weight) || 0) * Math.pow(0.5, age / half);
      if (v < 0.02) continue;                // 太旧的不算
      const cur = by.get(m.kind) ?? { kind: m.kind, label: m.label, value: 0, count: 0, lastAt: 0 };
      cur.value += v;
      cur.count += 1;
      cur.lastAt = Math.max(cur.lastAt, m.at ?? 0);
      by.set(m.kind, cur);
    }
    const rows = [...by.values()].sort((a, b) => b.value - a.value);
    return rows;
  }

  function summary({ at = now(), maxChars = 160 } = {}) {
    // 阈值 0.1：turn 的权重正好是 0.15，衰减一点点就会掉到 0.15 以下 ——
    // 早先写 >=0.15 会让「刚说过一句话」在下一毫秒变成空（实测偶发）。
    const rows = current({ at }).filter((r) => r.value >= 0.1).slice(0, 4);
    if (!rows.length) return '';
    const parts = rows.map((r) => `${r.label}（${r.count}）`);
    let text = `【她现在的状态（记下来的，不是演的）】${parts.join('，')}`;
    if (text.length > maxChars) text = `${text.slice(0, maxChars)}…`;
    return text;
  }

  return {
    load,
    record,
    current,
    summary,
    blockFor(channel = 'desktop', opts = {}) {
      if (!(opts.channels ?? ['desktop']).includes(String(channel))) return '';
      return summary(opts);
    },
    count: () => moments.length,
    list: ({ limit = 20 } = {}) => moments.slice(-limit).map((m) => ({ ...m })),
  };
}
