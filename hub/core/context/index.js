// Context Assembly —— V2 T1.4
//
// 一次对话要带哪几样东西进模型？人格、工具清单、记忆块、历史、这一句。
// 以前这四样的「取法」散在 `hub/adapters/brain/index.js` 的 `_ask` 里：
// 历史怎么选、记忆从哪来、人格按哪个渠道——都跟适配器绑着。
//
// 现在「取法」收在这里，适配器只提供 getter。换掉记忆、换掉历史存储、加观察摘要（T3.x）
// 都改这一个文件，Orchestrator 不用动。
//
// ⚠️ 历史选择有一条**用血换来的**规则（2026-11-12 QQ 群串话）：
//   调用方只要**给了**外部上下文（哪怕是空数组），就一律以它为准，**不许回落**共享历史。
//   当时群里单独 @ 她，AstrBot 只递了一条消息，旧逻辑回落 `_sessions['qq']`，
//   把私聊内容带进了群。`selectHistory()` 把这条规则钉死，并用用例守着。

import { estimateTokens } from './token-estimator.js';

// B3 预算初值（§14.4：输入 ≤ 窗口 60%；记忆 top-k ≤8 由 memory 层保证）：
// 人格块**保底不截断**，工具清单只截尾巴，其余按「低优先级先压」的顺序收。
// 窗口默认 64k（deepseek-chat），可通过 assembler 的 budget 覆盖。
export const DEFAULT_BUDGET = Object.freeze({
  windowTokens: 65536,
  inputRatio: 0.6,
  toolsTokens: 1500,
  memoryTokens: 1200,
  diaryTokens: 300,
  // 2026-11-24 睡眠整理：他的作息档案（只桌面、小预算、不参与决策）
  routineTokens: 240,
  affectTokens: 150,
  cognitiveTokens: 300,
  // 2026-11-28 技能层：命中 trigger 才注入的工作流说明，按查询动态取，给 1200 字预算
  skillTokens: 1200,
  // 2026-11-28 会话摘要：上一轮六分区摘要，小预算、不参与决策
  summaryTokens: 600,
  goalTokens: 500,
  eventTokens: 700,
  envTokens: 400,
  calendarTokens: 300,
  dateTokens: 80,
  mediaTokens: 150,
  historyTokens: 4000,
});

// 保留开头几行（【标题】这类），从尾部删行，直到装进 quota
function trimLines(block, quota) {
  const text = String(block ?? '');
  if (!text) return { text: '', trimmed: false };
  if (estimateTokens(text) <= quota) return { text, trimmed: false };
  const lines = text.split('\n');
  while (lines.length > 1 && estimateTokens(lines.join('\n')) > quota) lines.pop();
  // 尾巴上被截掉的提示（别让她以为这就是全部）
  const kept = lines.join('\n');
  return { text: estimateTokens(kept) <= quota ? `${kept}\n（后面还有，按预算省了）` : '', trimmed: true };
}

// 历史按「越近越重要」留：从最新往回装，装不进就停，最后按原顺序返回
function trimHistory(messages, quota) {
  const kept = [];
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const cost = estimateTokens(m.content) + 4;   // 每条消息的固定开销
    if (used + cost > quota && kept.length) break;
    used += cost;
    kept.unshift(m);
  }
  return kept;
}

// 选这一次要带的历史。两处入参形状都容忍：`{role, content}` 或 `{role, text, ...}`。
export function selectHistory({ externalMessages, sharedHistory = [], limit = 12 } = {}) {
  const n = Number(limit);
  // limit=0 是合法值（配置里 historyLimit 的 minimum 就是 0，意思是「不带历史」），
  // 不能当缺省处理成 12 —— 想关历史的人反被塞 12 条（2026-11-14 交叉验证 #5）。
  const cap = Number.isFinite(n) && n >= 0 ? Math.floor(n) : 12;
  // 「给了」就一律以它为准：只认数组；给了别的东西（字符串/对象）也**不许回落**共享历史。
  // 回落是 fail-open，正是 2026-11-12 串话的形状；这里改成 fail-closed（当作空历史）。
  const provided = externalMessages !== undefined && externalMessages !== null;
  const src = provided ? externalMessages : sharedHistory;
  const rows = Array.isArray(src) ? src : [];
  if (cap === 0) return [];
  return rows.slice(-cap)
    .map((m) => ({ role: m?.role, content: String(m?.content ?? m?.text ?? '') }))
    .filter((m) => m.role && m.content);
}

