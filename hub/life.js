// 作息 + 主动行为（架构 §3.7.2 的 C 类：时间/内部状态归中枢，不归适配器）
//
// 中枢每 60s 看一次表：
//   - 现在是不是「活跃时段」（作息）
//   - 他多久没说话了 / 上次主动多久了 / 今天主动了几次（额度）
// 条件都满足，就向 brain 要一句主动的话，推成 notice{chat:true, proactive:true}。
//
// 铁律：**主动不是定时器输出**，是「条件满足 + 她去想要不要说」；额度到了就闭嘴。

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { wasNudgedRecently } from './core/goal/aggregate.js';

const DEFAULTS = {
  enabled: true,
  activeFrom: '08:00',
  activeTo: '23:30',
  dailyProactiveCap: 3,
  minGapMinutes: 90,          // 两次主动之间至少隔这么久
  idleBeforeProactiveMinutes: 120,  // 他至少这么久没说话才主动
  goalAware: true,                 // T4.6：有「该看一眼」的目标时按目标说
  goalRecheckHours: 24,            // 提过一次之后，多久再提同一个目标
  // 2026-12-02：新增一条主动唤醒规则 —— 日期 / 时间 / 天气 / 便签未完成，随机挑一条打招呼。
  greetingAware: true,
  greetingSources: ['date', 'time', 'weather', 'memo'],
  // 定时主动说话关掉后，唯一的主动出口：开机一条，四类元素揉成一段打招呼。一天只发一条。
  startupGreeting: true,
  tickMs: 60_000,
  pushToQQ: false,   // 主动的话要不要也发到 QQ（需要 qq 直连适配器在线）\n  qqTarget: 'auto',  // 'auto' = allowUsers 里的第一个；也可以写 qq:private:<uid>
};

