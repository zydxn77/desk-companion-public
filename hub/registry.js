// 适配器注册表 —— 架构文档 §2.6（接口契约 + 八条硬约束）/ §2.9（加载隔离）。
//
// §1.1 铁律的落地点：加新连接 = 加一个适配器文件 + 一份配置，这里的代码零改动。
// 所以本文件不许出现任何具体适配器的名字。

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { API_VERSION, RESERVED_SOURCES, RESERVED_ACTION_IDS } from './bus.js';
import { validate, assertSchemaShape } from './schema.js';
import { PETAL_IDS } from './menu.js';
import { ORIGINS } from './core/action/request.js';
import { SYSTEM_ACTIONS } from './system.js';
import { captureReminderFromChat } from './core/reminders/capture.js';

const STOP_TIMEOUT_MS = 5_000; // §2.6 硬约束 7
const SYSTEM_ACTION_IDS = new Set(SYSTEM_ACTIONS.map((a) => a.id));
const KINDS_FOR_ADAPTERS = new Set(['A', 'S']); // C/L 只能壳声明（§13.1）

export class Registry {
  #dir;
  #dataDir;
  #bus;
  #log;
  #state;
  #settings = null;     // 运行开关（群对话等）；只读用，直连适配器那条路要靠它
  #services = {};       // 中枢自有的共享服务（如 GSVI 合成）：只给适配器**用**，不让他们自己 new
  #governance = { permissions: null, observations: null, candidates: null };   // V2 T3：观察治理
  #entries = new Map(); // id -> { def, instance, config, status, abort, ctx }
  #toolProviders = [];  // 不走 exec 白名单的工具提供者（发 QQ 消息这类中枢自有能力）
  #reloading = null;    // §2.9 single-flight
  #specs = {};          // 原始加载配置，reloadDown 要用

  onChanged = null;     // gateway 挂上来：菜单/能力变了就推一条 t:'menu'

  constructor({ dir, bus, log, state, petals, dataDir, settings = null }) {
    this.#dir = dir;
    this.#dataDir = dataDir;
    this.#bus = bus;
    this.#log = log;
    this.#state = state;
    this.#settings = settings;
    // 瓣表由中枢下发（默认八瓣）；适配器只能往这些 id 里挂菜单项
    const list = petals ?? [...PETAL_IDS];
    this.petalIds = new Set(list.map((p) => (typeof p === 'string' ? p : p.id)));
  }

