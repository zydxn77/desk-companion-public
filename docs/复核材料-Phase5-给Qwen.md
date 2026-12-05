# 复核材料：Phase 5（事件进上下文 + 主动行为依据换成 Context+Goal）

> 把本文件整份粘给 Qwen。材料已内联、带行号（形如 `L0042`）。
> 要求它：只列真实缺陷、给函数名与行号、没有就明说「没有」、不要改文件、不评风格。

---

## 一、背景

Windows 上的「桌面伴侣」（Node 24，Electron 壳 + Node 中枢）。Phase 1–4 已收口
（Core 边界 / Action Protocol / 权限+观察 / 记忆 V2 + Goal 域 + 目标进上下文 + 反思 + 主动行为按目标）。

原计划里 **Phase 5 = T4.4 的「事件」半边 + T4.6 的「依据换成 Context+Goal」**。这一刀补的正是这半边：

- **事件环**（`core/context/events.js`）：订阅总线，只留 `action`（终态）/ `notice` / `session`，
  指标与 stream 不进；上限 80 条；上下文里只念两小时内、最多三条。
- **上下文**：system 顺序变成 人格 → 工具 → 记忆 → 目标 → **事件** → 外部 system，仍然只有一条 system。
- **主动行为**：有「该看一眼」的目标按目标说；没有目标时看「刚才的动作结果」（做成/没做成）；
  都没有才用原来那句泛泛的。**额度/间隔/时段一条没动**。
- **无价值的东西不打扰**：指标、空观察、很旧的事件都不进提示词，观察（候选）也不被主动行为消费。

## 二、设计意图（判定时以此为准）

1. 事件只是「上下文里的几行字」，不是记忆；从事件里不派生任何记忆条目。
2. 只有**有结果**的事件配当主动开口的理由（action 的 done/failed）；指标、流、过程态不算。
3. 主动行为的硬限制（每日额度、最小间隔、活跃时段、他不说话才说）不许因新依据被绕过。
4. 事件环只读、有上限、有时间窗；适配器拿到的只是 `recent()` 门面。

## 三、材料（与源码逐字一致）

### 1. 事件环（订阅 / 过滤 / 时间窗 / 拼块）

文件：`hub/core/context/events.js`（第 1–133 行）

```js
L0001  // 事件环 —— V2 T4.4 的「接入事件」半边（Phase 5）
L0002  //
L0003  // 之前上下文里只有「她记得什么」（记忆）与「他在做什么」（目标），没有「刚才发生了什么」。
L0004  // 这一层订阅总线，留最近 N 条**对说话有用**的事件：
L0005  //   action  —— 有结果的动作（终态才留），带 origin（谁发起的）
L0006  //   notice  —— 她自己发过的提醒/通知（标题是固定词的，改用正文）
L0007  //   session —— 他切到了哪个应用（**合并**：每隔一两秒就一份快照，不合并会把环冲满）
L0008  // metric / stream 不进上下文：那是仪表盘用的，塞进提示词只会稀释。
L0009  //
L0010  // 只读、有上限、有时间窗：上下文里绝不留一堆三天前的流水账。
L0011  
L0012  const KEEP = new Set(['action', 'notice', 'session']);
L0013  const ACTION_TERMINAL = ['done', 'failed', 'cancelled', 'unknown', 'timeout'];
L0014  const SESSION_COALESCE_MS = 10 * 60_000;   // 同一应用十分钟内只留一条
L0015  const SESSION_MAX = 8;                      // 环里最多 8 条 session，防挤掉 action/notice
L0016  const FIXED_NOTICE_TITLES = new Set(['灵溪', '便笺']);   // 这些标题没有信息量，改用 text
L0017  
L0018  export class EventRing {
L0019    #ring = [];
L0020    #cap;
L0021    #unsub = null;
L0022    #bus;
L0023    #keep;
L0024  
L0025    constructor({ bus, cap = 80, keep = KEEP } = {}) {
L0026      this.#bus = bus;
L0027      this.#cap = Math.max(1, Number(cap) || 80);
L0028      this.#keep = keep;
L0029      if (bus?.subscribe) {
L0030        this.#unsub = bus.subscribe((ev) => this.#onEvent(ev));
L0031      }
L0032    }
L0033  
L0034    #onEvent(ev) {
L0035      if (!ev || !ev.type || !this.#keep.has(ev.type)) return;
L0036      const payload = ev.payload ?? {};
L0037      // action 只留终态：pending/executing 是过程噪音
L0038      if (ev.type === 'action' && !ACTION_TERMINAL.includes(String(payload.state ?? ''))) return;
L0039  
L0040      const ts = Number(ev.ts ?? Date.now());
L0041      if (ev.type === 'session') {
L0042        const key = String(payload.id ?? payload.kind ?? '');
L0043        // 合并：同一应用十分钟内只更新那一条，不再追加
L0044        for (let i = this.#ring.length - 1; i >= 0; i--) {
L0045          const e = this.#ring[i];
L0046          if (e.type !== 'session') continue;
L0047          if (String(e.payload.id ?? e.payload.kind ?? '') === key && ts - e.ts <= SESSION_COALESCE_MS) {
L0048            e.ts = ts;
L0049            e.payload = { ...payload };
L0050            return;
L0051          }
L0052        }
L0053        const sessionCount = this.#ring.filter((e) => e.type === 'session').length;
L0054        if (sessionCount >= SESSION_MAX) {
L0055          const idx = this.#ring.findIndex((e) => e.type === 'session');
L0056          if (idx >= 0) this.#ring.splice(idx, 1);
L0057        }
L0058      }
L0059  
L0060      this.#ring.push({
L0061        type: ev.type,
L0062        ts,
L0063        source: String(ev.source ?? ''),
L0064        payload: structuredClone(payload),
L0065      });
L0066      if (this.#ring.length > this.#cap) this.#ring.splice(0, this.#ring.length - this.#cap);
L0067    }
L0068  
L0069    // 最近的事件（时间正序：老的在前）。since 是毫秒时间窗。
L0070    // limit=0 就是「不要」，别被 Math.max 兜成 1（与 selectHistory 的 limit:0 语义对齐）
L0071    recent({ limit = 6, since = 0, kinds = null } = {}) {
L0072      const n = Number(limit);
L0073      if (n === 0) return [];
L0074      const take = Number.isFinite(n) && n > 0 ? Math.floor(n) : 6;
L0075      const kindsSet = kinds ? new Set(kinds) : null;
L0076      return this.#ring
L0077        .filter((e) => (since ? e.ts >= since : true))
L0078        .filter((e) => (kindsSet ? kindsSet.has(e.type) : true))
L0079        .slice(-take)
L0080        .map((e) => structuredClone(e));
L0081    }
L0082  
L0083    size() { return this.#ring.length; }
L0084  
L0085    stop() {
L0086      try { this.#unsub?.(); } catch { /* 已经退了 */ }
L0087      this.#unsub = null;
L0088      this.#ring = [];
L0089    }
L0090  }
L0091  
L0092  function hhmm(ts) {
L0093    try {
L0094      const d = new Date(ts);
L0095      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
L0096    } catch { return ''; }
L0097  }
L0098  
L0099  function lineOf(e) {
L0100    const p = e.payload ?? {};
L0101    if (e.type === 'action') {
L0102      const what = String(p.label ?? p.id ?? '一件事').slice(0, 40);
L0103      const st = String(p.state ?? '');
L0104      const mine = String(p.origin ?? '') === 'brain';   // 只有 brain 发起的才算「她做的」
L0105      const tail = st === 'done' ? '做成了' : (st === 'failed' ? '没做成' : st);
L0106      return `- ${hhmm(e.ts)} ${mine ? '我刚' : '有一个动作'}「${what}」${tail}${mine ? '' : '（不是我发起的）'}`;
L0107    }
L0108    if (e.type === 'notice') {
L0109      const title = String(p.title ?? '').slice(0, 30);
L0110      const text = String(p.text ?? '').slice(0, 40);
L0111      // 固定标题（「灵溪」「便笺」）没有信息量，改用正文
L0112      const label = (title && !FIXED_NOTICE_TITLES.has(title)) ? title : text;
L0113      if (!label) return null;
L0114      return `- ${hhmm(e.ts)} 我发过一条提醒：「${label}」`;
L0115    }
L0116    if (e.type === 'session') {
L0117      const id = String(p.id ?? p.channel ?? '').slice(0, 30);
L0118      return id ? `- ${hhmm(e.ts)} 他切到了 ${id}` : null;
L0119    }
L0120    return null;
L0121  }
L0122  
L0123  // 拼成上下文里的一小段：「刚才发生的事」，最多三条、两小时内
L0124  export function buildEventBlock(events = [], { now = Date.now(), maxAgeMs = 2 * 3600_000, max = 3 } = {}) {
L0125    const list = (Array.isArray(events) ? events : [])
L0126      .filter((e) => e && Number(e.ts ?? 0) > 0)
L0127      .filter((e) => now - Number(e.ts) <= maxAgeMs)
L0128      .slice(-max);
L0129    const lines = list.map(lineOf).filter(Boolean);
L0130    if (!lines.length) return '';
L0131    return ['【刚才发生的事】', ...lines].join('\n');
L0132  }
L0133  
```

