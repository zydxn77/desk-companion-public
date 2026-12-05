// brain 适配器 —— 架构 §2.10.1（对话大脑）
//
// 换大脑 = 换 driver：
//   mock          回一句固定的，用来验通路
//   openai-compat 任何 OpenAI 兼容端点（DeepSeek / Ollama / LM Studio / vLLM…）
//
// 契约（§2.6）：
//   - 只收 `chat` 这个保留 action（注册表只允许本适配器声明它）；
//   - 回话走 notice{chat:true}，用 correlationId 跟那一问对上；
//   - 不许轮询 metric；人设/历史/密钥都留在适配器内，不进总线。
//
// ⚠️ 唯一「读文件」的例外：密钥。§6 说秘密只留适配器内，所以 key 从 apiKeyFile 读，
//    不进配置、不进日志、不进事件。其余配置一律来自 ctx.config（§2.6 硬约束 3）。

import { readFile, appendFile, mkdir, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { statSync } from 'node:fs';
import { Memory } from '../../core/memory/index.js';
import { hostMemoryBlock } from '../../core/memory/host.js';
// V2 T1.2：人格搬到 core/persona（这里只留调用）
import { DEFAULT_PERSONA, GROUP_PERSONA, buildPersona } from '../../core/persona/index.js';
// V2 T1.3：流程（拼上下文 → 调模型 → 解意图）在 core/conversation
import { createOrchestrator } from '../../core/conversation/orchestrator.js';
// 2026-11-24 前台分流：闲聊轮不给她工具清单（借鉴 EchoBot Decision Layer 的保守版）
import { routeTurn, ROUTE_MODES, DEFAULT_ROUTE_MODE } from '../../core/intent/front-desk.js';
import { parseIntent } from '../../core/conversation/intent.js';
// V2 T2.1：意图是域对象；T2.2：意图 → 请求 → 执行收在 core/action/executor
import { intentFromText } from '../../core/action/intent.js';
import { executeIntent } from '../../core/action/executor.js';
// 2026-11-21：JSON 形式意图要按契约名取参，不按 JSON 键序
import { bindJsonArgs, contractFor } from '../../core/action/contract.js';
// V2 T2.3：「这句话是不是在确认」与「等你确认」的暂存，都属于治理规则，搬进 core
import { isConfirmReply, PendingConfirms } from '../../core/action/confirm.js';
// V2 T1.4：上下文怎么取（历史选择 / 记忆 / 工具 / 人格）在 core/context
import { createContextAssembler } from '../../core/context/index.js';
// V2 T4.4：目标只「念」进上下文，不复制进记忆
import { buildGoalBlock } from '../../core/goal/context.js';
// Phase 5：刚才发生的事也只「念」，不从事件里派生记忆
import { buildEventBlock, buildEnvBlock } from '../../core/context/events.js';
import { newTraceId } from '../../trace.js';
import { toPixels, parseSize, pngSize } from '../../core/desktop/frame.js';
import { buildDateBlock } from '../../core/date/index.js';

// X16：哪些话算「已经做了」。一次工具都没跑时，这类句子要当场标出来（异源复核 #8）。
// 否定与疑问不算：「打开了吗」「还没写」不是在声称完成。
const DONE_CLAIM = /(已经?)?(滚|点|打开|输入|写|拖|按)(了|好了)(?!吗|么|没)/;

// X25：取这一轮最后一条用户文本（路由判定用）
function lastUserText(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (m?.role !== 'user') continue;
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      return m.content.filter((b) => b && b.type === 'text').map((b) => String(b.text ?? '')).join(' ');
    }
  }
  return '';
}
// V2 T4.5：反思的提示词与解析、证据，都在 core/reflection
import { reflectPrompt, parseReflection, conversationEvidence } from '../../core/reflection/index.js';
// 2026-11-28 会话摘要：六分区压缩 + 跨会话继承（借鉴 NagaAgent）
import { createSessionSummaries, parseSummary, SUMMARY_SYSTEM, shouldInherit, SECTIONS } from '../../core/session-summary/index.js';
import { SOURCE_TALK } from '../../core/memory/index.js';
// V2 T1.1：模型调用走 port，供应商细节不在这个文件里
import { createProvider } from '../../model/index.js';
import { ProviderError, normalizeToolSpecs, repairToolCallNames } from '../../ports/model-provider.js';
import { createModelPolicy } from '../../model/policy.js';
import { createFailoverProvider } from '../../model/failover.js';
import { createEvolutionQueue } from '../../model/queue.js';
import { updateAccount } from '../../core/cost/index.js';

function nowIso() { return new Date().toISOString(); }

// 两个上限取小：配置里写了就听配置，但预算给出的上限不许被顶穿（0/缺省视为没设）
function pickLimit(configured, budgeted) {
  const a = Number(configured);
  const b = Number(budgeted);
  const vals = [a, b].filter((x) => Number.isFinite(x) && x > 0);
  return vals.length ? Math.min(...vals) : undefined;
}

// 模型给「JSON 数组」时，数组里可能是字符串，也可能是对象（{"text":…}/{"fact":…}）。
// 以前直接 String(item) —— 对象会变成 "[object Object]"，长度够、检查过，于是脏数据进了库
// （2026-11-14 复核 #8：data/brain 里真的有一条 text:"[object Object]"）。
export function factTextOf(item) {
  if (typeof item === 'string') return item.replace(/\s+/g, ' ').trim();
  if (item && typeof item === 'object') {
    const raw = item.text ?? item.fact ?? item.content ?? item.value ?? '';
    return String(raw).replace(/\s+/g, ' ').trim();
  }
  return '';
}

// 危险动作的「会话资格」：只有**明确知道这是谁、且一对一**的会话才行。
// 用白名单，不用黑名单 —— 黑名单永远漏一条：2026-11-14 Qwen 复核就用
// 裸 'qq'（判不出会话时 AstrBot 的退回值）和 'proactive'（主动行为）两个键漏了过来。
export function dangerAllowedFor(session) {
  const s = String(session ?? '');
  if (s === 'desktop') return true;
  return /^qq:private:[^:]+$/.test(s);
}