  entries() { return [...this.#entries.values()]; }
  get(id) { return this.#entries.get(id); }
  ids() { return [...this.#entries.keys()]; }

  // 适配器侧声明的菜单项（§13.1 第一类来源）。中枢内建的那一份在 gateway 里跟它合并。
  menuItems() {
    const out = [];
    for (const e of this.#entries.values()) {
      if (e.status !== 'online') continue;
      for (const item of e.menu ?? []) out.push({ ...item, source: e.id });
    }
    return out;
  }

  // 菜单变了（上线/下线/重载）→ 让 gateway 推一条 t:'menu'（§13.1：不能只有首次连接有）
  #changed() {
    try { this.onChanged?.(); } catch (err) {
      this.#log?.warn('hub', '菜单变更通知失败', { error: String(err?.message ?? err) });
    }
  }

  // 快照里的「能力清单」：壳靠它渲染径向盘，不靠硬编码。
  capabilities() {
    return this.entries().map((e) => ({
      id: e.id,
      status: e.status,
      actions: (e.def.actions ?? []).map(({ id, label, danger }) => ({ id, label, danger: !!danger })),
    }));
  }

  healthView() {
    return Object.fromEntries(this.entries().map((e) => [e.id, e.status]));
  }

  findAction(actionId, target) {
    for (const e of this.entries()) {
      if (target && e.id !== target) continue;
      if (e.status !== 'online') continue;
      const decl = (e.def.actions ?? []).find((a) => a.id === actionId);
      if (!decl) continue;
      return {
        target: e.id,
        label: decl.label ?? actionId,
        danger: !!decl.danger,
        handler: (payload, ctx) => e.instance.onAction({ id: actionId, payload, ...ctx }, e.ctx),
      };
    }
    return null;
  }

  // 按配置加载。单个失败不影响其他（§2.9 Promise.allSettled）。
  async load(specs) {
    this.#specs = specs ?? {};
    const names = Object.keys(this.#specs);
    const results = await Promise.allSettled(names.map((n) => this.#loadOne(n, specs[n])));
    results.forEach((r, i) => {
      if (r.status === 'rejected') {
        this.#log.error('hub', `适配器 ${names[i]} 加载失败`, { error: String(r.reason?.message ?? r.reason) });
      }
    });
    this.#changed();
  }

  async #loadOne(name, spec) {
    if (!spec?.enabled) { this.#log.info('hub', `适配器 ${name} 未启用，跳过`); return; }
    if (spec.isolated) {
      // §2.7 / §12：isolated 子进程模式 V1 不实现。不静默降级成同进程 ——
      // 那会让「必须能真杀」的适配器悄悄失去保证。
      this.#fail(name, `isolated 模式 V1 未实现（架构文档 §12 延后项），请去掉 isolated 或等 V2`);
      return;
    }

    const file = path.join(this.#dir, name, 'index.js');
    const mod = await import(pathToFileURL(file).href);
    const def = mod.default;
    if (!def) { this.#fail(name, `${file} 没有 default 导出`); return; }

    const id = def.id ?? name;
    this.#assertContract(name, id, def);
    if (this.#entries.has(id)) { this.#fail(name, `适配器 id "${id}" 重复`); return; }
    if (id !== name) this.#log.warn('hub', `适配器目录名 ${name} 与 id ${id} 不一致，以 id 为准`);

    assertSchemaShape(def.configSchema, `${name}.configSchema`);
    const checked = validate(def.configSchema, spec.config ?? {});
    if (!checked.ok) {
      this.#fail(name, `config 未通过 configSchema 校验：${checked.errors.join('; ')}`);
      return;
    }

    const abort = new AbortController();
    const entry = {
      id, name, def, instance: def, config: checked.value,
      status: 'starting', abort,
      menu: this.#checkMenu(name, def.menu, def.actions),
      ctx: null,
    };
    entry.ctx = this.#makeCtx(entry);
    this.#entries.set(id, entry);

    try {
      await def.start(entry.ctx);
      entry.status = 'online';
      this.#state.clearStale(id);
      this.#bus.emitFromHub({
        type: 'metric',
        payload: { id: `adapter.${id}`, label: `适配器 ${id}`, value: 'online', level: 'ok' },
      });
      this.#log.info('hub', `适配器 ${id} 已上线`);
    } catch (err) {
      // §2.9：失败适配器在快照里以 level:'down' 出现，不许消失
      entry.status = 'down';
      this.#fail(id, `start() 抛异常：${String(err?.message ?? err)}`);
    }
    this.#changed();
  }

  // —— 菜单项校验（§13.1）——
  // 坏项**丢弃 + 记日志**，不抛异常：一个坏菜单项不该拖垮整瓣。
  #checkMenu(name, raw, actions = []) {
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const declared = new Set((actions ?? []).map((a) => a.id));
    const out = [];
    for (const item of raw) {
      const why = this.#menuProblem(item, declared);
      if (why) {
        this.#log.warn('hub', `菜单项被丢弃（${name}）：${why}`);
        continue;
      }
      out.push({
        petal: item.petal,
        id: String(item.id),
        label: String(item.label),
        icon: item.icon ?? 'dots',
        kind: item.kind,
        desc: item.desc ?? '',
        ...(item.actionId ? { actionId: item.actionId } : {}),
        ...(item.payload && typeof item.payload === 'object' ? { payload: item.payload } : {}),
        ...(item.metricId ? { metricId: item.metricId } : {}),
        ...(item.danger ? { danger: true } : {}),
        order: Number.isFinite(item.order) ? item.order : 100,
        ...(item.enabledWhen ? { enabledWhen: item.enabledWhen } : {}),
      });
    }
    return out;
  }

  #menuProblem(item, declared) {
    if (!item || typeof item !== 'object') return '不是对象';
    if (!this.petalIds.has(item.petal)) return `未知 petal "${item.petal}"（不在中枢下发的瓣表里）`;
    if (!KINDS_FOR_ADAPTERS.has(item.kind)) return `kind "${item.kind}" 只允许 A/S（C/L 归壳）`;
    if (!item.id || typeof item.id !== 'string') return '缺 id';
    if (typeof item.label !== 'string' || !item.label) return '缺 label';
    if (item.kind === 'A') {
      if (!item.actionId) return 'A 类必须有 actionId';
      if (!declared.has(item.actionId) && !SYSTEM_ACTION_IDS.has(item.actionId)) {
        return `actionId "${item.actionId}" 没在 actions 里声明`;
      }
    }
    if (item.kind === 'S' && (typeof item.metricId !== 'string' || !item.metricId)) return 'S 类必须有 metricId';
    if (item.enabledWhen) {
      const w = item.enabledWhen;
      if (typeof w !== 'object' || typeof w.metric !== 'string' || !Array.isArray(w.level)) {
        return 'enabledWhen 只支持 { metric, level:[…] }';
      }
    }
    return null;
  }

  #assertContract(name, id, def) {
    if (def.apiVersion !== API_VERSION) {
      this.#fail(name, `apiVersion ${def.apiVersion} 不匹配（中枢要 ${API_VERSION}），拒绝加载`);
      throw new Error(`apiVersion mismatch: ${name}`);
    }
    // §2.6 硬约束 5：source 是唯一身份，不能靠自觉
    if (RESERVED_SOURCES.includes(id)) {
      this.#fail(name, `适配器 id "${id}" 是保留字（${RESERVED_SOURCES.join(' / ')}），拒收`);
      throw new Error(`reserved source id: ${id}`);
    }
    // §2.6 硬约束 8：chat 只能由 brain 声明
    for (const a of def.actions ?? []) {
      if (RESERVED_ACTION_IDS.includes(a.id) && id !== 'brain') {
        this.#fail(name, `动作 id "${a.id}" 是保留字，只有 brain 适配器能声明（§2.6 硬约束 8）`);
        throw new Error(`reserved action id: ${a.id} in ${id}`);
      }
    }
    for (const fn of ['start', 'stop', 'onAction']) {
      if (typeof def[fn] !== 'function') {
        this.#fail(name, `缺少 ${fn}() —— §2.6 接口契约要求 start/stop/onAction 都在`);
        throw new Error(`missing ${fn}: ${name}`);
      }
    }
  }

  #fail(id, text) {
    this.#log.warn('hub', `适配器 ${id} 不可用`, { reason: text });
    const entry = this.#entries.get(id);
    if (entry) entry.status = 'down';
    this.#state.markStale(id);
    // §2：适配器健康走 metric，不单开一类；能画成灯的进 metric
    this.#bus.emitFromHub({
      type: 'metric',
      payload: { id: `adapter.${id}`, label: `适配器 ${id}`, value: 'down', level: 'bad' },
    });
    // §2.9：同时广播一条 notice 给人看
    this.#bus.emitFromHub({
      type: 'notice',
      payload: { title: `适配器 ${id} 启动失败`, text, level: 'warn' },
    });
  }