### 2. Context Assembly（事件块的位置）

文件：`hub/core/context/index.js`（第 1–60 行）

```js
L0001  // Context Assembly —— V2 T1.4
L0002  //
L0003  // 一次对话要带哪几样东西进模型？人格、工具清单、记忆块、历史、这一句。
L0004  // 以前这四样的「取法」散在 `hub/adapters/brain/index.js` 的 `_ask` 里：
L0005  // 历史怎么选、记忆从哪来、人格按哪个渠道——都跟适配器绑着。
L0006  //
L0007  // 现在「取法」收在这里，适配器只提供 getter。换掉记忆、换掉历史存储、加观察摘要（T3.x）
L0008  // 都改这一个文件，Orchestrator 不用动。
L0009  //
L0010  // ⚠️ 历史选择有一条**用血换来的**规则（2026-11-12 QQ 群串话）：
L0011  //   调用方只要**给了**外部上下文（哪怕是空数组），就一律以它为准，**不许回落**共享历史。
L0012  //   当时群里单独 @ 她，AstrBot 只递了一条消息，旧逻辑回落 `_sessions['qq']`，
L0013  //   把私聊内容带进了群。`selectHistory()` 把这条规则钉死，并用用例守着。
L0014  
L0015  // 选这一次要带的历史。两处入参形状都容忍：`{role, content}` 或 `{role, text, ...}`。
L0016  export function selectHistory({ externalMessages, sharedHistory = [], limit = 12 } = {}) {
L0017    const n = Number(limit);
L0018    // limit=0 是合法值（配置里 historyLimit 的 minimum 就是 0，意思是「不带历史」），
L0019    // 不能当缺省处理成 12 —— 想关历史的人反被塞 12 条（2026-11-14 交叉验证 #5）。
L0020    const cap = Number.isFinite(n) && n >= 0 ? Math.floor(n) : 12;
L0021    // 「给了」就一律以它为准：只认数组；给了别的东西（字符串/对象）也**不许回落**共享历史。
L0022    // 回落是 fail-open，正是 2026-11-12 串话的形状；这里改成 fail-closed（当作空历史）。
L0023    const provided = externalMessages !== undefined && externalMessages !== null;
L0024    const src = provided ? externalMessages : sharedHistory;
L0025    const rows = Array.isArray(src) ? src : [];
L0026    if (cap === 0) return [];
L0027    return rows.slice(-cap)
L0028      .map((m) => ({ role: m?.role, content: String(m?.content ?? m?.text ?? '') }))
L0029      .filter((m) => m.role && m.content);
L0030  }
L0031  
L0032  export function createContextAssembler({
L0033    getPersona,
L0034    getToolsPrompt,
L0035    getMemoryBlock,
L0036    getGoalBlock,
L0037    getEventBlock,
L0038    getSharedHistory,
L0039    getHistoryLimit,
L0040    defaultLimit = 12,
L0041  } = {}) {
L0042    // getter 允许同步或异步：await 一下都能接
L0043    return {
L0044      async collect({ channel = 'desktop', session = 'desktop', externalMessages } = {}) {
L0045        const shared = (await getSharedHistory?.(session)) ?? [];
L0046        const limit = (await getHistoryLimit?.()) ?? defaultLimit;
L0047        return {
L0048          persona: (await getPersona?.(channel)) ?? '',
L0049          toolsPrompt: (await getToolsPrompt?.()) ?? '',
L0050          memoryBlock: (await getMemoryBlock?.()) ?? '',
L0051          // V2 T4.4：当前目标进上下文（只读，不进记忆）
L0052          goalBlock: (await getGoalBlock?.(channel)) ?? '',
L0053          // Phase 5：刚才发生的事（事件环，只读、有时间窗）
L0054          eventBlock: (await getEventBlock?.(channel)) ?? '',
L0055          history: selectHistory({ externalMessages, sharedHistory: shared, limit }),
L0056        };
L0057      },
L0058    };
L0059  }
L0060  
```

### 3. Orchestrator（单条 system 与顺序）

文件：`hub/core/conversation/orchestrator.js`（第 1–88 行）