function minutesOfDay(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? ''));
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function dayKey(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

const WEEK_CN = ['日', '一', '二', '三', '四', '五', '六'];
function momentOf(d) {
  const h = d.getHours();
  if (h < 5) return '深夜';
  if (h < 9) return '清晨';
  if (h < 12) return '上午';
  if (h < 14) return '中午';
  if (h < 18) return '下午';
  if (h < 22) return '晚上';
  return '夜里';
}

export function makeLife({ config = {}, registry, bus, log, dataDir, goals = null, events = null,
  memos = null, weatherText = null, rng = Math.random }) {
  const cfg = { ...DEFAULTS, ...config };
  const file = path.join(dataDir ?? 'data', 'life.json');
  const state = { date: '', proactiveCount: 0, lastProactiveAt: 0, lastChatAt: 0 };
  let timer = null;
  let busy = false;

  async function load() {
    try {
      const raw = JSON.parse(await readFile(file, 'utf8'));
      Object.assign(state, raw);
    } catch { /* 第一次跑，没状态 */ }
    rollover();
  }

  function rollover(now = Date.now()) {
    const key = dayKey(new Date(now));
    if (state.date !== key) {
      state.date = key;
      state.proactiveCount = 0;
    }
  }

  async function save() {
    try {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify(state, null, 2), 'utf8');
    } catch { /* 落盘失败不影响 */ }
  }

  function mode(now = Date.now()) {
    const d = new Date(now);
    const cur = d.getHours() * 60 + d.getMinutes();
    const from = minutesOfDay(cfg.activeFrom);
    const to = minutesOfDay(cfg.activeTo);
    if (from === null || to === null) return 'active';
    // 跨零点（如 22:00→02:00）
    const inside = from <= to ? (cur >= from && cur <= to) : (cur >= from || cur <= to);
    return inside ? 'active' : 'quiet';
  }

  function emit() {
    bus.emitFromHub({
      type: 'metric',
      payload: {
        id: 'life',
        label: '作息',
        value: mode() === 'active' ? '醒着' : '休息',
        unit: cfg.dailyProactiveCap > 0 ? `${state.proactiveCount}/${cfg.dailyProactiveCap}` : `${state.proactiveCount}/不限`,
        level: mode() === 'active' ? 'ok' : 'off',
      },
    });
  }

  // 聊天事件用来更新「他多久没说话」
  const unsubChat = bus.subscribe?.((e) => {
    if (e?.type === 'notice' && e.payload?.chat && !e.payload?.proactive) {
      state.lastChatAt = Date.now();
      save().catch(() => {});
    }
  });

  // V2 T2.3b：主动消息的 QQ 出口由中枢注入（走 ActionManager 记账）。
  // 没注入时退回旧直连（只有测试/单独跑 life 时会走到）。
  let actions = null;
  function attachActions(a) { actions = a ?? null; }

  // 开机问候用的全部元素：日期 + 时间 + 天气 + 未完成便签里随机一条。
  // 拿不到东西的类型自动跳过（便签空、天气没拉到），不往话里塞空占位。
  function greetingParts(now) {
    const d = new Date(now);
    const pad = (n) => String(n).padStart(2, '0');
    const allowed = Array.isArray(cfg.greetingSources) && cfg.greetingSources.length
      ? cfg.greetingSources : ['date', 'time', 'weather', 'memo'];
    const out = [];
    if (allowed.includes('date')) {
      out.push(`今天是 ${d.getMonth() + 1} 月 ${d.getDate()} 日，星期${WEEK_CN[d.getDay()]}`);
    }
    if (allowed.includes('time')) {
      out.push(`现在是${momentOf(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`);
    }
    if (allowed.includes('weather')) {
      try {
        const w = typeof weatherText === 'function' ? String(weatherText() ?? '').trim() : '';
        if (w && !/失败/.test(w)) out.push(`外面${w}`);
      } catch { /* 天气读不到就跳过这一类 */ }
    }
    if (allowed.includes('memo')) {
      try {
        const undone = (memos?.list?.() ?? []).filter((m) => !m.done && String(m?.text ?? '').trim());
        if (undone.length) {
          const m = undone[Math.min(undone.length - 1, Math.max(0, Math.floor(Number(rng()) * undone.length)))];
          out.push(`他便签里有件还没做完的事：「${String(m.text).trim().slice(0, 60)}」`);
        }
      } catch { /* 便签读不到就跳过这一类 */ }
    }
    return out;
  }

  // 2026-12-02：新增的主动唤醒规则 —— 日期 / 时间 / 天气 / 便签未完成，随机挑一条当由头。
  // 拿不到东西的类型自动跳过（便签空、天气没拉到）；四类全空就返回 null，交回老规则。
  function greetingHint(now) {
    if (cfg.greetingAware === false) return null;
    const allowed = Array.isArray(cfg.greetingSources) && cfg.greetingSources.length
      ? cfg.greetingSources : ['date', 'time', 'weather', 'memo'];
    const d = new Date(now);
    const pad = (n) => String(n).padStart(2, '0');
    const pool = [];
    if (allowed.includes('date')) {
      pool.push({ kind: 'date', hint: `今天是 ${d.getMonth() + 1} 月 ${d.getDate()} 日，星期${WEEK_CN[d.getDay()]}` });
    }
    if (allowed.includes('time')) {
      pool.push({ kind: 'time', hint: `现在是${momentOf(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}` });
    }
    if (allowed.includes('weather')) {
      try {
        const w = typeof weatherText === 'function' ? String(weatherText() ?? '').trim() : '';
        if (w && !/失败/.test(w)) pool.push({ kind: 'weather', hint: `外面的天气是${w}` });
      } catch { /* 天气读不到就跳过这一类 */ }
    }
    if (allowed.includes('memo')) {
      try {
        const undone = (memos?.list?.() ?? []).filter((m) => !m.done && String(m?.text ?? '').trim());
        if (undone.length) {
          const m = undone[Math.min(undone.length - 1, Math.max(0, Math.floor(Number(rng()) * undone.length)))];
          pool.push({ kind: 'memo', hint: `他便签里有件还没做完的事：「${String(m.text).trim().slice(0, 60)}」` });
        }
      } catch { /* 便签读不到就跳过这一类 */ }
    }
    if (!pool.length) return null;
    const pick = pool[Math.min(pool.length - 1, Math.max(0, Math.floor(Number(rng()) * pool.length)))];
    return {
      kind: pick.kind,
      prompt: `（主动唤醒：${pick.hint}。顺着这件事按你的人设跟他打个招呼，一两句，不要问“在吗”，不要报流水账。）`,
    };
  }

  async function maybeProactive(force = false) {
    if (!cfg.enabled && !force) return { ok: false, reason: '主动行为关着' };
    if (busy) return { ok: false, reason: '上一句还在想' };
    rollover();
    const now = Date.now();
    if (!force) {
      if (mode(now) !== 'active') return { ok: false, reason: '休息时段' };
      if (cfg.dailyProactiveCap > 0 && state.proactiveCount >= cfg.dailyProactiveCap) return { ok: false, reason: '今天说得够多了' };
      if (now - (state.lastProactiveAt || 0) < cfg.minGapMinutes * 60_000) return { ok: false, reason: '刚说过' };
      if (now - (state.lastChatAt || 0) < cfg.idleBeforeProactiveMinutes * 60_000) return { ok: false, reason: '他刚说过话' };
    }

    const brain = registry.get?.('brain');
    if (!brain || brain.status !== 'online') return { ok: false, reason: '大脑没接上' };

    busy = true;
    try {
      // V2 T4.6：先看有没有「该看一眼」的目标 —— 有就按目标说，没有才用老的那句泛泛的。
      // 额度/间隔/时段这些硬限制**一条没动**，只是把「说什么」的依据换了。
      let goal = null;
      if (cfg.goalAware !== false && typeof goals?.dueForCheck === 'function') {
        try {
          const recheckMs = (Number(cfg.goalRecheckHours) || 24) * 3600_000;
          const due = goals.dueForCheck(now) ?? [];
          // 过期目标由 dueAt 驱动（不可变），所以按 nudgedAt 过滤：刚提过的先放一放，
          // 不然它会永远占住「按目标说」这一支（复核 Phase4-全量 #1）
          const late = (goals.overdue(now) ?? []).filter((g) => !wasNudgedRecently(g, now, recheckMs));
          goal = due[0] ?? late[0] ?? null;
          // 用 id 比：due 与 late 是两次独立查询（各自 clone），引用比较永远是 false（复核 Phase4-4 #10）
          if (goal) {
            const lateIds = new Set((late ?? []).map((g) => String(g?.id ?? '')));
            if (lateIds.has(String(goal.id ?? ''))) goal = { ...goal, __overdue: true };
          }
        } catch (err) {
          log?.write?.('warn', 'hub', `查目标失败（不影响主动行为）：${String(err?.message ?? err)}`);
        }
      }
      // 没有目标时，先走新规则：日期/时间/天气/未完成便签里随机一条，按人设打招呼。
      // goal 仍优先；四类都拿不到（便签空、天气没拉到）才回落到老的那两条。
      let greeting = null;
      if (!goal) {
        try { greeting = greetingHint(now); }
        catch (err) { log?.write?.('warn', 'hub', `主动唤醒由头失败：${String(err?.message ?? err)}`); }
      }
      const prompt = goal
        ? `（你想起他有个目标「${String(goal.title ?? '').slice(0, 60)}」${goal.__overdue ? '，已经过了期限' : '，今天该看一眼'}。不要问“在吗”，直接说这件事，一两句；别催他。）`
        : greeting
          ? greeting.prompt
          : (() => {
          // Phase 5：没有目标时，看「刚才发生了什么」——只认**有结果**的动作（做成/没做成），
          // 仪表盘指标、空的观察都不进提示词：无价值的东西不拿来打扰他。
          // 窗口与上下文块对齐（都是 2 小时）；只认 **brain 发起的** 动作 ——
          // 他点按钮、QQ 桥、hub 维护动作都不算「她做的」（复核 Phase5 #1）；
          // 她自己的主动推送也不能当下一次的由头（#6）；同一件事不重复当依据（#7）。
          const recent = (() => {
            try { return events?.recent?.({ limit: 10, since: now - 2 * 3600_000, kinds: ['action'] }) ?? []; }
            catch { return []; }
          })();
          const basis = [...recent].reverse().find((e) => e.type === 'action'
            && String(e.payload?.origin ?? '') === 'brain'
            && ['done', 'failed'].includes(String(e.payload?.state ?? ''))
            && !['hub/proactiveSay', 'hub/proactiveNow'].includes(String(e.payload?.id ?? ''))
            && !(state.lastBasisId === String(e.payload?.id ?? '') && now - Number(state.lastBasisAt ?? 0) < 2 * 3600_000));
          if (basis) {
            state.lastBasisId = String(basis.payload?.id ?? '');
            state.lastBasisAt = now;
          }
          const last = basis;
          if (last) {
            const what = String(last.payload?.label ?? last.payload?.id ?? '一件事').slice(0, 40);
            const okDone = String(last.payload?.state) === 'done';
            return `（你想起刚才${okDone ? '做成了' : '没做成'}「${what}」，想跟他说一句。不要问“在吗”，直接说，一两句。）`;
          }
          return '（你忽然想起他，想主动说一句。不要问“在吗”，直接说你在想的事，一两句，符合你的人设。）';
        })();
      // internal:true —— 这句是内部指令，不是他说的话；brain 不会把它当用户消息落盘/反思
      const text = await registry.askBrain(prompt, { channel: 'desktop', session: 'proactive', internal: true });
      // 说过一次就把 checkAt 往后推：不然同一个目标会永远占住「该看一眼」分支（复核 Phase4-4 #5）
      if (goal && typeof goals?.apply === 'function') {
        try {
          await goals.apply(goal.id, 'checked', {
            by: 'hub',
            note: '主动提过一次',
            nextCheckAt: now + (Number(cfg.goalRecheckHours) || 24) * 3600_000,
          });
        } catch (err) {
          log?.write?.('warn', 'hub', `推进目标的检查时间失败：${String(err?.message ?? err)}`);
        }
      }
      state.lastProactiveAt = now;
      state.proactiveCount += 1;
      await save();
      bus.emitFromHub({
        type: 'notice',
        payload: { title: '灵溪', text, level: 'info', chat: true, proactive: true, channel: 'desktop', ...(goal ? { goalId: goal.id } : {}) },
      });

      // 可选：推到 QQ。
      // 只走 `hub/proactiveSay` 这一条动作（审计、终态、失败原因都落账）。
      // 2026-11-15：删掉两条旧直连兜底（astrbotSend.send / qq.instance.sendText）——
      // 它们绕开 ActionManager，没有审计也没有终态；「没通道就不发」比「偷偷走另一条路」诚实。
      if (cfg.pushToQQ) {
        if (!actions?.request) {
          bus.emitFromHub({ type: 'metric', payload: { id: 'proactive.qq', label: '主动到 QQ', value: '没发成（没有动作通道）', level: 'warn' } });
          log?.write?.('warn', 'hub', '主动消息没有动作通道，跳过 QQ（旧直连兜底已删除）');
          emit();
          return { ok: true, text };
        }
        const target = cfg.qqTarget && cfg.qqTarget !== 'auto' ? String(cfg.qqTarget) : '';
        try {
          const r = await actions.request({
            id: 'hub/proactiveSay',
            target: 'hub',
            payload: { text, target, umo: cfg.astrbotUmo || '' },
            correlationId: randomUUID(),
            origin: 'hub',
          });
          if (r?.state === 'done') {
            const via = r.result?.via ?? 'qq';
            bus.emitFromHub({ type: 'metric', payload: { id: 'proactive.qq', label: '主动到 QQ', value: `已发（${via}）`, level: 'ok' } });
          } else {
            bus.emitFromHub({ type: 'metric', payload: { id: 'proactive.qq', label: '主动到 QQ', value: '没发成', level: 'warn' } });
            log?.write?.('warn', 'hub', `主动消息没发出去：${r?.error ?? r?.state}`);
          }
        } catch (err) {
          bus.emitFromHub({ type: 'metric', payload: { id: 'proactive.qq', label: '主动到 QQ', value: '没发成', level: 'warn' } });
          log?.write?.('warn', 'hub', `主动消息动作失败：${String(err?.message ?? err)}`);
        }
      }
      emit();
      return { ok: true, text };
    } finally {
      busy = false;
    }
  }

  // 2026-12-02：定时主动说话关掉后，开机这一条是唯一的主动出口。
  // 和 maybeProactive 完全独立：不受 cfg.enabled / 时段 / 额度 / 闲置时间限制，
  // 但每天只发一条（按本地日期记在 life.json），大脑没上线时交回调用方重试。
  async function startupGreeting(now = Date.now()) {
    if (cfg.startupGreeting === false) return { ok: false, reason: '开机问候关着' };
    if (state.startupGreetDate === dayKey(new Date(now))) return { ok: false, reason: '今天已经打过招呼' };
    if (busy) return { ok: false, reason: '上一句还在想' };
    const brain = registry.get?.('brain');
    if (!brain || brain.status !== 'online') return { ok: false, reason: '大脑没接上' };
    const parts = greetingParts(now);
    if (!parts.length) return { ok: false, reason: '没有可说的由头' };
    const prompt = `（开机问候：${parts.join('，')}。把这些自然地揉进一段跟他的打招呼里，按你的人设说，一两句，不要报流水账、不要问“在吗”。）`;
    busy = true;
    try {
      const text = await registry.askBrain(prompt, { channel: 'desktop', session: 'proactive', internal: true });
      state.startupGreetDate = dayKey(new Date(now));
      await save();
      // proactive:true 才会让中枢补一次 TTS、壳弹出「她主动」那一条；否则只有文字。
      bus.emitFromHub({
        type: 'notice',
        payload: { title: '灵溪', text, level: 'info', chat: true, proactive: true, channel: 'desktop' },
      });
      emit();
      return { ok: true, text };
    } finally {
      busy = false;
    }
  }

  function tick() {
    maybeProactive(false).catch((err) => log?.write?.('warn', 'hub', `主动行为失败：${String(err?.message ?? err)}`));
    emit();
  }

  async function start() {
    await load();
    if (timer) clearInterval(timer);
    // 定时主动说话关掉后不再空转；菜单里的「主动发一句」仍可 force 触发。
    if (cfg.enabled !== false) timer = setInterval(tick, cfg.tickMs);
    emit();
    log?.write?.('info', 'hub', `作息已启动（${cfg.activeFrom}-${cfg.activeTo}）；定时主动说话${cfg.enabled === false ? '关' : '开'}，开机问候${cfg.startupGreeting === false ? '关' : '开（每天一条）'}`);
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
    try { unsubChat?.(); } catch { /* 已解绑 */ }
  }

  return { start, stop, maybeProactive, startupGreeting, attachActions, emit, state, config: cfg, mode };
}