  // 给别的适配器一个「跑工具」的入口（brain 用）。
  // exec 白名单之外的（中枢自有能力，比如「发 QQ 消息」）由 addTools 注册的提供者接。
  async runTool(toolId, args = []) {
    const extra = this.#toolProviders.find((p) => {
      if (typeof p.has === 'function') return p.has(toolId);
      return (p.listTools?.() ?? []).some((t) => t.id === toolId);
    });
    if (extra) return await extra.runTool(toolId, args);
    const exec = this.#entries.get('exec');
    if (!exec || exec.status !== 'online') throw new Error('执行适配器没启用');
    return await exec.instance.runTool(toolId, args);
  }

  listTools() {
    const exec = this.#entries.get('exec');
    const base = exec && exec.status === 'online' ? (exec.instance.listTools?.() ?? []) : [];
    const extra = this.#toolProviders.flatMap((p) => p.listTools?.() ?? []);
    return [...base, ...extra];
  }

  // 中枢拉起共享服务之后交进来（GSVI 合成这类）。只能「先建后置」：
  // 它们要用 config/log，总比 registry 晚一步才建得出来。
  setServices(services) {    // 就地合并，不换对象：已经建好的 ctx 抓着的是同一个引用
    Object.assign(this.#services, services ?? {});
    return this.#services;
  }

  // V2 T3：观察治理的三件套（权限策略 / 观察存储 / 候选队列）由中枢建好后交进来。
  // 适配器拿到的是**只读用法**：能不能观察由 policy 判，数据进 store，候选进 candidates。
  setGovernance(g) {
    Object.assign(this.#governance, g ?? {});
    return this.#governance;
  }

  // 注册一个工具提供者：{ listTools(): [], runTool(id, args), has?(id) }
  addTools(provider) {
    if (provider && typeof provider.listTools === 'function' && typeof provider.runTool === 'function') {
      this.#toolProviders.push(provider);
    }
  }

  // 对话里的「提醒我 + 时间」→ 便笺闹钟落库。两条回话路径共用：
  //   askBrain（QQ / DSH / openai 兼容接口）和 brain.onChat（桌面）。
  // 2026-12-05：桌面 chat 走的是 actions.js → brain.onChat，绕开了 askBrain，
  // 所以捕获也必须能从 ctx 侧拿到，否则她嘴上答应、实际没进闹钟系统。
  async #maybeCaptureReminder(text) {
    try {
      return await captureReminderFromChat(text, { dataDir: this.#dataDir, log: this.#log });
    } catch { /* 落库失败不能挡住回话 */ }
    return null;
  }

  // 给别的适配器一个「问大脑」的入口（QQ 桥用）。只走 brain 的公开 reply()，
  // 不直接 import，也不把 brain 的内部状态漏出去。
  async askBrain(text, meta = {}) {
    // 群对话总开关：直连（hub/adapters/qq）不走 openai.js，闸口必须设在这里，
    // 否则 settings.qqGroupChat=false 只管住 AstrBot 那条路，群里 @ 她照样回。
    // 返回空串而不是抛错 —— 调用方看到空串就当「不回」，不是故障。
    if (meta.channel === 'qq' && String(meta.session ?? '').startsWith('qq:group')
      && this.#settings?.get?.('qqGroupChat') === false) {
      this.#log.write('info', 'qq', `群对话已关，这条不回（${meta.session}）`);
      return '';
    }
    const brain = this.#entries.get('brain');
    if (!brain || brain.status !== 'online') throw new Error('大脑没接上');
    if (typeof brain.instance?.reply !== 'function') throw new Error('brain 没实现 reply()');

    const reply = await brain.instance.reply(text, meta);
    // 2026-12-03：QQ/AstrBot/桌面说的话里带「提醒我 + 时间」→ 本地落库成便笺闹钟。
    // 放在 askBrain 这一层，直连 QQ 和 AstrBot 中转都覆盖；主动搭话（internal）不落库。
    // 只在她真的回了话时记，失败也不影响回话。
    if (!reply || meta.internal) return reply;
    const captured = await this.#maybeCaptureReminder(text);
    if (!captured) return reply;
    const at = `${captured.repeat === 'daily' ? '每天' : ''}${captured.hhmm}`;
    return `${reply}\n（记好了：${at} 提醒你${captured.text}）`;
  }

  #makeCtx(entry) {
    const id = entry.id;
    // §2.6 硬约束 5 之外的一条治理规则（V2 T2.3）：**执行能力不是所有适配器都有**。
    // 适配器在自己模块顶层声明 `capabilities: ['exec']` 才会拿到这把钥匙，
    // 否则拿到的是「会报错说明没授权」的壳 —— 绝不静默可用。
    // 这样注册表里不用出现任何具体适配器名字。
    const caps = new Set(Array.isArray(entry.def?.capabilities) ? entry.def.capabilities : []);
    const canExec = caps.has('exec');
    // V2 T4.4：能读目标、能提目标（只能造 PROPOSED），是两件不同的事
    const canReadGoals = caps.has('goal');
    // 读与提是两件事：只读的适配器不该因为要读就拿到写
    const canProposeGoal = caps.has('goal.propose');
    // Phase 5：事件里有私聊原文与提醒正文，不许所有适配器都能读（复核 Phase5 #3）
    const canReadEvents = caps.has('events');
    const goalsFacade = this.#governance.goals
      ? {
        list: (q) => this.#governance.goals.list(q),
        active: () => this.#governance.goals.active(),
        dueForCheck: (now) => this.#governance.goals.dueForCheck(now ?? Date.now()),
        overdue: (now) => this.#governance.goals.overdue(now ?? Date.now()),
      }
      : null;
    // 执行来源也由适配器自己声明（不在这里写适配器名字）：
    // 声明了 origin:'brain' 就是 brain，没声明按中枢代执行记 'hub'。
    // 否则以后第二个声明执行能力的适配器，审计里会被记成 brain（2026-11-14 复核 #10）。
    const execOrigin = ORIGINS.includes(entry.def?.origin) ? entry.def.origin : 'hub';
    const notGranted = (what) => () => {
      const err = new Error(`适配器 ${id} 没有 ${what} 授权（缺 capabilities:['exec']）`);
      err.code = 'CAPABILITY_DENIED';
      throw err;
    };
    // G6 / T7.2：认知图谱的引用索引门面 —— 记忆删除时要能把依赖它的主张标失效。
    // 只给这两件（查引用、标失效），不给写主张：认知节点怎么产生是 T7.3 之后的事。
    const cognitionFacade = this.#governance.cognition
      ? Object.freeze({
        claimsForMemory: (ref) => this.#governance.cognition.claimsForMemory(ref),
        invalidateByMemory: (ref, opts) => this.#governance.cognition.invalidateByMemory(ref, opts),
        listClaims: () => this.#governance.cognition.listClaims(),
        // X4-C：只给「查」与「拼一段进上下文」，不给写（写走 tools/cog-ingest.mjs）
        search: (q) => this.#governance.cognition.search(q),
        contextBlock: (q) => this.#governance.cognition.contextBlock(q),
        listSources: () => this.#governance.cognition.listSources(),
        getSource: (id) => this.#governance.cognition.getSource(id),
        health: () => this.#governance.cognition.health(),
      })
      : null;
    // 2026-11-28 技能层：只读门面（列清单 + 拼上下文 + 健康）。
    // 跟 cognition 一样只给读，不给「装/删技能」—— 那要走文件系统，不进适配器。
    const skillFacade = this.#governance.skill
      ? Object.freeze({
        list: () => this.#governance.skill.list(),
        contextBlock: (opts) => this.#governance.skill.contextBlock(opts),
        health: () => this.#governance.skill.health(),
      })
      : null;
    // V2.5：人格演化门面。**能提候选、能收证据、能评估，但不能批准/入库** ——
    // 那一步永远是人（§16.3 批准方式：人工），所以这层故意不暴露 approve/apply。
    const personalityFacade = this.#governance.personality
      ? Object.freeze({
        propose: (input) => this.#governance.personality.propose(input),
        proposeFromClaims: (input) => this.#governance.personality.proposeFromClaims(input),
        addEvidence: (id, ref) => this.#governance.personality.addEvidence(id, ref),
        evaluate: (id, opts) => this.#governance.personality.evaluate(id, opts),
        list: (opts) => this.#governance.personality.list(opts),
        get: (id) => this.#governance.personality.get(id),
      })
      : null;
    return {
      // 中枢补 v/ts/seq；source 强制为适配器自己的 id（§2.6 硬约束 5）
      emit: (event) => {
        // §2.5.4：stream 限频由中枢强制，适配器不能突破。
        // 闸口设在 seq 分配之前 —— 否则被丢的样本会在壳侧留下 seq 缺口，误触发缺口对账。
        if (event?.type === 'stream' && event.payload?.id) {
          const sid = event.payload.id;
          const ts = event.payload.ts ?? Date.now();
          if (!this.#state.allowStream(id, sid, ts)) return null;
          const dropped = this.#state.takeDropped(id, sid);
          if (dropped > 0) {
            // 攒到下一条被放行的样本时一起报，避免「为了报限频而制造更多事件」
            this.#bus.emitFromHub({
              type: 'metric',
              payload: { id: `stream.${sid}.throttled`, label: `${sid} 限频丢弃`, value: dropped, level: 'warn' },
            });
          }
        }
        return this.#bus.emitFromAdapter(id, event);
      },
      log: (level, msg, extra) => this.#log.write(level, id, msg, extra),
      config: entry.config,
      signal: entry.abort.signal,
      services: this.#services,   // 共享服务（GSVI 合成等），可能为空对象
      // 2026-12-05：桌面 chat 不经 askBrain，由 brain.onChat 自己记提醒。
      captureReminder: (text) => this.#maybeCaptureReminder(text),
      // 输出敏感词过滤门面（打码）：只有 apply / stats / reload，配置归中枢。
      // 无条件暴露，内部做空判断 —— makeCtx 早于 setGovernance 时也不会永久变 null。
      outputFilter: Object.freeze({
        apply: (text) => this.#governance.outputFilter
          ? this.#governance.outputFilter.apply(text)
          : { text: String(text ?? ''), hits: 0, hitWords: [] },
        stats: () => this.#governance.outputFilter?.stats?.() ?? null,
        reload: () => this.#governance.outputFilter?.reload?.() ?? null,
      }),
      // G6：认知图谱只读门面（查引用 + 标失效；写主张不从这里走）
      cognition: cognitionFacade,
      // 2026-11-28：技能层只读门面（工作流说明按需进上下文）
      skill: skillFacade,
      // V2.5：人格演化门面（提/收/评；批准与入库不在适配器手里）
      personality: personalityFacade,
      // X3：日记门面（只读「想对他说什么」那一段；写不进来）
      diary: this.#governance.diary
        ? Object.freeze({ blockFor: (channel) => this.#governance.diary.blockFor(channel) })
        : null,
      // 2026-11-24 睡眠整理门面（只读作息摘要；写/整理不进适配器）
      routine: this.#governance.routine
        ? Object.freeze({
          contextBlock: (opts) => this.#governance.routine.contextBlock(opts),
          recent: (n) => this.#governance.routine.recent(n),
        })
        : null,
      // X6：情绪状态门面（只读 + 记账；改不了人格）
      affect: this.#governance.affect
        ? Object.freeze({
          blockFor: (channel) => this.#governance.affect.blockFor(channel),
          record: (m) => this.#governance.affect.record(m),
          current: () => this.#governance.affect.current(),
        })
        : null,
      // X7：语义检索门面（没有就 null，调用方自动退回关键词）
      semantic: this.#governance.semantic ?? null,
      // T8.0：权限只给「查」，不给「授」——「只有用户能授」不再靠调用方自觉。
      // 授权走中枢动作 hub/permissionGrant（origin=shell，有审计、有确认）。
      permissions: Object.freeze({
        check: (q) => this.#governance.permissions.check(q),
        list: (opts) => this.#governance.permissions.list(opts),
        findValid: (id) => this.#governance.permissions.findValid(id),
      }),
      // X11：任务授权（一次任务一份；open 自动开、close 自动收）
      guiSession: this.#governance.guiSession ?? null,
      observations: this.#governance.observations,
      candidates: this.#governance.candidates,
      // V2 T4：目标只读（要 capabilities 里有 'goal'）；提目标只能造 PROPOSED
      goals: canReadGoals ? goalsFacade : null,
      // Phase 5：最近发生的事（要 capabilities 里有 'events'；每个适配器一份冻结门面，改不动别人的）
      events: canReadEvents && this.#governance.events
        ? Object.freeze({
          recent: (q) => this.#governance.events.recent(q),
          // 环境小账本（`env.*` 的 metric 最新值）：只读，跟事件环同一把钥匙
          environment: (q) => this.#governance.events.environment(q),
        })
        : null,
      // Phase 6：浏览器连接只读门面（要 capabilities 里有 'browser'）——适配器不能 start/stop
      // observeTabs 放在管理器里做：观察的数据最小化与授权检查只写一份，适配器别自己拼 data
      browser: caps.has('browser') && this.#governance.browser
        ? Object.freeze({
          status: () => this.#governance.browser.status(),
          listTabs: () => this.#governance.browser.listTabs(),
          observeTabs: () => this.#governance.browser.observeTabs(),
        })
        : null,
      proposeGoal: canProposeGoal && this.#governance.goals
        ? async ({ title, reason = '' } = {}) => this.#governance.goals.create({
          title,
          source: id,
          detail: reason,
          // 归因用适配器自己声明的 origin（不写死 brain）：第二个能提目标的适配器不该被记成 brain
          by: entry.def?.origin ?? 'brain',
        })
        : notGranted('proposeGoal'),
      ask: (text, meta) => this.askBrain(text, meta),
      // meta：V2 T2.1 的请求身份（审计用）—— 透传，不改执行语义
      execTool: canExec
        ? (toolId, args, meta = null) => this.actions.execTool(toolId, args, execOrigin, meta)
        : notGranted('execTool'),
      confirmTool: canExec
        ? (cid) => this.actions.confirmTool(cid, execOrigin)
        : notGranted('confirmTool'),
      cancelTool: canExec
        ? (cid) => this.actions.cancel(cid)
        : notGranted('cancelTool'),
      tools: () => this.listTools(),
      dataDir: this.#dataDir,
    };
  }

  // 重启单个适配器（换大脑模型用）。patch 会并进它的配置再重新走一遍 start，
  // 这样密钥读取、指标上报、历史重载都照旧走同一条路，不用另写一套热切换逻辑。
  async restart(id, patch = null) {
    const entry = this.#entries.get(id);
    if (!entry) throw new Error(`没有这个适配器：${id}`);
    const spec = this.#specs[entry.name];
    if (!spec) throw new Error(`没有 ${id} 的加载规格`);
    if (patch) spec.config = { ...(spec.config ?? {}), ...patch };
    await this.#stopOne(entry);
    this.#entries.delete(id);
    await this.#loadOne(entry.name, spec);
    this.#changed();
    return this.#entries.get(id)?.status ?? 'down';
  }

  // §2.9：hub/reloadAdapters —— 重启所有 down 的适配器，并发调用只跑一次。
  async reloadDown() {
    if (this.#reloading) return this.#reloading;
    this.#reloading = (async () => {
      const down = this.entries().filter((e) => e.status === 'down');
      this.#log.info('hub', `reloadAdapters：重启 ${down.length} 个 down 适配器`, {
        down: down.map((e) => e.id),
      });
      for (const entry of down) {
        await this.#stopOne(entry);
        this.#entries.delete(entry.id);
        await this.#loadOne(entry.name, this.#specs[entry.name]).catch((err) => {
          this.#log.error('hub', `reload ${entry.id} 失败`, { error: String(err?.message ?? err) });
        });
      }
      return down.map((e) => e.id);
    })();
    try {
      return await this.#reloading;
    } finally {
      this.#reloading = null;
      this.#changed();
    }
  }

  async #stopOne(entry) {
    if (entry.status === 'stopped') return;
    entry.abort.abort();
    let timer;
    try {
      await Promise.race([
        entry.instance.stop(),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('stop 超时')), STOP_TIMEOUT_MS); }),
      ]);
      entry.status = 'stopped';
    } catch (err) {
      // §2.6 硬约束 7：非 isolated 的 stop 超时杀不掉 —— 只能降级：
      // 广播 metric level:'down' + 不再向它发 action，进程还得留着。
      entry.status = 'down';
      this.#log.warn(entry.id, 'stop() 超时或抛异常，降级为 down（同进程杀不掉，§2.6 硬约束 7）', {
        error: String(err?.message ?? err),
      });
      this.#state.markStale(entry.id);
      this.#bus.emitFromHub({
        type: 'metric',
        payload: { id: `adapter.${entry.id}`, label: `适配器 ${entry.id}`, value: 'down', level: 'bad' },
      });
    } finally {
      clearTimeout(timer);
      this.#changed();
    }
  }

  async stopAll() {
    await Promise.allSettled(this.entries().map((e) => this.#stopOne(e)));
  }
}