```js
L0001  // Conversation Orchestrator —— V2 T1.3
L0002  //
L0003  // 它只拥有**流程**，不拥有领域逻辑：
L0004  //
L0005  //   拼上下文（人格 → 工具 → 记忆 → 历史 → 这一句） → 调 ModelProvider → 交回去
L0006  //
L0007  // 「取」还是调用方的（历史在 brain 的会话表里、记忆在 Memory 里、工具清单在 registry 里），
L0008  // 这样换掉任何一块都不用改这个文件。等到 T1.4 的 Context Assembly 成形，再把「取」也搬进来。
L0009  //
L0010  // 两条硬约束（以前散在 brain 的注释里，现在写进代码）：
L0011  //   1) **只能有一条 system 消息**。本地 Qwen 模板见到第二条 system 直接 400（2026-11-13 实测）；
L0012  //      所以人格 / 工具清单 / 记忆 / 外部塞进来的 system 全部拼进同一条，顺序：人格→工具→记忆→其它。
L0013  //   2) 图片读不到就跳过，不许让整轮对话失败。
L0014  
L0015  import { readFile } from 'node:fs/promises';
L0016  import { composeSystem } from '../persona/index.js';
L0017  
L0018  function mimeOf(p) {
L0019    if (/\.(jpe?g)$/i.test(p)) return 'jpeg';
L0020    if (/\.webp$/i.test(p)) return 'webp';
L0021    return 'png';
L0022  }
L0023  
L0024  export function createOrchestrator({ getProvider, collectContext = null, readImage = readFile } = {}) {
L0025    if (typeof getProvider !== 'function') throw new Error('orchestrator 需要 getProvider()');
L0026  
L0027    // 拼这一次请求的消息数组（纯拼装，不联网；给测试与将来的 Context Assembly 复用）
L0028    async function assemble({ text, persona, toolsPrompt = '', memoryBlock = '', goalBlock = '', eventBlock = '', history = [], images = [] }) {
L0029      const sysParts = [];
L0030      if (persona) sysParts.push(persona);
L0031      if (toolsPrompt) sysParts.push(toolsPrompt);
L0032      if (memoryBlock) sysParts.push(memoryBlock);
L0033      // 顺序：人格 → 工具 → 记忆 → 目标 → 刚才的事 → 外部塞进来的 system
L0034      // （T4.4/Phase 5：目标与事件都只在这里「念」，不是记忆的一部分）
L0035      if (goalBlock) sysParts.push(goalBlock);
L0036      if (eventBlock) sysParts.push(eventBlock);
L0037  
L0038      const historyRest = [];
L0039      for (const m of Array.isArray(history) ? history : []) {
L0040        if (m?.role === 'system') { if (m.content) sysParts.push(String(m.content)); }
L0041        else historyRest.push(m);
L0042      }
L0043  
L0044      const messages = [
L0045        { role: 'system', content: composeSystem(sysParts) },
L0046        ...historyRest,
L0047      ];
L0048  
L0049      let lastUser = { role: 'user', content: text };
L0050      let hasImages = false;
L0051      if (Array.isArray(images) && images.length) {
L0052        const parts = [{ type: 'text', text }];
L0053        for (const p of images.slice(0, 3)) {
L0054          try {
L0055            const buf = await readImage(p);
L0056            parts.push({ type: 'image_url', image_url: { url: `data:image/${mimeOf(p)};base64,${buf.toString('base64')}` } });
L0057          } catch { /* 这张读不到就跳过 */ }
L0058        }
L0059        if (parts.length > 1) { lastUser = { role: 'user', content: parts }; hasImages = true; }
L0060      }
L0061      messages.push(lastUser);
L0062  
L0063      return { messages, hasImages };
L0064    }
L0065  
L0066    // 一次对话：取上下文（若装了 assembler）→ 拼 → 调 → 回。
L0067    // 只返回模型给的东西，记账/落盘/指标都不归这里。
L0068    async function run({
L0069      text, channel = 'desktop', session = 'desktop', externalMessages, images,
L0070      persona, toolsPrompt, memoryBlock, goalBlock, eventBlock, history,
L0071      model, temperature, maxTokens, timeoutMs, signal,
L0072    } = {}) {
L0073      const provider = getProvider();
L0074      if (!provider || typeof provider.complete !== 'function') throw new Error('模型 provider 没就绪');
L0075  
L0076      // T1.4：装了 ContextAssembler 就自己去取；没装就用调用方递进来的（便于单测与将来别的入口）
L0077      const blocks = collectContext
L0078        ? await collectContext({ channel, session, externalMessages })
L0079        : { persona, toolsPrompt, memoryBlock, goalBlock, eventBlock, history };
L0080  
L0081      const { messages } = await assemble({ text, ...blocks, images });
L0082      const out = await provider.complete({ messages, model, temperature, maxTokens, timeoutMs, signal });
L0083      return { ...out, messages };
L0084    }
L0085  
L0086    return { assemble, run };
L0087  }
L0088  
```

### 4. brain：getEventBlock 与上下文装配

文件：`hub/adapters/brain/index.js`（第 214–261 行）

```js
L0214      this._context = createContextAssembler({
L0215        getPersona: (channel) => this._personaFor(channel),
L0216        getToolsPrompt: () => this._toolsPrompt(this._ctx),
L0217        getMemoryBlock: () => this._mem?.promptBlock() ?? '',
L0218        // V2 T4.4：目标进上下文（只读），但绝不写回记忆
L0219        // 目标域不可用时**不许拖垮对话**：读失败就当作没有目标（复核 Phase4-4 #1）
L0220        getGoalBlock: () => {
L0221          try { return buildGoalBlock(this._ctx?.goals?.active?.() ?? []); } catch { return ''; }
L0222        },
L0223        // Phase 5：刚才发生的事（只读；拿不到就当没有）
L0224        getEventBlock: () => {
L0225          try { return buildEventBlock(this._ctx?.events?.recent?.({ limit: 6 }) ?? []); } catch { return ''; }
L0226        },
L0227        getSharedHistory: (session) => this._sessions.get(session) ?? [],
L0228        getHistoryLimit: () => this._ctx?.config?.historyLimit ?? 12,
L0229      });
L0230      // 流程归 core/conversation（V2 T1.3/T1.4）：这里给它两个取法 —— 「现在的 provider」与「这一轮要什么上下文」。
L0231      // 换预设重启适配器时两者都会重建，取法本身不用改。
L0232      this._orchestrator = createOrchestrator({
L0233        getProvider: () => this._provider,
L0234        collectContext: (args) => this._context.collect(args),
L0235      });
L0236  
L0237      // 余额：只查支持 balance() 的 provider（本地模型没这个端点，查了只会报错）
L0238      if (this._key && typeof this._provider.balance === 'function') {
L0239        this._refreshBalance().catch(() => {});
L0240        if (this._balanceTimer) clearInterval(this._balanceTimer);
L0241        this._balanceTimer = setInterval(() => { this._refreshBalance().catch(() => {}); }, ctx.config.balanceIntervalMs);
L0242      }
L0243  
L0244      // 日结 / 月结：跟模型无关，必须无条件起。
L0245      // 原来这两个定时器嵌在「是 DeepSeek 且有 key」的 if 里面，本地模型下日结月结根本不会跑
L0246      // （2026-11-14 拆 port 时发现，一并移出）。
L0247      this._dailyDone = null;
L0248      if (this._dailyTimer) clearInterval(this._dailyTimer);
L0249      this._dailyTimer = setInterval(() => { this._maybeDaily().catch(() => {}); this._maybeMonthly().catch(() => {}); }, 30 * 60 * 1000);
L0250      setTimeout(() => { this._maybeDaily().catch(() => {}); this._maybeMonthly().catch(() => {}); }, 5000);
L0251    },
L0252  
L0253    _emitMemoryMetric() {
L0254      const ctx = this._ctx;
L0255      if (!ctx || !this._mem) return;
L0256      ctx.emit({
L0257        type: 'metric',
L0258        payload: { id: 'memory.facts', label: '记忆', value: this._mem.count(), unit: '条', level: 'ok' },
L0259      });
L0260    },
L0261  
```

### 5. 主动行为（有目标按目标，没有按刚才的结果）

文件：`hub/life.js`（第 108–255 行）