export function createContextAssembler({
  getPersona,
  getToolsPrompt,
  getMemoryBlock,
  getDiaryBlock,
  getRoutineBlock,
  getAffectBlock,
  getCognitiveBlock,
  getSkillBlock,
  getSummaryBlock,
  getGoalBlock,
  getEventBlock,
  getEnvBlock,
  getCalendarBlock,
  getDateBlock,
  getMediaBlock,
  getSharedHistory,
  getHistoryLimit,
  defaultLimit = 12,
  budget = {},
} = {}) {
  const B = { ...DEFAULT_BUDGET, ...(budget ?? {}) };
  // getter 允许同步或异步：await 一下都能接
  return {
    async collect({ channel = 'desktop', session = 'desktop', externalMessages, text = '', noTools = false } = {}) {
      const shared = (await getSharedHistory?.(session)) ?? [];
      const limit = (await getHistoryLimit?.()) ?? defaultLimit;

      const raw = {
        // 2026-11-29：getPersona 多传一个 session —— 群聊/私聊同是 channel='qq'，
        // 要按 session 才能给群聊一份「对外人格」（安那布置的智能体），私聊保留完整。
        persona: (await getPersona?.(channel, session)) ?? '',
        // 2026-11-24 前台分流：闲聊轮不拼工具清单（省 token、少 OOC）。
        // 默认 false，老调用方一个字节都不变。
        toolsPrompt: noTools ? '' : ((await getToolsPrompt?.()) ?? ''),
        memoryBlock: (await getMemoryBlock?.(text)) ?? '',
        // X3：她自己的日记（「想对他说什么」那一段；只桌面渠道，由 getter 决定给不给）
        diaryBlock: (await getDiaryBlock?.(channel)) ?? '',
        // 2026-11-24 睡眠整理：他的作息档案（只桌面、小预算，不参与决策）
        routineBlock: (await getRoutineBlock?.(channel)) ?? '',
        // X6：她现在的状态（记下来的情绪；只桌面、小预算，不参与决策）
        affectBlock: (await getAffectBlock?.(channel)) ?? '',
        // X4-C：资料里的观点（按这一句检索；只桌面、只 accepted、标来源，不是她的立场）
        cognitiveBlock: (await getCognitiveBlock?.(channel, text)) ?? '',
        // 2026-11-28 技能层：按这一句匹配 trigger 的工作流说明（没命中返回空，不占字）
        skillBlock: (await getSkillBlock?.(channel, text)) ?? '',
        // 2026-11-28 会话摘要：上一轮的六分区压缩，按 session 继承（QQ 群/未判会话不给）
        summaryBlock: (await getSummaryBlock?.(session)) ?? '',
        goalBlock: (await getGoalBlock?.(channel)) ?? '',
        eventBlock: (await getEventBlock?.(channel)) ?? '',
        envBlock: (await getEnvBlock?.(channel)) ?? '',
        calendarBlock: (await getCalendarBlock?.(channel, text)) ?? '',
        dateBlock: (await getDateBlock?.(channel)) ?? '',
        mediaBlock: (await getMediaBlock?.(channel)) ?? '',
      };
      let history = selectHistory({ externalMessages, sharedHistory: shared, limit });

      // —— B3 预算 ——
      // 优先级：人格（保底、不截断）> 工具清单 > 记忆 > 目标 > 环境 > 事件 > 历史。
      // 先按总预算给「人格以外的块」分额度（每块还有自己的上限），装不满的余量留给历史；
      // 人格哪怕自己就超了也照原样带（宁可超预算，不许把她变成半个人）。
      const limitTokens = Math.max(1000, Math.floor(Number(B.windowTokens) * Number(B.inputRatio)));
      const cut = [];
      const personaTokens = estimateTokens(raw.persona);
      const available = Math.max(0, limitTokens - personaTokens);
      // 给历史留一块（它接不上就没法对话），其余按**各自上限的比例**分（按优先级贪心会让低优先级块拿 0）
      const reserveForHistory = Math.min(B.historyTokens, Math.floor(available * 0.25));
      const caps = { tools: B.toolsTokens, memory: B.memoryTokens, diary: B.diaryTokens, routine: B.routineTokens, affect: B.affectTokens, cognitive: B.cognitiveTokens, skill: B.skillTokens, summary: B.summaryTokens, goal: B.goalTokens, env: B.envTokens, event: B.eventTokens, calendar: B.calendarTokens, date: B.dateTokens, media: B.mediaTokens };
      const totalCap = Object.values(caps).reduce((n, x) => n + Math.max(0, x), 0) || 1;
      const pool = Math.max(0, available - reserveForHistory);
      const alloc = {};
      for (const [key, cap] of Object.entries(caps)) alloc[key] = Math.min(Math.max(0, cap), Math.floor((pool * Math.max(0, cap)) / totalCap));
      const tools = trimLines(raw.toolsPrompt, alloc.tools);
      if (tools.trimmed) cut.push('tools');
      const memory = trimLines(raw.memoryBlock, alloc.memory);
      if (memory.trimmed) cut.push('memory');
      const diary = trimLines(raw.diaryBlock, alloc.diary);
      if (diary.trimmed) cut.push('diary');
      const routine = trimLines(raw.routineBlock, alloc.routine);
      if (routine.trimmed) cut.push('routine');
      const affect = trimLines(raw.affectBlock, alloc.affect);
      if (affect.trimmed) cut.push('affect');
      const cognitive = trimLines(raw.cognitiveBlock, alloc.cognitive);
      if (cognitive.trimmed) cut.push('cognitive');
      const skill = trimLines(raw.skillBlock, alloc.skill);
      if (skill.trimmed) cut.push('skill');
      const summary = trimLines(raw.summaryBlock, alloc.summary);
      if (summary.trimmed) cut.push('summary');
      const goal = trimLines(raw.goalBlock, alloc.goal);
      if (goal.trimmed) cut.push('goal');
      const env = trimLines(raw.envBlock, alloc.env);
      if (env.trimmed) cut.push('env');
      const event = trimLines(raw.eventBlock, alloc.event);
      const calendar = trimLines(raw.calendarBlock, alloc.calendar);
      const date = trimLines(raw.dateBlock, alloc.date);
      const media = trimLines(raw.mediaBlock, alloc.media);
      if (calendar.trimmed) cut.push('calendar');
      if (event.trimmed) cut.push('event');

      let used = personaTokens + estimateTokens(tools.text) + estimateTokens(memory.text)
        + estimateTokens(diary.text) + estimateTokens(routine.text) + estimateTokens(affect.text) + estimateTokens(cognitive.text)
        + estimateTokens(skill.text) + estimateTokens(summary.text)
        + estimateTokens(goal.text) + estimateTokens(env.text) + estimateTokens(event.text) + estimateTokens(calendar.text) + estimateTokens(date.text) + estimateTokens(media.text);
      // 历史能用的余量：总预算减去前面几块（至少给 1 条，不然对话接不上）
      const historyQuota = Math.max(0, Math.min(B.historyTokens, limitTokens - used));
      const before = history.length;
      history = trimHistory(history, historyQuota);
      if (history.length < before) cut.push('history');
      used += history.reduce((n, m) => n + estimateTokens(m.content) + 4, 0);

      const out = {
        persona: raw.persona,
        toolsPrompt: tools.text,
        memoryBlock: memory.text,
        diaryBlock: diary.text,
        routineBlock: routine.text,
        affectBlock: affect.text,
        cognitiveBlock: cognitive.text,
        skillBlock: skill.text,
        summaryBlock: summary.text,
        goalBlock: goal.text,
        eventBlock: event.text,
        calendarBlock: calendar.text,
        dateBlock: date.text,
        mediaBlock: media.text,
        envBlock: env.text,
        history,
      };
      // 诊断信息不参与序列化（context.test 对返回对象的键位有断言），但测试/日志能读到
      Object.defineProperty(out, 'budget', {
        value: { limitTokens, usedTokens: used, cut, personaTokens, historyQuota },
        enumerable: false,
      });
      if (used > limitTokens) {
        // 人格保底导致的超预算：如实记下来（B5 会据此决定降级/拒答）
        out.budget.overBudget = true;
      }
      return out;
    },
  };
}