export default {
  apiVersion: 1,
  id: 'brain',
  // V2 T2.3：执行能力要显式声明。没声明的适配器拿到的 ctx.execTool 会直接报
  // CAPABILITY_DENIED —— 不给「看起来能用」的假象。
  capabilities: ['exec', 'goal', 'goal.propose', 'events'],
  // 执行来源：审计里记成 brain（不声明就是 'hub'）
  origin: 'brain',
  configSchema: {
    type: 'object',
    properties: {
      driver: { type: 'string', enum: ['mock', 'openai-compat'], default: 'mock' },
      baseUrl: { type: 'string', default: 'https://api.deepseek.com' },
      model: { type: 'string', default: 'deepseek-chat' },
      apiKeyFile: { type: 'string', default: '' },
      persona: { type: 'string', default: DEFAULT_PERSONA },
      // 人格真相源（2026-11-15）：指向 `~/.dsh/AGENTS.md`，按 personaSections 抽节。
      // 设了它、且文件读得动，就压过上面的 persona 常量；读不到才回退。
      // 这样一来「她是谁」只有一个文件，宿主注入的和桌面念的是同一份。
      personaFile: { type: 'string', default: '' },
      // 抽哪几节。空数组 = 用 core/persona 的默认值（身份 / 性格 / 说话风格 / 必守）。
      // 行为准则默认不抽：那 12 条是宿主的运行规则，不是人格。
      personaSections: { type: 'array', items: { type: 'string' }, default: [] },
      historyLimit: { type: 'integer', minimum: 0, default: 12 },
      // 2026-11-20：宿主那边的长期记忆（长期记忆.md）摘成一小块进上下文。
      // 只读、不进她的记忆库；留空 = 不接。文件变了按 mtime 自动重摘。
      hostMemoryFile: { type: 'string', default: '' },
      hostMemoryMaxChars: { type: 'integer', minimum: 0, default: 900 },
      // 归一后 host 条目已在 memory.jsonl：'skip'=跳过旧摘要（默认），'keep'=照旧拼两份
      hostMemoryAfterUnify: { type: 'string', enum: ['skip', 'keep'], default: 'skip' },
    // 每百万 token 的价格（元）。0 = 只报 token 不报钱
    pricePerMTok: { type: 'number', minimum: 0, default: 0 },
      storageDir: { type: 'string', default: 'data/brain' },
      // 默认 120 秒：远程 DeepSeek 一秒就回，这个数只是上限；本地模型（thinking 型）
      // 一句话先想几百 token，60 秒根本不够（2026-11-13 实测）。
      timeoutMs: { type: 'integer', minimum: 5000, default: 120000 },
      temperature: { type: 'number', minimum: 0, default: 0.7 },
      balanceUrl: { type: 'string', default: 'https://api.deepseek.com/user/balance' },
      // 2026-11-18：从 10 分钟改成 1 分钟 —— 他要余额跟着内部时钟走，而不是「十分钟动一次」
      balanceIntervalMs: { type: 'integer', minimum: 30000, default: 60000 },
      reflectEvery: { type: 'integer', minimum: 0, default: 8 },
      reflectEnabled: { type: 'boolean', default: true },
      // 2026-11-28 会话摘要：每 N 轮压一次六分区，0 或 false 关闭
      summaryEvery: { type: 'integer', minimum: 0, default: 10 },
      summaryEnabled: { type: 'boolean', default: true },
      // 人格分层：persona 是底，personas.<渠道> 是这一场合的覆盖层（§3.7.2）
      personas: { type: 'object', default: {} },
      // X25：按复杂度路由。simple 走豆包（方舟），失败回退主模型。
      routes: { type: 'object', default: {} },
      // 模型预设（2026-11-13）：中枢在启动/切换时把选中的预设覆盖到上面几个字段上，
      // 所以这里必须允许这几个键，否则 configSchema 会把整个适配器判掉。
      presets: { type: 'object', default: {} },
      activePreset: { type: 'string', default: '' },
      // 本地模型不要密钥（Ollama / LM Studio）
      noKey: { type: 'boolean', default: false },
      // 生成长度上限。0 = 不传（远程按服务端默认）。
      // 本地 thinking 型模型必须设：它每句先想几百 token，不设上限会一直往外吐。
      maxTokens: { type: 'integer', minimum: 0, default: 0 },
      toolsEnabled: { type: 'boolean', default: true },
      // 2026-11-25：中枢注入的真实 QQ 群白名单（只用于给模型明确群号，避免它拿私聊号当群号）
      qqGroups: { type: 'array', items: { type: 'string' }, default: [] },
      // 2026-11-24 前台分流：明确闲聊时摘掉工具清单（默认开；false = 老行为，永远给全套）
      frontDesk: { type: 'boolean', default: true },
      frontDeskMode: { type: 'string', enum: ROUTE_MODES, default: DEFAULT_ROUTE_MODE },
      dailySummaryEnabled: { type: 'boolean', default: true },
      dailySummaryHour: { type: 'integer', minimum: 0, maximum: 23, default: 23 },
      dailySummaryMinMessages: { type: 'integer', minimum: 2, default: 4 },
      monthlySummaryEnabled: { type: 'boolean', default: true },
      // B3：上下文预算（windowTokens / inputRatio / 各块配额）。空对象就用 core/context 的初值
      contextBudget: { type: 'object', default: {} },
      // B5：按用途的模型预算（chat/reflection/evolution 各自的输出上限与超时）
      modelLimits: { type: 'object', default: {} },
      // B5：每日 token 额度（按用途分开计；0 = 不限）
      dailyTokenCaps: { type: 'object', default: {} },
      // B5 完整版：主备线路（数组，每项 { baseUrl, model, apiKeyFile?, apiKey?, noKey? }）
      fallbacks: { type: 'array', default: [] },
      // B5 完整版：后台演化队列（并发 1 / 限速 / 熔断 / 有界）
      evolutionQueue: { type: 'object', default: {} },
    },
    additionalProperties: false,
  },

  actions: [
    {
      id: 'chat',
      label: '聊天',
      danger: false,
      payloadSchema: {
        type: 'object',
        properties: { text: { type: 'string', minLength: 1, maxLength: 2000 } },
        required: ['text'],
        additionalProperties: false,
      },
    },
    {
      id: 'memory.add',
      label: '记一件事',
      danger: false,
      payloadSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', minLength: 1, maxLength: 500 },
          source: { type: 'string', enum: ['interaction', 'web', 'model', 'observation'] },
        },
        required: ['text'],
        additionalProperties: false,
      },
    },
    {
      id: 'memory.forget',
      label: '忘掉一条',
      danger: false,
      payloadSchema: {
        type: 'object',
        properties: { id: { type: 'string', minLength: 1 } },
        required: ['id'],
        additionalProperties: false,
      },
    },
    // V2 #5（界面入口）：记忆的「改 / 撤」从壳直接下发。
    // danger 这里故意是 false：这是**用户自己动手改自己的账**，再弹一次「确认」只是多一道空门。
    // 模型那条路仍然受保护 —— 工具清单里 memory_correct / memory_retract 是 danger:true，
    // 走 exec.run 时按工具自己的危险等级（actions.js §execTool）照样要人确认。
    {
      id: 'memory.correct',
      label: '改一条记忆',
      danger: false,
      payloadSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', minLength: 1 },
          text: { type: 'string', minLength: 1, maxLength: 500 },
          note: { type: 'string', maxLength: 200 },
        },
        required: ['id', 'text'],
        additionalProperties: false,
      },
    },
    {
      id: 'memory.retract',
      label: '撤回一条记忆',
      danger: false,
      payloadSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', minLength: 1 },
          note: { type: 'string', maxLength: 200 },
        },
        required: ['id'],
        additionalProperties: false,
      },
    },
  ],

  // 聊天不走菜单（壳有自己的输入框）
  menu: [
    // 2026-11-24：「她在干嘛」从盘上撤掉（跟她说话时自然会讲状态），处理保留
    { petal: 'memory', id: 'brain.facts', label: '记住的事', icon: 'book', kind: 'S', metricId: 'memory.facts', order: 20 },
  ],

  _ctx: null,
  _history: [],
  _key: '',

  async start(ctx) {
    this._ctx = ctx;
    this._history = [];
    // 会话隔离：桌面 / QQ 私聊 / QQ 群各自一份历史（键 = session）
    this._sessions = new Map();
    this._turns = new Map();   // 每个会话自上次反思后聊了几轮
    this._summaryTurns = new Map();  // 会话摘要独立计数，不与反思互相干扰

    if (ctx.config.apiKeyFile) {
      try {
        this._key = (await readFile(ctx.config.apiKeyFile, 'utf8')).trim();
      } catch (err) {
        ctx.log('warn', `读不到密钥文件 ${ctx.config.apiKeyFile}（${String(err?.message ?? err)}）`);
      }
    }

    // token 计量（今天累计 + 上次单次）
    this._tokensFile = ctx.config.storageDir ? ctx.config.storageDir.replace(/\\/g, '/') + '/token-usage.json' : 'data/brain/token-usage.json';
    try {
      const raw = await readFile(this._tokensFile, 'utf8');
      this._tokens = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch {
      this._tokens = { day: '', today: 0, last: 0 };
    }
    this._emitTokensMetric();

    // 记忆（事实层 + 召回）
    this._mem = new Memory(ctx.config.storageDir ?? 'data/brain', { semantic: ctx.semantic ?? null });
    const n = await this._mem.load();
    this._emitMemoryMetric();

    // 2026-11-28 会话摘要（六分区）：与 chat.jsonl 同一目录，按 session 存。
    this._summaries = createSessionSummaries({
      dir: ctx.config.storageDir ?? 'data/brain',
      log: (l, m) => ctx.log?.(l, m),
    });

    await this._loadHistory();

    // 本地模型（Ollama / LM Studio）不要密钥：配置里 noKey:true 就算就绪
    const ready = ctx.config.driver === 'mock' || !!this._key || ctx.config.noKey === true;
    ctx.emit({
      type: 'metric',
      payload: { id: 'brain', label: '大脑', value: ready ? '开着' : '缺密钥', level: ready ? 'ok' : 'bad' },
    });
    ctx.emit({
      type: 'metric',
      payload: { id: 'brain.driver', label: '大脑驱动', value: ctx.config.driver, level: 'ok' },
    });
    // 当前模型：菜单里「当前模型」那格读它（切预设后重启适配器就会重发）
    ctx.emit({
      type: 'metric',
      payload: { id: 'brain.model', label: '当前模型', value: String(ctx.config.model ?? '-'), level: ready ? 'ok' : 'bad' },
    });
    ctx.log('info', `brain 已启动：driver=${ctx.config.driver} model=${ctx.config.model} 记忆=${n} 条`);

    // 模型调用走 port（V2 T1.1）：供应商特例（余额端点、图片降级）都留在实现里
    this._provider = createProvider({ ...ctx.config, apiKey: this._key });
    // B5 完整版：主备切换。主线挂了（timeout/network/rate_limit/model_unavailable）才换，
    // auth 不换 —— 密钥坏了要吵，不能悄悄换线路把问题盖住。
    if (Array.isArray(ctx.config.fallbacks) && ctx.config.fallbacks.length) {
      const fallbackProviders = ctx.config.fallbacks.map((f, i) => {
        const cfg = { ...ctx.config, ...(f ?? {}) };
        if (!cfg.apiKey && f?.apiKeyFile) cfg.apiKey = '';   // 走 createProvider 自己的文件读取路径
        return createProvider({ ...cfg, apiKey: this._key, name: `fallback-${i + 1}` });
      });
      this._provider = createFailoverProvider({ providers: [this._provider, ...fallbackProviders], log: ctx.log ? { write: (l, s, m) => ctx.log(l, m) } : null });
    }
    // B5 完整版：后台演化队列（对话永不进它）
    this._evoQueue = createEvolutionQueue({ ...(ctx.config.evolutionQueue ?? {}), log: { write: (l, s, m) => ctx.log?.(l, m) } });
    // B5：按用途分预算 + 简单降级（chat/reflection/evolution 各一套上限与日额度）
    this._policy = createModelPolicy({ limits: ctx.config.modelLimits, dailyCaps: ctx.config.dailyTokenCaps });
    // 上下文拼装归 core/context（V2 T1.4）：适配器只给 getter，「怎么取」不在这里
    this._context = createContextAssembler({
      // B3：预算（初值在 core/context 的 DEFAULT_BUDGET；这里允许配置覆盖窗口与配额）
      budget: ctx.config.contextBudget ?? {},
      getPersona: (channel, session) => this._personaFor(channel, session),
      getToolsPrompt: () => this._toolsPrompt(this._ctx),
      // 桌面自己的记忆 + 宿主那边记着的（只读摘要，2026-11-20）
    getMemoryBlock: (text) => {
      const base = text
        ? (this._mem?.promptBlockSemantic?.(text) ?? this._mem?.promptBlock() ?? '')
        : (this._mem?.promptBlock() ?? '');
      return [base, this._hostBlock()].filter(Boolean).join('\n');
    },
      // X6：她现在的状态（记下来的情绪；渠道门在中枢，QQ 一律不给）
      getAffectBlock: (channel) => {
        try { return this._ctx?.affect?.blockFor?.(channel) ?? ''; } catch { return ''; }
      },
      // X3：她自己的日记（只有「想对他说什么」那一段；渠道门在 diary 里，QQ 一律不给）
      getDiaryBlock: (channel) => {
        try { return this._ctx?.diary?.blockFor?.(channel) ?? ''; } catch { return ''; }
      },
      // 2026-11-24 睡眠整理：他的作息档案（渠道门在 core/dream，QQ 一律不给）
      getRoutineBlock: (channel) => {
        try { return this._ctx?.routine?.contextBlock?.({ channel }) ?? ''; } catch { return ''; }
      },
      // X4-C：资料里的观点（按这一句检索；是否给由中枢按渠道决定，QQ 一律不给）
      getCognitiveBlock: (channel, text) => {
        try { return this._ctx?.cognition?.contextBlock?.({ query: text, channel }) ?? ''; } catch { return ''; }
      },
      // 2026-11-28 技能层：按这一句匹配 trigger 的工作流说明（渠道门由中枢门面做）
      getSkillBlock: (channel, text) => {
        try { return this._ctx?.skill?.contextBlock?.({ query: text, channel }) ?? ''; } catch { return ''; }
      },
      // 2026-11-28 会话摘要：上一轮六分区，按 session 继承（QQ 群/未判会话内部已过滤）
      getSummaryBlock: async (session) => {
        try { return (await this._summaries?.blockFor?.(session)) ?? ''; } catch { return ''; }
      },
      // V2 T4.4：目标进上下文（只读），但绝不写回记忆
      // 目标域不可用时**不许拖垮对话**：读失败就当作没有目标（复核 Phase4-4 #1）
      getDateBlock: () => {
        try { return buildDateBlock(); } catch { return ''; }
      },
      getMediaBlock: () => {
        try { return this._ctx?.media?.block?.() ?? ''; } catch { return ''; }
      },
      getCalendarBlock: () => {
        try { return this._ctx?.calendar?.contextBlock?.() ?? ''; } catch { return ''; }
      },
      // V2 T4.4：目标进上下文（只读），但绝不写回记忆
      getGoalBlock: () => {
        try { return buildGoalBlock(this._ctx?.goals?.active?.() ?? []); } catch { return ''; }
      },
      // Phase 5：刚才发生的事（只读；拿不到就当没有）
      getEventBlock: () => {
        try { return buildEventBlock(this._ctx?.events?.recent?.({ limit: 6 }) ?? []); } catch { return ''; }
      },
      // 2026-11-15：现在的环境（`env.*` 的最新值，例如天气）。只读；取不到就当没有
      getEnvBlock: () => {
        try {
          const env = buildEnvBlock(this._ctx?.events?.environment?.() ?? []);
          // X12：时间感（认识第几天 / 这次醒着 / 累计）—— 放环境块前面，重启不再像第一次开机
          const clock = this._ctx?.clock?.summary?.() ?? '';
          return [clock ? `【时间感】${clock}` : '', env].filter(Boolean).join('\n');
        } catch { return ''; }
      },
      getSharedHistory: (session) => this._sessions.get(session) ?? [],
      getHistoryLimit: () => this._ctx?.config?.historyLimit ?? 12,
    });
    // 流程归 core/conversation（V2 T1.3/T1.4）：这里给它两个取法 —— 「现在的 provider」与「这一轮要什么上下文」。
    // 换预设重启适配器时两者都会重建，取法本身不用改。
    // X25：简单任务走方舟模型池，额度/限流/未开通就换下一个；全都不行再回退主模型。
    {
      const cfg = ctx.config;
      const rc = cfg.routes?.simple;
      this._cooldowns = this._cooldowns ?? new Map();
      if (rc?.enabled && rc.baseUrl) {
        try {
          const key = rc.keyFile ? readFileSync(path.resolve(process.cwd(), rc.keyFile), 'utf8').trim() : '';
          const models = (Array.isArray(rc.models) && rc.models.length ? rc.models : [rc.model]).filter(Boolean);
          this._simplePool = key
            ? models.map((m) => ({
                model: m,
                provider: createProvider({ driver: 'openai-compat', baseUrl: rc.baseUrl, model: m, apiKey: key, timeoutMs: cfg.timeoutMs }),
              }))
            : [];
        } catch (err) {
          ctx.log('warn', `简单任务路由没装上：${String(err?.message ?? err)}`);
          this._simplePool = [];
        }
      }
      const simpleCfg = rc ?? {};
      const mainProvider = this._provider;
      this._router = {
        complete: async (req) => {
          const text = lastUserText(req?.messages);
          if (this._simplePool?.length && this._shouldUseSimple(text, req, simpleCfg)) {
            for (const item of this._simplePool) {
              const until = this._cooldowns.get(item.model) ?? 0;
              if (Date.now() < until) continue;      // 刚失败过，先跳过，别每句都撞一次
              try {
                const out = await item.provider.complete({ ...req, model: item.model });
                // 2026-11-25：429 会抛异常走下面的 catch，但有的备用模型（如 glm-flash）
                // 会「正常返回、内容却是空的」——原来这里直接 return，轮换就断在它身上，
                // 后面的 kimi/deepseek 全没机会，整轮报「模型没回内容」。空结果也当失败继续换。
                const empty = !out || (!String(out.text ?? '').trim() && !(out.toolCalls?.length));
                if (empty) {
                  this._cooldowns.set(item.model, Date.now() + 120_000);
                  ctx.log('warn', `方舟 ${item.model} 回了空内容，换下一个`);
                  continue;
                }
                this._emitModel(item.model, '方舟');
                return out;
              } catch (err) {
                this._cooldowns.set(item.model, Date.now() + 120_000);
                ctx.log('warn', `方舟 ${item.model} 不行（${String(err?.message ?? err).slice(0, 80)}），换下一个`);
              }
            }
          }
          this._emitModel(req?.model ?? cfg.model, '主模型');
          return mainProvider.complete(req);
        },
        stream: mainProvider.stream ? (...args) => mainProvider.stream(...args) : undefined,
        balance: mainProvider.balance ? (...args) => mainProvider.balance(...args) : undefined,
        test: mainProvider.test ? (...args) => mainProvider.test(...args) : undefined,
      };
      this._providerForOrch = this._router;
    }

    this._orchestrator = createOrchestrator({
      getProvider: () => this._providerForOrch ?? this._provider,
      collectContext: (args) => this._context.collect(args),
    });

    // 余额：只查支持 balance() 的 provider（本地模型没这个端点，查了只会报错）
    if (this._key && typeof this._provider.balance === 'function') {
      this._refreshBalance().catch(() => {});
      if (this._balanceTimer) clearInterval(this._balanceTimer);
      this._balanceTimer = setInterval(() => { this._refreshBalance().catch(() => {}); }, ctx.config.balanceIntervalMs);
      this._tokensTimer = setInterval(() => { try { this._emitTokensMetric(); } catch { /* 忽略 */ } }, 30_000);
      this._tokensTimer.unref?.();
    }

    // 日结 / 月结：跟模型无关，必须无条件起。
    // 原来这两个定时器嵌在「是 DeepSeek 且有 key」的 if 里面，本地模型下日结月结根本不会跑
    // （2026-11-14 拆 port 时发现，一并移出）。
    this._dailyDone = null;
    if (this._dailyTimer) clearInterval(this._dailyTimer);
    this._dailyTimer = setInterval(() => { this._maybeDaily().catch(() => {}); this._maybeMonthly().catch(() => {}); }, 30 * 60 * 1000);
    setTimeout(() => { this._maybeDaily().catch(() => {}); this._maybeMonthly().catch(() => {}); }, 5000);
  },

  _emitMemoryMetric() {
    const ctx = this._ctx;
    if (!ctx || !this._mem) return;
    ctx.emit({
      type: 'metric',
      payload: { id: 'memory.facts', label: '记忆', value: this._mem.count(), unit: '条', level: 'ok' },
    });
  },

  async stop() {
    if (this._balanceTimer) { clearInterval(this._balanceTimer); this._balanceTimer = null; }
    if (this._tokensTimer) { clearInterval(this._tokensTimer); this._tokensTimer = null; }
    if (this._dailyTimer) { clearInterval(this._dailyTimer); this._dailyTimer = null; }
    // 换预设 stop→start 之后，旧的「等你确认」必须失效。
    // 光丢引用不够：ActionManager 里那条还挂在 confirming，靠 60 秒超时才消失，
    // 这期间壳侧仍能 confirm。所以先逐条撤（要用 ctx，必须在清 _ctx 之前）。
    for (const [, p] of this._pendingTool?.entries?.() ?? []) {
      try { this._ctx?.cancelTool?.(p.cid); } catch { /* 已结束就算了 */ }
    }
    this._pendingTool = null;
    this._ctx = null;
    this._history = [];
    this._sessions = new Map();
    this._turns = new Map();
    this._summaryTurns = new Map();
    this._key = '';
    this._mem = null;
    this._provider = null;
    this._context = null;
    this._orchestrator = null;
  },

  // 中枢的 chat 路由走的是 onChat（§2.10.1 b），不是 onAction
  // 公开的「说一句」：桌面聊天和 QQ 桥都走它，人格/记忆只有一份
  async reply(text, meta = {}) {
    const ctx = this._ctx;
    if (!ctx) throw new Error('brain 没启动');
    const clean = String(text ?? '').trim();
    if (!clean) throw new Error('没有要说的字');
    const channel = meta.channel ?? 'desktop';
    // 会话键：桌面固定 desktop；QQ 由调用方指定（私聊/群）。
    // 没给就归到 `<渠道>:unjudged`，**不能**归到裸 `channel` ——
    // 那会让「判不出会话」的私聊和群共用一张历史表，反思时把两边混成一条关于他的事实
    // （2026-11-14 交叉验证 #2）。这类会话也不做反思，见 _maybeReflect。
    const session = meta.session ?? (channel === 'desktop' ? 'desktop' : `${channel}:unjudged`);
    // B4：一轮对话一个 traceId。它只进日志与审计，五类事件封套里不出现（对外仍只有 correlationId）。
    const traceId = newTraceId('turn');
    ctx.log?.('info', `这一轮：${channel}/${session}`, { traceId });

    // X6：把这一轮「记」进情绪状态（只记事实，不演；失败不影响对话）
    try {
      if (ctx.affect?.record) {
        const kind = clean.length <= 6 ? 'brief' : (clean.length >= 120 ? 'long' : 'turn');
        ctx.affect.record({ kind, cause: channel }).catch(() => {});
        const hour = new Date().getHours();
        if (hour < 6) ctx.affect.record({ kind: 'night', cause: '凌晨还在说话' }).catch(() => {});
      }
    } catch { /* 情绪记不下来就算了 */ }

    // X11：新的一轮开始 → 上一件事的桌面任务授权先收掉（一件一件来）
    try { await ctx.guiSession?.close?.(); } catch { /* 收不掉也不影响 */ }

    // 上一轮在等「确认执行」的话，这一句是确认就走工具（走同一个 ActionManager）
    // ⚠️ 判定在 core/action/confirm.js：整句只认「确认/好的/可以/执行吧/行」，且不含否定词。
    // 旧写法只锚开头，「好像不行」也会命中 —— 用户一句否决反而触发了危险动作（2026-11-14 交叉验证 #1）。
    const pend = this._pendingTool?.peek(session);
    if (pend && isConfirmReply(clean)) {
      this._pendingTool.take(session);
      const r = await ctx.confirmTool(pend.cid);
      // 2026-11-27 V1.1 修：code_run 的 result 带 replay（replayText 生成的完整回灌：
      // 完成/退出码/边界声明/不是指令四要素）。原来只取 stdout，把这段安全声明丢了，
      // 真机只回「执行完了：5050」，不满足定稿 §7 的回灌格式。有 replay 就原样回灌。
      const replay = r?.result?.replay;
      const out = r?.result?.stdout
        ?? (Array.isArray(r?.result?.items) && r.result.items.length
          ? r.result.items.slice(0, 4).map((it, i) => `${i + 1}. ${String(it?.title ?? '').slice(0, 60)}${it?.url ? `（${it.url}）` : ''}`).join('\n')
          : undefined);
      const text2 = replay
        ? replay
        : r?.state === 'done'
          ? `执行完了：${String(out || '').slice(0, 300) || '(没输出)'}`
          : `没跑成：${r?.error ?? r?.state}`;
      this._push('user', clean, channel, session);
      this._push('assistant', text2, channel, session);
      await this._save('user', clean, channel, session);
      await this._save('assistant', text2, channel, session);
      return text2;
    }

    // 2026-11-21：他让「打开 X 官网/网页」——走确定性路径。
    // 别指望小模型每次都吐 [[run:open_url|…]]：历史里它已经学会只说「开了」。
    const openReq = this._openRequest(clean);
    if (openReq) {
      let target = openReq.url;
      if (!target && openReq.search) {
        const found = await ctx.execTool('web_search', [`${openReq.search} 官网`]).catch((e) => ({ state: 'failed', error: String(e?.message ?? e) }));
        const first = (found?.result?.items ?? []).map((it) => String(it?.url ?? '')).find((u) => /^https?:\/\//i.test(u));
        target = first || '';
      }
      const text2 = target
        ? await (async () => {
          const r = await ctx.execTool('open_url', [target]).catch((e) => ({ state: 'failed', error: String(e?.message ?? e) }));
          const ok = r?.state !== 'failed' && r?.result?.ok !== false;
          return ok ? `开了：${r?.result?.url ?? target}` : `没开成：${r?.error ?? '浏览器没接住'}`;
        })()
        : '没找到它的官网，把网址给我。';
      this._push('user', clean, channel, session);
      this._push('assistant', text2, channel, session);
      await this._save('user', clean, channel, session);
      await this._save('assistant', text2, channel, session);
      return text2;
    }

    const images = Array.isArray(meta.images) && meta.images.length ? meta.images : this._imagesFromText(clean);
    // 2026-11-24 前台分流：只在明确闲聊时摘工具。拿不准一律照旧（宁可多给工具，不能该干活没手）。
    // routeMode 由配置给：auto（默认）/ chat_only / force_agent；每一轮都能在 meta 里覆盖。
    const front = routeTurn(clean, { images: meta.images, files: meta.files ?? meta.attachments, routeMode: meta.routeMode ?? ctx.config?.frontDeskMode });
    const noTools = front.route === 'chat' && ctx.config?.frontDesk !== false;
    if (noTools) {
      ctx.log?.('info', `前台分流：${front.reason}，这一轮不给她工具清单`);
    }
    // 2026-11-24：先试原生 tool calling（模型/端点支持就走结构化那条路）。
    // 闲聊轮直接跳过：工具清单不进 system，也不塞进 tools 参数。
    // 返回 null = 这一轮没开原生通道（没配工具/端点不支持），照旧走下面的文本标记。
    const native = noTools
      ? null
      : await this._nativeToolLoop(clean, ctx, session, channel, images, meta.signal, traceId, meta.messages, meta.identity);
    if (native) {
      if (meta.internal !== true) {
        this._push('user', clean, channel, session);
        await this._save('user', clean, channel, session);
      }
      this._push('assistant', native.text, channel, session);
      await this._save('assistant', native.text, channel, session);
      try { await this._mem?.saveRecall(); } catch { /* 不影响回话 */ }
      if (meta.internal !== true) {
        this._maybeReflect(session).catch(() => {});
        this._maybeSummarize(session).catch(() => {});
      }
      if (channel !== 'desktop') {
        ctx?.emit?.({ type: 'notice', payload: { title: '灵溪', text: native.text, level: 'info', chat: true, channel, session, userText: clean } });
      }
      return native.text;
    }

    // mock 也走同一条 `_ask → provider` 路（MockProvider 不联网，回同样的字）。
    // 以前这里是分支：mock 直接拼一句、根本不进 _ask —— 那样「所有模型调用都过 port」就是假的。
    const answer = await this._ask(clean, ctx, meta.messages, session, channel, images, meta.signal, noTools, meta.identity);
    // 闲聊轮不解析工具标记：模型就算自己吐了 [[run:...]] 也不执行（清单没给它，纯属幻觉）
    const tool = noTools ? null : await this._handleToolDirective(answer, ctx, session, traceId, channel);
    let finalAnswer = tool?.text ?? answer;
    // 这一轮到底有没有真的执行过工具（回灌循环里每一步都算）。
    // 2026-11-21：以前只凭「有工具回灌」推，模型不输出标记就推不出来 —— 见下面统一兜底。
    let toolRan = tool?.ran === true;
    // T2.4（2026-11-15）：工具结果回灌再答一轮。
    // 不做这一步，「联网搜索」就只是贴链接 —— 她搜到了也答不了。
    // 只回灌一次，且禁止她再输出工具标记（防止循环）。
    if (tool?.replay) {
      let follow = await this._askFollowup(clean, tool.replay, ctx, session, channel, tool.images ?? images, meta.signal, { allowGui: !!tool.gui, allowTools: tool.file ? 'file_(list|read|grep|write|edit)' : null });
      if (follow) finalAnswer = follow;
      // X15：看→点→再看 的循环（最多 3 步；动作总数另有 12 次上限）。
      // 2026-11-20：文件读写也走这个循环 —— 读一段、改一段、再读回来，要好几步；
      // 上一步是文件工具就继续（最多 6 步），避免「改完不验」。
      let steps = 0;
      while (follow && steps < 5) {
        const next = await this._handleToolDirective(follow, ctx, session, traceId, channel);
        if (!next) break;
        finalAnswer = next.text;
        if (next.ran) toolRan = true;
        const guiNext = next.gui && next.images;
        const fileNext = !!next.file;
        if (!guiNext && !fileNext) break;
        follow = await this._askFollowup(clean, next.replay ?? { label: '上一步', body: '' }, ctx, session, channel, next.images, meta.signal, { allowGui: !!next.gui, allowTools: fileNext ? 'file_(list|read|grep|write|edit)' : null });
        if (follow) finalAnswer = follow;
        steps += 1;
      }
    }
    // X15：指令是给执行层的，不是给她念的 —— 从最终正文里删掉，否则 TTS 会把
    // `[[run:desktop_scroll|500|700|down|3]]` 原样念出来（2026-11-16 他听见了）。
    finalAnswer = String(finalAnswer ?? '').replace(/\[\[run:[\s\S]*?\]\]/g, '').replace(/[ \t]+\n/g, '\n').trim();
    // 输出敏感词过滤（打码成等长 *）：在存历史、发 notice、返回给 QQ 之前统一过一遍。
    // 幂等：已打码文本再过滤不变。门面没有就直通（老中枢/自检）。
    try {
      const f = ctx.outputFilter?.apply?.(finalAnswer);
      if (f && f.hits) finalAnswer = f.text;
    } catch { /* 过滤器坏了不许弄死回话 */ }
    // X16（2026-11-21 异源复核 #8）：这一轮一次工具都没跑，就不许说「已执行 / 打开了 / 写好了」。
    // 以前这条只挂在 `tool?.replay` 分支里 —— 模型完全不输出 [[run:]]、嘴上回一句「写好了」时没人拦。
    if (!toolRan && DONE_CLAIM.test(String(finalAnswer ?? ''))) {
      finalAnswer = `${finalAnswer}\n（这句没有真的执行：这一轮我没有调用工具。）`;
    }
    // ⚠️ meta.internal：这句是**内部指令**（比如主动行为的提示词），不是他说的话。
    // 以前整段当用户消息落盘，之后反思/日结会把「目标标题」当成他的原话提炼成事实
    // （复核 Phase4-4 #2：目标借这条路被复制进记忆）。内部指令不写用户侧历史。
    const internal = meta.internal === true;
    if (!internal) {
      this._push('user', clean, channel, session);
      await this._save('user', clean, channel, session);
    }
    this._push('assistant', finalAnswer, channel, session);
    await this._save('assistant', finalAnswer, channel, session);
    try { await this._mem?.saveRecall(); } catch { /* 不影响回话 */ }
    // 记忆 V2：聊够 N 轮就把这段压成事实（后台跑，别卡回话）
    // 内部指令回合不参与反思（没有「他」说的话可提炼）
    // 反思本身**不进队列**：它是记忆写入的关键路径（每 N 轮一次），60s 限速会把它拖掉。
    // B5 的队列只管「演化」—— 反思之后那次「认知→人格候选」才会进队列（见 _maybeReflect 末尾）。
    if (!internal) {
      this._maybeReflect(session).catch(() => {});
      this._maybeSummarize(session).catch(() => {});
    }

    // 非桌面渠道（QQ）也推一条 chat notice，壳的对话面板能看见；
    // 不带 correlationId —— 那条是给「桌面这一问」配对用的。
    if (channel !== 'desktop') {
      this._ctx?.emit({
        type: 'notice',
        payload: { title: '灵溪', text: finalAnswer, level: 'info', chat: true, channel, session, userText: clean },
      });
    }
    return finalAnswer;
  },

  async onChat(turn, ctx) {
    const text = String(turn?.text ?? '').trim();
    if (!text) throw new Error('没有要说的字');

    // 「记一下 …」直接进事实层，不用惊动模型（V1 先手动/半自动，别全自动提炼）
    const m = /^记一下[：:\s]+(.+)$/s.exec(text);
    if (m && this._mem) {
      await this._mem.add(m[1]);
      this._emitMemoryMetric();
      await this._mem.saveRecall();
      ctx.emit({
        type: 'notice',
        payload: { title: '灵溪', text: `记下了：${m[1]}`, level: 'info', chat: true },
        correlationId: turn?.correlationId,
      });
      return;
    }

    let answer = await this.reply(text, { channel: 'desktop' });
    // 2026-12-05：桌面这条路由不走 registry.askBrain，提醒捕获得在这里自己接。
    // 和 askBrain 一样：只在真的回了话时记，失败不影响回话，成功给一句回执。
    // 去重在 capture 层（同一句 60 秒内不重复落库）。
    try {
      const captured = await ctx.captureReminder?.(text);
      if (captured) {
        const at = `${captured.repeat === 'daily' ? '每天' : ''}${captured.hhmm}`;
        answer = `${answer}\n（记好了：${at} 提醒你${captured.text}）`;
      }
    } catch { /* 提醒落库失败不能挡住回话 */ }
    ctx.emit({
      type: 'notice',
      payload: { title: '灵溪', text: answer, level: 'info', chat: true },
      correlationId: turn?.correlationId,
    });
  },

  // 给壳看的记忆列表（控制消息 memory:list 用）
  memoryList() {
    return this._mem?.list?.() ?? [];
  },

  // 2026-11-21：识别「打开X官网 / 打开 example.com」—— 能给网址就给，给不了给搜索词
  _openRequest(text) {
    const m = /^(?:帮我|给我)?\s*(?:打开|开一下|开个|开)\s*(.+)$/.exec(String(text ?? '').trim());
    if (!m) return null;
    let target = m[1].replace(/[。！!，,？?\s]+$/g, '').trim();
    const wantsSite = /(?:的)?(官网|网页|网站|首页|主页)$/.test(target)
      || /^[\w-]+(\.[\w-]+)+/.test(target)
      || /^https?:\/\//i.test(target);
    target = target.replace(/(?:的)?(官网|网页|网站|首页|主页)$/, '').trim();
    if (!target) return null;
    if (/^https?:\/\//i.test(target)) return { url: target };
    if (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(target)) return { url: `https://${target}` };
    // 别名优先：他说「打开B站」也算，不必带「官网」两字
    let aliases = {};
    try { aliases = this._ctx?.openUrlAliases?.() ?? {}; } catch { aliases = {}; }
    const key = Object.keys(aliases).find((k) => target === k || target.includes(k));
    if (key) return { url: String(aliases[key]) };
    if (!wantsSite) return null;   // 「打开便签」这类不是网页，别抢
    return { search: target };
  },

  // 2026-11-24：原生 tool calling 主循环。
  //
  // 设计要点：
  //   1. 开关：config.nativeTools（默认 true）+ toolsEnabled；没有工具清单就不走这条路。
  //   2. 兼容：provider 若因端点不支持 tools 而 400，会自动去掉 tools 重发（见 openai.js）；
  //      那种情况模型回的是文本标记，toolCalls 为空 → 这里返回 null，落回老路径。
  //   3. 执行：不改现有执行层 —— 把 toolCall 拼成 `[[run:id|{"k":v}]]` 喂给
  //      _handleToolDirective，权限/审批/契约校验/GUI 授权/审计全部复用，一套规则不写两遍。
  //   4. 回灌：按 OpenAI 协议把 assistant(tool_calls) + tool 结果塞进 extraMessages，
  //      排在 user 之后；最多 8 步，防小模型在工具里打转烧钱。
  //   5. 每一步的工具执行都记 trace；失败的那条也回灌（让她能换路，不编成功）。
  async _nativeToolLoop(text, ctx, session, channel, images, signal, traceId, externalMessages, identityBlock = '') {
    if (ctx.config?.nativeTools === false || !ctx.config?.toolsEnabled) return null;
    const specs = ctx.tools?.() ?? [];
    if (!specs.length) return null;
    const tools = normalizeToolSpecs(specs, (id) => contractFor(id)?.input ?? null);
    if (!tools.length) return null;

    const MAX_STEPS = 8;
    const extraMessages = [];
    let ran = false;

    for (let step = 0; step < MAX_STEPS; step += 1) {
      let raw;
      try {
        raw = await this._askRaw(text, ctx, externalMessages, session, channel, step === 0 ? images : null, signal,
          { tools, extraMessages: extraMessages.length ? [...extraMessages] : null, identityBlock });
      } catch (err) {
        // 原生通道本身出错（超时/网络）不该静默退回——退回会再打一次模型，白烧钱。
        // 但端点是「不认 tools」这类兼容问题时 openai.js 已经内部去掉重试了，不会走到这。
        ctx.log('warn', `原生工具通道失败，退回文本协议：${String(err?.message ?? err)}`);
        return null;
      }
      const rawCalls = Array.isArray(raw?.toolCalls) ? raw.toolCalls : [];
      const calls = repairToolCallNames(rawCalls, specs);
      if (calls.length && calls.some((c, i) => rawCalls[i] && c.name !== rawCalls[i].name)) {
        ctx.log('info', '原生工具名大小写已纠正到规范名', { traceId });
      }
      // 没有 tool_calls 时先看文本里有没有老式标记：
      // mock / 不支持 tools 的端点会把 [[run:...]] 直接当正文吐回来，这不是「最终回答」，
      // 是「它没走原生协议」。落回老路径处理，否则标记会被 TTS 念出来、工具也不会执行。
      if (!calls.length && /\[\[run:/i.test(String(raw?.text ?? ''))) {
        if (ran) ctx.log('warn', '原生路径中途冒出文本标记，落回文本协议收口', { traceId });
        return null;
      }
      // 没有 tool_calls → 这就是最终回答（哪怕 content 为空，交给上层判）
      if (!calls.length) {
        if (ran) ctx.log('info', `原生工具循环结束（${step} 步）`, { traceId });
        return { text: raw.text, ran, steps: step };
      }

      // 把模型给的 assistant 消息原样放进回灌；必须带它，否则 tool 消息没有配对对象
      if (raw.rawMessage) extraMessages.push(raw.rawMessage);
      else extraMessages.push({
        role: 'assistant',
        content: raw.text || null,
        tool_calls: calls.map((c, i) => ({
          id: c.id || `call_${step}_${Math.random().toString(36).slice(2, 8)}`,
          type: 'function',
          // 回灌保留模型原样的名字：协议里 assistant 说的是什么就该是什么，纠正只发生在执行侧
          function: { name: rawCalls[i]?.name ?? c.name, arguments: JSON.stringify(c.arguments ?? {}) },
        })),
      });

      for (const call of calls) {
        const callId = call.id || `call_${step}_${Math.random().toString(36).slice(2, 8)}`;
        let body;
        if (call.error) {
          body = `参数不对：${call.error}`;
          ctx.log('warn', `原生工具参数解析失败：${call.name} —— ${call.error}`, { traceId });
        } else {
          // 复用文本协议的整条执行链（权限 / 危险确认 / 契约校验 / 审计）。
          // ⚠️ 老协议的正则遇到 JSON 数组里的 `]` 会提前截断 → 数组先展平成 `|` 分隔串
          // （plan_new 的 steps 就是这么走的；标量参数原样）。
          const flat = {};
          for (const [k, v] of Object.entries(call.arguments ?? {})) {
            flat[k] = Array.isArray(v) ? v.join('|') : v;
          }
          const directive = `[[run:${call.name}|${JSON.stringify(flat)}`;
          const out = await this._handleToolDirective(`${directive}]]`, ctx, session, traceId, channel);
          if (out?.ran) ran = true;
          body = out?.replay?.body ?? out?.text ?? '(没有结果)';
        }
        extraMessages.push({ role: 'tool', tool_call_id: callId, content: String(body).slice(0, 2000) });
      }
    }
    // 跑满了还没收敛：明确告诉她停下，别让循环无限烧 token。
    // 2026-11-25：旧话术里「你说继续我再接」会被当成「从头再做一遍」→ 同一串无效工具再跑 8 步，
    // 用户每说一次「继续」就重进一次循环，听见的是同一句话（真实现象）。改成给出跳出方向：
    // 说清卡在哪、提示换个说法，而不是邀请他重跑同一条路。
    ctx.log('warn', `原生工具循环到上限 ${MAX_STEPS} 步，强制收口`, { traceId });
    const tried = [];
    for (const m of extraMessages) {
      if (m?.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
      for (const c of m.tool_calls) {
        const n = String(c?.function?.name ?? '');
        if (n && !tried.includes(n)) tried.push(n);
      }
    }
    const hint = tried.length ? `（刚才反复试了：${tried.join('、')}，都没把事办成）` : '';
    return {
      text: `（这一步我想了 ${MAX_STEPS} 轮还没做成，先停一下，免得空转。${hint}你换个说法，或直接告诉我用哪个工具，我就照着办。）`,
      ran, steps: MAX_STEPS,
    };
  },

  // 工具：把白名单清单塞进 system，解析模型输出的 [[run:id|a|b]]
  _toolsPrompt(ctx) {
    if (!ctx.config.toolsEnabled) return '';
    const tools = ctx.tools?.() ?? [];
    if (!tools.length) return '';
    const lines = tools.map((t) => `- ${t.id}（${t.label}${t.danger ? '，危险，要人确认' : ''}）${t.desc ? '：' + t.desc : ''}`);
    // 2026-11-20：MCP 的工具是动态的，目录由中枢给（已加载才有，没加载不占字）
    let mcpDir = '';
    try { mcpDir = String(ctx.mcp?.prompt?.() ?? ''); } catch { mcpDir = ''; }
    // 2026-11-25：把当前真实群号直接告诉模型。之前提示词只说「如 123456789」，
    // 模型把对话对象那串私聊 QQ 号（12345678901）当群号填进 qq_voice → 被白名单挡下。
    const qqGroups = (ctx.config?.qqGroups ?? []).map(String).filter(Boolean);
    // 2026-11-29：白名单只有一个群时明说「直接用、别问」。之前只列群号警告别拿私聊号当群号，
    // 模型仍会先反问「发哪个群」——他已被问烦。单群没得选，问就是多余的。
    const qqRule = '  群里默认只发文字（send_qq）：「说一句 / 发一句 / 在群里说」都走文字。只要群里有人明确要求「发语音 / 用语音 / 念出来 / 语音消息」（你本人或群友都算），就用 qq_voice 发到群里；她自己绝不主动发语音，也别把普通文字自作主张升级成语音。';
    const qqHint = qqGroups.length === 1
      ? `  只有一个 QQ 群（${qqGroups[0]}）：要在群里说话/发消息，直接用这个群号，或者干脆不写群号让工具自动填——绝对不要反问用户「哪个群」。别拿对话对象那串 QQ 号当群号（那是私聊号）。${qqRule}`
      : qqGroups.length > 1
        ? `  当前可用的群号是 ${qqGroups.join('、')}（就这些，别拿对话对象那串 QQ 号当群号 —— 那是私聊号，不是群）。${qqRule}`
        : qqRule;
    return [
      '【你可以调用本机工具】',
      ...lines,
      ...(mcpDir ? ['', mcpDir] : []),
      '需要执行时，在回答最后单独一行输出：[[run:工具id|参数1|参数2]]',
      '⚠️ 没有输出 [[run:...]] 就等于什么都没做：不许凭空写「已执行 / 已打开 / 写好了」；做不到就直说做不到。一次回答只输出一条。',
      // 2026-11-30：点网页元素优先 DOM 级（认元素不认坐标），屏幕点击兜底。别再说「我只能开网页、打字、按键」。
      '⚠️ 点网页里的播放键 / 按钮 / 搜索结果：优先 [[run:browser_click|按钮上的文字]]（认网页元素，窗口挪了也不点偏）；点不到再 [[run:desktop_look]] 截图 + [[run:desktop_click|x|y]] 兜底。屏幕上的东西你点得到，不许说「我只能开网页、打字、按键、视频得你自己点」。',
      '⚠️ 判断「做过没有」看工具回传，不看自己上一轮的话：上一轮若真有 [[run:...]] 且工具回了结果（例如「合成好了，wav 存在桌面：xxx.wav」），那件事**就真做过**，被追问时要照着回传内容答，不许改口说「是假的 / 工具里没有这个能力 / 我没执行」。只有历史里空口说「已执行」却没有对应工具回传，才算编的。',
      // 2026-11-28：场景化工作流（语音/群发/桌面/文件/网页/权限档位）已迁到 data/skills/*/SKILL.md，
      // 命中 trigger 时才由 ContextAssembler 注入，不再常驻这里。这里只留：动态群号 + 通用规则。
      // 群号是运行时配置，SKILL.md 是静态文件写不进去，所以这条继续留着（防把私聊号当群号）。
      ...(qqHint ? [qqHint] : []),
      '消息里带图片时你直接看得到（附件）；不要为了看图去截屏。',
      '不需要执行就别输出这个标记；不许编造清单里没有的工具。',
    ].join('\n');
  },

  async _handleToolDirective(answer, ctx, session, traceId = null, channel = 'desktop') {
    // V2 T2.2：这个函数只剩「读模型那句话说它想干什么」+「把结果讲给人听」。
    // 盖章、存在性、过期、把请求身份带进执行，全在 core/action/executor.js。
    const intent = intentFromText(answer, parseIntent);
    if (!intent) return null;
    // 2026-11-21（异源复核 #3）：JSON 形式 `[[run:file_write|{"path":"a","text":"b"}]]` 的键序
    // 由模型随手写，不能拿 Object.values 的顺序当参数位置 —— 按契约名取，并且放在坐标换算之前，
    // 否则后面 args[i] 的下标全对不上。
    if (intent.json) {
      const bound = bindJsonArgs(intent.toolId, intent.json);
      if (!bound.ok) return { text: `${intent.rest}\n（参数不对：${bound.error.message}）` };
      intent.args = bound.args;
    }
    // X11：桌面手部工具 —— 只在桌面渠道、且这一轮有「任务授权」时才放行。
    // 授权由这里自动开（一次任务一份），动作数有上限；下一轮开始/超时自动收。
    const GUI_TOOLS = new Set(['look', 'desktop_look', 'desktop_windows', 'desktop_click', 'desktop_type', 'desktop_scroll', 'desktop_drag', 'desktop_open', 'desktop_focus', 'desktop_keys']);
    // 2026-11-20：文件工具也只在桌面上做；写/改另要「改代码的任务授权」（由中枢的 codeSession 管）。
    const FILE_TOOLS = new Set(['file_list', 'file_read', 'file_grep', 'file_write', 'file_edit']);
    const isFileTool = FILE_TOOLS.has(intent.toolId);
    if (isFileTool && !String(session ?? '').startsWith('desktop')) {
      return { text: `${intent.rest}\n（碰文件只在桌面上做，QQ 上不碰。）` };
    }
    if (GUI_TOOLS.has(intent.toolId)) {
      if (!String(session ?? '').startsWith('desktop')) {
        return { text: `${intent.rest}\n（桌面操作只在桌面上做，QQ 上不碰。）` };
      }
      try {
        if (!ctx.guiSession?.active?.()) await ctx.guiSession?.open?.({ note: String(answer ?? '').slice(0, 100) });
        const t = ctx.guiSession?.tick?.();
        if (t && !t.ok) return { text: `${intent.rest}\n（这一轮动桌面太多次了，先停一下。）` };
      } catch (err) {
        return { text: `${intent.rest}\n（桌面任务授权没开成：${String(err?.message ?? err)}）` };
      }
    }
    // B4：traceId 不来自模型（模型说什么都不算），是这一轮入口生成的；随意图流进审计
    if (traceId) intent.traceId = traceId;
    // X15：桌面手部工具用 0–1000 比例坐标（orb 的做法），按上一张截图换算成像素。
    const ACTION_TOOLS = new Set(['desktop_click', 'desktop_scroll', 'desktop_drag']);
    const guiAction = ACTION_TOOLS.has(intent.toolId);
    if (guiAction) {
      const frame = this._lastFrame;
      if (!frame?.w) return { text: `${intent.rest}\n（我还没看过屏幕，没有坐标参照——先看一张。）` };
      const a = Array.isArray(intent.args) ? intent.args : [];
      const conv = (i, j) => {
        const p = toPixels(a[i], a[j], frame);
        if (!p) throw Object.assign(new Error('坐标不对'), { code: 'BAD_ARGS', detail: '坐标要在 0–1000' });
        a[i] = p.x; a[j] = p.y;
      };
      try {
        if (intent.toolId === 'desktop_click') conv(0, 1);
        else if (intent.toolId === 'desktop_scroll') conv(0, 1);
        else { conv(0, 1); conv(2, 3); }
      } catch (err) { return { text: `${intent.rest}\n（坐标不对：按 0–1000 给我。）` }; }
      intent.args = a;
    }
    const tools = ctx.tools?.() ?? [];

    let out;
    try {
      out = await executeIntent({
        intent,
        source: 'brain',                 // 模型不是来源，调用它的我们才是
        tools,
        execTool: (toolId, args, meta) => ctx.execTool(toolId, args, meta),
        // 危险动作只在「一对一、且知道对象是谁」的会话里排确认：
        // 判不出的会话与群聊都不排 —— 群里任何成员一句「好」都会放行别人发起的危险动作
        // （2026-11-14 复核 #5）。
        allowDanger: dangerAllowedFor(session),
      });
    } catch (err) {
      if (err?.code === 'UNKNOWN_TOOL') return { text: `${intent.rest}\n（没有这个工具，没执行。）` };
      if (err?.code === 'REQUEST_EXPIRED') return { text: `${intent.rest}\n（这个念头过期了，没执行。）` };
      if (err?.code === 'DANGER_NOT_ALLOWED') return { text: `${intent.rest}\n（这条我判不出是跟谁说的，危险操作先不排。）` };
      // B6：契约层挡下的参数错误要明说哪一项不对，别把整轮对话拖垮
      if (err?.code === 'BAD_ARGS') {
        // 参数被拒也留痕（B4：这类请求没签发，审计里不会有行，至少日志要能按 traceId 追到）
        ctx.log('warn', `契约层拒了工具调用：${intent.toolId} —— ${err.detail ?? err.message}`, { traceId });
        return { text: `${intent.rest}\n（参数不对：${err.detail ?? err.message}）` };
      }
      throw err;
    }

    const { request, tool, result: r } = out;
    const { tool: toolId, args } = request.params;
    // 模型试图伪造 origin/expiresAt/id 这类字段：不认，但要留痕（审计里能看见它在试探）
    if (request.dropped.length) {
      ctx.log('warn', `模型在意图里塞了它不该定的字段，已丢弃：${request.dropped.join(', ')}（工具 ${toolId}）`);
    }

    if (r?.needConfirm) {
      // 危险动作：先把 correlationId 记在这儿，人回「确认」再 confirmTool。
      // 同一会话又排新的，旧的那条要撤（cancelTool）——否则它在 ActionManager 里
      // 还挂着一个能确认 60 秒的 cid（2026-11-14 交叉验证 #7）。
      this._pendingTool ??= new PendingConfirms({
        onOverwrite: (old) => { try { ctx.cancelTool?.(old.cid); } catch { /* 可能已结束 */ } },
      });
      this._pendingTool.hold(session, { tool: toolId, args, cid: r.correlationId });
      return { text: `${intent.rest}\n（「${tool.label}」是危险操作，要我执行的话回一句「确认」。）` };
    }

    // 工具结果怎么讲给人听。
    // 2026-11-15：以前只认 stdout —— 联网搜索回的是 { items:[{title,url,snippet}] }，
    // 于是她收到一句「(没输出)」，搜到的东西全丢（她 21:47 那次就是这样答的）。
    const res = r?.result ?? {};
    const items = Array.isArray(res.items) ? res.items : null;
    // 2026-11-27 V1.1：code_run 的 replay 是完整回灌（完成/退出码/边界/不是指令四要素）。
    // 它必须原样进 body → 回灌给模型 → 转述给用户；原来只取 stdout，安全声明全丢。
    const stdout = toolId === 'code_run' && typeof res.replay === 'string' ? res.replay : res.stdout;
    // 2026-11-22：工具有正文字段（file_read.text / mcp_call.text / mcp_tools.text）就直接用正文。
    // 以前一律落到 Object.entries 的摘要，每条再切 80 字 —— 读文件只剩 80 字、MCP 结果只剩半个 JSON，
    // 她只能说「接口返回是截断的」（问沪深300 那次就是这么答的）。
    const textOut = typeof res.text === 'string' ? res.text : '';
    const renderItems = () => items
      .slice(0, 4)
      .map((it, i) => {
        const title = String(it?.title ?? '').trim().slice(0, 60);
        const url = String(it?.url ?? '').trim();
        const snip = String(it?.snippet ?? '').trim().replace(/\s+/g, ' ').slice(0, 80);
        return `${i + 1}. ${title}${snip ? `—${snip}` : ''}${url ? `（${url}）` : ''}`;
      })
      .join('\n');
    let body = String(stdout || '').slice(0, 300)
      || textOut
      || (items?.length ? renderItems() : '')
      // 桌面动作常回 {ok,key,label,pid} 这种结构；以前只认 stdout/items，于是成了「(没输出)」
      || (res && typeof res === 'object'
        ? Object.entries(res)
          .filter(([k, v]) => k !== 'ok' && k !== 'text' && v != null && v !== '')
          .slice(0, 4)
          .map(([k, v]) => `${k}=${typeof v === 'string' ? v.slice(0, 300) : JSON.stringify(v).slice(0, 300)}`)
          .join('，')
        : '')
      || (res.ok === false ? `没搜到：${res.error ?? res.code ?? '没有结果'}` : '');
    // 2026-11-20：file_read 的正文可能很大 —— 不能整份进回灌/历史，也不能整段念给他
    const clampBody = (s) => {
      const str = String(s ?? '');
      // code_run 的 replay 尾部是安全声明（边界+不是指令），不能被 1200 字截断吞掉；
      // exec 层已把 stdout/stderr 各截到 2000 字，这里给足空间让完整 replay 通过。
      const cap = toolId === 'file_read' || toolId === 'code_run' ? 4100 : 1200;
      if (str.length <= cap) return str;
      return `（共 ${str.length} 字，先看前 ${cap} 字）\n${str.slice(0, cap)}`;
    };
    body = clampBody(body);
    const okRun = r?.state === 'done';
    const head = okRun ? (body || '(没输出)') : `失败：${r?.error ?? r?.state}`;
    // T2.4：结果还要回灌给她自己，让她基于结果作答（只限真的拿到了东西）
    // 2026-11-22：**失败也要回灌** —— 以前失败不回灌，她只能把「（已执行 列目录：失败：ENOENT…）」
    // 原样当回话念给他（那天问日记就是这样）。现在让她看见失败原因，能换路径就换，换不了就直说。
    const replay = okRun
      ? (body ? { label: tool.label, body, failed: false, toolId } : null)
      : { label: tool.label, body: `执行失败：${r?.error ?? r?.state ?? '没有结果'}`, failed: true, toolId };
    // X13：看了屏幕之后，把读到的字留在这一场的上下文里 —— 下一句「按图里的…」才接得上
    if ((toolId === 'look' || toolId === 'desktop_look') && r?.state === 'done') {
      try {
        const size = parseSize(res?.size) ?? await pngSize(res?.image ?? res?.path);
        if (size?.w) this._lastFrame = { ...size, path: res?.image ?? res?.path ?? '' };
      } catch { /* 尺寸读不到就沿用旧的 */ }
      if (toolId === 'look' && res?.text) {
        try { this._push('system', `（刚才看屏幕读到：${String(res.text).slice(0, 1500)}）`, channel, session); } catch { /* 记不下也不影响 */ }
      }
    }
    // X15：手部动作做完「再截一张」——复刻 orb：工具结果自带动作后的新截图，模型据此决定下一步。
    let afterShot = null;
    if (guiAction && r?.state === 'done') {
      try {
        const s = await ctx.execTool('desktop_look', [], null);
        if (s?.state === 'done' && s.result?.path) {
          afterShot = s.result;
          const size = parseSize(afterShot.size) ?? await pngSize(afterShot.path);
          if (size?.w) this._lastFrame = { ...size, path: afterShot.path };
        }
      } catch { /* 重截失败不影响动作本身 */ }
    }
    // X14：DeepSeek 收图 —— 把**截图本身**交给回灌那一轮，她才真的「看见」而不只是 OCR。
    const pickedImages = r?.state === 'done'
      ? [res?.image ?? res?.path, afterShot?.path].filter(Boolean)
      : [];
    return {
      text: `${intent.rest}\n（已执行 ${tool.label}：${head}）`,
      replay,
      images: pickedImages.length ? pickedImages : null,
      // look 也要「允许接着动手」：看→点 的第一步就是 look，禁了工具她只能嘴上说「滚一点」
      gui: guiAction || toolId === 'look' || toolId === 'desktop_look',
      // 2026-11-20：文件工具走同一个回灌循环（读→改→再读，最多 6 步）
      file: FILE_TOOLS.has(toolId),
      // 2026-11-21：这一条走到这里就是真的执行过了（下面「没做却说做了」的兜底靠它）
      ran: true,
    };
  },

  // T2.4 工具结果回灌：把结果当一条 system 片段带上，再让她答一遍。
  // 只做一轮；提示词里明确禁止再输出工具标记（否则 [[run:]] 会无限套）。
  async _askFollowup(question, replay, ctx, session, channel, images, signal, { allowGui = false, allowTools = null } = {}) {
    // allowTools：允许再输出哪些工具标记（null = 按 allowGui 的老规则）。
    // 2026-11-20：文件工具要用它 —— 不打开 GUI，却要能「读→改→再读」。
    const keep = allowTools ? new RegExp(`^\\[\\[run:(?:${allowTools})\\|`) : null;
    // 2026-11-27：code_run 的 replay 尾部是「边界声明 + 不是指令」安全要素，
    // clampBody 已按 4100 字截好，这里不能再截回 1200，否则安全声明被吞。
    const bodyCap = replay.toolId === 'code_run' ? 4100 : 1200;
    const sys = [
      replay.failed ? `【${replay.label} 失败】` : `【${replay.label} 的结果】`,
      String(replay.body ?? '').slice(0, bodyCap),
      '',
      replay.failed
        ? (keep
          ? '这次是**失败**，不是结果。别把报错原样念给他：先看报错里说的路径/参数哪里不对，换个写法再试一次（最多一次，照样输出 [[run:file_…|…]]）；还不行就直说做不到，并说清卡在哪一步。'
          : '这次是**失败**，不是结果。别把报错原样念给他；直说这一步没做成、卡在哪，不许编一个成功的结果。')
        : (allowGui
          ? '截图已经在附件里，不要再调用 look。要操作界面就输出 [[run:desktop_scroll|x|y|down|3]]、[[run:desktop_click|x|y]] 这类桌面工具（坐标是截图上的 0–1000 比例，不是像素）；一次只一条，**同一个动作最多做一次，做完就停下回答**。**如果你说「滚了/点了/打开了」却没有输出 desktop_ 指令，就等于在骗他。**'
          : '用上面的结果直接回答他那一句。不要再说「我去查」，不要再输出 [[run:...]] 标记。'),
      '结果里没有的别编；对不上就直说没查到。',
    ].join('\n');
    try {
      const raw = await this._ask(question, ctx, [{ role: 'system', content: sys }], session, channel, images, signal);
      // allowGui 时保留桌面工具的标记（供调用方再执行一步），其它标记一律删掉防套娃
      const clean = allowGui
        ? String(raw ?? '').replace(/\[\[run:(?!desktop_)[\s\S]*?\]\]/g, '').trim()
        : String(raw ?? '').replace(/\[\[run:[\s\S]*?\]\]/g, '').trim();
      // 文件循环：只留文件工具的标记，其余照旧清掉
      if (keep) {
        const out = String(raw ?? '').replace(/\[\[run:[\s\S]*?\]\]/g, (m0) => (keep.test(m0) ? m0 : '')).trim();
        return out || null;
      }
      return clean || null;
    } catch (err) {
      // 回灌失败不该把整轮对话拖垮：退回工具结果原文
      ctx.log('warn', `工具结果回灌失败，退回原文：${String(err?.message ?? err)}`);
      return null;
    }
  },

  // 记忆动作（壳的「记一下 / 忘掉一条」走这里）
  async onAction(action) {
    if (action.id === 'memory.add') {
      if (!this._mem) throw new Error('记忆没启用');
      const fact = await this._mem.add(action.payload?.text, action.payload?.source, { by: action.payload?.by ?? 'brain' });
      this._emitMemoryMetric();
      return { fact };
    }
    if (action.id === 'memory.forget') {
      if (!this._mem) throw new Error('记忆没启用');
      await this._mem.forget(action.payload?.id);
      // G6 / T7.2：硬删也要走引用级联 —— 依赖这条记忆的主张全部失效（留痕，不抹除）
      let invalidated = null;
      try {
        const cog = this._ctx?.cognition;
        if (cog?.invalidateByMemory) invalidated = await cog.invalidateByMemory(action.payload?.id, { reason: 'memory forgotten' });
      } catch { /* 认知层不影响删记忆本身 */ }
      this._emitMemoryMetric();
      return { ok: true, invalidated };
    }
    // —— 记忆「她的能力」：读 / 纠错 / 撤回（硬删仍只留给用户菜单）——
    if (action.id === 'memory.list') {
      if (!this._mem) throw new Error('记忆没启用');
      const q = String(action.payload?.query ?? '').trim().toLowerCase();
      const limit = Math.max(1, Math.min(20, Number(action.payload?.limit) || 8));
      const rows = this._mem.list({ includeInactive: true })
        .filter((f) => (q ? String(f.text).toLowerCase().includes(q) : true))
        .slice(-limit)
        .map((f) => ({ id: f.id, text: f.text, type: f.type, status: f.status, source: f.source, createdAt: f.createdAt }));
      return { ok: true, items: rows, total: this._mem.count() };
    }
    if (action.id === 'memory.correct') {
      if (!this._mem) throw new Error('记忆没启用');
      // 壳发起的算用户自己动手（by:'user'），模型经工具那条仍是 by:'brain' —— 修订记录要能分清是谁改的
      const by = action.origin === 'shell' ? 'user' : 'brain';
      const row = await this._mem.correct(action.payload?.id, action.payload?.text, { by, note: action.payload?.note ?? '' });
      this._emitMemoryMetric();
      return { ok: true, id: row.id, text: row.text };
    }
    if (action.id === 'memory.retract') {
      if (!this._mem) throw new Error('记忆没启用');
      const by = action.origin === 'shell' ? 'user' : 'brain';
      const row = await this._mem.retract(action.payload?.id, { by, note: action.payload?.note ?? '' });
      // 软撤也不再算有效证据：认知层的主张跟着失效（留痕）
      try { await this._ctx?.cognition?.invalidateByMemory?.(action.payload?.id, { reason: 'memory retracted' }); } catch { /* 忽略 */ }
      this._emitMemoryMetric();
      return { ok: true, id: row.id, status: row.status };
    }
    throw new Error(`brain 只处理 chat / memory.*，收到 ${action?.id}`);
  },

  // 余额是供应商特例：查询交给 provider（DeepSeek 有 balance()，本地模型没有）
  async _refreshBalance() {
    const ctx = this._ctx;
    if (!ctx || !this._key || typeof this._provider?.balance !== 'function') return;
    this._lastBalanceAt = Date.now();
    const info = await this._provider.balance({ timeoutMs: 15000 });
    if (!info) return;
    const { currency, total } = info;
    const shown = `${currency}${total.toFixed(2)}`;
    if (this._lastBalanceShown !== shown) {
      this._lastBalanceShown = shown;
      ctx.log('info', `余额已刷新：${shown}`);
    }
    // X13：账户级今日消耗（含 DSH / 任何用这把 key 的调用）—— 用余额日初基线算
    try {
      const t = this._tokens ?? { day: this._todayKey(), today: 0, last: 0 };
      const { acct, spent } = updateAccount(t.acct, { day: this._todayKey(), total });
      t.acct = acct;
      this._tokens = t;
      const val = `¥${spent.toFixed(2)}`;
      if (this._lastAcctShown !== val) {
        this._lastAcctShown = val;
        ctx.log('info', `今日账户消耗：${val}（余额 ${shown}）`);
      }
      ctx.emit({ type: 'metric', payload: { id: 'cost.account', label: '今日账户', value: val, level: spent > 0 ? 'ok' : 'off' } });
      const fsx = await import('node:fs/promises');
      await fsx.mkdir(this._tokensFile.replace(/\/[^/]+$/, ''), { recursive: true });
      await fsx.writeFile(this._tokensFile, JSON.stringify(t), 'utf8');
    } catch { /* 账户账记不下不影响余额显示 */ }
    ctx.emit({
      type: 'metric',
      payload: {
        id: 'balance',
        label: '余额',
        value: `${currency}${total.toFixed(2)}`,
        unit: '元',
        level: total < 5 ? 'warn' : 'ok',
      },
    });
  },

  _imagesFromText(text) {
    return [...String(text ?? '').matchAll(/（图片：([^）]+)）/g)].map((m) => m[1].trim()).filter(Boolean).slice(0, 3);
  },

  _shouldUseSimple(text, req, rc) {
    const t = String(text ?? '').trim();
    if (!t) return false;
    if (t.length > Number(rc.maxChars ?? 120)) return false;
    const msgs = Array.isArray(req?.messages) ? req.messages : [];
    const last = msgs[msgs.length - 1];
    if (last && Array.isArray(last.content)) return false;
    if (/```|\\|\/|[A-Za-z]:\\/.test(t)) return false;
    if (/(代码|报错|日志|命令|路径|文件|安装|配置|接口|函数|脚本|git|npm|python|桌面|截图|点击|窗口)/i.test(t)) return false;
    return true;
  },

  _emitModel(model, where) {
    if (!model) return;
    if (this._lastModelShown === model) return;
    this._lastModelShown = model;
    try {
      this._ctx?.emit?.({ type: 'metric', payload: { id: 'brain.model', label: '模型', value: String(model), level: 'ok' } });
      this._ctx?.log?.('info', `本轮走${where ?? ''}：${model}`);
    } catch { /* 忽略 */ }
  },

  // 老入口：只取文本。所有既有调用方（工具回灌、主动行为、generate）都不用改。
  async _ask(text, ctx, externalMessages, session = 'desktop', channel = 'desktop', images = [], signal, noTools = false, identityBlock = '') {
    const out = await this._askRaw(text, ctx, externalMessages, session, channel, images, signal, { noTools, identityBlock });
    return out.text;
  },

  // 新入口：拿完整结果（文本 + 原生 toolCalls + 原始 assistant message）。
  // 2026-11-24：tools/extraMessages 只在原生工具循环里传；不传就和老 _ask 完全等价。
  async _askRaw(text, ctx, externalMessages, session = 'desktop', channel = 'desktop', images = [], signal, { tools = null, extraMessages = null, noTools = false, identityBlock = '' } = {}) {
    const cfg = ctx.config;
    // V2 T1.4：历史怎么选、记忆从哪来、人格按哪个渠道、工具清单长什么样 ——
    // 全部由 core/context 去取，这里只把这一句和渠道/会话告诉它。
    // 本地先取一次引用：stop() 会把 _orchestrator 置空，在途的那轮不该撞出 TypeError
    // （2026-11-14 交叉验证 #4）。
    const orch = this._orchestrator;
    if (!orch) throw new Error('brain 已停止，这一轮不发了');
    // B5：这一轮是「对话」用途 —— 先看今天还有没有额度；没有就保守回一句，不去打模型
    const purpose = 'chat';
    const gate = this._policy?.canUse(purpose) ?? { ok: true };
    if (!gate.ok) {
      ctx.log('warn', `模型额度拦下这一轮：${gate.reason}`);
      return { text: '……今天说得够多了。剩下的我记着，明天再细说。', toolCalls: [], rawMessage: null };
    }
    const lim = this._policy?.limitsFor(purpose) ?? {};
    const maxTokens = pickLimit(cfg.maxTokens, lim.maxOutputTokens);
    const timeoutMs = pickLimit(cfg.timeoutMs, lim.timeoutMs);
    let out;
    try {
      out = await orch.run({
        text,
        channel,
        session,
        externalMessages,
        images,
        model: cfg.model,
        temperature: cfg.temperature,
        maxTokens,
        timeoutMs,
        // 调用方给了取消信号就往下传（`ctx.ask(text, meta)` 的 meta.signal）。
        // 壳/QQ 上游目前没接「停止生成」，所以这条链现在是「能传但没人传」——见 T1.3 记录。
        signal,
        tools,
        extraMessages,
        noTools,
        // 2026-11-29 群聊认人：发言人是治理级身份，必须进 system，不能塞进 text
        // （确认判定整句 ≤8 字、技能 trigger、记忆落盘都吃原文）。
        identityBlock,
      });
    } catch (err) {
      // 分类只在这一处消费：日志里带上 kind + status，上层不需要认识供应商文案
      if (err instanceof ProviderError) {
        ctx.log('warn', `模型调用失败（${err.kind}${err.status ? ` ${err.status}` : ''}）：${err.message}`);
        // B5 简单降级：只对「这会儿不行」的故障降级；密钥不对这类配置错必须照原样抛（provider.test 守着）
        const d = this._policy?.degradeFor(err);
        if (d) return { text: d.text, toolCalls: [], rawMessage: null };
      }
      throw err;
    }
    const used = Number(out?.usage?.totalTokens ?? 0);
    if (used > 0) {
      await this._addTokens(used, purpose);
      // 每轮花费：给壳一个「这轮花了多少」的指标（气泡报出来）
      const price = Number(this._ctx?.config?.pricePerMTok ?? 0);
      const cny = price > 0 ? (used / 1e6) * price : 0;
      try {
        this._ctx?.emit({
          type: 'metric',
          payload: {
            id: 'tokens.round',
            label: '本轮',
            value: cny > 0 ? `${used} token · ¥${cny.toFixed(3)}` : `${used} token`,
            level: cny >= 1 ? 'warn' : 'ok',
          },
        });
      } catch { /* 指标发不出去不影响回话 */ }
    }
    // 原生工具调用时模型可能 content 为空、只给 tool_calls —— 不能判「没回内容」
    const reply = out?.text;
    const calls = Array.isArray(out?.toolCalls) ? out.toolCalls : [];
    if (!reply && !calls.length) throw new Error('模型没回内容');
    return {
      text: String(reply ?? '').trim(),
      toolCalls: calls,
      rawMessage: out?.rawMessage ?? null,
    };
  },

  // 2026-11-21：中枢内部用的「写一段」入口（日记/总结），不进对话上下文、不算回话
  async generate({ system = '', prompt = '', maxTokens = 600, temperature = 0.8 } = {}) {
    const p = this._provider;
    if (!p?.complete) throw new Error('模型没接上');
    const messages = [
      ...(system ? [{ role: 'system', content: String(system) }] : []),
      { role: 'user', content: String(prompt) },
    ];
    const out = await p.complete({
      messages,
      model: this._ctx?.config?.model,
      temperature,
      maxTokens,
      timeoutMs: 90_000,
    });
    return String(out?.text ?? '').trim();
  },

  // 宿主长期记忆的只读摘要：60 秒内不重复读盘；读不到就当没有（不拖垮对话）
  // 2026-11-29 记忆归一：host 条目已导入 memory.jsonl（真相源）并进记忆块后，
  // 再拼这 900 字摘要就是同一件事说两遍、白烧 token。检测到就跳过（配置 hostMemoryAfterUnify:'keep' 可强制保留）。
  _hostBlock() {
    const cfg = this._ctx?.config ?? {};
    const file = String(cfg.hostMemoryFile ?? '').trim();
    if (!file) return '';
    const now = Date.now();
    if (this._hostAt && now - this._hostAt < 60_000) return this._hostText ?? '';
    this._hostAt = now;
    if (cfg.hostMemoryAfterUnify !== 'keep') {
      try {
        if (this._mem?.list?.().some((f) => f.source === 'host')) {
          this._hostText = '';
          return '';
        }
      } catch { /* 记忆读不到就照旧走摘要 */ }
    }
    try {
      this._hostText = hostMemoryBlock({ file: path.resolve(file), maxChars: Number(cfg.hostMemoryMaxChars ?? 900) });
    } catch {
      this._hostText = '';
    }
    return this._hostText;
  },

  _todayKey() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  },

  _cost(n) {
    const price = Number(this._ctx?.config?.pricePerMTok ?? 2);
    return (Number(n ?? 0) / 1e6 * price).toFixed(2);
  },

  _emitTokensMetric() {
    const t = this._tokens ?? { today: 0, last: 0 };
    const fmt = (n) => (n >= 10000 ? `${(n / 10000).toFixed(1)}万` : String(n ?? 0));
    this._ctx?.emit?.({
      type: 'metric',
      payload: {
        id: 'tokens',
        label: '吃掉的 token',
        value: `今 ¥${this._cost(t.today)}｜上 ¥${this._cost(t.last)}`,
      },
    });
    // 指标字段是固定白名单（id/label/value/unit/level），额外字段会被判「夹私货」直接启动失败。
    // 今天/上次的钱各用一条指标，壳自己拼。
    this._ctx?.emit?.({ type: 'metric', payload: { id: 'cost.today', label: '今天花费', value: `¥${this._cost(t.today)}`, level: 'ok' } });
    this._ctx?.emit?.({ type: 'metric', payload: { id: 'cost.last', label: '上次花费', value: `¥${this._cost(t.last)}`, level: 'ok' } });
  },

  async _addTokens(n, purpose = 'chat') {
    if (!Number.isFinite(n) || n <= 0) return;
    // B5：按用途记账（token-usage.json 里多一个 purposes；老字段 today/last 不动）
    try { this._policy?.record(purpose, n); } catch { /* 记账失败不影响对话 */ }
    const day = this._todayKey();
    const t = this._tokens ?? { day, today: 0, last: 0 };
    if (t.day !== day) { t.day = day; t.today = 0; }
    t.today = (t.today ?? 0) + n;
    t.last = n;
    const stats = this._policy?.stats?.();
    if (stats) t.purposes = stats.usage;
    this._tokens = t;
    try {
      const fsx = await import('node:fs/promises');
      await fsx.mkdir(this._tokensFile.replace(/\/[^/]+$/, ''), { recursive: true });
      await fsx.writeFile(this._tokensFile, JSON.stringify(t), 'utf8');
    } catch { /* 写不进去不影响对话 */ }
    this._emitTokensMetric();
    // 花完钱顺手补刷余额（30 秒节流）：余额不能等下一个整分钟才动
    if (Date.now() - (this._lastBalanceAt || 0) > 30_000) {
      this._refreshBalance?.().catch(() => {});
    }
  },

  // 人格分层：底是 persona，按渠道叠一层场景提示（实现在 core/persona）
  _personaFor(channel = 'desktop', session = 'desktop') {
    const cfg = this._ctx?.config ?? {};
    // 2026-11-29：群聊用「对外人格」——只说自己是安那布置在群里的智能体，
    // 不报灵溪/北苍灵那套真名号，也少用「……」起手。
    // 判据必须是 session（qq:group:xxx），不能只看 channel —— 私聊同是 channel='qq'，
    // 私聊仍是两个人私密说话，保留完整人格。
    if (channel === 'qq' && String(session).startsWith('qq:group:')) {
      // 配置里可覆盖这份对外人格；不配就用内置 GROUP_PERSONA。
      return String(cfg.groupPersona ?? GROUP_PERSONA).trim() || GROUP_PERSONA;
    }
    return buildPersona(cfg, channel);
  },

  _push(role, text, channel = 'desktop', session = 'desktop') {
    const arr = this._sessions.get(session) ?? [];
    arr.push({ role, text, channel, ts: Date.now() });
    const cap = Math.max(40, (this._ctx?.config.historyLimit ?? 12) * 4);
    this._sessions.set(session, arr.length > cap ? arr.slice(-cap) : arr);
  },

  _file() {
    const dir = this._ctx?.config.storageDir ?? 'data/brain';
    return path.join(dir, 'chat.jsonl');
  },

  async _save(role, text, channel = 'desktop', session = 'desktop') {
    try {
      await mkdir(path.dirname(this._file()), { recursive: true });
      await appendFile(this._file(), JSON.stringify({ ts: nowIso(), role, text, channel, session }) + '\n', 'utf8');
    } catch (err) {
      this._ctx?.log('warn', `聊天记录没写进去：${String(err?.message ?? err)}`);
    }
  },

  async _loadHistory() {
    try {
      const raw = await readFile(this._file(), 'utf8');
      const lines = raw.split('\n').filter(Boolean).slice(-200);
      const all = lines.map((l) => {
        try {
          const o = JSON.parse(l);
          return { role: o.role, text: o.text, channel: o.channel ?? 'desktop', session: o.session ?? 'desktop', ts: Date.parse(o.ts) || 0 };
        } catch { return null; }
      }).filter((m) => m && m.role && m.text && !String(m.text).startsWith('（mock）'));   // 别把 mock 时代的回话喂回模型
      this._sessions = new Map();
      for (const m of all) {
        const arr = this._sessions.get(m.session) ?? [];
        arr.push({ role: m.role, text: m.text, channel: m.channel, ts: m.ts });
        this._sessions.set(m.session, arr);
      }
    } catch { /* 没历史就算了 */ }
  },

  // 清空对话（菜单「开始新对话」走这里）。
  // ⚠️ 2026-11-16：只清内存不管用——重载会把 chat.jsonl 又读回来，旧记录继续带她。
  // 现在把文件**改名存档**（不删），再清内存。
  async clearHistory() {
    const f = this._file();
    try {
      const st = await stat(f).catch(() => null);
      if (st && st.size > 0) {
        const archive = f.replace(/\.jsonl$/, `-archive-${Date.now()}.jsonl`);
        await rename(f, archive);
        this._ctx?.log('info', `旧对话已存档：${path.basename(archive)}`);
      }
    } catch (err) {
      this._ctx?.log('warn', `旧对话存档失败（内存仍清空）：${String(err?.message ?? err)}`);
    }
    this._history = [];
    this._sessions = new Map();
    this._turns = new Map();
    this._summaryTurns = new Map();
  },

  // 月结：每月 1 日把「上个月的日结」合并成 1–3 条月度事件
  async _maybeMonthly() {
    const cfg = this._ctx?.config;
    if (!cfg?.monthlySummaryEnabled || cfg.driver === 'mock' || !this._mem) return;
    const now = new Date();
    if (now.getDate() !== 1 && !this._monthlyForce) return;   // _monthlyForce 只给测试用
    const key = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    if (this._monthlyDone === key) return;

    const cutoff = now.getTime() - 31 * 24 * 3600 * 1000;
    // V2 记忆的字段是 createdAt（老记录是 ts）：两个都认，别让月结因为改名就静默失效
    const daily = this._mem.list().filter((f) => f.source === 'daily'
      && ((f.createdAt ?? f.ts ?? 0) >= cutoff));
    if (daily.length < 3) { this._monthlyDone = key; return; }

    const text = daily.map((f) => '- ' + f.text).join('\n');
    try {
      const rawText = await this._sideAsk({
        system: '你在做月结。把下面这些日记事实合并成最多 3 条「这个月发生的事 / 形成的约定 / 他的变化」，每条一句话；输出 JSON 数组，没有就 []。不要逐条复述。',
        user: text,
      });
      const hit = rawText.match(/\[[\s\S]*\]/);
      if (!hit) return;
      let list = [];
      try { list = JSON.parse(hit[0]); } catch { return; }
      if (!Array.isArray(list)) return;

      const existing = new Set(this._mem.list({ includeInactive: true }).map((f) => f.text));
      let added = 0;
      for (const item of list.slice(0, 3)) {
        const t = factTextOf(item);
        if (!t || t.length < 4 || existing.has(t)) continue;
        await this._mem.add(t, 'monthly');
        existing.add(t);
        added += 1;
      }
      this._monthlyDone = key;
      if (added) this._emitMemoryMetric();
      this._ctx?.log('info', `月结完成：${key}，合并出 ${added} 条`);
    } catch { /* 下个整点再试 */ }
  },

  // 记忆维护（日结 / 月结 / 反思）也走同一条 port。
  // 以前它们是裸 fetch：既绕开错误分类，又**不带 max_tokens** —— 本地 thinking 型模型
  // 会把整个超时烧在思考上，然后被空 catch 吃掉，日结月结等于静默失效（2026-11-14 交叉验证发现）。
  async _sideAsk({ system, user, maxTokens = 512, purpose = 'reflection' }) {
    const cfg = this._ctx?.config ?? {};
    // B5：侧线任务（反思 / 日结 / 月结）有自己的额度与超时。额度用完就放弃这一轮 ——
    // 反思与演化可以丢，对话不能等（§14.2 红线）。
    const gate = this._policy?.canUse(purpose) ?? { ok: true };
    if (!gate.ok) {
      this._ctx?.log('warn', `侧线任务跳过：${gate.reason}`);
      return '';
    }
    const lim = this._policy?.limitsFor(purpose) ?? {};
    const out = await this._provider.complete({
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      model: cfg.model,
      temperature: 0.2,
      // 配置里指定了就听配置；没有就给侧线任务一个上限（防止本地模型把超时烧光）
      maxTokens: pickLimit(Number(cfg.maxTokens) > 0 ? Number(cfg.maxTokens) : maxTokens, lim.maxOutputTokens),
      timeoutMs: pickLimit(cfg.timeoutMs, lim.timeoutMs),
    });
    const used = Number(out?.usage?.totalTokens ?? 0);
    if (used > 0) await this._addTokens(used, purpose);
    return String(out?.text ?? '').trim();
  },

  // 日结：每天 dailySummaryHour 之后，把「昨天」的对话压成事实/事件
  async _maybeDaily() {
    const cfg = this._ctx?.config;
    if (!cfg?.dailySummaryEnabled || cfg.driver === 'mock' || !this._mem) return;
    const now = new Date();
    if (now.getHours() < (cfg.dailySummaryHour ?? 23)) return;
    const y = new Date(now.getTime() - 86400000);
    const key = y.toISOString().slice(0, 10);
    if (this._dailyDone === key) return;

    let rows = [];
    try {
      const raw = await readFile(this._file(), 'utf8');
      rows = raw.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch { return; }

    const yesterday = rows
      .filter((r) => String(r.ts ?? '').slice(0, 10) === key)
      // 内部指令会话（主动行为、判不出会话的桶）不参与日结：
      // 那里的「我：…」是她的系统提示词派生物，提炼成事实等于把提示词写进记忆（复核 Phase5 #9）
      // 群也一样：群成员的话会被压成「他说的」，那是别人说的（2026-11-21 异源复核 #1）。
      // 必须是 startsWith —— 真会话键是 `qq:group:<群号>`，等号只匹到空壳桶。
      .filter((r) => {
        const s = String(r.session ?? 'desktop');
        return s !== 'proactive' && !s.endsWith(':unjudged') && !s.startsWith('qq:group');
      });
    if (yesterday.length < (cfg.dailySummaryMinMessages ?? 4)) {
      this._dailyDone = key;
      return;
    }

    const bySession = new Map();
    for (const r of yesterday) {
      const s = r.session ?? 'desktop';
      const arr = bySession.get(s) ?? [];
      arr.push(r);
      bySession.set(s, arr);
    }

    let added = 0;
    for (const [session, arr] of bySession) {
      const convo = arr.slice(-40).map((m) => `${m.role === 'user' ? '他' : '我'}：${m.text}`).join('\n');
      if (convo.length < 12) continue;
      try {
        const rawText = await this._sideAsk({
          system: '你在给昨天的对话做日结。只提炼「值得长期记住」的事实或事件（约定、偏好、重要的事、情绪节点），每项一句话，最多 3 条；输出 JSON 数组，没有就 []。不要摘抄对话。',
          user: convo,
        });
        const hit = rawText.match(/\[[\s\S]*\]/);
        if (!hit) continue;
        let list = [];
        try { list = JSON.parse(hit[0]); } catch { continue; }
        if (!Array.isArray(list)) continue;
        const existing = new Set(this._mem.list({ includeInactive: true }).map((f) => f.text));
        for (const item of list.slice(0, 3)) {
          const t = factTextOf(item);
          if (!t || t.length < 4 || existing.has(t)) continue;
          await this._mem.add(t, 'daily');
          existing.add(t);
          added += 1;
        }
        this._ctx?.log('info', `日结（${session}）：${key} 提炼了 ${added} 条`);
      } catch { /* 某个会话失败不影响别的 */ }
    }

    this._dailyDone = key;
    if (added) this._emitMemoryMetric();
    this._ctx?.log('info', `日结完成：${key}，新增 ${added} 条`);
  },

  // 记忆 V2：每 reflectEvery 轮把最近的对话压成 1–3 条事实
  // B5 完整版：后台演化走队列（并发 1 / 限速 / 熔断）。没有队列就直跑 —— 不让机制缺失把反思弄丢。
  _enqueueEvolution(fn, label = 'evolution') {
    const q = this._evoQueue;
    if (!q) { Promise.resolve().then(fn).catch(() => {}); return { queued: true }; }
    const r = q.enqueue(fn, { label });
    if (!r.queued) this._ctx?.log?.('warn', `演化任务没排上（${r.reason}）：${label}`);
    return r;
  },

  evolutionStatus() { return this._evoQueue?.status?.() ?? null; },

  // 2026-11-28 会话摘要：每 summaryEvery 轮把最近对话压成六分区，按 session 存，
  // 下一轮由 getSummaryBlock 注入。内部指令 / QQ 群 / 未判会话不生成（不污染私有摘要）。
  async _maybeSummarize(session) {
    const cfg = this._ctx?.config;
    if (!cfg?.summaryEnabled || !cfg?.summaryEvery || cfg.driver === 'mock') return;
    if (!shouldInherit(session)) return;
    const n = (this._summaryTurns.get(session) ?? 0) + 1;
    if (n < cfg.summaryEvery) { this._summaryTurns.set(session, n); return; }
    this._summaryTurns.set(session, 0);

    const arr = this._sessions.get(session) ?? [];
    const recent = arr.slice(-Math.max(6, cfg.summaryEvery * 2));
    if (recent.length < 2) return;
    const convo = recent.map((m) => `${m.role === 'user' ? '他' : '我'}：${m.text}`).join('\n');
    const raw = await this._sideAsk({ system: SUMMARY_SYSTEM, user: convo, purpose: 'summary' });
    if (!raw) return;
    const sections = parseSummary(raw);
    if (!SECTIONS.some((k) => Array.isArray(sections[k]) && sections[k].length)) return;
    await this._summaries?.save?.(session, sections);
  },

  async _maybeReflect(session) {
    const cfg = this._ctx?.config;
    if (!cfg?.reflectEnabled || !cfg.reflectEvery) return;
    if (cfg.driver === 'mock') return;
    // 「判不出会话」与共享桶不做反思：那张表里私聊和群混在一起，压出来的事实会两边串
    // （2026-11-14 交叉验证 #2；复核 Phase4-4 #3 补上 `qq:group` 这个共享桶与内部指令会话）
    // 2026-11-21：改成前缀判 —— 真群会话键是 `qq:group:<群号>`，`=== 'qq:group'` 永远匹不上，
    // 于是群成员的话被当成「他」压成事实（异源复核 #1）。
    const s = String(session ?? '');
    if (s.endsWith(':unjudged')) return;
    if (s === 'proactive') return;
    if (s.startsWith('qq:group')) return;
    const n = (this._turns.get(session) ?? 0) + 1;
    if (n < cfg.reflectEvery) { this._turns.set(session, n); return; }
    this._turns.set(session, 0);

    const arr = this._sessions.get(session) ?? [];
    const recent = arr.slice(-cfg.reflectEvery * 2);
    if (recent.length < 2 || !this._mem) return;
    const convo = recent.map((m) => `${m.role === 'user' ? '他' : '我'}：${m.text}`).join('\n');

    // V2 T4.5：反思产出两类东西 —— 事实（带证据直接入记忆）+ 目标候选（只能 PROPOSED，等他点头）
    const now = Date.now();
    // 目标域不可用不许影响反思（复核 Phase4-4 #1）
    let goalsNow = [];
    try { goalsNow = this._ctx?.goals?.active?.() ?? []; } catch { goalsNow = []; }
    const raw = await this._sideAsk({ system: reflectPrompt({ goals: goalsNow }), user: convo });
    const parsed = parseReflection(raw);
    // 证据要能定位到「哪段对话、什么时间」：用这轮消息的时间范围（复核 Phase4-4 #7）
    const evidence = conversationEvidence({ session, messages: recent, now });

    const existing = new Set(this._mem.list({ includeInactive: true }).map((f) => f.text));
    // 目标标题不许被模型「回吐」成事实（复核 Phase4-4 #4）：提示词里给了标题，模型复述一句就成了「他说的话」
    // 过滤只针对「提示词里给过的标题」（≥4 字，见 reflectPrompt）：短标题压根不喂给模型，
    // 也就无从回吐；阈值放太低反而会把「他换了工作」这类正常事实误杀（复核 Phase4-全量 #2）。
    const goalTitles = goalsNow.map((g) => String(g.title ?? '').trim()).filter((t) => t.length >= 4);
    const looksLikeGoal = (t) => goalTitles.some((gt) => t.includes(gt) || gt.includes(t));
    let added = 0;
    for (const item of parsed.facts) {
      const t = factTextOf(item);
      if (!t || t.length < 4 || existing.has(t)) continue;
      if (looksLikeGoal(t)) continue;   // 这是目标，不是他的原话
      await this._mem.addRecord({ text: t, source: SOURCE_TALK, evidence, by: 'brain' });
      existing.add(t);
      added += 1;
    }

    // 目标候选：重复标题（含已终态）不再提；只能造 PROPOSED
    let proposed = 0;
    if (parsed.goals.length && typeof this._ctx?.proposeGoal === 'function') {
      const known = new Set((this._ctx?.goals?.list?.() ?? []).map((g) => String(g.title ?? '').trim()));
      for (const g of parsed.goals) {
        const title = String(g.title ?? '').trim();
        if (!title || known.has(title)) continue;
        try {
          await this._ctx.proposeGoal({ title, reason: `反思自 ${session}：${String(g.reason ?? '').slice(0, 120)}` });
          known.add(title);
          proposed += 1;
        } catch { /* 目标域不可用不影响反思 */ }
      }
    }

    if (added || proposed) {
      this._emitMemoryMetric();
      this._ctx?.log('info', `记忆反思：从 ${session} 提炼 ${added} 条事实、提了 ${proposed} 个目标候选`);
    }

    // T7.7 / B5：反思之后，把「认知图谱里的主张」过一遍，看能不能提人格候选。
    // 这一步进**后台演化队列**（并发 1 / 限速 / 熔断 / 有界），提出来也只是 proposed，不会自动改人格。
    if (this._ctx?.personality && this._ctx?.cognition) {
      this._enqueueEvolution(async () => {
        const claims = this._ctx.cognition.listClaims?.() ?? [];
        if (!claims.length) return;
        // 只处理还没被任何候选引用过的主张，避免每次反思都重复提
        const known = new Set((this._ctx.personality.list?.() ?? []).flatMap((c) => (c.evidenceRefs ?? [])));
        const fresh = claims.filter((c) => !c.invalidatedAt && !known.has(c.id));
        if (!fresh.length) return;
        const made = await this._ctx.personality.proposeFromClaims({ claims: fresh, session });
        this._ctx?.log?.('info', `人格候选：从 ${fresh.length} 条主张提了 ${made.length} 条候选（proposed）`);
      }, `candidates:${session}`);
    }
  },
};