```js
L0108    async function maybeProactive(force = false) {
L0109      if (!cfg.enabled && !force) return { ok: false, reason: '主动行为关着' };
L0110      if (busy) return { ok: false, reason: '上一句还在想' };
L0111      rollover();
L0112      const now = Date.now();
L0113      if (!force) {
L0114        if (mode(now) !== 'active') return { ok: false, reason: '休息时段' };
L0115        if (state.proactiveCount >= cfg.dailyProactiveCap) return { ok: false, reason: '今天说得够多了' };
L0116        if (now - (state.lastProactiveAt || 0) < cfg.minGapMinutes * 60_000) return { ok: false, reason: '刚说过' };
L0117        if (now - (state.lastChatAt || 0) < cfg.idleBeforeProactiveMinutes * 60_000) return { ok: false, reason: '他刚说过话' };
L0118      }
L0119  
L0120      const brain = registry.get?.('brain');
L0121      if (!brain || brain.status !== 'online') return { ok: false, reason: '大脑没接上' };
L0122  
L0123      busy = true;
L0124      try {
L0125        // V2 T4.6：先看有没有「该看一眼」的目标 —— 有就按目标说，没有才用老的那句泛泛的。
L0126        // 额度/间隔/时段这些硬限制**一条没动**，只是把「说什么」的依据换了。
L0127        let goal = null;
L0128        if (cfg.goalAware !== false && typeof goals?.dueForCheck === 'function') {
L0129          try {
L0130            const recheckMs = (Number(cfg.goalRecheckHours) || 24) * 3600_000;
L0131            const due = goals.dueForCheck(now) ?? [];
L0132            // 过期目标由 dueAt 驱动（不可变），所以按 nudgedAt 过滤：刚提过的先放一放，
L0133            // 不然它会永远占住「按目标说」这一支（复核 Phase4-全量 #1）
L0134            const late = (goals.overdue(now) ?? []).filter((g) => !wasNudgedRecently(g, now, recheckMs));
L0135            goal = due[0] ?? late[0] ?? null;
L0136            // 用 id 比：due 与 late 是两次独立查询（各自 clone），引用比较永远是 false（复核 Phase4-4 #10）
L0137            if (goal) {
L0138              const lateIds = new Set((late ?? []).map((g) => String(g?.id ?? '')));
L0139              if (lateIds.has(String(goal.id ?? ''))) goal = { ...goal, __overdue: true };
L0140            }
L0141          } catch (err) {
L0142            log?.write?.('warn', 'hub', `查目标失败（不影响主动行为）：${String(err?.message ?? err)}`);
L0143          }
L0144        }
L0145        const prompt = goal
L0146          ? `（你想起他有个目标「${String(goal.title ?? '').slice(0, 60)}」${goal.__overdue ? '，已经过了期限' : '，今天该看一眼'}。不要问“在吗”，直接说这件事，一两句；别催他。）`
L0147          : (() => {
L0148            // Phase 5：没有目标时，看「刚才发生了什么」——只认**有结果**的动作（做成/没做成），
L0149            // 仪表盘指标、空的观察都不进提示词：无价值的东西不拿来打扰他。
L0150            // 窗口与上下文块对齐（都是 2 小时）；只认 **brain 发起的** 动作 ——
L0151            // 他点按钮、QQ 桥、hub 维护动作都不算「她做的」（复核 Phase5 #1）；
L0152            // 她自己的主动推送也不能当下一次的由头（#6）；同一件事不重复当依据（#7）。
L0153            const recent = (() => {
L0154              try { return events?.recent?.({ limit: 10, since: now - 2 * 3600_000, kinds: ['action'] }) ?? []; }
L0155              catch { return []; }
L0156            })();
L0157            const basis = [...recent].reverse().find((e) => e.type === 'action'
L0158              && String(e.payload?.origin ?? '') === 'brain'
L0159              && ['done', 'failed'].includes(String(e.payload?.state ?? ''))
L0160              && !['hub/proactiveSay', 'hub/proactiveNow'].includes(String(e.payload?.id ?? ''))
L0161              && !(state.lastBasisId === String(e.payload?.id ?? '') && now - Number(state.lastBasisAt ?? 0) < 2 * 3600_000));
L0162            if (basis) {
L0163              state.lastBasisId = String(basis.payload?.id ?? '');
L0164              state.lastBasisAt = now;
L0165            }
L0166            const last = basis;
L0167            if (last) {
L0168              const what = String(last.payload?.label ?? last.payload?.id ?? '一件事').slice(0, 40);
L0169              const okDone = String(last.payload?.state) === 'done';
L0170              return `（你想起刚才${okDone ? '做成了' : '没做成'}「${what}」，想跟他说一句。不要问“在吗”，直接说，一两句。）`;
L0171            }
L0172            return '（你忽然想起他，想主动说一句。不要问“在吗”，直接说你在想的事，一两句，符合你的人设。）';
L0173          })();
L0174        // internal:true —— 这句是内部指令，不是他说的话；brain 不会把它当用户消息落盘/反思
L0175        const text = await registry.askBrain(prompt, { channel: 'desktop', session: 'proactive', internal: true });
L0176        // 说过一次就把 checkAt 往后推：不然同一个目标会永远占住「该看一眼」分支（复核 Phase4-4 #5）
L0177        if (goal && typeof goals?.apply === 'function') {
L0178          try {
L0179            await goals.apply(goal.id, 'checked', {
L0180              by: 'hub',
L0181              note: '主动提过一次',
L0182              nextCheckAt: now + (Number(cfg.goalRecheckHours) || 24) * 3600_000,
L0183            });
L0184          } catch (err) {
L0185            log?.write?.('warn', 'hub', `推进目标的检查时间失败：${String(err?.message ?? err)}`);
L0186          }
L0187        }
L0188        state.lastProactiveAt = now;
L0189        state.proactiveCount += 1;
L0190        await save();
L0191        bus.emitFromHub({
L0192          type: 'notice',
L0193          payload: { title: '灵溪', text, level: 'info', chat: true, proactive: true, channel: 'desktop', ...(goal ? { goalId: goal.id } : {}) },
L0194        });
L0195  
L0196        // 可选：推到 QQ。
L0197        // 有了 actions 就走 `hub/proactiveSay` 这条动作（审计、终态、失败原因都落账）；
L0198        // 没注入时退回旧直连（仅测试/单独运行生命子系统时）。
L0199        if (cfg.pushToQQ) {
L0200          if (actions?.request) {
L0201            const target = cfg.qqTarget && cfg.qqTarget !== 'auto' ? String(cfg.qqTarget) : '';
L0202            try {
L0203              const r = await actions.request({
L0204                id: 'hub/proactiveSay',
L0205                target: 'hub',
L0206                payload: { text, target, umo: cfg.astrbotUmo || '' },
L0207                correlationId: randomUUID(),
L0208                origin: 'hub',
L0209              });
L0210              if (r?.state === 'done') {
L0211                const via = r.result?.via ?? 'qq';
L0212                bus.emitFromHub({ type: 'metric', payload: { id: 'proactive.qq', label: '主动到 QQ', value: `已发（${via}）`, level: 'ok' } });
L0213              } else {
L0214                bus.emitFromHub({ type: 'metric', payload: { id: 'proactive.qq', label: '主动到 QQ', value: '没发成', level: 'warn' } });
L0215                log?.write?.('warn', 'hub', `主动消息没发出去：${r?.error ?? r?.state}`);
L0216              }
L0217            } catch (err) {
L0218              bus.emitFromHub({ type: 'metric', payload: { id: 'proactive.qq', label: '主动到 QQ', value: '没发成', level: 'warn' } });
L0219              log?.write?.('warn', 'hub', `主动消息动作失败：${String(err?.message ?? err)}`);
L0220            }
L0221            emit();
L0222            return { ok: true, text };
L0223          }
L0224          const qq = registry.get?.('qq');
L0225          const qqOnline = qq?.status === 'online' && (qq?.instance?._sockets?.size ?? 0) > 0;
L0226          if (!qqOnline && astrbotSend) {
L0227            const umo = cfg.qqTarget && cfg.qqTarget.startsWith('大肥鱼:')
L0228              ? cfg.qqTarget
L0229              : (cfg.astrbotUmo || '大肥鱼:FriendMessage:12345678901');
L0230            astrbotSend.send({ umo, text })
L0231              .then((r) => {
L0232                bus.emitFromHub({ type: 'metric', payload: { id: 'proactive.qq', label: '主动到 QQ', value: r.ok ? '已发' : '没发成', level: r.ok ? 'ok' : 'warn' } });
L0233                if (!r.ok) log?.write?.('warn', 'hub', `主动消息经 AstrBot 没发出去：${r.error}`);
L0234              })
L0235              .catch((err) => log?.write?.('warn', 'hub', `主动消息经 AstrBot 异常：${String(err?.message ?? err)}`));
L0236            return { ok: true, text };
L0237          }
L0238          if (qq?.instance?.sendText) {
L0239            const target = cfg.qqTarget && cfg.qqTarget !== 'auto'
L0240              ? String(cfg.qqTarget)
L0241              : (qq.instance?.config?.allowUsers?.[0] ? `qq:private:${qq.instance.config.allowUsers[0]}` : null);
L0242            if (target) {
L0243              const r = qq.instance.sendText(target, text);
L0244              if (r.ok) bus.emitFromHub({ type: 'metric', payload: { id: 'proactive.qq', label: '主动到 QQ', value: '已发', level: 'ok' } });
L0245              else log?.write?.('warn', 'hub', `qq 直连没发出去（${r.error}），改用 AstrBot`);
L0246            }
L0247          }
L0248        }
L0249        emit();
L0250        return { ok: true, text };
L0251      } finally {
L0252        busy = false;
L0253      }
L0254    }
L0255  
```

### 6. registry：events 门面

文件：`hub/registry.js`（第 320–386 行）

```js
L0320      const caps = new Set(Array.isArray(entry.def?.capabilities) ? entry.def.capabilities : []);
L0321      const canExec = caps.has('exec');
L0322      // V2 T4.4：能读目标、能提目标（只能造 PROPOSED），是两件不同的事
L0323      const canReadGoals = caps.has('goal');
L0324      // 读与提是两件事：只读的适配器不该因为要读就拿到写
L0325      const canProposeGoal = caps.has('goal.propose');
L0326      // Phase 5：事件里有私聊原文与提醒正文，不许所有适配器都能读（复核 Phase5 #3）
L0327      const canReadEvents = caps.has('events');
L0328      const goalsFacade = this.#governance.goals
L0329        ? {
L0330          list: (q) => this.#governance.goals.list(q),
L0331          active: () => this.#governance.goals.active(),
L0332          dueForCheck: (now) => this.#governance.goals.dueForCheck(now ?? Date.now()),
L0333          overdue: (now) => this.#governance.goals.overdue(now ?? Date.now()),
L0334        }
L0335        : null;
L0336      // 执行来源也由适配器自己声明（不在这里写适配器名字）：
L0337      // 声明了 origin:'brain' 就是 brain，没声明按中枢代执行记 'hub'。
L0338      // 否则以后第二个声明执行能力的适配器，审计里会被记成 brain（2026-11-14 复核 #10）。
L0339      const execOrigin = ORIGINS.includes(entry.def?.origin) ? entry.def.origin : 'hub';
L0340      const notGranted = (what) => () => {
L0341        const err = new Error(`适配器 ${id} 没有 ${what} 授权（缺 capabilities:['exec']）`);
L0342        err.code = 'CAPABILITY_DENIED';
L0343        throw err;
L0344      };
L0345      return {
L0346        // 中枢补 v/ts/seq；source 强制为适配器自己的 id（§2.6 硬约束 5）
L0347        emit: (event) => {
L0348          // §2.5.4：stream 限频由中枢强制，适配器不能突破。
L0349          // 闸口设在 seq 分配之前 —— 否则被丢的样本会在壳侧留下 seq 缺口，误触发缺口对账。
L0350          if (event?.type === 'stream' && event.payload?.id) {
L0351            const sid = event.payload.id;
L0352            const ts = event.payload.ts ?? Date.now();
L0353            if (!this.#state.allowStream(id, sid, ts)) return null;
L0354            const dropped = this.#state.takeDropped(id, sid);
L0355            if (dropped > 0) {
L0356              // 攒到下一条被放行的样本时一起报，避免「为了报限频而制造更多事件」
L0357              this.#bus.emitFromHub({
L0358                type: 'metric',
L0359                payload: { id: `stream.${sid}.throttled`, label: `${sid} 限频丢弃`, value: dropped, level: 'warn' },
L0360              });
L0361            }
L0362          }
L0363          return this.#bus.emitFromAdapter(id, event);
L0364        },
L0365        log: (level, msg, extra) => this.#log.write(level, id, msg, extra),
L0366        config: entry.config,
L0367        signal: entry.abort.signal,
L0368        services: this.#services,   // 共享服务（GSVI 合成等），可能为空对象
L0369        permissions: this.#governance.permissions,   // V2 T3：只给 check/list 用
L0370        observations: this.#governance.observations,
L0371        candidates: this.#governance.candidates,
L0372        // V2 T4：目标只读（要 capabilities 里有 'goal'）；提目标只能造 PROPOSED
L0373        goals: canReadGoals ? goalsFacade : null,
L0374        // Phase 5：最近发生的事（要 capabilities 里有 'events'；每个适配器一份冻结门面，改不动别人的）
L0375        events: canReadEvents && this.#governance.events
L0376          ? Object.freeze({ recent: (q) => this.#governance.events.recent(q) })
L0377          : null,
L0378        proposeGoal: canProposeGoal && this.#governance.goals
L0379          ? async ({ title, reason = '' } = {}) => this.#governance.goals.create({
L0380            title,
L0381            source: id,
L0382            detail: reason,
L0383            // 归因用适配器自己声明的 origin（不写死 brain）：第二个能提目标的适配器不该被记成 brain
L0384            by: entry.def?.origin ?? 'brain',
L0385          })
L0386          : notGranted('proposeGoal'),
```

### 7. hub：EventRing 创建与接线

文件：`hub/index.js`（第 70–155 行）

```js
L0070    // Phase 5：最近发生的事（供上下文与主动行为；只读、有时间窗）
L0071    const eventRing = new EventRing({ bus, cap: 80 });
L0072    // 运行开关（群对话等）：用的时候拨，落 data/settings.json。
L0073    // 先读再建 registry —— registry 的 askBrain 要用它挡「群对话关着还回话」。
L0074    const settings = await loadSettings(path.join(dataDir, 'settings.json'));
L0075  
L0076    // V2 T3：观察治理三件套。授权落盘（重启还在），观察与候选只在内存（重启即清，反而安全）。
L0077    const permissionsFile = path.join(dataDir, 'permissions.json');
L0078    const permissions = new PermissionPolicy({
L0079      persist: {
L0080        async load() {
L0081          try { return JSON.parse(await readFile(permissionsFile, 'utf8')); } catch { return []; }
L0082        },
L0083        async save(rows) { await writeFile(permissionsFile, JSON.stringify(rows, null, 2), 'utf8'); },
L0084      },
L0085    });
L0086    await permissions.load();
L0087    const observations = new ObservationStore({});
L0088    const candidates = new CandidateStore({});
L0089    // 适配器只能拿门面：读按授权过滤，写不接受自报的 permissionRef（复核 #1/#2）
L0090    // V2 T4.3：目标域（独立于记忆，落 data/goals.jsonl）
L0091    const goals = new GoalService({ repo: new GoalRepository(dataDir) });
L0092    // 读失败要吵：不许装作空库（那会让旧目标集体 NO_GOAL 且没人知道），
L0093    // 也不让中枢起不来 —— 降级成「目标域本会话不可用」，一切目标动作明确报错。
L0094    try {
L0095      await goals.load();
L0096    } catch (err) {
L0097      const why = String(err?.message ?? err);
L0098      goals.markUnavailable(why);
L0099      log.write('error', 'goal', `目标库读失败，本会话目标域不可用：${why}`);
L0100    }
L0101    const observationGateway = createObservationGateway({
L0102      policy: permissions, store: observations, candidates, capabilities: { get: getCapability },
L0103    });
L0104    const registry = new Registry({ dir: adaptersDir, bus, log, state, dataDir, settings });
L0105    // 便笺：中枢自有状态，落 data/memos.json（原子写，§13.5）
L0106    const memos = new MemoStore(path.join(dataDir, 'memos.json'));
L0107    await memos.load();
L0108  
L0109    const config = opts.config ?? JSON.parse(await readFile(path.join(root, 'config', 'hub.json'), 'utf8'));
L0110    // 菜单形态：几瓣、每瓣几项、环多大、用哪个渲染器（§13.1 预留，改配置不用改代码）
L0111    const menu = resolveMenu(config.menu);
L0112  
L0113    const qq = makeQqCtl({
L0114      config: {
L0115        ...(config.qq ?? {}),
L0116        // 默认把 electron 指向本项目的 electron（放桌面图标用）
L0117        electronExe: config.qq?.electronExe ?? path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe'),
L0118        projectRoot: root,
L0119      },
L0120      log,
L0121      dataDir,
L0122    });
L0123    const astrbotSend = makeAstrbotSender({ config: config.astrbotSend ?? {}, log, root });
L0124  
L0125    // 「发 QQ 消息」作为工具交给她（走 AstrBot 的 OpenAPI —— 直连适配器那条要 NapCat 反过来连 8792，
L0126    // 现在 NapCat 只连 AstrBot 的 6199，所以那条是空的）。
L0127    // 走的是 registry.addTools → ActionManager，审计/幂等/终态跟菜单动作同一套。
L0128    const defaultUmo = String(config.astrbotSend?.defaultUmo ?? '');
L0129    registry.addTools({
L0130      listTools: () => [{
L0131        id: 'send_qq',
L0132        label: '发 QQ 消息',
L0133        // 2026-11-14 复核 #8：原来 danger:false，等于模型可以不经确认向**任意会话题**发外部消息。
L0134        // 外发是不可撤回的副作用，先按危险动作走确认；将来若要免确认，改成「收件人在白名单内」再放行。
L0135        danger: true,
L0136        desc: `给 QQ 发一条文字。写法 ${'[[run:send_qq|会话题|内容]]'}；会话题省略就发默认私聊（${defaultUmo || '未配置'}）。这是对外发消息，会让你先确认。`,
L0137      }],
L0138      runTool: async (id, args) => {
L0139        if (id !== 'send_qq') return { ok: false, error: `没有这个工具：${id}` };
L0140        const list = (args ?? []).map((x) => String(x ?? '').trim()).filter(Boolean);
L0141        const umo = list.length >= 2 ? list[0] : defaultUmo;
L0142        const text = list.length >= 2 ? list.slice(1).join(' ') : (list[0] ?? '');
L0143        if (!umo) return { ok: false, error: '没指定会话（umo）' };
L0144        if (!text) return { ok: false, error: '内容是空的' };
L0145        try {
L0146          const r = await astrbotSend.send({ umo, text });
L0147          return r.ok ? { ok: true, stdout: `已发到 ${umo}：${text.slice(0, 60)}` } : { ok: false, error: r.error ?? '发送失败' };
L0148        } catch (err) {
L0149          return { ok: false, error: `AstrBot 不通：${String(err?.message ?? err)}` };
L0150        }
L0151      },
L0152    });
L0153  // §5.1-8：两条 QQ 通路二选一。真正会重复回复的是「NapCat 那边两条客户端都开着」，
L0154  // 不是「配置里 AstrBot 和直连适配器都 enabled」—— 后者是常态（切换要留着）。
L0155  // 所以这个判断挪到 napcatRoute 建好之后按实际通路来（见下面 enabledRoutes 那段）。
```

### 8. 测试断言了什么

文件：`test/phase5.test.mjs`（第 1–253 行）

```js
L0001  // Phase 5 契约测试：事件进上下文 + 主动行为依据换成 Context+Goal + 无价值事件不打扰
L0002  //
L0003  // 守三件事：
L0004  //   1. 事件环只收「对说话有用」的（action 终态 / notice / session），metric/stream 不进；
L0005  //   2. 事件能进 system（在目标之后），但**不派生记忆**；
L0006  //   3. 主动行为：有目标按目标、没目标按「刚才的结果」、都没有才泛泛；空事件与普通观察都不打扰。
L0007  import { mkdtemp, rm } from 'node:fs/promises';
L0008  import { tmpdir } from 'node:os';
L0009  import path from 'node:path';
L0010  import { createHub } from '../hub/index.js';
L0011  import { EventRing, buildEventBlock } from '../hub/core/context/events.js';
L0012  import { createContextAssembler } from '../hub/core/context/index.js';
L0013  import { makeLife } from '../hub/life.js';
L0014  
L0015  const results = [];
L0016  async function check(name, fn) {
L0017    try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
L0018    catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
L0019  }
L0020  const ok = (c, w) => { if (!c) throw new Error(w); };
L0021  const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };
L0022  
L0023  // 假总线：只需要 subscribe
L0024  function fakeBus() {
L0025    const subs = new Set();
L0026    return {
L0027      subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn); },
L0028      emit: (ev) => { for (const fn of subs) fn(ev); },
L0029    };
L0030  }
L0031  
L0032  const tmp = await mkdtemp(path.join(tmpdir(), 'p5-'));
L0033  
L0034  try {
L0035    await check('事件环：limit=0 就是不要（与历史选择语义一致）', async () => {
L0036      const bus = fakeBus();
L0037      const ring = new EventRing({ bus, cap: 10 });
L0038      bus.emit({ type: 'notice', ts: Date.now(), payload: { title: 'x' } });
L0039      eq(ring.recent({ limit: 0 }), []);
L0040      eq(ring.recent({ limit: 1 }).length, 1);
L0041      ring.stop();
L0042    });
L0043  
L0044    await check('事件环：只收 action 终态 / notice / session，指标与流不进', async () => {
L0045      const bus = fakeBus();
L0046      const ring = new EventRing({ bus, cap: 10 });
L0047      bus.emit({ type: 'metric', ts: Date.now(), payload: { id: 'm1' } });
L0048      bus.emit({ type: 'stream', ts: Date.now(), payload: { id: 's1' } });
L0049      bus.emit({ type: 'action', ts: Date.now(), payload: { id: 'a1', state: 'pending' } });
L0050      bus.emit({ type: 'action', ts: Date.now(), payload: { id: 'a2', state: 'done', label: '查天气', origin: 'brain' } });
L0051      bus.emit({ type: 'notice', ts: Date.now(), payload: { title: '提醒' } });
L0052      bus.emit({ type: 'session', ts: Date.now(), payload: { id: 'desktop' } });
L0053      const types = ring.recent({ limit: 10 }).map((e) => e.type);
L0054      eq(types, ['action', 'notice', 'session'], '过程态与指标都不该进');
L0055      eq(ring.recent({ limit: 1, kinds: ['action'] })[0].payload.label, '查天气');
L0056      ring.stop();
L0057    });
L0058  
L0059    await check('事件环节流：超过上限只留最近的', async () => {
L0060      const bus = fakeBus();
L0061      const ring = new EventRing({ bus, cap: 3 });
L0062      for (let i = 0; i < 6; i++) bus.emit({ type: 'notice', ts: 1000 + i, payload: { title: `n${i}` } });
L0063      eq(ring.recent({ limit: 10 }).map((e) => e.payload.title), ['n3', 'n4', 'n5']);
L0064      eq(ring.size(), 3);
L0065      ring.stop();
L0066    });
L0067  
L0068    await check('事件块：只念两小时内、最多三条，老的自动丢弃', async () => {
L0069      const now = 10 * 3600_000;
L0070      const block = buildEventBlock([
L0071        { type: 'action', ts: now - 5 * 3600_000, payload: { state: 'done', label: '很久以前' } },
L0072        { type: 'action', ts: now - 60_000, payload: { state: 'done', label: '查天气' } },
L0073        { type: 'action', ts: now - 50_000, payload: { state: 'failed', label: '写文件' } },
L0074        { type: 'notice', ts: now - 40_000, payload: { title: '提醒他吃药' } },
L0075        { type: 'notice', ts: now - 30_000, payload: { title: '第四条' } },
L0076      ], { now });
L0077      ok(block.includes('【刚才发生的事】'), block);
L0078      ok(!block.includes('很久以前'), '超过时间窗的丢掉');
L0079      eq(block.split('\n').length, 4, '标题 + 三条');
L0080      ok(!block.includes('查天气'), '只留最新三条（查天气被挤掉）');
L0081      ok(block.includes('第四条'), '最新的那条要在');
L0082      eq(buildEventBlock([], { now }), '', '没有事件就空块');
L0083    });
L0084  
L0085    await check('上下文：顺序 人格→工具→记忆→目标→事件，仍只有一条 system', async () => {
L0086      const asm = createContextAssembler({
L0087        getPersona: () => '人格', getToolsPrompt: () => '工具', getMemoryBlock: () => '记忆',
L0088        getGoalBlock: () => '目标', getEventBlock: () => '事件',
L0089        getSharedHistory: () => [], getHistoryLimit: () => 4,
L0090      });
L0091      const c = await asm.collect({ channel: 'desktop', session: 'desktop' });
L0092      eq([c.persona, c.toolsPrompt, c.memoryBlock, c.goalBlock, c.eventBlock], ['人格', '工具', '记忆', '目标', '事件']);
L0093    });
L0094  
L0095    await check('事件环：session 快照会合并，不会把环冲满（复核 Phase5 #2）', async () => {
L0096      const bus = fakeBus();
L0097      const ring = new EventRing({ bus, cap: 20 });
L0098      const now = Date.now();
L0099      for (let i = 0; i < 30; i++) {
L0100        bus.emit({ type: 'session', ts: now + i, payload: { id: 'spotify', kind: 'music', playing: true } });
L0101      }
L0102      eq(ring.size(), 1, '同一应用十分钟内只留一条');
L0103      bus.emit({ type: 'action', ts: now + 100, payload: { id: 'a1', state: 'done', label: '查天气', origin: 'brain' } });
L0104      eq(ring.recent({ limit: 10 }).map((e) => e.type), ['session', 'action'], '动作不被快照挤掉');
L0105      ring.stop();
L0106    });
L0107  
L0108    await check('事件块：不是 brain 发起的动作不许说成「我刚做的」；固定标题的提醒改用正文', async () => {
L0109      const now = 1000 * 3600;
L0110      const block = buildEventBlock([
L0111        { type: 'action', ts: now - 1000, payload: { id: 'x', state: 'done', label: '打开设置', origin: 'shell' } },
L0112        { type: 'notice', ts: now - 900, payload: { title: '灵溪', text: '该喝水了' } },
L0113      ], { now });
L0114      ok(block.includes('有一个动作'), block);
L0115      ok(block.includes('不是我发起的'), block);
L0116      ok(!block.includes('我刚'), '不许把别人做的说成她做的');
L0117      ok(block.includes('该喝水了'), '固定标题改用正文');
L0118    });
L0119  
L0120    await check('门面：没有 events 能力的适配器读不到事件（复核 Phase5 #3）', async () => {
L0121      // exec 适配器没有声明 events 能力
L0122      const hub2 = await createHub({
L0123        dataDir: path.join(tmp, 'data2'),
L0124        adaptersDir: path.resolve('hub/adapters'),
L0125        port: 0, token: 't', skipLock: true, exitOnShutdown: false,
L0126        config: { adapters: { exec: { enabled: true, config: {} } } },
L0127      });
L0128      try {
L0129        await new Promise((r) => setTimeout(r, 400));
L0130        const entry = hub2.registry.get('exec');
L0131        ok(entry, 'exec 适配器应已加载');
L0132        eq(entry.ctx?.events ?? null, null, '没声明 events 就拿不到');
L0133        // 拿不到的门面要是 null，不是空对象（空对象会被误当成「有但没数据」）
L0134        ok(!entry.ctx?.events, '必须是 null');
L0135      } finally {
L0136        try { await hub2.shutdown(0, 'test'); } catch { }
L0137      }
L0138    });
L0139  
L0140    await check('生命周期：hub 关停后事件环解绑并清空（复核 Phase5 #4）', async () => {
L0141      const dir = path.join(tmp, 'stop');
L0142      const hub3 = await createHub({
L0143        dataDir: dir, adaptersDir: path.resolve('hub/adapters'),
L0144        port: 0, token: 't', skipLock: true, exitOnShutdown: false,
L0145        config: { adapters: { brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmp, 'brain3') } } } },
L0146      });
L0147      await new Promise((r) => setTimeout(r, 500));
L0148      await hub3.shutdown(0, 'test');
L0149      eq(hub3.eventRing.size(), 0, '关停后环应为空');
L0150    });
L0151  
L0152    await check('主动行为：别人发起的动作、以及她自己的主动推送，都不当依据（复核 Phase5 #1/#6）', async () => {
L0153      const asked = [];
L0154      const bus = fakeBus();
L0155      const ring = new EventRing({ bus, cap: 20 });
L0156      const now = Date.now();
L0157      bus.emit({ type: 'action', ts: now, payload: { id: 'hub/setSetting', state: 'done', label: '改设置', origin: 'shell' } });
L0158      bus.emit({ type: 'action', ts: now + 1, payload: { id: 'hub/proactiveSay', state: 'done', label: '主动发一条到 QQ', origin: 'brain' } });
L0159      const life = makeLife({
L0160        config: { enabled: true, pushToQQ: false, dailyProactiveCap: 3, minGapMinutes: 0, idleBeforeProactiveMinutes: 0, activeFrom: '00:00', activeTo: '23:59' },
L0161        registry: { get: () => ({ status: 'online' }), askBrain: async (p) => { asked.push(p); return '嗯。'; } },
L0162        bus: { emitFromHub: () => {}, subscribe: () => () => {} },
L0163        log: { write: () => {} },
L0164        dataDir: path.join(tmp, 'life3'),
L0165        goals: { dueForCheck: () => [], overdue: () => [] },
L0166        events: ring,
L0167      });
L0168      await life.start();
L0169      await life.stop?.();
L0170      await life.maybeProactive(true);
L0171      ok(asked[0].includes('忽然想起他'), `都不该当依据，实际 ${asked[0]}`);
L0172      ring.stop();
L0173    });
L0174  
L0175    // —— 中枢整合 ——
L0176    const hub = await createHub({
L0177      dataDir: path.join(tmp, 'data'),
L0178      adaptersDir: path.resolve('hub/adapters'),
L0179      port: 0, token: 't', skipLock: true, exitOnShutdown: false,
L0180      config: { adapters: { brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmp, 'brain') } } } },
L0181    });
L0182    await new Promise((r) => setTimeout(r, 700));
L0183  
L0184    await check('中枢：执行一次动作后，事件环里能看到它的终态（且没进记忆）', async () => {
L0185      const before = hub.registry.get('brain').instance._mem.count();
L0186      await hub.actions.request({ id: 'hub/goalCreate', target: 'hub', payload: { title: '测试事件' }, correlationId: 'e1', origin: 'shell' });
L0187      const recent = hub.eventRing.recent({ limit: 10 });
L0188      ok(recent.some((e) => e.type === 'action' && ['done', 'failed'].includes(String(e.payload?.state))), `应能看到动作终态，实际 ${JSON.stringify(recent.map((e) => [e.type, e.payload?.state]))}`);
L0189      eq(hub.registry.get('brain').instance._mem.count(), before, '事件不许派生记忆');
L0190    });
L0191  
L0192    await check('中枢：brain 的上下文块里能念出事件', async () => {
L0193      const entry = hub.registry.get('brain');
L0194      const block = entry.ctx.events.recent({ limit: 5 });
L0195      ok(Array.isArray(block), 'ctx.events 应可读');
L0196      ok(block.length > 0, '刚执行过动作，环里应该有东西');
L0197    });
L0198  
L0199    await check('主动行为：没有目标时按「刚才没做成」说，指标/空观察不打扰', async () => {
L0200      const asked = [];
L0201      const bus = fakeBus();
L0202      const ring = new EventRing({ bus, cap: 20 });
L0203      bus.emit({ type: 'metric', ts: Date.now(), payload: { id: 'mem.count', value: 3 } });
L0204      bus.emit({ type: 'action', ts: Date.now(), payload: { id: 'files.write', state: 'failed', label: '写文件', origin: 'brain' } });
L0205      const life = makeLife({
L0206        config: { enabled: true, pushToQQ: false, dailyProactiveCap: 3, minGapMinutes: 0, idleBeforeProactiveMinutes: 0, activeFrom: '00:00', activeTo: '23:59' },
L0207        registry: { get: () => ({ status: 'online' }), askBrain: async (p) => { asked.push(p); return '嗯。'; } },
L0208        bus: { emitFromHub: () => {}, subscribe: () => () => {} },
L0209        log: { write: () => {} },
L0210        dataDir: path.join(tmp, 'life1'),
L0211        goals: { dueForCheck: () => [], overdue: () => [] },
L0212        events: ring,
L0213      });
L0214      await life.start();
L0215      await life.stop?.();
L0216      await life.maybeProactive(true);
L0217      ok(asked[0].includes('没做成') && asked[0].includes('写文件'), `应按刚才的失败说，实际 ${asked[0]}`);
L0218      ok(!asked[0].includes('mem.count'), '指标不进提示词');
L0219      ring.stop();
L0220    });
L0221  
L0222    await check('主动行为：只剩指标/空观察时，退回泛泛那句（不硬凑）', async () => {
L0223      const asked = [];
L0224      const bus = fakeBus();
L0225      const ring = new EventRing({ bus, cap: 20 });
L0226      bus.emit({ type: 'metric', ts: Date.now(), payload: { id: 'cpu', value: 10 } });
L0227      const life = makeLife({
L0228        config: { enabled: true, pushToQQ: false, dailyProactiveCap: 3, minGapMinutes: 0, idleBeforeProactiveMinutes: 0, activeFrom: '00:00', activeTo: '23:59' },
L0229        registry: { get: () => ({ status: 'online' }), askBrain: async (p) => { asked.push(p); return '嗯。'; } },
L0230        bus: { emitFromHub: () => {}, subscribe: () => () => {} },
L0231        log: { write: () => {} },
L0232        dataDir: path.join(tmp, 'life2'),
L0233        goals: { dueForCheck: () => [], overdue: () => [] },
L0234        events: ring,
L0235        // 观察（候选）就算递进来也不该被主动行为消费 —— 这就是「无价值观察不打扰」
L0236        observations: { list: () => [{ kind: 'app', app: '某游戏', confidence: 0.99 }] },
L0237      });
L0238      await life.start();
L0239      await life.stop?.();
L0240      await life.maybeProactive(true);
L0241      eq(asked.length, 1);
L0242      ok(asked[0].includes('忽然想起他'), asked[0]);
L0243      ok(!asked[0].includes('某游戏'), '观察不该被拿来当主动开口的理由');
L0244      ring.stop();
L0245    });
L0246  } finally {
L0247    const failed = results.filter((r) => !r.ok);
L0248    for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
L0249    console.log(`\n${results.length - failed.length}/${results.length} 通过`);
L0250    try { await rm(tmp, { recursive: true, force: true }); } catch { }
L0251    process.exit(failed.length ? 1 : 0);
L0252  }
L0253  
```


## 四、请回答这四个问题

**Q1. 事件环**：订阅/取消订阅有没有泄漏？`recent()` 的时间窗/kinds/limit 有没有让过程态或指标漏进上下文，
或把该留的事件挤掉？

**Q2. 上下文**：事件进上下文后，有没有路径让事件内容被写进记忆？事件块为空时会不会多一条空 system、
或破坏「只有一条 system」？

**Q3. 主动行为**：新依据会不会把无价值的东西（指标、空观察、很旧的事件、别人的动作）当理由去打扰他？
额度/间隔/时段有没有被这条新依据绕过？

**Q4. 接线**：hub 里 EventRing 的生命周期（shutdown 停不停）、registry 门面是否只读、
`ctx.events` 对没有该能力的适配器是否暴露过多？

## 五、输出要求

- 中文；最多 10 条；按严重程度排。
- 每条：一句话结论 + 行号 + 理由。
- 只在材料能证明的范围内下结论；材料没覆盖的，明确说「材料不足」。
- 没有就写「没有」；不要把设计取舍（只留三类事件、两条时间窗、仍按时间触发）凑成缺陷。
- 不要提改进建议，不要重写代码，不要评价命名/风格。
