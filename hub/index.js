// 中枢入口（组装根）。
//
// 覆盖架构文档：
//   §2.8  token 主路径走 env（壳 spawn 时注入），兜底自己生成 + 写 data/runtime.json
//   §3    单实例锁
//   §3.1  退出码语义（0=主动停不重启，非 0=崩了壳会重启）；uncaughtException 不是自愈
//   §2.12 运行数据落 data/（本机在 I:，不在 OneDrive 下，符合 §4 的裁决）

import { randomBytes } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { connect as netConnect } from 'node:net';
import { existsSync, readFileSync } from 'node:fs';
import { readFile, writeFile, mkdir, rm, rename, copyFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Log } from './log.js';
import { Bus } from './bus.js';
import { StateCache } from './state.js';
import { Registry } from './registry.js';
import { ActionManager } from './actions.js';
import { Gateway } from './gateway.js';
import { DEFAULT_EXTERNAL_NODES } from './external-health.js';
import { startOpenAI } from './openai.js';
import { buildDiag } from './diag.js';
import { makeQqCtl } from './qqctl.js';
import { makeNapcatRoute } from './napcat-route.js';
import { makeLife } from './life.js';
import { EventRing } from './core/context/events.js';
import { makeBrowserManager } from './browser/manager.js';
import { makeBrowserBackend } from './browser/backend.js';
import { makeSearch } from './core/search/index.js';
import { makeFetch } from './core/fetch/index.js';
import { makeAsr } from './asr/index.js';
import { makeVision } from './vision/manager.js';
import { makeDesktop } from './desktop/control.js';
import { shouldStreamSpeech } from './core/tts/split.js';
import { savePhrase } from './core/tts/phrase-cache.js';
import { createOutputFilter } from './core/output-filter.js';
import { initGameState, setGameOn, gameState, isGameOn } from './game-state.js';
import { detectForegroundGame, pickGameBoss } from './core/raid/detect.js';
import { scanCues, ruleStats } from './core/raid/matcher.js';
import { makeFrameGate } from './core/raid/frame-diff.js';
import { makeRaidWatchLoop } from './core/raid/watch-loop.js';
import { buildCommentaryPrompt, parseCommentary, makePlayPacer, DEFAULT_MIN_GAP_MS, DEFAULT_DAILY_CAP } from './core/play/index.js';
import { makeScreenGrant } from './core/play/screen-grant.js';
import { makePlayWatcher } from './core/play/watch.js';
import { decodePng, sampleColor, templateMatch } from './core/raid/pixels.js';
import { CAPABILITIES, capabilityIds } from './capabilities.js';
import { makeSelfStatus } from './selfstatus.js';
import { makeAstrbotSender } from './astrbot-send.js';
import { MemoStore } from './memos.js';
import { createReminderInbox } from './core/reminders/inbox.js';
import { createMailbox } from './core/mailbox/index.js';
import { createLocalEnv } from './core/env/local.js';
import { createCode } from './core/code/index.js';
import { createWatcher } from './core/watch/index.js';
import { createPlanStore } from './core/plan/index.js';
import { createAppWatcher } from './core/app-watch/index.js';
import { loadSettings } from './settings.js';
import { PermissionPolicy } from './core/permission/policy.js';
import { store } from './store/index.js';
import { makeBackup } from './store/backup.js';
import { ObservationStore } from './core/observation/store.js';
import { CandidateStore } from './core/observation/interpretation.js';
import { createObservationGateway } from './core/observation/gateway.js';
import { getCapability, listCapabilities } from './core/permission/capabilities.js';
import { createToolGuard } from './core/permission/tool-guard.js';
import { createCapabilityMatrix } from './core/permission/capability-matrix.js';
import { checkRuntimeGate } from './feature-manifest.js';
import { createFiles } from './core/files/index.js';
import { createMcpManager } from './core/mcp/index.js';
import { GoalService } from './core/goal/service.js';
import { createCognitiveAdapter } from './core/cognition/index.js';
import { createSkillRegistry } from './core/skill/index.js';
import { createPersonalityEvolution } from './core/personality-evolution/index.js';
import { makeDiary } from './core/diary/index.js';
import { makeDiaryWriter, collectDayLines, dateKey } from './core/diary/write.js';
import { collectChat, collectDsh, collectMemory } from './core/diary/sources.js';
import { makeDreamer } from './core/dream/index.js';
import { makeBriefer } from './core/brief/index.js';
import { makeForecaster, DEFAULT_MIN_CONFIDENCE } from './core/forecast/index.js';
import { createForecastExecutor } from './core/forecast/executor.js';
import { makeRaider } from './core/raid/index.js';
import { makeCalendar } from './core/calendar/index.js';
import { makeAffect } from './core/affect/index.js';
import { makeSemantic } from './core/semantic/index.js';
import { makeClock } from './core/clock/index.js';
import { GoalRepository } from './core/goal/repository.js';
import { SOURCE_MODEL } from './core/memory/index.js';
import { importInbox } from './core/memory/inbox.js';
import { startNotify } from './notify.js';
import { createGsvi } from './tts-gsvi.js';
import { createGenie } from './tts-genie.js';
import { createTtsRouter } from './tts-router.js';
import { resolveMenu } from './menu.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// §3.1：pid 存活 ≠ 活着（卡死的进程 pid 照样在），更不等于「还是原来那个进程」——
// Windows 会复用 pid（2026-12-01：锁里的 20848 被复用成 conhost.exe，中枢起不来）。
// 真中枢必然写过 runtime.json 且监听网关端口；两者都没有就是残留锁。
function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

const LOCK_GRACE_MS = 30_000;

// 纯判定，便于测试：锁是不是过期/被复用。
// startedAt 很新时保守当作并发启动，别抢；否则要 runtime 的 pid 吻合 + 端口通。
export function isStaleHubLock(lock, nowMs, runtime, portOpen) {
  const age = nowMs - Number(lock?.startedAt ?? 0);
  if (!Number.isFinite(age)) return true;
  if (age >= 0 && age < LOCK_GRACE_MS) return false;
  if (runtime && Number(runtime.pid) === Number(lock?.pid) && portOpen) return false;
  return true;
}

async function portOpen(port) {
  if (!Number.isInteger(port) || port <= 0) return false;
  return await new Promise((resolve) => {
    const sock = netConnect({ host: '127.0.0.1', port });
    let done = false;
    const fin = (v) => { if (done) return; done = true; sock.destroy(); resolve(v); };
    sock.setTimeout(500);
    sock.once('connect', () => fin(true));
    sock.once('timeout', () => fin(false));
    sock.once('error', () => fin(false));
  });
}

// 返回占用者的 pid；返回 null 表示锁已拿到。
async function acquireLock(lockFile, startedAt) {
  let existing = null;
  try { existing = JSON.parse(await readFile(lockFile, 'utf8')); } catch { /* 没锁文件，或坏了 → 覆盖 */ }
  if (existing?.pid && existing.pid !== process.pid && isAlive(existing.pid)) {
    let runtime = null;
    try { runtime = JSON.parse(await readFile(path.join(path.dirname(lockFile), 'runtime.json'), 'utf8')); } catch { /* 没 runtime 就是残留 */ }
    const open = runtime?.port ? await portOpen(Number(runtime.port)) : false;
    if (!isStaleHubLock(existing, Date.now(), runtime, open)) return existing.pid;
  }
  await writeFile(lockFile, JSON.stringify({ pid: process.pid, startedAt }));
  return null;
}

// 解析用户「真正看到的」桌面目录。Windows 上桌面常被 OneDrive 重定向到
// `<home>/OneDrive/Desktop` 或中文 `桌面`，而 os.homedir()/Desktop 是旧的空文件夹 ——
// 文件写进旧文件夹就会出现「合成成功却看不见」。优先问系统 API，再按候选兜底。
export function resolveDesktopDir() {
  const home = os.homedir();
  const candidates = [
    path.join(home, 'OneDrive', 'Desktop'),
    path.join(home, 'OneDrive', '桌面'),
    path.join(home, 'Desktop'),
    path.join(home, '桌面'),
    process.env.PUBLIC ? path.join(process.env.PUBLIC, 'Desktop') : '',
  ].filter(Boolean);

  // 首选：让 PowerShell 报系统认定的桌面（已处理 OneDrive / 中文重命名 / 注册表重定向）
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        "[Environment]::GetFolderPath('Desktop')",
      ], { encoding: 'utf8', timeout: 3000, windowsHide: true });
      const p = String(out ?? '').trim();
      if (p && existsSync(p)) return p;
    } catch { /* 取不到就按候选兜底 */ }
  }
  return candidates.find((d) => existsSync(d)) ?? path.join(home, 'Desktop');
}

// 探本地端口通不通（Ollama/LM Studio 没启动时会 ECONNREFUSED）。抽出来便于测试注入。
export async function probeLocalPort(baseUrl, timeoutMs = 700) {
  try {
    const u = new URL(baseUrl);
    const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
    return await new Promise((resolve) => {
      let settled = false;
      const sock = netConnect({ host: u.hostname, port });
      const done = (v) => { if (!settled) { settled = true; sock.destroy(); resolve(v); } };
      sock.setTimeout(timeoutMs);
      sock.once('connect', () => done(true));
      sock.once('timeout', () => done(false));
      sock.once('error', () => done(false));
    });
  } catch { return false; }
}

// 换模型循环：从当前预设的下一个开始，找第一个「连得上」的；全不可达返回 ''。
// reachable(name) 是可注入的判定函数（测试用它模拟谁在线），不碰网络、不碰 hub。
export async function nextReachablePreset(presets, current, reachable) {
  const names = Object.keys(presets ?? {});
  if (!names.length) return '';
  const start = Math.max(0, names.indexOf(current)) + 1;
  for (let i = 0; i < names.length; i += 1) {
    const cand = names[(start + i) % names.length];
    if (cand === current) continue;
    if (await reachable(cand)) return cand;
  }
  return '';
}

export async function createHub(opts = {}) {
  const root = opts.root ?? ROOT;
  const dataDir = opts.dataDir ?? process.env.HUB_DATA_DIR ?? path.join(root, 'data');
  const adaptersDir = opts.adaptersDir ?? path.join(root, 'hub', 'adapters');
  const startedAt = Date.now();

  await mkdir(path.join(dataDir, 'logs'), { recursive: true });
  const lockFile = path.join(dataDir, 'hub.lock');

  const log = new Log(path.join(dataDir, 'logs'), startedAt);
  const state = new StateCache(startedAt);
  // §2.5.8：ctx.emit 收到事件时同步更新缓存，再推给连接 —— 这个顺序是 §2.5.2「不 await」的前提
  const bus = new Bus({ startedAt, onEvent: (e) => state.apply(e), log });

// X28：媒体状态（audio 适配器发来的 session 事件，留一份给上下文）
const mediaState = new Map();
try {
  bus.subscribe((env) => {
    if (env?.type !== 'session' || !env.payload) return;
    const p = env.payload;
    if (p.gone) { mediaState.delete(String(p.id)); return; }
    if (p.kind === 'music' || p.kind === 'video') mediaState.set(String(p.id), p);
    else mediaState.delete(String(p.id));
  });
} catch { /* 订阅失败不影响启动 */ }
function mediaBlock() {
  const list = [...mediaState.values()];
  if (!list.length) return '';
  const fmt = (ms) => {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '';
    const s = Math.floor(n / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  const lines = list.slice(0, 3).map((s) => {
    const state = s.playing ? '播放中' : '暂停';
    const prog = fmt(s.positionMs) && fmt(s.durationMs) ? ` ${fmt(s.positionMs)}/${fmt(s.durationMs)}` : '';
    return `- ${s.app ?? s.id}：${s.title ?? '(无标题)'}（${state}${prog}）`;
  });
  return ['【正在放】', ...lines].join('\n').slice(0, 200);
}
  // Phase 5：最近发生的事（供上下文与主动行为；只读、有时间窗）
  const eventRing = new EventRing({ bus, cap: 80 });
  // 运行开关（群对话等）：用的时候拨，落 data/settings.json。
  // 先读再建 registry —— registry 的 askBrain 要用它挡「群对话关着还回话」。
  const settings = await loadSettings(path.join(dataDir, 'settings.json'));

  // V2 T3：观察治理三件套。授权落盘（重启还在），观察与候选只在内存（重启即清，反而安全）。
  const permissionsFile = path.join(dataDir, 'permissions.json');
  const permissions = new PermissionPolicy({
    persist: {
      // 读失败**不许装成空库**：解析不了就把坏文件改名留证并抛出去，让启动的人知道授权丢了。
      // 以前的 `catch { return [] }` 会让下一次 save 用空表覆盖，所有授权静默消失（2026-11-15 审核抓到）。
      async load() {
        const raw = await store.readText(permissionsFile);
        if (raw == null) return [];
        try { return JSON.parse(raw); } catch (err) {
          const bad = `${permissionsFile}.corrupt-${Date.now()}`;
          try { await rename(permissionsFile, bad); } catch { /* 改名失败就保持原样 */ }
          log.write('error', 'permission', `permissions.json 解析失败，已改名为 ${path.basename(bad)}：${String(err?.message ?? err)}`);
          throw new Error(`permissions.json 解析失败：${String(err?.message ?? err)}`);
        }
      },
      // 原子 + 排队：普通 writeFile 在并发/崩溃时会写成交错 JSON（同上）。
      async save(rows) { await store.writeJson(permissionsFile, rows); },
    },
  });
  try {
    await permissions.load();
  } catch (err) {
    // 授权库坏了不阻塞启动，但必须明说：本会话按「没有授权」跑，任何越权动作都会被拒。
    log.write('error', 'permission', `授权库读失败，本会话按空授权运行：${String(err?.message ?? err)}`);
  }
  const observations = new ObservationStore({});
  const candidates = new CandidateStore({});
  // X11：任务授权 —— 「他要她做一件事」时自动开，这一轮结束/超时自动关。
  // 不是限时授权：一次任务一份，动作数有上限，关掉就作废。
  const GUI_CAPS = Object.freeze([
    ['desktop.screenshot', 'desktop'], ['desktop.click', 'desktop'], ['desktop.type_text', 'desktop'],
    ['desktop.scroll', 'desktop'], ['desktop.drag', 'desktop'],
    // X14：看屏幕（look）也走同一张任务授权，否则 vision 自己的 system.read_window 会拒
    ['system.read_window', 'window'],
  ]);
  const guiSession = {
    current: null,
    maxActions: 12,
    ttlMs: 120_000,
    async open({ note = '' } = {}) {
      if (this.current) return this.current;
      const grants = [];
      for (const [cap, scope] of GUI_CAPS) {
        grants.push(await permissions.grant({
          capability: cap, scope, purpose: 'context_awareness',
          ttlMs: this.ttlMs, by: 'user', maxUses: this.maxActions * 2,
        }));
      }
      this.current = { grants, at: Date.now(), note: String(note).slice(0, 120), used: 0 };
      // 定时器要认「是哪一份任务」：旧任务超时不能把新任务的授权撤掉（复核抓到）
      const timer = setTimeout(() => { if (this.current === this._cur) this.close().catch(() => {}); }, this.ttlMs);
      timer.unref?.();
      this._cur = this.current;
      this._timer = timer;
      log.write('info', 'permission', `任务授权：允许动桌面 120 秒（${this.current.note || '未写'}）`);
      return this.current;
    },
    tick() {
      if (!this.current) return { ok: false, used: 0 };
      this.current.used += 1;
      return { ok: this.current.used <= this.maxActions, used: this.current.used };
    },
    async close() {
      const cur = this.current;
      if (!cur) return;
      try { clearTimeout(this._timer); } catch { /* 已清 */ }
      this._timer = null;
      this._cur = null;
      this.current = null;
      for (const g of cur.grants) {
        try { await permissions.revoke(g.id); } catch { /* 已过期/已撤 */ }
      }
      log.write('info', 'permission', `任务授权已收（用了 ${cur.used} 次）`);
    },
    active: function active() { return !!this.current; },
  };
  // 适配器只能拿门面：读按授权过滤，写不接受自报的 permissionRef（复核 #1/#2）
  // 目标域：独立于记忆，落 data/goals.jsonl
  const goals = new GoalService({ repo: new GoalRepository(dataDir) });
  // 2026-11-24：多步任务进度表。落 data/plans.json，原子写 + 备份走统一 store；
  // 崩溃后 plan_next 能接着做 —— 原生 tool calling 让单步可靠，这张表让多步可续。
  const planFile = path.join(dataDir, 'plans.json');
  const plans = createPlanStore({
    readJson: () => store.readJson(planFile, { active: null, history: [] }),
    writeJson: (obj) => store.writeJson(planFile, obj),
  });
  // G6：认知图谱（T7.0–T7.4 最小切片）。落 data/cognition/graph.jsonl，走统一存储；
  // 现在是 in-memory mock 的持久化版，没有推理、也没接 DSH（§15.5 未就绪）。
  const cognition = createCognitiveAdapter({ dataDir, store });
  await cognition.reload().catch(() => 0);
  // 2026-11-28 技能层：扫描 data/skills/*/SKILL.md。读不到/格式坏只跳过单个，不拖垮启动；
  // 装了几个、坏了几个如实记进启动日志（面板/诊断可查 health）。
  const skills = createSkillRegistry({ dataDir, log });
  const skillHealth = await skills.reload();
  if (skillHealth.count) log.info('skill', `技能层：${skillHealth.count} 个 SKILL.md 已加载`);
  // V2.5：人格演化（候选/证据/门槛/版本/审计）。只做机制，不改正文 —— 正文仍走 persona.mjs 人工改。
  const personality = createPersonalityEvolution({ dataDir, store, agentsFile: process.env.LINGXI_AGENTS_FILE });
  await personality.load().catch(() => 0);
  // 读失败要吵：不许装作空库（那会让旧目标集体 NO_GOAL 且没人知道），
  // 也不让中枢起不来 —— 降级成「目标域本会话不可用」，一切目标动作明确报错。
  try {
    await goals.load();
  } catch (err) {
    const why = String(err?.message ?? err);
    goals.markUnavailable(why);
    log.write('error', 'goal', `目标库读失败，本会话目标域不可用：${why}`);
  }
  // 2026-11-27 完全权限：一个 getter 供中枢所有闸门共用（确认链 / 观察授权 / 启动播报）。
  // settings 已在 207 行加载；这里取闭包而非布尔值，保证开关一改立刻生效，不用重启。
  const isFullAccess = () => settings.get('fullAccess') === true;
  const observationGateway = createObservationGateway({
    policy: permissions, store: observations, candidates, capabilities: { get: getCapability },
    fullAccess: isFullAccess,
  });
  const registry = new Registry({ dir: adaptersDir, bus, log, state, dataDir, settings });
  // 便笺：中枢自有状态，落 data/memos.json（原子写，§13.5）
  const memos = new MemoStore(path.join(dataDir, 'memos.json'));
  await memos.load();

  const config = opts.config ?? JSON.parse(await readFile(path.join(root, 'config', 'hub.json'), 'utf8'));
  // 输出敏感词过滤：词库在 data/dict/*.txt（一行一词，用户自维护），默认关闭。
  // 只做打码，不拦整句、不写记忆；实例随中枢生命周期，reload 可热更词库。
  const outputFilter = createOutputFilter({
    dir: path.resolve(root, config.outputFilter?.dictDir ?? 'data/dict'),
    enabled: config.outputFilter?.enabled === true,
    replacement: config.outputFilter?.replacement,
    // files 白名单：只让点名的词库生效（当前是 AI套话.txt），其余留档不加载。
    files: config.outputFilter?.files,
    log: (level, source, msg) => { try { (log[level] ?? log.info).call(log, source, msg); } catch { /* 忽略 */ } },
  });
  // 自检隔离：**只在显式设了 HUB_DATA_DIR 时生效**。适配器里写的相对 storageDir（如 brain 的 "data/brain"）
  // 要跟着搬进临时目录，否则「临时数据目录」只隔离了 data/，记忆仍写进真库。
  // 2026-11-15 的 #5 真机走查就这么误改/误撤了三条真记忆（已按 revisions 恢复并留痕，见该刀切口记录）。
  if (process.env.HUB_DATA_DIR) {
    for (const spec of Object.values(config.adapters ?? {})) {
      const sd = spec?.config?.storageDir;
      if (typeof sd === 'string' && sd.trim() && !path.isAbsolute(sd)) {
        spec.config.storageDir = path.join(dataDir, sd.replace(/^data[\\/]/i, ''));
      }
    }
  }

  // B1 崩溃恢复：启动先清残留 tmp、修 jsonl 结尾半行。
  // ⚠️ 必须先看锁：中枢已在跑时再起一个（壳重复 spawn / 手滑）会跑到这里，
  // 删掉活着那个中枢正在写的 tmp、甚至截它的行尾 —— 保护数据的代码本身不能成为破坏源（2026-11-15 审核抓到）。
  let runningPid = null;
  try {
    const cur = JSON.parse(await readFile(lockFile, 'utf8'));
    if (Number(cur?.pid) && Number(cur.pid) !== process.pid) {
      try { process.kill(Number(cur.pid), 0); runningPid = Number(cur.pid); } catch { runningPid = null; }
    }
  } catch { /* 没锁文件 = 没在跑 */ }
  const brainStorage = (() => {
    const sd = config.adapters?.brain?.config?.storageDir;
    if (!sd) return path.join(dataDir, 'brain');
    return path.isAbsolute(sd) ? sd : path.resolve(root, sd);
  })();
  if (runningPid) {
    log.write('warn', 'store', `已有中枢在跑（pid ${runningPid}），跳过崩溃恢复 —— 别动别人正在写的文件`);
  } else {
    try {
      // 名单不再硬编码：data/、brain/、cognition/、personality/evolution/ 里所有 *.jsonl 都扫一遍
      const rep = await store.recoverJsonlDirs([
        dataDir, brainStorage,
        path.join(dataDir, 'cognition'),
        path.join(dataDir, 'personality', 'evolution'),
      ]);
      // tmp 只清**没人认领**的：先按文件名的 basename 前缀对齐，避免误删别的模块的在写文件
      const tmp = await store.recover({ dirs: [dataDir, brainStorage] });
      rep.tmpRemoved.push(...tmp.tmpRemoved);
      if (rep.tmpRemoved.length || rep.truncated.length) {
        log.write('warn', 'store', `启动恢复：清掉残留 tmp ${rep.tmpRemoved.length} 个，修半行 ${rep.truncated.length} 处`);
      }
    } catch (err) {
      log.write('warn', 'store', `启动恢复失败（不阻塞启动）：${String(err?.message ?? err)}`);
    }
  }
  // 2026-11-21：日记也从桌面这边写一份（宿主插件断了以后，日记不能跟着断）
  const diaryWriter = makeDiaryWriter({
    dir: config.diary?.dir ?? '',
    generate: (args) => {
      const b = registry.get('brain')?.instance;
      if (!b?.generate) throw new Error('大脑还没接上，写不了日记');
      return b.generate(args);
    },
    log: (level, msg) => { try { (log[level] ?? log.info).call(log, 'diary', msg); } catch { /* 忽略 */ } },
  });

  // 2026-11-24：睡眠整理 —— 每天一次把「他这一天什么时候醒着、什么时候找我」整理成作息档案。
  // 只用真实时间戳统计、不编造；只落 data/dream/，不进记忆也不改人格；只桌面进上下文。
  // generate 走同一个大脑实例（跟日记共用），没接上就用模板句（dream 内部兜底）。
  // 日志路径跟日记/时钟一样认 brainStorage（测试隔离到 HUB_DATA_DIR 时也能读对）
  const chatLogForDream = path.join(brainStorage, 'chat.jsonl');
  const dreamCfgEarly = config.dream ?? {};
  const dreamer = makeDreamer({
    dir: path.join(dataDir, 'dream'),
    logPath: chatLogForDream,
    minMessages: Number(dreamCfgEarly.minMessages) || 3,
    keepDays: Number(dreamCfgEarly.keepDays) || 14,
    maxChars: Number(dreamCfgEarly.maxChars) || 300,
    generate: (args) => {
      const b = registry.get('brain')?.instance;
      if (!b?.generate) throw new Error('大脑还没接上，写不了作息总结');
      return b.generate(args);
    },
    log: (level, msg) => { try { (log[level] ?? log.info).call(log, 'dream', msg); } catch { /* 忽略 */ } },
  });

  // 2026-11-24 第②步：晨间简报 —— 定时把眼前的事（目标/日程/任务/作息）汇总成一份给他看。
  // 只报不做：这里只读现有数据产出文字，绝不触发任何工具；材料来自上面的实例，
  // calendar 在后面才建，用闭包延迟引用（调用时已初始化）。
  const briefCfgEarly = config.brief ?? {};
  const gatherBriefInputs = async () => {
    const out = { goals: {}, calendar: [], plan: null, routine: [] };
    try { out.goals = { overdue: goals.overdue(), due: goals.dueForCheck(), active: goals.active() }; } catch { /* 目标库不可用当空 */ }
    try { out.calendar = await calendar.upcoming(1); } catch { /* 日历读不到当空 */ }
    try { out.plan = await plans.active(); } catch { /* 没有活动表 */ }
    try { out.routine = await dreamer.recent({ days: 1 }); } catch { /* 没作息档案 */ }
    return out;
  };
  const briefer = makeBriefer({
    dir: path.join(dataDir, 'brief'),
    now: () => Date.now(),
    collect: gatherBriefInputs,
    maxChars: Number(briefCfgEarly.maxChars) || 480,
    generate: (args) => {
      const b = registry.get('brain')?.instance;
      if (!b?.generate) throw new Error('大脑还没接上，写不了简报');
      return b.generate(args);
    },
    log: (level, msg) => { try { (log[level] ?? log.info).call(log, 'brief', msg); } catch { /* 忽略 */ } },
  });

  // 2026-11-24 第③步：预测执行 —— 本模块只产提议、落盘、记命中率，落地交给 executor。
  // canAuto 用闭包延迟读 capabilityMatrix（在后面建）：只有能力矩阵判 allow 的工具才可能自动，
  // ask/deny 一律不自动；capabilityMatrix 万一没建好，caught 后 fail-closed。
  // 注意：矩阵 allow 的工具本来就不用确认；ask 的工具要么 force 手动触发走原确认链，要么不自动。
  // 2026-11-25 复核 B1：矩阵对**不存在的 id** 默认 allow（fail-open），所以先查能力清单存不存在，
  // 否则空串/拼错名也会被算出 auto=true（执行端虽会兜住，但 decision 是脏的，还会白占队列）。
  const capabilityIdSet = new Set(CAPABILITIES.map((c) => c.id));
  const forecastCfgEarly = config.forecast ?? {};
  const forecaster = makeForecaster({
    dir: path.join(dataDir, 'forecast'),
    now: () => Date.now(),
    minConfidence: Number(forecastCfgEarly.minConfidence) || DEFAULT_MIN_CONFIDENCE,
    minHitRate: Number(forecastCfgEarly.minHitRate) || 0.6,
    maxProposals: Number(forecastCfgEarly.maxProposals) || 3,
    canAuto: (toolId) => {
      const id = String(toolId ?? '');
      if (!id || !capabilityIdSet.has(id)) return false;
      try { return capabilityMatrix?.decide?.(id).decision === 'allow'; }
      catch { return false; }
    },
    log: (level, msg) => { try { (log[level] ?? log.info).call(log, 'forecast', msg); } catch { /* 忽略 */ } },
  });

  // 2026-11-25：团本指挥（看图自动喊机制口令）。只读屏幕 + 说话，绝不碰游戏输入。
  // 机制档案全由他自己录（data/raid/<boss>.json），模型只做「当前命中哪条」的选择题。
  const raidCfg = config.raid ?? {};
  const raider = makeRaider({
    dir: path.join(dataDir, 'raid'),
    now: () => Date.now(),
    defaults: {
      intervalMs: Number(raidCfg.intervalSec || 0) * 1000 || undefined,
      minGapMs: Number(raidCfg.minGapSec || 0) * 1000 || undefined,
    },
    log: (level, msg) => { try { (log[level] ?? log.info).call(log, 'raid', msg); } catch { /* 忽略 */ } },
  });
  await raider.restore();   // 恢复上次选的副本 / 开关；默认关着，不会擅自盯着屏幕

  // 2026-11-25 DBM 式检测探针：截图只解一次像素，取色/模板共用；模板从 data/raid/templates/ 读。
  // 纯计算不碰网络/键鼠；解 PNG 失败就返回 null，由调用方退回模型兜底。
  const raidImageDir = path.join(dataDir, 'raid', 'templates');
  function makeRaidProbe(imagePath) {
    let img = null, tried = false;
    const pixels = async () => {
      if (!tried) { tried = true; try { img = decodePng(await readFile(imagePath)); } catch (err) { log.warn('raid', `解截图失败：${String(err?.message ?? err)}`); } }
      return img;
    };
    return {
      color: async (spec) => { const p = await pixels(); return p ? sampleColor(p, spec) : null; },
      image: async (spec) => {
        const p = await pixels();
        if (!p) return null;
        const tpl = decodePng(await readFile(path.join(raidImageDir, spec.file)));
        return templateMatch(p, tpl, { threshold: spec.threshold });
      },
    };
  }

  // 2026-11-25：信息面板「副本陪玩」开关的控制器。
  // 开：读前台游戏 → 匹配已录档案（没有就以进程名建档）→ 开看图；关：停看图。
  // 只读屏幕 + 说话（TTS 播报），不碰键鼠、不碰游戏，和 raid_watch 同一条安全线。
  let playCompanion = null;   // 2026-12-05 基础陪玩（解说型），定义见下方；与副本陪玩互斥
  let playRuntime = { pacer: null, watcher: null };   // 循环段构造后回填，指标/状态从这里读

  // 2026-12-06：陪玩看屏授权。截图是 high 敏感能力，之前没授权导致两个陪玩开关
  // 每轮都被 PermissionPolicy 拒掉（日志可见）。这里把授权绑在开关上：
  // 点开 = 用户授权看屏 30 分钟，关掉即撤；每轮截图前 ensure 会自动续期/重授。
  const screenGrant = makeScreenGrant({
    permissions,
    log: (level, tag, msg) => { try { (log[level] ?? log.info).call(log, tag, msg); } catch { /* 忽略 */ } },
  });

  const emitRaidCompanion = (state) => {
    bus.emitFromHub({
      type: 'metric',
      payload: {
        id: 'raid.companion', label: '副本陪玩',
        value: state.watching ? (state.bossName || state.bossId || '开') : '关',
        level: state.watching ? 'ok' : 'off',
      },
    });
  };
  const raidCompanion = {
    state: () => raider.view(),
    toggle: async (payload = {}) => {
      try {
        const rt = raider.runtime;
        // 显式 mode=off/on 优先；否则按当前状态翻转
        const want = /^(off|0|false|关|stop)$/i.test(String(payload.mode ?? '')) ? false
          : /^(on|1|true|开|start)$/i.test(String(payload.mode ?? '')) ? true
            : !rt.watching;

        if (!want) {
          const state = await raider.setActive({ watching: false });
          await screenGrant.release();     // 关掉即撤看屏授权，不留长期权限
          emitRaidCompanion({ ...state, bossName: rt.bossId });
          bus.emitFromHub({ type: 'notice', payload: { title: '副本陪玩', text: '关了，不盯屏幕了。', level: 'info', channel: 'desktop' } });
          log.info('raid', '陪玩开关：关');
          return { ok: true, watching: false, state };
        }

        const fg = await detectForegroundGame();
        if (!fg) {
          bus.emitFromHub({ type: 'notice', payload: { title: '副本陪玩', text: '没读到前台窗口，开不了。先点一下游戏窗口再试。', level: 'warn', channel: 'desktop' } });
          return { ok: false, error: '没读到前台窗口' };
        }
        const archives = await raider.list();
        const pick = pickGameBoss(fg, archives);
        if (!pick) {
          bus.emitFromHub({ type: 'notice', payload: { title: '副本陪玩', text: '认不出当前游戏，开不了。', level: 'warn', channel: 'desktop' } });
          return { ok: false, error: '认不出当前游戏' };
        }
        // 与「基础陪玩」互斥：同一个屏幕不下两套解说，避免抢着说话
        try { await playCompanion?.off?.(); } catch { /* 忽略 */ }
        // 点开关 = 用户授权看屏：没授权截图会被拒，整套看图链路空转
        const auth = await screenGrant.acquire();
        if (!auth.ok) {
          bus.emitFromHub({ type: 'notice', payload: { title: '副本陪玩', text: `看屏授权没办下来：${auth.error}`, level: 'warn', channel: 'desktop' } });
          return { ok: false, error: `看屏授权失败：${auth.error}` };
        }
        const state = await raider.setActive({ boss: pick.boss, watching: true });
        emitRaidCompanion({ ...state, bossName: pick.name });
        const text = pick.matched
          ? `陪玩开了：正在看「${pick.name}」。`
          : `陪玩开了：检测到「${pick.name}」，但还没录这个副本的机制——先录几条才会喊。`;
        bus.emitFromHub({ type: 'notice', payload: { title: '副本陪玩', text, level: 'info', channel: 'desktop' } });
        log.info('raid', `陪玩开关：开 → ${pick.boss}（${pick.matched ? '已录档案' : '新游戏'}）`);
        return { ok: true, watching: true, boss: pick.boss, matched: pick.matched, state };
      } catch (err) {
        const msg = String(err?.message ?? err);
        log.warn('raid', `陪玩开关失败：${msg}`);
        bus.emitFromHub({ type: 'notice', payload: { title: '副本陪玩', text: `开不了：${msg}`, level: 'warn', channel: 'desktop' } });
        return { ok: false, error: msg };
      }
    },
  };
  emitRaidCompanion(raider.runtime);   // 启动时先报一次状态（恢复上次开关）

  // 2026-12-05 基础陪玩（解说型）：开箱即用、不录档案，画面变化时说一句短评。
  // 只读屏幕 + 说话，不碰键鼠；默认关、不落盘（重启就关，不擅自盯屏）。
  // 与「副本陪玩」互斥：开这个会关掉那个，避免两套系统抢着播报。
  const playState = { watching: false, game: '' };
  const emitPlayCompanion = (state = playState) => {
    const pacerState = playRuntime.pacer?.state?.() ?? { count: 0, cap: DEFAULT_DAILY_CAP };
    bus.emitFromHub({
      type: 'metric',
      payload: {
        id: 'play.companion', label: '解说陪玩',
        value: state.watching ? `开·${pacerState.count}/${pacerState.cap}` : '关',
        level: state.watching ? 'ok' : 'off',
      },
    });
  };
  playCompanion = {
    state: () => ({ ...playState, pacer: playRuntime.pacer?.state?.() ?? null, stats: playRuntime.watcher?.stats ?? null }),
    off: async () => {
      if (!playState.watching) return { ok: true, watching: false };
      playState.watching = false;
      playState.game = '';
      await screenGrant.release();     // 关掉即撤看屏授权
      emitPlayCompanion();
      log.info('play', '陪玩开关：关');
      return { ok: true, watching: false };
    },
    toggle: async (payload = {}) => {
      try {
        const want = /^(off|0|false|关|stop)$/i.test(String(payload.mode ?? '')) ? false
          : /^(on|1|true|开|start)$/i.test(String(payload.mode ?? '')) ? true
            : !playState.watching;
        if (!want) return playCompanion.off();

        // 关掉团本指挥（互斥），不读它的前台档案；同时释放它可能持有的看屏授权
        try {
          await raider.setActive({ watching: false });
          await screenGrant.release();
          emitRaidCompanion(raider.runtime);
        } catch { /* 忽略 */ }
        // 点开关 = 用户授权看屏 30 分钟（只给截图，不给键鼠）
        const auth = await screenGrant.acquire();
        if (!auth.ok) {
          bus.emitFromHub({ type: 'notice', payload: { title: '解说陪玩', text: `看屏授权没办下来：${auth.error}`, level: 'warn', channel: 'desktop' } });
          return { ok: false, error: `看屏授权失败：${auth.error}` };
        }

        const fg = await detectForegroundGame();
        playState.game = String(fg?.process ?? fg?.name ?? '').trim().slice(0, 40);
        playState.watching = true;
        playRuntime.watcher?.reset();  // 新开一轮：清掉旧帧和旧额度
        emitPlayCompanion();
        bus.emitFromHub({
          type: 'notice', payload: {
            title: '解说陪玩',
            text: playState.game
              ? `开了：偶尔说一句陪你玩（当前前台「${playState.game}」）。画面没变就闭嘴。`
              : '开了：偶尔说一句陪你玩。画面没变就闭嘴。',
            level: 'info', channel: 'desktop',
          },
        });
        log.info('play', `陪玩开关：开（${playState.game || '未读到前台'}）`);
        return { ok: true, watching: true, game: playState.game };
      } catch (err) {
        const msg = String(err?.message ?? err);
        log.warn('play', `陪玩开关失败：${msg}`);
        bus.emitFromHub({ type: 'notice', payload: { title: '解说陪玩', text: `开不了：${msg}`, level: 'warn', channel: 'desktop' } });
        return { ok: false, error: msg };
      }
    },
  };
  emitPlayCompanion();   // 启动时先报一次（默认关）

  // 提议落到哪个工具、带什么参数：来源决定，模型不参与（防提示注入把提议导向危险工具）。
  // 2026-11-25 复核 B4 更正：旧版 auto 恒为 false 的真正原因是 minConfidence 0.78 比最硬来源的
  // 0.77（calendar 0.72 + 证据 0.05）还高 —— **不是**因为旧映射 file_write 是 disallowAllow：
  // 那条只在「用户显式覆盖成 allow」时才生效，托管默认本来就是 allow。
  // 真正该避开 file_write 的理由是它要 codeSession 任务授权，跑不动会白盖章再记 miss。
  const forecastToolFor = (it) => {
    if (it?.source === 'calendar' || it?.source === 'plan' || it?.source === 'goal') return 'goal_add';
    if (it?.source === 'dream') return 'routine_view';
    return 'brief_view';
  };
  const forecastArgsFor = (it, { toolId } = {}) => {
    if (toolId === 'goal_add') {
      return [String(it?.title ?? it?.detail ?? '').slice(0, 80), String(it?.detail ?? '').slice(0, 200)];
    }
    return [];
  };

  // 2026-11-21：把几个来源的材料凑一起（桌面 / QQ / DSH / 当天记下的事）
  const gatherDiarySections = async (day) => {
    const chatLog = path.join(root, 'data', 'brain', 'chat.jsonl');
    const home = process.env.USERPROFILE ?? '';
    const on = new Set(config.diary?.sources ?? ['desktop', 'qq', 'dsh', 'memory']);
    const pick = async (name, fn, fallback = []) => (on.has(name) ? fn().catch(() => fallback) : fallback);
    const [desktop, qq, dsh, memory] = await Promise.all([
      pick('desktop', () => collectChat({ logPath: chatLog, day, channels: ['desktop'] })),
      pick('qq', () => collectChat({ logPath: chatLog, day, channels: ['qq'] })),
      pick('dsh', () => collectDsh({ sessionsRoot: path.join(home, '.dsh', 'sessions'), day })),
      pick('memory', () => collectMemory({
        memoryPath: path.join(root, 'data', 'brain', 'memory.jsonl'),
        dshMemoryPath: path.join(home, '.dsh', 'memory', '长期记忆.md'),
        day,
      })),
    ]);
    return { desktop, qq, dsh, memory };
  };

  // X3：她自己的日记（宿主侧插件写的）。桌面只读「想对他说什么」那一段；只桌面、只读、不落盘。
  // 放在 config 之后创建：配置里有目录与开关（config.diary）。
  const calendar = makeCalendar({ config: config.calendar ?? {}, log });
  // X12：内部时钟（跨重启连续）—— 种子用最早那条记忆的时间，没有就从今天算
  let clockSeed = null;
  try {
    const rows = await store.readJsonl(path.join(brainStorage, 'memory.jsonl')).catch(() => []);
    const dates = rows.map((r) => Number(r?.createdAt)).filter((n) => Number.isFinite(n) && n > 0);
    if (dates.length) clockSeed = Math.min(...dates);
  } catch { /* 没记忆就从现在算 */ }
  const clock = makeClock({ dataDir, firstSeenAt: clockSeed });
  await clock.load();
  clock.start();

  const diary = makeDiary({ config: config.diary ?? {} });
  if (diary.enabled()) log.info('diary', `日记已接入（只读「想对他说什么」，只桌面渠道）：${config.diary?.dir ?? ''}`);
  // X6：情绪状态（记下来的，不是演的；只桌面、不进决策）
  const affectCfg = { enabled: true, channels: ['desktop'], maxChars: 160, halfLifeHours: 8, ...(config.affect ?? {}) };
  const affect = makeAffect({ dataDir, halfLifeHours: affectCfg.halfLifeHours });
  await affect.load().catch(() => 0);
  // X7：语义检索（有 embedding 服务就用，没有自动退回关键词）
  const semantic = makeSemantic({ config: config.semantic ?? {}, log });
  // X4-C：资料观点进上下文（默认只桌面、每次 3 条、400 字以内）
  const cogInject = { enabled: true, channels: ['desktop'], limit: 3, maxChars: 400, ...(config.cognition ?? {}) };
  // 2026-11-28 技能层：默认开、每次最多 4 条、1600 字以内；渠道由各 SKILL.md 的 channel 自己声明
  const skillCfg = { enabled: true, limit: 4, maxChars: 1600, ...(config.skill ?? {}) };
  try {
    const h = cognition.health();
    if (cogInject.enabled) log.info('cognition', `认知图谱：${h.claims} 条观点 / ${h.sources} 个来源（进上下文：${(cogInject.channels ?? []).join(',')}，每次 ${cogInject.limit} 条）`);
  } catch { /* 读健康值失败不影响启动 */ }
  // 联网搜索：走 config.search.channels 的 priority 顺序（当前 firecrawl → mcp → deepseek），
  // web_search 能力直接调这里的 search.search()，不单独指定 provider，所以跟自动链同一套。
  // MCP 管理器在下面几行才建好，这里先留引用，调用时惰性取用，不提前 spawn 任何进程。
  let mcp = null;
  const search = makeSearch({
    config: config.search ?? {},
    log,
    bus,
    mcpSearch: async (args, meta) => {
      const server = meta?.server || 'free-search';
      const tool = meta?.tool || 'web_search';
      if (!mcp?.names()?.includes(server)) throw new Error(`MCP ${server} 没配置，搜索只能走付费通道`);
      return await mcp.call(server, tool, args);
    },
  });
  // 读正文：与她搜索同一把 DeepSeek key（config.search.deepseekKeyFile）
  const webFetch = makeFetch({ config: config.search ?? {}, log });
  // 语音：本机 faster-whisper（默认关着不跑，只有 hub.voice 被调时才转写）
  const asr = makeAsr({ config: config.asr ?? {}, log });
  const vision = makeVision({ config: config.vision ?? {}, log, permissions, observations: observationGateway, dataDir });
  // T8.0：桌面控制接权限门 —— 白名单是「资源枚举」，放不放行由 PermissionPolicy 判（两套闸合一）
  const desktop = makeDesktop({
    config: config.desktop ?? {},
    log,
    authorize: (capability, scope) => permissions.check({ capability, scope }),
  });
  // 固有白名单挂成 standing scope：白名单里的软件/窗口/按键默认可用，
  // 但走的是**同一个 check()**；将来要收紧只需删 standing，而不是再改一处代码。
  permissions.setStanding([
    ...desktop.listApps().map((a) => ({ capability: 'desktop.open_app', scope: `app:${a.key}`, note: '桌面白名单' })),
    { capability: 'desktop.focus_window', scope: 'window:*', note: '桌面白名单（窗口标题不限）' },
    { capability: 'desktop.send_keys', scope: 'keys:*', note: '桌面白名单（按键另受按键白名单约束）' },
  ]);
  // 2026-11-20：文件读写 + 改代码的任务授权。
  // 读放行；写/改要一次授权（默认 15 分钟、40 次），范围永远是这一个工作区。
  // 2026-11-20：文件权限两档 —— workspace（只能动工作区）/ machine（整台机器）。
  // 状态落盘；默认 workspace，切 machine 是危险动作，必须由人点（菜单）或确认。
  const filesModePath = path.join(dataDir, 'files-mode.json');
  let filesMode = 'workspace';
  try {
    const raw = JSON.parse(await readFile(filesModePath, 'utf8'));
    if (raw?.mode === 'machine' || raw?.mode === 'workspace' || raw?.mode === 'view') filesMode = raw.mode;
  } catch { /* 没有就用默认 */ }
  const setFilesMode = async (next) => {
    // 三档：view（只读）/ workspace（工作区，默认）/ machine（整机=full）
    const m = next === 'machine' ? 'machine' : (next === 'view' ? 'view' : 'workspace');
    filesMode = m;
    try { await writeFile(filesModePath, JSON.stringify({ mode: m, ts: Date.now() }), 'utf8'); } catch { /* 存不下不影响本次 */ }
    try {
      bus.emitFromHub({
        type: 'metric',
        payload: {
          id: 'files.mode', label: '文件权限',
          value: m === 'machine' ? '整机' : (m === 'view' ? '只读' : '工作区'),
          level: m === 'machine' ? 'warn' : (m === 'view' ? 'info' : 'ok'),
        },
      });
    } catch { /* 忽略 */ }
    return m;
  };
  const filesModeCtl = {
    get: () => filesMode,
    set: setFilesMode,
    // 老动作 hub/filesMode 保持两档来回切（工作区 ↔ 整机），测试与既有菜单不变；
    // view 档通过显式 set('view') 或新动作 hub/toolMode 三档轮换进入。
    toggle: () => setFilesMode(filesMode === 'machine' ? 'workspace' : 'machine'),
    cycle: () => setFilesMode(filesMode === 'workspace' ? 'machine' : (filesMode === 'machine' ? 'view' : 'workspace')),
  };

  // 2026-11-24：能力级策略矩阵（allow/ask/deny）—— 叠加在三档之上的第 4 层。
  // 覆盖表落 data/capability-policy.json，只存用户改过的那几项；托管默认不落盘。
  const capabilityPolicyPath = path.join(dataDir, 'capability-policy.json');
  let capabilityOverrides = {};
  try {
    const raw = JSON.parse(await readFile(capabilityPolicyPath, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.overrides
      && typeof raw.overrides === 'object' && !Array.isArray(raw.overrides)) capabilityOverrides = raw.overrides;
  } catch { /* 没有或坏了就用托管默认 */ }
  const trustedRoots = () => {
    const roots = config.files?.roots ?? {};
    return Object.keys(roots && typeof roots === 'object' ? roots : {});
  };
  const capabilityMatrix = createCapabilityMatrix({
    getOverrides: () => capabilityOverrides,
    getTrustedRoots: trustedRoots,
  });
  const capabilityPolicyCtl = {
    view: () => capabilityMatrix.view(),
    set: async (toolId, effect) => {
      const r = capabilityMatrix.setOverride(capabilityOverrides, toolId, effect);
      if (!r.ok) return r;
      capabilityOverrides = r.overrides;
      try {
        await writeFile(capabilityPolicyPath, JSON.stringify({ version: 1, overrides: capabilityOverrides, ts: Date.now() }, null, 2), 'utf8');
      } catch { /* 存不下不影响本次运行 */ }
      return r;
    },
    warnings: () => capabilityMatrix.warnings(),
  };

  // 2026-11-24：全局档位 + 统一路径越界闸门。档位直接读 filesMode（单一真相源），
  // 路径判定委托 files.resolveIn（realpath 双判 + 禁区），不在闸门里另写一套。
  const toolGuard = createToolGuard({
    getMode: () => filesMode,
    resolveIn: (p, opts) => files.resolveIn(p, opts),
  });
  const files = createFiles({
    root: config.files?.root ?? root,
    // 2026-11-20：多根。路径写成 `ws:xxx` / `project:xxx`；不写前缀走主根
    roots: config.files?.roots ?? null,
    deny: config.files?.deny ?? ['.git', 'private', 'node_modules', '.aoci'],
    maxReadBytes: config.files?.maxReadBytes ?? 200_000,
    maxWriteBytes: config.files?.maxWriteBytes ?? 400_000,
    mode: () => filesMode,
  });
  // 2026-11-27 V1.1：受控代码执行（code_run）。默认关；开后每次仍走 danger 确认链。
  // 安全契约：无 OS 沙箱，实际边界 = 当前 Windows 用户权限，cwd 只是启动位置。
  const code = createCode({
    config,
    files,
    dataDir,
    log: (level, mod, msg) => { try { (log[level] ?? log.info).call(log, mod, msg); } catch { /* 忽略 */ } },
  });
  const codeSession = {
    current: null,
    maxWrites: (() => { const n = Number(config.files?.maxWrites ?? 40); return Number.isFinite(n) && n > 0 ? n : 40; })(),
    ttlMs: (() => { const n = Number(config.files?.grantTtlMs ?? 15 * 60_000); return Number.isFinite(n) && n > 0 ? n : 15 * 60_000; })(),
    active() {
      const c = this.current;
      if (!c) return null;
      if (Date.now() > c.until) { this.current = null; return null; }
      return c;
    },
    async open({ note = '' } = {}) {
      const cur = this.active();
      if (cur) return cur;
      const now = Date.now();
      this.current = { at: now, until: now + this.ttlMs, note: String(note).slice(0, 120), used: 0 };
      return this.current;
    },
    close() { this.current = null; },
    // 写失败（路径不合法/编码不对）把次数退回去，别让重试把配额烧光
    refund() { const c = this.active(); if (c && c.used > 0) c.used -= 1; },
    // 每次写/改扣一次；没授权或次数用完就拒（不抛，调用方好回话）
    allow() {
      const c = this.active();
      if (!c) return false;
      if (c.used >= this.maxWrites) return false;
      c.used += 1;
      return true;
    },
  };

  // 2026-11-20：MCP 客户端。配置里写几个服务器，她就多几只手；进程惰性启动，起不来不拖垮中枢。
  const localEnv = createLocalEnv({ cachePath: path.join(dataDir, "env-cache.json") });
  const mailbox = createMailbox({ dir: path.join(dataDir, "mailbox"), log: (l, m) => { try { (log[l] ?? log.info).call(log, "mailbox", m); } catch { /* 忽略 */ } } });

  mcp = createMcpManager({
    servers: config.mcp?.servers ?? [],
    log: (level, msg) => { try { (log[level] ?? log.info).call(log, 'mcp', msg); } catch { /* 日志不许拖垮 */ } },
  });

  registry.addTools({
    // 她的能力清单：读与写分开、危险的单列（danger 会走用户确认）。
    // 底线不变：目标只能提（PROPOSED）不能确认/完成；授权只能用户给；硬删记忆不给她。
    // 清单只在这里维护：换实现改 hub/capabilities.js 的 impl，加能力加一条
    // 能力级策略：deny 的工具不列给模型（省得她反复试着调）；ask 覆盖写进 danger，
    // 复用 ActionManager 原有的确认链，不另做一套审批。
    listTools: () => CAPABILITIES
      .filter((c) => !capabilityMatrix.isDenied(c.id))
      .map((c) => ({ id: c.id, label: c.label, desc: c.desc, danger: capabilityMatrix.effectiveDanger(c.id) })),
    // has 不看 deny：被禁工具仍要路由到本 provider，让 runTool 里的 deny 闸给出正确错误码；
    // 若这里返回 false，registry 会落到 exec 适配器报「执行适配器没启用」，语义就错了。
    has: (id) => capabilityIds().includes(id),
    runTool: async (id, args) => {
      // 能力策略 deny：硬拒（任何档位都挡，含 machine）。放在最前面 —— 模型绕过 listTools
      // 直接喊工具名（QQ/直调/老对话）时也拦得住。
      if (capabilityMatrix.isDenied(id)) {
        return { ok: false, error: `这个能力被策略关掉了：${id}`, code: 'CAPABILITY_DENIED' };
      }
      // 全局档位 + 路径越界闸门：所有工具先过这一关（含 registry.runTool 直调与 exec.run 通道）。
      // view 档拒写、路径跑出根/进禁区拒；读与无路径工具直接放行。
      const guard = toolGuard.check({ toolId: id, args });
      if (guard.decision === 'deny') return { ok: false, error: guard.reason, code: guard.code };
      // featureManifest 运行闸口：依赖的配置总闸被显式关掉才拦（缺失/默认放行）
      const gate = checkRuntimeGate(id, { config });
      if (gate.blocked) return { ok: false, error: gate.reason, code: 'FEATURE_DISABLED' };
      // 2026-11-27：Windows 工具的资源级观察授权。完全权限开时视为全放行，
      // 否则按 30 分钟 grant 判；scope 用 window:<hwnd/标题> 或 app:<key>，未授权直接拒。
      const checkWindowsGrant = (capability, scope) => {
        if (isFullAccess()) return { allowed: true, fullAccess: true };
        const rawScope = String(scope ?? '').trim() || 'desktop';
        const chk = permissions.check({ capability, scope: rawScope });
        if (!chk.allowed) {
          const err = new Error(`没有这个授权：${capability} / ${rawScope}（去信息面板授 30 分钟）`);
          err.code = 'PERMISSION_DENIED';
          throw err;
        }
        return chk;
      };
      const a = Array.isArray(args) ? args : (args == null ? [] : [args]);
      const s = (i, dflt = '') => String(a[i] ?? dflt);
      const brain = () => {
        const b = registry.get('brain')?.instance;
        if (!b?.onAction) throw new Error('大脑没接上，先不碰记忆');
        return b;
      };
      switch (id) {
        case 'web_search':
          return await search.search({ query: a[0] ?? a.join(' ') });
        case 'web_fetch':
          // 2026-12-04 走浏览器统一门面：给 url → Fetch 只读抓正文（原 webFetch.fetchPage 行为不变）。
          return await browserBackend.read({ url: s(0) || a.join('') });
        case 'look':
          return await vision.look({ reason: '模型请求看屏幕' });
        case 'goal_list':
          return { ok: true, goals: goals.list({ includeTerminal: true }).slice(0, 10).map((g) => ({ id: g.id, title: g.title, status: g.status, progress: g.progress, dueAt: g.dueAt })) };
        case 'goal_add':
          return { ok: true, goal: await goals.create({ title: s(0), by: 'brain', source: 'brain', detail: s(1) }) };
        case 'goal_progress':
          return { ok: true, goal: await goals.apply(s(0), 'progress', { by: 'brain', progress: Number(a[1]), note: s(2) }) };
        // 2026-11-24：多步任务进度表。steps 支持 JSON 数组或 `|` 分隔
        case 'plan_new': {
          let steps = a[1];
          if (typeof steps === 'string') {
            try { steps = JSON.parse(steps); } catch {
              // 原生工具调用走 bindJsonArgs，数组会被 String() 成「a,b」；
              // 所以三种分隔都认：| / 中文｜ / 逗号。步骤正文里有逗号时用 JSON 数组。
              steps = steps.split(/[|｜,，]/).map((x) => x.trim()).filter(Boolean);
            }
          }
          const p = await plans.create({ title: s(0), steps, session: 'desktop' });
          return { ok: true, plan: p, text: `建好了「${p.title}」，共 ${p.steps.length} 步。` };
        }
        case 'plan_next': {
          const n = await plans.next();
          if (!n) return { ok: false, error: '没有活动任务表。先 plan_new 建一张。' };
          if (n.finished) return { ok: true, finished: true, text: '所有步骤都做完了，可以 plan_finish 收尾。' };
          return { ok: true, ...n, text: `第 ${n.step.i}/${n.total} 步：${n.step.text}（已完成 ${n.done} 步）` };
        }
        case 'plan_step': {
          const p = await plans.step({ i: Number(a[0]), status: s(1), note: s(2) });
          return { ok: true, plan: p, text: `第 ${a[0]} 步标为 ${s(1)}。` };
        }
        case 'plan_finish': {
          const r = await plans.finish({ note: s(0) });
          return { ok: true, ...r, text: `任务「${r.plan.title}」提议收尾；是否结束仍由人决定。` };
        }
        // 2026-11-27：本地当场念一句。复用中枢 speakAloud（同一套 GSVI 实例、逐句队列），
        // 只在本机出声不外发；之前 QQ/打字明确要求「在本地说出来」时她没工具，只会搬
        // 旧架构的「没开语音开关」当借口。speakAloud 返回 false = TTS 适配器没接上。
        case 'tts_speak': {
          const text = s(0).trim();
          if (!text) return { ok: false, error: '没有要念的话' };
          const spoke = speakAloud(text);
          if (!spoke) return { ok: false, error: '语音合成没接上，念不出来' };
          return { ok: true, text: `念出来了：${text.slice(0, 30)}${text.length > 30 ? '…' : ''}` };
        }
        // 2026-11-24：把文字合成 wav 存到桌面（给别的软件用，不当场念）。
        // 复用中枢那一个 GSVI 实例，不新建、不抢显存；只复制产物到桌面，文件名自己生成。
        case 'tts_synth': {
          const text = s(0).trim();
          if (!text) return { ok: false, error: '没有要合成的文字' };
          try {
            const r = await ttsService.synth(text, { raw: true, maxChars: 500 });
            if (!r?.ok) return { ok: false, error: `合成失败：${r?.error ?? '未知'}` };
            const file = safeVoiceName(s(1));
            await mkdir(desktopDir, { recursive: true });
            const abs = path.join(desktopDir, file);
            await copyFile(r.abs, abs);
            return {
              ok: true, file, path: abs, ms: r.ms ?? 0,
              text: `合成好了，wav 存在桌面：${file}（${text.slice(0, 20)}${text.length > 20 ? '…' : ''}）`,
            };
          } catch (err) {
            return { ok: false, error: `合成失败：${String(err?.message ?? err)}` };
          }
        }
        // 2026-11-26：把一句话预生成进常用语音缓存（写配置 + 通知 9882 热重载）。danger:true 走确认链。
        case 'tts_save_phrase': {
          try {
            return await savePhrase({
              root,
              baseUrl: config.gsvi?.baseUrl,
              text: s(0),
              mood: s(1),
            });
          } catch (err) {
            return { ok: false, error: `存常用语音失败：${String(err?.message ?? err)}` };
          }
        }
        // 2026-12-03：把群号加进白名单（danger:true，锁定必须确认）；写两处配置并热生效。
        case 'qq_allow_group':
          return await allowQqGroup(args?.[0]);
        // 2026-12-03 13:57：删除自定义音色（danger:true，锁定必须确认）；保护内置音色。
        case 'voice_delete':
          return await deleteVoice(s(0));
        // 2026-11-25：代说打字 → 合成语音 → 发成 QQ 群语音消息（danger:true 走确认链）
        case 'qq_voice':
          return await runQqVoice(args);
        case 'memory_search':
          return await brain().onAction({ id: 'memory.list', payload: { query: s(0), limit: 8 } });
        case 'memory_add':
          // M1：模型经工具写记忆落 model 出处（不是用户原话）；壳侧 memory.add 动作仍默认 interaction
          // 2026-11-21（异源复核 #6）：带上 by，写进 revisions —— 这条记忆是谁写的要能追
          return await brain().onAction({ id: 'memory.add', payload: { text: s(0), source: SOURCE_MODEL, by: 'tool:memory_add' } });
        case 'memory_correct':
          return await brain().onAction({ id: 'memory.correct', payload: { id: s(0), text: s(1) } });
        case 'memory_retract':
          return await brain().onAction({ id: 'memory.retract', payload: { id: s(0), note: s(1) } });
        case 'browser_tabs': {
          // 2026-12-04 走门面：内部仍调 CDP listTabs，授权检查与返回结构都不变。
          const tabs = await browserBackend.listTabs();   // 内部会 check 授权，没授权抛 PERMISSION_DENIED
          return { ok: true, tabs };
        }
        case 'browser_click': {
          // 2026-11-30：DOM 级点击。参数：文字 / CSS 选择器 / 第几个。
          // 只有一个参数时按「可见文字」处理（最贴合「点播放」这种说法）。
          const first = s(0).trim();
          const isCss = /^(css:|#|\.|\[|(?:button|a|div|span|li|input|video|svg)\b)/i.test(first);
          const byText = isCss ? '' : first;
          const bySelector = isCss ? first.replace(/^css:/i, '') : s(1).trim();
          const idx = byText ? (Number(a[1]) || 0) : (Number(a[2]) || 0);
          // 2026-12-04 走门面：元素点击路由到 CDP；原参数解析与返回结构都不变。
          return await browserBackend.click({ byText, bySelector, index: idx });
        }
        case 'desktop_open':
          return await desktop.openApp(s(0));
        case 'desktop_focus':
          return await desktop.focusWindow(s(0));
        case 'desktop_keys':
          return await desktop.sendKeys(String(s(0)).split(/[,，\s]+/).filter(Boolean));
        case 'desktop_windows':
          return { windows: await desktop.listWindows() };
        case 'desktop_look':
          // 2026-12-04 走门面：截图是「看屏幕」统一入口，仍是 desktop.screenshot 原行为。
          return await browserBackend.capture();
        case 'desktop_click':
          // 2026-12-04 走门面：坐标点击 = 桌面兜底路；参数/返回与原 desktop.click 一致。
          return await browserBackend.click({ x: Number(a[0]), y: Number(a[1]), button: s(2) || 'left' });
        case 'desktop_type':
          return await desktop.typeText(s(0));
        case 'desktop_scroll':
          return await desktop.scroll(Number(a[0]), Number(a[1]), { direction: s(2) || 'down', amount: Number(a[3]) || 3 });
        case 'desktop_drag':
          return await desktop.drag(Number(a[0]), Number(a[1]), Number(a[2]), Number(a[3]));
        // 2026-11-20：文件四件。读随便读，写/改先看任务授权
        case 'file_list':
          return await files.list(s(0) || '.', { depth: Number(a[1]) || 1 });
        case 'file_read':
          return await files.read(s(0));
        case 'file_grep':
          return await files.grep(s(0), s(1) || '.', { max: Number(a[2]) || 50 });
        case 'file_write': {
          // 位置参数里的正文一旦带 `|` 就会被拆开（写代码必坏）→ 要求 JSON 形式
          if (a.length > 2) return { ok: false, error: '正文里有 | 会被拆成多个参数：改用 JSON 形式 [[run:file_write|{"path":"a.js","text":"..."}]]' };
          try { files.resolveIn(s(0), { forWrite: true }); } catch (err) { return { ok: false, error: err.message }; }
          if (filesMode !== 'machine' && !codeSession.allow()) return { ok: false, error: '写文件要任务授权：先开一次「开始改代码」，或切到「完全权限」' };
          const r = await files.write(s(0), a[1] ?? '');
          if (!r.ok) codeSession.refund();
          return r;
        }
        case 'file_edit': {
          if (a.length > 4) return { ok: false, error: '参数里有 | 被拆开了：改用 JSON 形式 [[run:file_edit|{"path":"a.js","find":"旧","replace":"新"}]]' };
          try { files.resolveIn(s(0)); } catch (err) { return { ok: false, error: err.message }; }
          if (filesMode !== 'machine' && !codeSession.allow()) return { ok: false, error: '改文件要任务授权：先开一次「开始改代码」，或切到「完全权限」' };
          const allFlag = /^(all|true|1|是)$/i.test(String(a[3] ?? ''));
          const r = await files.edit(s(0), a[1] ?? '', a[2] ?? '', { all: allFlag });
          if (!r.ok) codeSession.refund();
          return r;
        }
        // 2026-11-27 V1.1：受控代码执行。走 danger 确认链（capabilities 里 danger:true）。
        // args 由 brain 侧 bindJsonArgs 排成 [lang, code, reason, timeoutMs]。
        // 注意：code_run 已在 capabilities 注册，danger 确认由 ActionManager 统一做；
        // 这里只负责执行 + 结果，且以 JSON 形式回灌（code 里有换行/| 时文本形式会被拆）。
        case 'code_run':
          return await code.runTool({
            lang: s(0), code: a[1] ?? '', reason: s(2), timeoutMs: Number(a[3]) || 0,
          });
        // 2026-11-20：MCP。一个是看目录，一个是调一次。
        // 2026-11-20：盯盘。她听到「沪深300 到 2500 点提醒我」就加一条，不用改配置。
        // 2026-11-21：把活交给 DSH（文件信箱，不走进程）
        case 'dsh_task': {
          try {
            const r = await mailbox.send({ text: s(0), urgent: /^(1|true|紧急|立刻)$/i.test(String(a[1] ?? '')), due: s(2) });
            return { ok: true, ...r, note: '写进 data/mailbox，我下次开会话读走' };
          } catch (err) {
            return { ok: false, error: String(err?.message ?? err) };
          }
        }
        // 2026-11-21：B3 半自动问网页版 —— 只开网页 + 把问题放剪贴板，回车由人按
        case 'web_ask': {
          // 两种写法都认：web_ask(问题) 或 web_ask(网址, 问题)。之前只认后者，她按前者调就直接缺参。
          const raw = (Array.isArray(a) ? a : []).map((x) => String(x ?? '').trim()).filter(Boolean);
          const isUrl = (x) => /^https?:\/\//i.test(x);
          let url = '';
          let question = '';
          if (raw.length >= 2 && isUrl(raw[0])) { url = raw[0]; question = raw.slice(1).join(' '); }
          else { question = raw.join(' '); }
          url = url || 'https://chat.deepseek.com';
          if (!question) return { ok: false, error: '缺问题：写法是 web_ask(问题) 或 web_ask(网址, 问题)' };
          try {
            bus.emitFromHub({
              type: 'notice',
              payload: { title: '灵溪', text: '网页开好了，问题在剪贴板里——粘贴后按回车。', level: 'info', voice: false, webAsk: { url, question } },
            });
          } catch (err) {
            return { ok: false, error: String(err?.message ?? err) };
          }
          return { ok: true, url, question, note: '已开网页并把问题放进剪贴板，等你自己按回车' };
        }
        // 2026-11-24 睡眠整理：看作息 / 手动整理某天（作息独立档案，不进记忆不改人格）
        case 'routine_view': {
          try {
            const text = await dreamer.contextBlock({ days: Math.min(7, Math.max(1, Number(a[0]) || 7)), channel: 'desktop' });
            return { ok: true, text: text || '还没有作息档案——睡眠整理会在每天夜里写好第一份。' };
          } catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
        }
        case 'routine_run': {
          try {
            const day = s(0).trim() || dateKey(new Date(Date.now() - 86_400_000));
            return await dreamer.run({ day });
          } catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
        }
        // 2026-11-24 第②步：晨间简报（看 / 手动生成）。只报不做，绝不触发工具。
        case 'brief_view': {
          try {
            const withEvidence = /1|true|yes/i.test(String(a[1] ?? ''));
            return await briefer.view({ includeEvidence: withEvidence });
          } catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
        }
        case 'brief_run': {
          try {
            const day = s(0).trim() || dateKey(new Date());
            return await briefer.run({ day, force: /1|true|force/i.test(String(a[1] ?? '')) });
          } catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
        }
        // 2026-11-24 第③步：预测执行（看 / 手动产提议 / 命中回流 / 送进执行器）。
        case 'forecast_view': {
          try { return await forecaster.view({ limit: Number(a[0]) || 10 }); }
          catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
        }
        case 'forecast_run': {
          try {
            const inputs = await gatherBriefInputs();
            const briefItems = briefer.collectItems({ ...inputs, now: new Date() });
            const r = await forecaster.propose({
              items: briefItems.map((it) => ({ ...it, kind: 'draft_local' })),
              toolIdFor: forecastToolFor,
              argsFor: forecastArgsFor,
            });
            // 2026-11-25：产完就交给执行器消费 auto 标记；失败不影响提议本身。
            try { r.auto = await forecastExecutor.runAuto(); }
            catch (err) { r.auto = { ok: false, error: String(err?.message ?? err), executed: [] }; }
            return r;
          } catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
        }
        case 'forecast_feedback': {
          try { return await forecaster.resolve({ id: s(0).trim(), outcome: s(1).trim() }); }
          catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
        }
        // 2026-11-25 团本指挥：录机制 / 看档案 / 开关看图 / 手动喊 / 删机制
        case 'raid_add': {
          try {
            const name = s(1), say = s(2), hint = s(3);
            const base = { boss: s(0), name, say, hint, phase: s(4) || undefined, cooldownMs: Number(a[5]) || 0 };
            // 第 7 个参数：DBM 规则 JSON（match/matchMode/notMatch/color/image），也可简写成逗号串当关键词
            const raw = s(6).trim();
            if (raw) {
              let rule;
              try { rule = JSON.parse(raw); }
              catch { rule = { match: raw }; }
              if (!rule || typeof rule !== 'object') rule = { match: raw };
              return await raider.addCue({ ...base, ...rule });
            }
            return await raider.addCue(base);
          } catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
        }
        case 'raid_template': {
          try {
            // 把用户给的模板图片复制到 data/raid/templates/<文件名>，供 image 规则引用
            const src = s(0).trim();
            if (!src) return { ok: false, error: '给个模板图片路径' };
            const abs = path.resolve(src);
            const file = path.basename(abs).replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5.]/g, '').slice(0, 80);
            if (!file) return { ok: false, error: '文件名不合法' };
            await mkdir(raidImageDir, { recursive: true });
            await copyFile(abs, path.join(raidImageDir, file));
            return { ok: true, file, note: `模板已存为 ${file}，录机制时 image 字段填这个名字` };
          } catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
        }
        case 'raid_remove': {
          try { return await raider.removeCue({ boss: s(0), cue: s(1) }); }
          catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
        }
        case 'raid_list': {
          try {
            const items = await raider.list();
            return { ok: true, items, text: items.length
              ? items.map((x) => `${x.id} ${x.name}（${x.count} 条）`).join('\n')
              : '（还没录过副本，用 raid_add 录第一条机制）' };
          } catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
        }
        case 'raid_view': {
          try {
            const v = await raider.view();
            return { ok: true, ...v, ruleStats: ruleStats(v.archive?.cues ?? []) };
          } catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
        }
        case 'raid_watch': {
          try {
            const word = s(1).trim();
            const watching = /^(on|1|true|开|start)$/i.test(word) ? true
              : /^(off|0|false|关|stop)$/i.test(word) ? false : undefined;
            const opts = { boss: s(0) || undefined, watching };
            const raw = Number(a[2]);
            if (Number.isFinite(raw) && raw > 0) opts.intervalMs = raw < 300 ? raw * 1000 : raw;
            const state = await raider.setActive(opts);
            emitRaidCompanion({ ...state, bossName: state.bossId });
            return { ok: true, state };
          } catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
        }
        // 2026-12-05 基础陪玩（解说型）：独立开关，不录档案，画面变化才说一句
        case 'play_watch': {
          try {
            const word = s(0).trim();
            const mode = /^(on|1|true|开|start)$/i.test(word) ? 'on'
              : /^(off|0|false|关|stop)$/i.test(word) ? 'off' : undefined;
            return await playCompanion.toggle({ mode: mode ?? (playState.watching ? 'off' : 'on') });
          } catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
        }
        case 'play_view': {
          try { return { ok: true, ...playCompanion.state() }; }
          catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
        }
        case 'raid_call': {
          try {
            const archive = await raider.load(raider.runtime.bossId);
            const key = s(0).trim();
            const cue = (archive?.cues ?? []).find((c) => c.id === key || c.name === key);
            if (!cue) return { ok: false, error: '没找到这条机制（先 raid_view 看有哪些）' };
            // 手动喊不走冷却门控 —— 他点名要喊就得喊
            speakAloud(cue.say, { stream: true });
            return { ok: true, name: cue.name, say: cue.say };
          } catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
        }
        case 'forecast_exec': {
          try {
            // force=true：人点名要执行时跳过 auto 闸门；高风险那道执行器里仍会拦。
            return await forecastExecutor.executeProposal({ id: s(0).trim(), force: /1|true|force/i.test(String(a[1] ?? '')) });
          } catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
        }
        // 2026-11-21：现在写今天的日记（材料不够就不写，已有就不覆盖）
        case 'diary_write': {
          try {
            const day = dateKey(new Date());
            const sections = await gatherDiarySections(day);
            const total = ['desktop', 'qq', 'dsh', 'memory'].reduce((n, k) => n + (sections[k]?.length ?? 0), 0);
            if (total < 3) return { ok: false, error: '今天还没几件事，写不出东西' };
            return await diaryWriter.write({ day, sections });
          } catch (err) {
            return { ok: false, error: String(err?.message ?? err) };
          }
        }
        case 'watch_add': {
          try {
            // 契约顺序：query, value, field, op, say, cooldownMin（2026-11-21 异源复核 #2）
            const item = await watcher.add({
              query: s(0),
              value: Number(a[1]),
              field: s(2) || 'changePct',
              op: s(3) || '<=',
              say: s(4) || '',
              cooldownMin: Number(a[5]) || 60,
            });
            return { ok: true, item, note: '已开始盯，条件到了会念' };
          } catch (err) {
            return { ok: false, error: String(err?.message ?? err) };
          }
        }
        case 'watch_list':
          return { ok: true, items: watcher.list() };
        // 2026-11-21：本机环境先报上来，省得模型一条条命令试探
        // 2026-11-21：打开网页（只放 http/https）；壳负责真正调系统浏览器
        case 'open_url': {
          // 认别名（dsh → 配置里的地址），省得她反问「网址给我」
          const raw = String(a[0] ?? '').trim();
          const shortcuts = config.web?.shortcuts ?? {};
          const aliasKey = raw.toLowerCase();
          const url = /^https?:\/\//i.test(raw) ? raw : String(shortcuts[aliasKey] ?? raw);
          if (!/^https?:\/\//i.test(url)) {
            const names = Object.keys(shortcuts);
            return { ok: false, error: `只认 http/https 网址${names.length ? `，或用别名：${names.join(' / ')}` : ''}` };
          }
          try {
            bus.emitFromHub({ type: 'notice', payload: { title: '灵溪', text: '开了。', level: 'info', voice: false, openUrl: { url } } });
          } catch (err) {
            return { ok: false, error: String(err?.message ?? err) };
          }
          return { ok: true, url };
        }
        case 'local_env':
          return { ok: true, text: await localEnv.get({ full: /^(full|详情)$/i.test(String(a[0] ?? '')) }) };
        case 'mcp_tools': {
          const only = s(0).trim();
          const all = await mcp.listAll();
          const list = only ? all.filter((x) => x.server === only) : all;
          // 2026-11-22：回一段**能读完**的目录。以前只回 {servers:[{…}]} 结构，回灌时被压成几十字，
          // 她只能答「接口返回是截断的」（问沪深300 那次）。
          const lines = [];
          for (const srv of list) {
            lines.push(`【${srv.server}】${srv.error ? `（${srv.error}）` : ''}`);
            for (const t of srv.tools ?? []) {
              const ps = (t.params ?? []).join(', ');
              const d = String(t.desc ?? '').replace(/\s+/g, ' ').slice(0, 90);
              lines.push(`- ${t.name}(${ps})${d ? '：' + d : ''}`);
            }
            if (!(srv.tools ?? []).length && !srv.error) lines.push('-（没有工具）');
          }
          const text = lines.join('\n').slice(0, 4000)
            || '没有加载到 MCP 工具';
          return { ok: true, servers: list, text: `${text}\n（要用就输出 [[run:mcp_call|服务器名|工具名|{"参数":值}]]）` };
        }
        // 2026-11-27：Windows Computer Use Pro 专用能力。工具名固定，模型只能给窗口/控件/文字。
        case 'win_list': {
          try {
            // 2026-11-28 复核修 N1：授权范围统一成 window:*，与面板发下来的 scope 同一种形状
            checkWindowsGrant('windows.list', 'window:*');
            const r = await mcp.call('windows-mcp', 'ListWindows', {});
            return { ok: r.ok !== false, text: r.text };
          } catch (err) { return { ok: false, error: String(err?.message ?? err), code: err.code }; }
        }
        case 'win_inspect': {
          const window = s(0).trim();
          const view = (s(1).trim() || 'controls');
          if (!window) return { ok: false, error: '要给窗口标题或 hwnd:' };
          if (!['controls', 'text', 'ocr', 'image'].includes(view)) {
            return { ok: false, error: '视图只能是 controls/text/ocr/image' };
          }
          const capMap = { controls: 'windows.inspect_ui', text: 'windows.inspect_text', ocr: 'windows.inspect_ocr', image: 'windows.capture' };
          try {
            checkWindowsGrant(capMap[view], `window:${window}`);
            // 只读默认 bring_to_front=false，不抢用户前台
            const r = await mcp.call('windows-mcp', 'InspectWindow', { window, view, bring_to_front: false });
            return { ok: r.ok !== false, text: r.text };
          } catch (err) { return { ok: false, error: String(err?.message ?? err), code: err.code }; }
        }
        case 'win_act': {
          const window = s(0).trim();
          let argsObj = {};
          try { argsObj = a[1] != null && String(a[1]).trim() ? JSON.parse(String(a[1])) : {}; } catch {
            return { ok: false, error: '控件参数要写成 JSON' };
          }
          // 2026-11-28 复核修 R2：argsObj 是模型自由给的 JSON。原来写成 `{ window, ...argsObj }`，
          // 展开在后 —— 模型给个 {"window":"别的窗口"} 就把「按哪个窗口授权」这件事整个废掉。
          // 这里删掉同名键，并把已授权的 window 放到展开之后（双保险）。
          delete argsObj.window;
          const op = String(argsObj.operation ?? '').trim();
          if (!window) return { ok: false, error: '要给窗口标题或 hwnd:' };
          if (!['invoke', 'focus', 'set_value', 'toggle', 'select', 'expand', 'collapse'].includes(op)) {
            return { ok: false, error: '操作只能是 invoke/focus/set_value/toggle/select/expand/collapse' };
          }
          try {
            checkWindowsGrant('windows.uia_act', `window:${window}`);
            const r = await mcp.call('windows-mcp', 'UiaAction', { ...argsObj, window });
            return { ok: r.ok !== false, text: r.text };
          } catch (err) { return { ok: false, error: String(err?.message ?? err), code: err.code }; }
        }
        case 'win_type': {
          const window = s(0).trim();
          const text = String(a[1] ?? '');
          if (!window || !text.trim()) return { ok: false, error: '要给窗口和要输入的文字' };
          try {
            checkWindowsGrant('windows.send_text', `window:${window}`);
            const r = await mcp.call('windows-mcp', 'SendToWindow', { window, text });
            return { ok: r.ok !== false, text: r.text };
          } catch (err) { return { ok: false, error: String(err?.message ?? err), code: err.code }; }
        }
        case 'mcp_call': {
          const server = s(0).trim();
          const tool = s(1).trim();
          if (!server || !tool) return { ok: false, error: '要写成 mcp_call|服务器|工具|{参数JSON}' };
          let argsObj = {};
          const raw = a[2];
          if (raw != null && String(raw).trim()) {
            try { argsObj = JSON.parse(String(raw)); } catch {
              return { ok: false, error: '参数要写成 JSON，例如 {"queries":["600519"]}' };
            }
          }
          try {
            const r = await mcp.call(server, tool, argsObj);
            return { ok: r.ok !== false, server, tool, text: r.text };
          } catch (err) {
            return { ok: false, error: String(err?.message ?? err) };
          }
        }
        default:
          throw new Error(`不认识的工具：${id}`);
      }
    },
  });
  // 菜单形态：几瓣、每瓣几项、环多大、用哪个渲染器（§13.1 预留，改配置不用改代码）
  const menu = resolveMenu(config.menu);

  const qq = makeQqCtl({
    config: {
      ...(config.qq ?? {}),
      // 默认把 electron 指向本项目的 electron（放桌面图标用）
      electronExe: config.qq?.electronExe ?? path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe'),
      projectRoot: root,
    },
    log,
    dataDir,
  });
  const astrbotSend = makeAstrbotSender({ config: config.astrbotSend ?? {}, log, root });

  // 「发 QQ 消息」作为工具交给她（走 AstrBot 的 OpenAPI —— 直连适配器那条要 NapCat 反过来连 8792，
  // 现在 NapCat 只连 AstrBot 的 6199，所以那条是空的）。
  // 走的是 registry.addTools → ActionManager，审计/幂等/终态跟菜单动作同一套。
  const defaultUmo = String(config.astrbotSend?.defaultUmo ?? '');
  registry.addTools({
    listTools: () => [{
      id: 'send_qq',
      label: '发 QQ 消息',
      // 2026-11-14 复核 #8：原来 danger:false，等于模型可以不经确认向**任意会话题**发外部消息。
      // 外发是不可撤回的副作用，先按危险动作走确认；将来若要免确认，改成「收件人在白名单内」再放行。
      danger: true,
      desc: `给 QQ 发一条文字。写法 ${'[[run:send_qq|会话题|内容]]'}；白名单只有一个群时群号可省略，省略就发那个群，别反问用户是哪个群；要发私聊就显式写 qq:private:号。这是对外发消息，会让你先确认。`,
    }],
    runTool: async (id, args) => {
      if (id !== 'send_qq') return { ok: false, error: `没有这个工具：${id}` };
      const qqEntry = registry.get?.('qq');
      const allowGroups = (qqEntry?.instance?.config?.allowGroups ?? []).map(String);
      const list = (args ?? []).map((x) => String(x ?? '').trim()).filter(Boolean);
      // 2026-11-25 修正：原来这里只走 AstrBot（6185），那路没开就是死路 —— 用户让「群里发一句」
      // 就一直发不出去。改走 sendToQQ：NapCat 直连优先、AstrBot 兜底，白名单校验也在里面。
      // 参数两种写法都认：
      //   send_qq|群号|内容      → qq:group:<群号>（群号 9 位数字，或显式 qq:group:xxx）
      //   send_qq|内容           → 默认会话（defaultUmo / allowUsers[0]）
      let target = '';
      let text = '';
      const first = list[0] ?? '';
      const looksGroup = /^\d{5,}$/.test(first) || /^qq:group:/.test(first);
      const looksSession = /^(qq:(group|private):|大肥鱼:)/.test(first);
      if (list.length >= 2 && (looksGroup || looksSession)) {
        target = looksGroup && !first.startsWith('qq:') ? `qq:group:${first}` : first;
        text = list.slice(1).join(' ');
      } else {
        text = list.join(' ');
      }
      if (!text) return { ok: false, error: '内容是空的' };
      // 2026-11-29：白名单恰好一个群时，"群里发一句话"省略收件人 = 发那个群。
      // 以前省略走 defaultUmo（私聊），模型怕发错就先问「哪个群」——单群根本没得选。
      // 收件人仍由 sendToQQ 的白名单校验兜底，不会因此放宽到任意群。
      if (!target && allowGroups.length === 1) target = `qq:group:${allowGroups[0]}`;
      const umo = looksSession && list.length >= 2 ? first : defaultUmo;
      try {
        const r = await sendToQQ({ text, target, umo });
        return r?.ok ? { ok: true, stdout: `已发到 ${r.to ?? target ?? umo}：${text.slice(0, 60)}` } : { ok: false, error: r?.error ?? '发送失败' };
      } catch (err) {
        return { ok: false, error: `发送失败：${String(err?.message ?? err)}` };
      }
    },
  });

  // 2026-11-25：模型常把「当前对话对象」的 QQ 号（私聊号，在 allowUsers 里）当成群号填进来 ——
  // 私聊号和群号是两个命名空间。只有**一个**白名单群、且传来的号是已知私聊号时，纠正到那个群：
  // 仍严格落在 allowGroups 内（不放宽白名单、不猜新群），并留一条 warn 便于追溯。
  function resolveQqGroup(raw, allowGroups, allowUsers) {
    const id = String(raw ?? '').trim();
    if (allowGroups.includes(id)) return { id, corrected: false };
    if (allowUsers.includes(id) && allowGroups.length === 1) return { id: allowGroups[0], corrected: true };
    return { id, corrected: false };
  }

  // 2026-12-03：加 QQ 群白名单。只在确认后由能力工具 qq_allow_group / hub/qqAllowGroup 调用。
  // 三处一起写：配置内存（下次启动）、config 文件（持久化）、运行时实例（立即生效）。
  // 只增不删；不碰私聊白名单，也不会把 deny 策略悄悄改成 allow。
  async function allowQqGroup(rawId) {
    const id = String(rawId ?? '').trim().replace(/^qq:group:/i, '').trim();
    if (!/^\d{5,12}$/.test(id)) return { ok: false, error: '群号不对：要写 5–12 位数字，不能拿私聊号当群号' };

    config.adapters ??= {};
    config.adapters.qq ??= {};
    config.adapters.qq.config ??= {};
    const adapterGroups = Array.isArray(config.adapters.qq.config.allowGroups)
      ? config.adapters.qq.config.allowGroups.map(String)
      : [];
    config.adapters.qq.config.allowGroups = adapterGroups;

    config.qq ??= {};
    config.qq.groupPolicy ??= {};
    const gp = config.qq.groupPolicy;
    const mode = String(gp.mode ?? '').toLowerCase();
    if (mode === 'deny') return { ok: false, error: '群策略现在是 deny（所有群都不回），先关掉它再加白名单' };
    if (!mode) gp.mode = 'allow';
    const gpGroups = Array.isArray(gp.groups) ? gp.groups.map(String) : [];
    gp.groups = gpGroups;

    const inAdapter = adapterGroups.includes(id);
    const inPolicy = gpGroups.includes(id);
    if (!inAdapter) adapterGroups.push(id);
    if (!inPolicy) gpGroups.push(id);
    if (inAdapter && inPolicy) {
      return { ok: true, added: false, group: id, groups: [...adapterGroups], text: `群 ${id} 本来就在白名单里，没重复加` };
    }

    const cfgPath = path.join(root, 'config', 'hub.json');
    try { await copyFile(cfgPath, `${cfgPath}.bak-qq-allow`); } catch { /* 备份失败不挡主写入 */ }
    await store.writeJson(cfgPath, config);

    // 运行时热生效：QQ 直连、AstrBot 群策略、大脑提示词里的群号清单三处都补上。
    try { registry.get?.('qq')?.instance?.allowGroup?.(id); } catch { /* 没起 QQ 适配器也先落盘 */ }
    try { openai?.allowGroup?.(id); } catch { /* AstrBot 没开就算了 */ }
    try {
      const brainCfg = registry.get?.('brain')?.ctx?.config;
      if (brainCfg && Array.isArray(brainCfg.qqGroups) && !brainCfg.qqGroups.map(String).includes(id)) brainCfg.qqGroups.push(id);
    } catch { /* 大脑没起来不影响白名单 */ }
    bus.emitFromHub({ type: 'metric', payload: { id: 'qq.groups', label: 'QQ 群白名单', value: adapterGroups.join('、') || '无', level: 'ok' } });
    log.write('info', 'qq', `群白名单已加：${id}（配置与运行时都更新）`);
    return { ok: true, added: true, group: id, groups: [...adapterGroups], text: `群 ${id} 已加进白名单，已立即生效` };
  }

  // 发 QQ 语音：白名单校验 → TTS 合成 → 直连 NapCat 的 record 段。
  // 用 gsvi（中枢唯一实例）合成，不另起服务、不抢显存。
  async function runQqVoice(args) {
    const qqEntry = registry.get?.('qq');
    const online = qqEntry?.status === 'online' && (qqEntry?.instance?._sockets?.size ?? 0) > 0;
    if (!online) return { ok: false, error: 'QQ 直连没连上（NapCat 客户端没接到中枢）' };
    const allowGroups = (qqEntry?.instance?.config?.allowGroups ?? []).map(String);
    const allowUsers = (qqEntry?.instance?.config?.allowUsers ?? []).map(String);
    const list = (args ?? []).map((x) => String(x ?? '').trim()).filter(Boolean);
    const rawGroup = list.length >= 2 ? list[0] : (allowGroups.length === 1 ? allowGroups[0] : '');
    const resolved = resolveQqGroup(rawGroup, allowGroups, allowUsers);
    const groupId = resolved.id;
    if (resolved.corrected) log.write('warn', 'qq', `群号纠偏：传来的 ${rawGroup} 是私聊号，改发唯一白名单群 ${groupId}`);
    const text = list.length >= 2 ? list.slice(1).join(' ') : (list[0] ?? '');
    if (!groupId) return { ok: false, error: '没指定群号（可用的群不止一个，请写明群号）' };
    if (!allowGroups.includes(String(groupId))) {
      const hint = allowGroups.length ? `可用的群：${allowGroups.join('、')}。别去翻配置文件，直接用可用群号重试` : '没配白名单群';
      return { ok: false, error: `群号 ${groupId} 不在白名单（${hint}）` };
    }
    if (!text) return { ok: false, error: '没有要念的话' };
    let synth;
    // 上一句还在合成时排队等一会儿再发；以前直接报「合成失败：上一句还在合成」，
    // 群语音就悄悄没了（2026-11-25 真机日志里两次都是这么丢的）。
    try { synth = await ttsService.synth(text, { raw: true, maxChars: 500, wait: true, waitMs: 30000 }); }
    catch (err) { return { ok: false, error: `合成失败：${String(err?.message ?? err)}` }; }
    if (!synth?.ok) return { ok: false, error: `合成失败：${synth?.error ?? '未知'}` };
    const r = qqEntry.instance.sendVoice(`qq:group:${groupId}`, synth.abs);
    if (!r?.ok) return { ok: false, error: `发送失败：${r?.error ?? '未知'}` };
    return { ok: true, stdout: `语音已发到群 ${groupId}：${text.slice(0, 40)}${text.length > 40 ? '…' : ''}`, group: groupId, text };
  }
// §5.1-8：两条 QQ 通路二选一。真正会重复回复的是「NapCat 那边两条客户端都开着」，
// 不是「配置里 AstrBot 和直连适配器都 enabled」—— 后者是常态（切换要留着）。
// 所以这个判断挪到 napcatRoute 建好之后按实际通路来（见下面 enabledRoutes 那段）。
  const life = makeLife({
    config: config.life ?? {}, registry, bus, log, dataDir, goals, events: eventRing,
    // 2026-12-02：主动唤醒的「便签未完成」由头直接读中枢自己的便签本。
    memos,
    // 天气由 weather 适配器发成 metric 进状态缓存；这里只读，不自己出网。
    weatherText: () => {
      try {
        const rows = state.snapshot?.()?.weather?.metric ?? [];
        const rec = rows.find((m) => m.value?.id === 'env.weather.now' && !m.stale);
        const v = String(rec?.value?.value ?? '').trim();
        return v && !/失败/.test(v) ? v : '';
      } catch { return ''; }
    },
  });
const selfStatus = makeSelfStatus({ dataDir, log, emit: (e) => bus.emitFromAdapter('hub', e) });

  // —— 大脑模型的预设：DeepSeek / 本地 Ollama / 本地 LM Studio ——
  // 预设写在 config.adapters.brain.config.presets；当前用哪个存 data/settings.json（运行时，改起来不重启中枢）。
  const brainSpec = config.adapters?.brain;
  const brainPresets = brainSpec?.config?.presets ?? {};
  const presetName = (settings.get('brainPreset') || brainSpec?.config?.activePreset || '');
  function presetPatch(name) {
    const p = brainPresets[name];
    if (!p) throw new Error(`没有这个模型预设：${name}`);
    const patch = { baseUrl: p.baseUrl, model: p.model, apiKeyFile: p.apiKeyFile ?? '', noKey: p.noKey === true };
    if (p.maxTokens !== undefined) patch.maxTokens = Number(p.maxTokens) || 0;
    if (p.timeoutMs !== undefined) patch.timeoutMs = Number(p.timeoutMs) || 120000;
    // 2026-11-25：主备轮换。fallbacks 必须跟着预设走 —— 方舟的备用是方舟模型、
    // 复用方舟 key；DeepSeek/本地预设没配就没有，避免拿错密钥去请求别家的模型。
    // 不在这里透传的话，写在 presets.ark 里的备用永远到不了 brain adapter。
    if (Array.isArray(p.fallbacks)) patch.fallbacks = p.fallbacks.map((f) => ({ ...(f ?? {}) }));
    return patch;
  }
  if (presetName && brainPresets[presetName] && brainSpec) {
    brainSpec.config = { ...brainSpec.config, ...presetPatch(presetName) };
  }
  // 2026-11-25：把 QQ 真实群号喂给大脑提示词。注册表在下面 registry.load(config.adapters) 才建，
  // 这里改的就是加载用的那份 spec —— 切模型重启时 patch 合并也不会把它冲掉。
  if (brainSpec) {
    brainSpec.config.qqGroups = (config.adapters?.qq?.config?.allowGroups ?? []).map(String);
  }
  // 预设「连不连得上」：云端（有 key）只认密钥文件在不在；本地（noKey）探端口。
  // 2026-11-24：换模型循环切到本地没启动的 Ollama/LM Studio 会「切了却哑了」，跳过它们。
  async function presetReachableAsync(name) {
    const p = brainPresets[name];
    if (!p) return false;
    if (p.noKey === true) return await probeLocalPort(p.baseUrl);
    return !!p.apiKeyFile && existsSync(path.isAbsolute(p.apiKeyFile) ? p.apiKeyFile : path.join(ROOT, p.apiKeyFile));
  }

  // 换模型：写设置 → 重启 brain 适配器（复用 start 那条路，密钥/指标/历史都照旧）
  // 循环模式（没指定名字）会跳过连不上的预设；显式指定则尊重用户，即使连不上也切。
  async function switchBrain(name) {
    const names = Object.keys(brainPresets);
    if (!names.length) throw new Error('配置里没有模型预设（adapters.brain.config.presets）');
    let next = name && brainPresets[name] ? name : '';
    if (!next) {
      const cur = settings.get('brainPreset') || brainSpec?.config?.activePreset || '';
      const found = await nextReachablePreset(brainPresets, cur, presetReachableAsync);
      if (!found) throw new Error('没有连得上的模型预设（本地模型没启动？）');
      next = found;
    }
    await settings.set('brainPreset', next);
    await registry.restart('brain', presetPatch(next));
    const label = brainPresets[next].label ?? next;
    bus.emitFromHub({ type: 'notice', payload: { title: '大脑', text: `换成 ${label}（${brainPresets[next].model}）`, level: 'info' } });
    return { preset: next, label, model: brainPresets[next].model };
  }

  // —— QQ 通路切换（AstrBot 中转 ↔ 直连）、NapCat 不热加载配置，所以是硬切 ——
  const napcatRoute = makeNapcatRoute({ config: config.qq ?? {}, log });
  // 重复回复的真实条件：NapCat 里两条客户端同时 enable。只有一条就不会重复。
  {
    const on = await napcatRoute.enabledRoutes();
    if (on.length > 1) {
      log.warn('hub', `NapCat 里有 ${on.length} 条 QQ 通路同时开着（${on.join(' / ')}），会重复回话；建议只留一条`);
    }
  }
  const emitRoute = async () => {
    const r = await napcatRoute.current();
    bus.emitFromHub({
      type: 'metric',
      payload: {
        id: 'qq.route',
        label: 'QQ 通路',
        value: r ? (napcatRoute.routes[r]?.label ?? r) : '未知',
        level: r ? 'ok' : 'warn',
      },
    });
    return r;
  };
  async function switchQqRoute(name) {
    const names = Object.keys(napcatRoute.routes);
    const prev = await napcatRoute.current();
    const next = name && napcatRoute.routes[name] ? name : names[(names.indexOf(prev) + 1) % names.length];
    const r = await napcatRoute.switchTo(next);
    await settings.set('qqRoute', next);
    await emitRoute();
    bus.emitFromHub({ type: 'notice', payload: { title: 'QQ 通路', text: `切到 ${r.label ?? next}，正在重启 NapCat`, level: 'warn' } });
    return r;
  }

  // —— TTS 音色热切换（2026-11-25，信息卡「TTS 音色」设置行）——
  // 候选 = 当前引擎的可用音色：GSVI = models/v4/ 的 V4 训练模型 + V2 参考音克隆（api.py）；
  // Genie = V2 预置角色 + config.genie.references 的自定义参考音（共用中文底模）。
  // 每项带 group（模型版本/来源），壳在选项浮层里按它插分组小标题；顺序不动（引擎在上、音色在下）。
  // 切完写 settings（重启后仍生效），实例当场换，不重启中枢、不动 NapCat。
  const GENIE_ROLE_LABEL = { feibi: '菲比', mika: '未花', thirtyseven: '37' };
  // 2026-11-27 多音色：GSV-Lite 音色清单（与服务端同一份 voices.json）。
  // reference = 底模参考音克隆，lingxi-e10 = 自训音色；以后训的新音色加进 json 即可出现在菜单。
  let LITE_VOICES = {};
  const voicesJsonPath = path.join(root, 'vendor', 'gsvlite-models', 'voices.json');
  let LITE_VOICES_RAW = {};
  function reloadLiteVoices() {
    const next = {};
    let raw = {};
    try {
      raw = JSON.parse(readFileSync(voicesJsonPath, 'utf8'));
      for (const [id, v] of Object.entries(raw)) {
        if (id.startsWith('_') || !v || typeof v !== 'object') continue;
        next[id] = { label: v.label || id, group: v.group || 'V2 · 音色' };
      }
    } catch { /* 清单缺失：走老逻辑 */ }
    LITE_VOICES = next;
    LITE_VOICES_RAW = raw;
    return next;
  }
  reloadLiteVoices();   // 启动时装载；hub/addVoice 写完清单后再调一次即可热生效
  function voiceMeta(id) {
    if (ttsProvider !== 'genie' && LITE_VOICES[id]) {
      return { ...LITE_VOICES[id] };
    }
    if (!id || id === 'reference') {
      return { label: '参考音克隆', group: ttsProvider === 'genie' ? 'V2 · 自定义参考音' : 'V2 · 参考音克隆' };
    }
    if (ttsProvider === 'genie') {
      const isRef = Object.keys(config.genie?.references ?? {}).includes(id);
      return {
        label: GENIE_ROLE_LABEL[id] ?? id,
        group: isRef ? 'V2 · 自定义参考音' : 'V2 · 预置角色',
      };
    }
    const m = /-中文-(.+?)_/.exec(id) ?? /-(.+?)_/.exec(id);
    return { label: m ? m[1] : id, group: 'V4 · 训练模型音色' };
  }
  async function voiceOptions() {
    const models = await (ttsService?.listVoices?.() ?? Promise.resolve([]));
    if (ttsProvider === 'genie') {
      // Genie 没有 'reference' 这个音色（setVoice 会回落到默认角色），别硬塞一项假候选。
      return models.map((id) => ({ id, ...voiceMeta(id) }));
    }
    // 多音色：listVoices 现在返回音色 id（reference + 自训…），直接按它列，去重。
    // 引擎没返回清单时兜底一项 reference，别让菜单空着。
    const ids = [...new Set(models.length ? models : ['reference'])];
    return ids.map((id) => ({ id, ...voiceMeta(id) }));
  }
  async function switchVoice(id) {
    const next = String(id ?? '').trim() || 'reference';
    const found = (await voiceOptions()).find((o) => o.id === next);
    if (!found) throw new Error(`没有这个音色：${next}`);
    await settings.set('voiceModel', next === 'reference' ? '' : next);
    ttsService?.setVoice?.(next);
    bus.emitFromHub({ type: 'metric', payload: { id: 'voice.tone', label: '音色', value: found.label, level: 'ok' } });
    bus.emitFromHub({ type: 'notice', payload: { title: '音色', text: `换成 ${found.label}`, level: 'info' } });
    return { voice: next, label: found.label };
  }

  // 2026-12-03 添加音色：把用户选的本地权重复制进 gsvlite-models/<id>/，注册进 voices.json。
  // 三处内存态都要热刷新才生效：中枢 LITE_VOICES（菜单元信息）、GSVI liteVoiceIds/voiceRefs
  //（合成走哪套权重/参考音）、服务端 VOICES（Python，按 mtime 自行重载并补加载权重）。
  async function addVoice({ id, label, group, gpt, sovits, reference } = {}) {
    const safeId = String(id ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (!safeId) throw new Error('音色 id 不能为空（只用小写字母/数字/下划线/连字符）');
    if (safeId === 'reference') throw new Error('reference 是底模保留名，换个别的');
    const pick = (v) => String(v ?? '').trim();
    const gptSrc = pick(gpt), sovitsSrc = pick(sovits);
    if (!gptSrc || !sovitsSrc) throw new Error('缺 GPT 或 SoVITS 权重文件');
    const refSrc = pick(reference?.wav);
    if (!refSrc) throw new Error('缺参考音频 wav——没有它权重换了声音也不像');
    for (const [what, file] of [['GPT 权重', gptSrc], ['SoVITS 权重', sovitsSrc], ['参考音频', refSrc]]) {
      if (!existsSync(file)) throw new Error(`${what}不存在：${file}`);
    }
    const extOkay = (f, exts) => exts.includes(path.extname(f).toLowerCase());
    if (!extOkay(gptSrc, ['.ckpt', '.pth'])) throw new Error('GPT 权重要 .ckpt 或 .pth');
    if (!extOkay(sovitsSrc, ['.pth', '.ckpt'])) throw new Error('SoVITS 权重要 .pth 或 .ckpt');
    if (!extOkay(refSrc, ['.wav'])) throw new Error('参考音频要 .wav');

    const modelsDir = path.join(root, 'vendor', 'gsvlite-models');
    const dir = path.join(modelsDir, safeId);
    await mkdir(dir, { recursive: true });
    const gptRel = `${safeId}/${safeId}${path.extname(gptSrc).toLowerCase()}`;
    const sovitsRel = `${safeId}/${safeId}${path.extname(sovitsSrc).toLowerCase()}`;
    const refRel = `${safeId}/reference.wav`;
    await copyFile(gptSrc, path.join(modelsDir, gptRel));
    await copyFile(sovitsSrc, path.join(modelsDir, sovitsRel));
    await copyFile(refSrc, path.join(modelsDir, refRel));

    // 写清单：保留 _comment 与其他音色，写入前先重读磁盘（避免并发添加互相覆盖）。
    let raw = {};
    try { raw = JSON.parse(await readFile(voicesJsonPath, 'utf8')); } catch { /* 首次没有 */ }
    raw[safeId] = {
      label: pick(label) || safeId,
      group: pick(group) || 'V2 · 自定义导入',
      gpt: gptRel,
      sovits: sovitsRel,
      reference: {
        wav: refRel,
        promptText: pick(reference?.promptText),
        promptLanguage: pick(reference?.promptLanguage) || 'zh',
      },
    };
    await writeFile(voicesJsonPath, JSON.stringify(raw, null, 2) + '\n', 'utf8');

    // 热刷新三处内存态：失败不回滚文件（清单已落盘，重启也能恢复），但要把错误告诉用户。
    reloadLiteVoices();
    const reloaded = ttsService?.reloadVoices?.();
    if (reloaded && typeof reloaded.then === 'function') await reloaded;
    // 服务端按 mtime 自重载；若服务在跑，顺手发一次 /cache/reload 让固定句缓存也重建。
    try {
      const health = await ttsService?.health?.();
      const svcBase = health?.baseUrl || config.gsvi?.baseUrl || 'http://127.0.0.1:9880';
      if (health?.ok !== false) await fetch(`${String(svcBase).replace(/\/+$/, '')}/cache/reload`, { signal: AbortSignal.timeout(3000) });
    } catch { /* 服务没起/不支持，下次合成会按 mtime 自重载 */ }

    const switched = await switchVoice(safeId);
    log?.info?.('tts', `添加音色 ${safeId}：${gptRel} + ${sovitsRel} + ${refRel}`);
    return { ...switched, id: safeId };
  }

  // 2026-12-04 删除音色：面板里所有音色都能删（含底模/自训/社区/自定义）。
  // 唐语歌 19 场景共用一套权重：删主线时级联删它下面 hiddenInMenu 的场景，
  // 否则会留下指向已删权重的一堆坏条目。删除前把条目原样写进 voices.removed.json 留底。
  // 权重目录一起删，不可逆，壳侧走危险动作确认条；能力策略也锁成必须确认。
  async function deleteVoice(rawId) {
    const id = String(rawId ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (!id) throw new Error('音色 id 不能为空');

    let raw = {};
    try { raw = JSON.parse(await readFile(voicesJsonPath, 'utf8')); }
    catch { throw new Error('音色清单读不到'); }
    const item = raw[id];
    if (!item || typeof item !== 'object') throw new Error(`没有这个音色：${id}`);
    const label = String(item.label || id);

    // 级联只往下走：删主线带走挂在它下面的隐藏场景；删单个隐藏场景不动主线。
    const s = (v) => String(v ?? '').trim();
    const dependents = item.hiddenInMenu ? [] : Object.entries(raw)
      .filter(([k, v]) => k !== id && v && v.hiddenInMenu &&
        s(v.gpt) === s(item.gpt) && s(v.sovits) === s(item.sovits))
      .map(([k]) => k);
    const toDelete = [id, ...dependents];

    // 至少留一个可见音色，全删了灵溪就没嗓子说话。
    const remaining = Object.keys(raw).filter((k) =>
      !toDelete.includes(k) && !k.startsWith('_') && !raw[k]?.hiddenInMenu && raw[k]?.gpt && raw[k]?.sovits);
    if (!remaining.length) throw new Error('至少保留一个音色，否则灵溪没法说话');

    // 留底：自训权重删了就真没了，先把条目存进备份文件（不影响服务端加载）。
    const backupPath = path.join(root, 'vendor', 'gsvlite-models', 'voices.removed.json');
    let backup = {};
    try { backup = JSON.parse(await readFile(backupPath, 'utf8')); } catch { /* 首次删除 */ }
    const stamp = new Date().toISOString();
    for (const k of toDelete) backup[k] = { ...raw[k], _removedAt: stamp };
    await writeFile(backupPath, JSON.stringify(backup, null, 2) + '\n', 'utf8');

    for (const k of toDelete) delete raw[k];
    await writeFile(voicesJsonPath, JSON.stringify(raw, null, 2) + '\n', 'utf8');

    // 权重目录整删：addVoice 约定目录名 = id。若还有别的音色引用同目录（共用权重），
    // 只删清单不动目录。底模 gsv-v2final-pretrained 目录名不等于 reference，天然不会被误删。
    const pointsAt = (p) => s(p).replace(/\\/g, '/').split('/')[0] === id;
    const stillUsed = Object.keys(raw).some((k) => {
      const v = raw[k];
      if (!v || typeof v !== 'object') return false;
      return pointsAt(v.gpt) || pointsAt(v.sovits);
    });
    if (!stillUsed) {
      try {
        await rm(path.join(root, 'vendor', 'gsvlite-models', id), { recursive: true, force: true });
      } catch (e) {
        log?.warn?.('tts', `删音色目录失败 ${id}：${String(e?.message ?? e)}`);
      }
    }

    // 热刷新：中枢 LITE_VOICES / GSVI 权重与参考音 / Python 服务端缓存。
    reloadLiteVoices();
    const reloaded = ttsService?.reloadVoices?.();
    if (reloaded && typeof reloaded.then === 'function') await reloaded;
    try {
      const health = await ttsService?.health?.();
      const svcBase = health?.baseUrl || config.gsvi?.baseUrl || 'http://127.0.0.1:9880';
      if (health?.ok !== false) await fetch(`${String(svcBase).replace(/\/+$/, '')}/cache/reload`, { signal: AbortSignal.timeout(3000) });
    } catch { /* 服务没起/不支持，下次合成会按 mtime 自重载 */ }

    // 删的是当前在用的音色 → 回退到剩下的第一个，不再写死 reference（它可能也被删了）。
    const active = String(ttsService?.info?.()?.voice ?? '').trim();
    const saved = String(settings.get('voiceModel') ?? '').trim();
    const opts = await voiceOptions();
    let current = null;
    if (toDelete.includes(active) || toDelete.includes(saved)) {
      const fallback = opts[0]?.id;
      if (fallback) {
        const r = await switchVoice(fallback);
        current = r?.voice ?? fallback;
      }
    }
    const curId = current ?? (active && opts.some((o) => o.id === active) ? active : saved);
    const suffix = dependents.length ? `（含 ${dependents.length} 个自动场景）` : '';
    bus.emitFromHub({ type: 'metric', payload: { id: 'voice.voices', label: '音色列表', value: JSON.stringify(opts), level: 'ok' } });
    bus.emitFromHub({ type: 'metric', payload: { id: 'voice.tone', label: '音色', value: opts.find((o) => o.id === curId)?.label ?? curId, level: 'ok' } });
    bus.emitFromHub({ type: 'notice', payload: { title: '音色', text: `已删除「${label}」${suffix}`, level: 'warn' } });
    log?.info?.('tts', `删除音色 ${id}（${label}）${suffix}`);
    return { ok: true, id, label, deleted: toDelete, voice: curId, text: `音色「${label}」${suffix}已删除` };
  }

  // —— TTS 引擎热切换（2026-11-26，信息卡「语音引擎」设置行）——
  // gsvi = 原来的 V4 音色/CUDA；genie = CPU 轻量引擎。两套都在内存里，切的时候
  // 把闲着那套的服务收掉（GSVI 占显存、Genie 占端口），别两边都常驻。
  // 写 settings 记忆，重启后按它开机；config.tts.provider 只当首次默认值。
  const TTS_ENGINE_LABEL = { gsvi: 'GSVI · 原音色', genie: 'Genie · 轻量' };
  async function switchTtsProvider(name) {
    const next = String(name ?? '').trim().toLowerCase();
    if (!['gsvi', 'genie'].includes(next)) throw new Error(`没有这个语音引擎：${next || '(空)'}`);
    if (next === 'genie' && config.genie?.enabled === false) throw new Error('Genie 语音系统已归档，不能再切换过去');
    await settings.set('ttsProvider', next);
    ttsProvider = next;
    if (!ttsRouter) {
      // 测试注入了假服务：记下选择、发指标，但没有真引擎可切
      bus.emitFromHub({ type: 'metric', payload: { id: 'voice.engine', label: '语音引擎', value: TTS_ENGINE_LABEL[next], level: 'ok' } });
      return { provider: next, label: TTS_ENGINE_LABEL[next] };
    }
    const prev = ttsRouter.current;
    if (prev !== next) {
      try { ttsEngines?.[prev]?.stopService?.(`切到 ${TTS_ENGINE_LABEL[next]}`); } catch { /* 已经关了 */ }
      ttsRouter.select(next);
      // 音色按新引擎重套：GSVI 记的模型名在 Genie 里不存在，就回 Genie 默认角色
      const saved = settings.get('voiceModel') || 'reference';
      const voices = await (ttsService.listVoices?.() ?? Promise.resolve([]));
      ttsService.setVoice?.(voices.includes(saved) ? saved : 'reference');
      // 音色列表/当前值按新引擎立刻重发：浮层里的 V2/V4 分组不该等 20s 定时刷新。
      try {
        const opts = await voiceOptions();
        const active = String(ttsService?.info?.()?.voice ?? '').trim();
        const cur = active && opts.some((o) => o.id === active) ? active : (voices.includes(saved) ? saved : 'reference');
        bus.emitFromHub({ type: 'metric', payload: { id: 'voice.voices', label: '音色列表', value: JSON.stringify(opts), level: 'ok' } });
        bus.emitFromHub({ type: 'metric', payload: { id: 'voice.tone', label: '音色', value: opts.find((o) => o.id === cur)?.label ?? cur, level: 'ok' } });
      } catch { /* 目录暂时读不到就算了，定时刷新会补上 */ }
      // 预热异步，别卡住切面
      setImmediate(() => {
        Promise.resolve(ttsService.warm?.()).then((ok) => {
          if (ok) log.info('tts', `${TTS_ENGINE_LABEL[next]} 已预热`);
          else log.warn('tts', `${TTS_ENGINE_LABEL[next]} 预热未完成，首次合成会再试`);
        }).catch((err) => log.warn('tts', `${TTS_ENGINE_LABEL[next]} 预热异常：${String(err?.message ?? err)}`));
      });
    }
    bus.emitFromHub({ type: 'metric', payload: { id: 'voice.engine', label: '语音引擎', value: TTS_ENGINE_LABEL[next], level: 'ok' } });
    try { emitVoiceImpl(); } catch { /* 指标刷新失败不影响切换 */ }
    bus.emitFromHub({ type: 'notice', payload: { title: '语音引擎', text: `换成 ${TTS_ENGINE_LABEL[next]}`, level: 'info' } });
    return { provider: next, label: TTS_ENGINE_LABEL[next] };
  }

  // 「她说一句到 QQ」的唯一出口（V2 T2.3b）：直连优先、AstrBot 兜底。
  // 从 life.js 搬过来 —— 那边原来直接读 qq.instance._sockets 和 config.allowUsers，
  // 绕开了适配器契约，也不进审计（2026-11-14 复核 #6）。
  async function sendToQQ({ text = '', target = '', umo = '' } = {}) {
    const t = String(text ?? '').trim();
    if (!t) return { ok: false, error: '内容是空的' };
    const qqEntry = registry.get?.('qq');
    const qqOnline = qqEntry?.status === 'online' && (qqEntry?.instance?._sockets?.size ?? 0) > 0;
    // 收件人白名单：显式 target 只能指向 allowUsers / allowGroups 里的人或群。
    // 以前这里直接采信 `qq:private:<任意id>` —— 与 send_qq（danger:true、要确认）口径不一致（2026-11-15 审核抓到）。
    const allowUsers = (qqEntry?.instance?.config?.allowUsers ?? []).map(String);
    const allowGroups = (qqEntry?.instance?.config?.allowGroups ?? []).map(String);
    let m = /^qq:(private|group):(.+)$/.exec(String(target ?? ''));
    let directTarget = String(target ?? '');
    let isDirectTarget = !!m;
    if (m && m[1] === 'group' && allowUsers.includes(m[2]) && !allowGroups.includes(m[2])) {
      // 2026-11-25 复核修：这里**不替人改收件人**。改收件人是 qq_voice 的做法（那个工具本来就只能发群），
      // 这条通路既能发私聊也能发群 —— 把「本该私聊的话」静默改投到群里，比发失败严重得多。
      // 所以只记一条 warn，然后照白名单拒掉，让说话的人把目标重说一遍。
      log.write('warn', 'qq', `收件人把私聊号当成了群号：${m[2]}（可用群：${allowGroups.join('、') || '无'}）`);
    }
    if (m) {
      const okTarget = m[1] === 'private' ? allowUsers.includes(m[2]) : allowGroups.includes(m[2]);
      if (!okTarget) return { ok: false, error: `收件人不在白名单：${directTarget}` };
    }
    if (qqOnline && qqEntry?.instance?.sendText) {
      const to = isDirectTarget
        ? directTarget
        : (allowUsers[0] ? `qq:private:${allowUsers[0]}` : '');
      if (to) {
        const r = qqEntry.instance.sendText(to, t);
        if (r?.ok) return { ok: true, via: 'qq', to };
        log?.write?.('warn', 'hub', `直连没发出去（${r?.error}），改用 AstrBot`);
      }
    }
    if (astrbotSend) {
      // 2026-11-25 复核修：调用方给的 qq:private:/qq:group: 要带到 AstrBot 的 umo 上，
      // 不能一律退回 defaultUmo —— 那会把「发群」变成「发私聊」（收件人整个换了）。
      const prefix = '大肥鱼:';
      let to = String(umo || '').startsWith(prefix) ? String(umo) : '';
      if (!to && isDirectTarget && m) to = `${prefix}${m[1] === 'group' ? 'GroupMessage' : 'FriendMessage'}:${m[2]}`;
      if (!to) to = config.astrbotSend?.defaultUmo || `${prefix}FriendMessage:${allowUsers[0] ?? ''}`;
      const r = await astrbotSend.send({ umo: to, text: t });
      return r?.ok ? { ok: true, via: 'astrbot', to } : { ok: false, error: r?.error ?? 'AstrBot 发送失败' };
    }
    return { ok: false, error: 'QQ 没连上，也没配 AstrBot' };
  }

  // Phase 6：浏览器只读（默认不连；启停动作由中枢内建，适配器没加载也能调）
  const browser = makeBrowserManager({
    log, permissions, observations: observationGateway,
    isFullAccess,
    defaultPort: Number(config.adapters?.browser?.config?.port) || 9222,
  });
  // 2026-12-04 浏览器统一门面：CDP / Fetch / 桌面截图三条手段收进一个接口。
  // 三个实例的所有权不挪（actions.js 仍通过 setBrowser / attachSenses 持有原实例）；
  // 门面只做薄封装 + 按参数形态路由，后端自己的授权闸门一道不省。
  const browserBackend = makeBrowserBackend({ cdp: browser, fetch: webFetch, desktop, log });
  const actions = new ActionManager({
    bus, registry, log, actionsFile: path.join(dataDir, 'actions.jsonl'), qq, life, settings,
    config,   // featureManifest 读 config 开关实际值（hub/features / hub/capabilities 的 locked）
    switchBrain, brainPresets, switchQqRoute, switchVoice, switchTtsProvider, addVoice, deleteVoice, allowQqGroup, speaker: { sendToQQ },
    codeSession,
    filesMode: filesModeCtl,
    capabilityPolicy: capabilityPolicyCtl,
    raidCompanion,
    playCompanion,
    fullAccess: isFullAccess,
    // V2 T3：观察治理交给 ActionManager —— 授权/撤销/接受候选都由动作走，才有审计
    governance: {
      permissions, observations, candidates,
      goals,   // V2 T4.3：目标域（中枢动作要读写它）
      memoryAdd: async (text, { source } = {}) => {
        const b = registry.get('brain');
        if (!b?.instance?.onAction) throw new Error('大脑没接上，先不写记忆');
        // 出处要随写入带走（M1 同刀修复：观察候选确认后曾丢 source 落成 interaction）
        const payload = { text };
        if (source) payload.source = source;
        return b.instance.onAction({ id: 'memory.add', payload });
      },
    },
  });
  actions.setBrowser(browser);

  // 2026-11-25：把第③步的 auto 标记接进执行器。
  // 走的是 ActionManager.execTool —— 与模型 [[run:...]] 同一条审计/幂等/审批链；
  // 只有 decision.auto 的低风险提议会被自动领走，高风险与 ask/deny 工具过不来。
  const forecastExecutor = createForecastExecutor({
    forecaster, actions, bus, config,
    log: (level, msg) => { try { (log[level] ?? log.info).call(log, 'forecast', msg); } catch { /* 忽略 */ } },
  });

  // 2026-11-24（他要的）：开机默认连一次回环 CDP，不用在盘上点「连浏览器」。
  // 不走 danger 确认 —— 那层挡的是「临时点一下」，这里的默认连接是他写在配置里的决定。
  // 浏览器没开调试口是常态：连不上只记 warn，不拖住启动。
  if (config.adapters?.browser?.config?.autoConnect === true) {
    setTimeout(() => {
      browser.start()
        .then((s) => log.info('hub', `浏览器默认连接成功（127.0.0.1:${s?.port ?? ''}）`))
        .catch((e) => log.warn('hub', '浏览器默认连接失败（浏览器没带 --remote-debugging-port 启动？）', { error: String(e?.message ?? e) }))
        .finally(() => actions.setBrowser(browser));   // 失败也要把灯刷对
    }, 3000).unref?.();
  }
  actions.attachSenses({ asr, vision, desktop, stopSpeaking: () => gateway.broadcastControl({ t: 'tts.stop' }) });
  life.attachActions?.(actions);   // 主动消息从此走 hub/proactiveSay 这条动作
  await emitRoute();   // 开机先把「QQ 走哪条」挂成指标，盘上「QQ 通路」那格读它
  // X21：信息面板的「模型 / 语音 / 桌面权限」——壳可能晚于开机才连上，
  // 所以开机发一次、每 20 秒再发一次（指标很小，不心疼）。
  const emitUiMetrics = () => {
    try {
      const model = String(config.adapters?.brain?.config?.model ?? '—');
      bus.emitFromHub({ type: 'metric', payload: { id: 'brain.model', label: '模型', value: model, level: 'ok' } });
    } catch { /* 忽略 */ }
    // 语音格（voice.impl）挪到 emitSettingMetrics —— 那里 ttsProvider 已初始化，
    // 这里首次调用时它还在 TDZ，读了会抛错被吞、指标根本发不出去。
    try {
      const deskOn = config.desktop?.enabled !== false;
      bus.emitFromHub({ type: 'metric', payload: { id: 'desktop', label: '桌面权限', value: deskOn ? '开' : '关', level: deskOn ? 'ok' : 'off' } });
    } catch { /* 忽略 */ }
  };
  emitUiMetrics();
  setInterval(emitUiMetrics, 20_000).unref?.();
  await actions.load();
  // B2：每日备份 + 保留策略。备份只认 data/ 里的「身份数据」，logs/ 与 runtime.json 不进快照。
  // 首次延后 2 分钟跑（别和启动时的适配器加载抢 IO），之后每 24 小时一次；失败只记 warn，不阻塞。
  const backup = makeBackup({
    dataDir, store, log,
    retention: Number(config.backup?.retention) || 7,
    screenshotDays: Number(config.backup?.screenshotDays) || 7,
  });
  const backupTimer = setTimeout(() => {
    backup.run({ label: 'daily' }).catch((err) => log.write('warn', 'backup', `每日备份失败：${String(err?.message ?? err)}`));
  }, 120_000);
  backupTimer.unref?.();
  const backupEvery = setInterval(() => {
    backup.run({ label: 'daily' }).catch((err) => log.write('warn', 'backup', `每日备份失败：${String(err?.message ?? err)}`));
  }, 24 * 3600 * 1000);
  backupEvery.unref?.();
  // 开机把「群对话」状态挂成指标，卡片/菜单里能看见（S 类项读它）
  bus.emitFromHub({
    type: 'metric',
    payload: {
      id: 'qq.groupChat', label: '群对话',
      value: settings.get('qqGroupChat') ? '开' : '关',
      level: settings.get('qqGroupChat') ? 'ok' : 'off',
    },
  });
  registry.actions = actions;   // 适配器经 ctx.execTool 走同一套动作治理（Gate 2）
  // 瓣表要在建注册表之前就定，适配器的菜单项得按它校验
  // 有了「容器」之后，合法类别 = 所有容器 accepts 的并集（一个容器可以接多个类别）
  registry.petalIds = new Set(menu.containers.flatMap((c) => c.accepts));
  // §2.8 主路径：壳 spawn 中枢时用 HUB_TOKEN 注入，壳读自己的 env，无需发现机制
  const token = opts.token ?? process.env.HUB_TOKEN ?? randomBytes(24).toString('base64url');
  const port = opts.port ?? Number(process.env.HUB_PORT || config.port || 0);

  // 2026-12-01 外部节点：AstrBot/NapCat 探活后写进 health.json 供星图当星体显示。
  // 默认探（有 QQ 链路的机器都有这俩服务）；config.externalNodes=false 可关。
  const externalNodes = config.externalNodes === false ? null
    : { ...DEFAULT_EXTERNAL_NODES, ...(config.externalNodes ?? {}) };
  const gateway = new Gateway({
    port, token, bus, state, registry, actions, log, dataDir, memos, menu,
    externalNodes,
    diag: () => buildDiag({ registry, bus, log, memos, dataDir }),
    outputFilter: {
      reload: () => outputFilter.reload(),
      stats: () => outputFilter.stats(),
    },
    // V2 #5：壳的「目标 / 授权 / 待确认推断 / 浏览器只读态」只读视图。
    // 这里给的是当下的快照，不缓存：他点开面板时看到的就是这一刻的账。
    governanceView: () => ({
      goals: goals.list({ includeTerminal: true }).slice(0, 40),
      capabilities: listCapabilities(),
      grants: permissions.list({ includeExpired: false }),
      candidates: candidates.list(),
      observationCount: observations.list().length,
      browser: browser.status(),
      // 2026-12-04 三后端统一状态：CDP/Fetch/桌面谁在线、每条统一动作当前走哪条路（诊断用）。
      // 保留上面的 browser 字段给老壳，不破坏兼容。
      browserBackend: browserBackend.status(),
      // 上限也一起给壳：授权时它要能说清「最多 30 分钟」（M2 的 high 敏夹取在策略层，壳只做提示）
      grantLimits: { maxTtlMs: 24 * 3600 * 1000, highMaxTtlMs: 30 * 60 * 1000 },
    }),
  });

  // 2026-11-24：合成语音存文件 —— 文件名只认安全字符，输出钉死在桌面目录，
  // 不接受模型给的路径（防 ../../ 写到工作区外）。GSVI 先合成到它自己的 voice-dyn，再复制到桌面。
  // 桌面目录要解析「用户真正看到的那个」：Windows 上常被 OneDrive 重定向，
  // 直接拼 homedir/Desktop 会落到旧的空文件夹，文件「合成成功了却看不见」。
  const desktopDir = opts.voiceOutDir ?? resolveDesktopDir();
  function safeVoiceName(raw) {
    const base = String(raw ?? '').trim().replace(/\.(wav|mp3)$/i, '');
    const clean = base.replace(/[^\w\u4e00-\u9fff\-]/g, '_').slice(0, 80).replace(/^_+|_+$/g, '');
    return `${clean || `灵溪语音-${Date.now()}`}.wav`;
  }

  const holder = opts.skipLock ? null : await acquireLock(lockFile, startedAt);
  if (holder) {
    log.error('hub', `中枢已在跑 (pid ${holder})，本次退出`);
    log.close();
    const err = new Error(`hub already running (pid ${holder})`);
    err.code = 'ELOCKED';
    throw err;
  }

  await gateway.start();
  gateway.onBye = () => { shutdown(0, 'bye').catch(() => {}); };

  // 外部喊话入口（DSH 插件等）：绑 127.0.0.1，用中枢 token 校验
  let notifySrv = null;
  // 本地 TTS 服务：中枢只给下游**一个稳定引用**（notify 的 speak / tts 适配器共用）。
  // 2026-11-26：两套引擎并存（GSVI 原音色 / Genie 轻量 CPU），ttsRouter 是可热切的外壳，
  // 切换只换委托目标，不换引用——适配器抓着 ctx.services.tts 不放，换引用等于没切。
  // 开机引擎 = settings.ttsProvider（用户切过就记住）> config.tts.provider > gsvi。
  // 测试可以经 opts.services.tts 塞一个假的（不建路由、不拉真服务、不预热）。
  const configuredRaw = String(config.tts?.provider ?? 'gsvi').toLowerCase() === 'genie' ? 'genie' : 'gsvi';
  const configuredProvider = configuredRaw === 'genie' && config.genie?.enabled === false ? 'gsvi' : configuredRaw;
  const savedProvider = String(settings.get('ttsProvider') ?? '').trim().toLowerCase();
  // Genie 已归档：就算设置里还留着 genie，开机也回到 GSVI，别拉起不存在的桥。
  const genieAvailable = config.genie?.enabled !== false;
  const initialProvider = savedProvider === 'genie' && !genieAvailable
    ? 'gsvi'
    : (['gsvi', 'genie'].includes(savedProvider) ? savedProvider : configuredProvider);
  let ttsRouter = null;
  let ttsEngines = null;
  let ttsProvider = initialProvider;
  let ttsService;
  if (opts.services?.tts) {
    ttsService = opts.services.tts;
  } else {
    ttsEngines = {
      gsvi: createGsvi({ config: config.gsvi, appRoot: root, log }),
      genie: createGenie({ config: config.genie, appRoot: root, log }),
    };
    ttsRouter = createTtsRouter({ providers: ttsEngines, initial: initialProvider });
    ttsService = ttsRouter.service;
  }
  log?.info?.('tts', `TTS provider: ${ttsProvider}${ttsRouter ? '（可热切）' : ''}`);
  registry.setServices({ ...(opts.services ?? {}), tts: ttsService });
  // 重启后恢复上次选的音色（settings 空串 = 参考音克隆，与默认一致）。
  // 2026-11-25 复核修：先核对这个名字还在不在 models/v4 里 —— 目录改名/删模型后不能带着废名去合成。
  (async () => {
    const saved = settings.get('voiceModel') || 'reference';
    if (saved === 'reference') { ttsService?.setVoice?.('reference'); return; }
    const voices = await (ttsService?.listVoices?.() ?? Promise.resolve([]));
    if (voices.includes(saved)) { ttsService?.setVoice?.(saved); return; }
    log.warn('tts', `上次选的音色「${saved}」在可用音色里找不到了，先回默认音色`);
    ttsService?.setVoice?.('reference');
    try { await settings.set('voiceModel', ''); } catch { /* 存不下不影响这次启动 */ }
  })();

  // 2026-11-26：启动时预热 GSVI，别等第一次说话才拉模型。
  // 原来是懒加载——重启后第一句要干等约 10s 服务才在线，用户以为卡住了；
  // 预热只是把加载挪到开机，服务本来一开口也会常驻，不会多占显存。
  // 异步、不阻塞中枢就绪；失败了也不影响真要合成时再试。
  // 测试注入假服务时不预热（否则会多算一次 warm，也白拉假进程）。
  if (!opts.services?.tts) {
    setImmediate(() => {
      // 2026-11-26 复核修：游戏态下预热必然失败，那不是故障，别记 warn（也别让晚到的日志
      // 在中枢关掉之后再去开日志流）。
      if (isGameOn()) return log.info('tts', '打游戏模式开着，跳过预热（语音不拉起）');
      Promise.resolve(ttsService?.warm?.()).then((ok) => {
        if (ok) log.info('tts', `${ttsProvider} 已预热，开口不用等服务`);
        else if (isGameOn()) log.info('tts', '打游戏模式开着，跳过预热（语音不拉起）');
        else log.warn('tts', `${ttsProvider} 预热未完成，首次合成会再试`);
      }).catch((err) => log.warn('tts', `${ttsProvider} 预热异常：${String(err?.message ?? err)}`));
    });
  }

  // 信息卡两格：voice.impl（参考音 / Genie）、voice.model（GSVI 模型音色）。
  // GSVI 本来就是两套服务：api.py 参考音克隆（baseUrl）+ gsvi.py 模型音色（modelService），
  // 分成两格各显一个端口，比挤成一格 `9881/9880` 清楚。Genie 没有模型音色，第二格隐藏。
  const portOf = (url) => { try { return new URL(String(url ?? '')).port; } catch { return ''; } };
  const emitVoiceImpl = () => {
    if (ttsProvider === 'genie') {
      const port = portOf(config.genie?.baseUrl);
      bus.emitFromHub({
        type: 'metric',
        payload: {
          id: 'voice.impl', label: `Genie-TTS（CPU 轻量）${port ? ` · ${port}` : ''}`,
          value: port ? `Genie ${port}` : 'Genie · 轻量', level: 'ok',
        },
      });
      // Genie 没有模型音色这套服务：不发指标，UI 的引擎专属格见不到值就自己收起。
      // bus 的 metric payload 有严格 schema，不能塞 hidden 之类的自定义字段。
    } else {
      const tc = config.adapters?.tts?.config ?? {};
      const p1 = portOf(tc.baseUrl) || portOf(config.gsvi?.baseUrl);   // api.py 参考音
      const p2 = portOf(config.gsvi?.modelService?.baseUrl);           // gsvi.py 模型音色
      // 2026-11-26：V4 已归档，配置里 enabled=false 但 baseUrl 还留着 9880。
      // 只读端口会把关掉的服务显示成正常态，必须看 enabled。
      // 禁用时干脆不发 voice.model：UI 的引擎专属格没指标就整格收起（和 Genie 一致），
      // 不再发占位文案。壳重连时会 clear 旧指标，不会留残影。
      const msOn = config.gsvi?.modelService?.enabled !== false;
      bus.emitFromHub({
        type: 'metric',
        payload: {
          id: 'voice.impl', label: `参考音克隆 api.py${p1 ? ` · ${p1}` : ''}`,
          value: p1 || '—', level: 'ok',
        },
      });
      if (!msOn) return;
      bus.emitFromHub({
        type: 'metric',
        payload: {
          id: 'voice.model',
          label: `模型音色 gsvi.py${p2 ? ` · ${p2}` : ''}`,
          value: p2 || '—',
          level: p2 ? 'ok' : 'off',
        },
      });
    }
  };
  emitVoiceImpl();

  // 信息卡三组设置行的候选/当前值：模型预设、QQ 通路已在 emitRoute 里发，音色这里补。
  // 壳可能晚于开机连上，所以和 emitUiMetrics 一样定时重发。
  const emitSettingMetrics = async () => {
    try {
      const presets = Object.entries(brainPresets).map(([id, p]) => ({ id, label: p.label ?? id, model: p.model ?? '' }));
      bus.emitFromHub({ type: 'metric', payload: { id: 'brain.presets', label: '模型预设', value: JSON.stringify(presets), level: 'ok' } });
      const curPreset = settings.get('brainPreset') || brainSpec?.config?.activePreset || '';
      bus.emitFromHub({ type: 'metric', payload: { id: 'brain.preset', label: '当前模型预设', value: curPreset, level: 'ok' } });
    } catch { /* 元数据坏了也不影响说话 */ }
    try {
      const opts = await voiceOptions();
      const saved = settings.get('voiceModel') || 'reference';
      // 当前音色以引擎实际挂着的为准：settings 里存的是上次选的名字，
      // 切引擎后那个名字可能不适用（Genie 没有 reference），旧值会显示成「参考音克隆」。
      const active = String(ttsService?.info?.()?.voice ?? '').trim();
      const cur = active && opts.some((o) => o.id === active) ? active : saved;
      bus.emitFromHub({ type: 'metric', payload: { id: 'voice.voices', label: '音色列表', value: JSON.stringify(opts), level: 'ok' } });
      bus.emitFromHub({ type: 'metric', payload: { id: 'voice.tone', label: '音色', value: opts.find((o) => o.id === cur)?.label ?? cur, level: 'ok' } });
      bus.emitFromHub({ type: 'metric', payload: { id: 'voice.engine', label: '语音引擎', value: TTS_ENGINE_LABEL[ttsProvider] ?? ttsProvider, level: 'ok' } });
      emitVoiceImpl();
    } catch { /* 目录读不到就只显示当前值 */ }
  };
  emitSettingMetrics().catch(() => {});
  setInterval(() => { emitSettingMetrics().catch(() => {}); }, 20_000).unref?.();
  // 打游戏模式：状态落盘，跨中枢重启仍然生效；控制走 8763 /game，不动中枢进程。
  // 外部 kill 中枢会被壳记成崩溃（10 分钟 5 次熔断），且新中枢启动预热又拉回 9882。
  initGameState(dataDir, log);
  const gameCtl = {
    status: () => gameState(),
    on: async () => {
      const st = setGameOn(true);
      try { await ttsService?.stopService?.('打游戏模式'); } catch { /* 本来就没起来 */ }
      bus.emitFromHub({ type: 'notice', payload: { title: '灵溪', text: '打游戏模式：语音已卸下，显存让给游戏', level: 'info', quiet: true } });
      log.info('game', '打游戏模式开启，语音已卸下');
      return st;
    },
    off: () => {
      const st = setGameOn(false);
      // 预热要几十秒，先回请求；好了再弹通知。CLI 自己轮询 /api ready 判断完成。
      Promise.resolve(ttsService?.warm?.()).then((ok) => {
        bus.emitFromHub({
          type: 'notice',
          payload: { title: '灵溪', text: ok ? '语音装回来了，又能出声了' : '语音没起来，稍后再试', level: ok ? 'info' : 'warn', quiet: true },
        });
        log.info('game', `打游戏模式关闭，语音${ok ? '已装回' : '装回失败'}`);
      }).catch(() => {});
      return st;
    },
  };
  if (config.notify?.enabled !== false) {
    try {
      notifySrv = await startNotify({
        port: Number(config.notify?.port) || 8763,
        token,
        bus,
        log,
        tts: ttsService,
        game: gameCtl,
      });
    } catch (err) {
      log.warn('notify', `通知入口起不来：${String(err?.message ?? err)}`);
    }
  }

  // §2.8 兜底路径：用户独立启动中枢时，壳靠这个文件发现端口和 token，并校验 pid 还活着。
  // 照工作台 server.json 的现成规范：启动时写、退出时删。
  const runtimeFile = path.join(dataDir, 'runtime.json');
  // 只有「独占运行」的实例才写 runtime.json；临时实例（diag/测试，skipLock）不写，
  // 否则会把正在跑的中枢的 runtime.json 覆盖掉，壳就找不到端口了。
  if (!opts.skipLock) {
    await writeFile(runtimeFile, JSON.stringify({ port: gateway.port, token, pid: process.pid, startedAt }, null, 2));
  }

  // V2 T3：适配器加载之前把治理三件套挂上 —— 观察类适配器在 start() 里就要能 check 权限
  registry.setGovernance({
    permissions: { check: (q) => permissions.check(q), list: () => permissions.list() },
    // X11：任务授权（「这一件事」开/关）；只给适配器 open/tick/close，不给 grant 本身
    guiSession,
    // 2026-11-20：MCP 给适配器只读门面（看工具目录 / 调一次），起停归中枢
    mcp: { names: () => mcp.names(), prompt: () => mcp.prompt(), listAll: () => mcp.listAll(), call: (s2, t, a2) => mcp.call(s2, t, a2) },
    // 2026-11-21：网页别名（dsh / 冒险岛 …）—— 给大脑做「打开X官网」的确定性解析
    openUrlAliases: () => config.web?.shortcuts ?? {},
    // 输出过滤门面：只给 apply/stats，不给改配置/词库路径（那些是中枢与用户的事）
    outputFilter: {
      apply: (text) => outputFilter.apply(text),
      stats: () => outputFilter.stats(),
      reload: () => outputFilter.reload(),
    },
    // 给适配器的是门面，不是原对象 —— 「有仓库钥匙就能绕过授权」是复核第一条
    observations: observationGateway,
    candidates: observationGateway.candidates,
    // V2 T4.4：目标只读给适配器（要 capabilities 里有 'goal'），写只走 proposeGoal→PROPOSED
    goals,
    // G6：认知图谱挂到适配器上下文 —— 记忆删除要能触发引用失效（T7.2 级联）
    // X4-C：适配器只能「查 + 拼一段上下文」，写图谱走 tools/cog-ingest.mjs。
    // 渠道门在中枢这层：QQ（群/私聊）不给资料观点 —— 那是别人能看见的地方。
    cognition: {
      claimsForMemory: (ref) => cognition.claimsForMemory(ref),
      invalidateByMemory: (ref, opts) => cognition.invalidateByMemory(ref, opts),
      listClaims: () => cognition.listClaims(),
      search: (q) => cognition.search(q),
      contextBlock: ({ query = '', channel = 'desktop' } = {}) => {
        if (!cogInject.enabled) return '';
        if (!(cogInject.channels ?? []).includes(String(channel))) return '';
        try { return cognition.contextBlock({ query, limit: cogInject.limit, maxChars: cogInject.maxChars }); } catch { return ''; }
      },
      listSources: () => cognition.listSources(),
      getSource: (id) => cognition.getSource(id),
      health: () => cognition.health(),
    },
    // 2026-11-28 技能层：只读门面（列清单 + 拼上下文 + 健康），给大脑用。
    // 渠道过滤按 SKILL.md 的 channel 字段：desktop 专属的不进 QQ，both 的两边都能用。
    skill: {
      list: () => skills.list(),
      contextBlock: ({ query = '', channel = 'desktop' } = {}) => {
        if (!skillCfg.enabled) return '';
        try { return skills.contextBlock({ query, channel, limit: skillCfg.limit, maxChars: skillCfg.maxChars }); } catch { return ''; }
      },
      health: () => skills.health(),
    },
    // V2.5：人格演化（只挂门面；写候选仍由中枢/将来的演化队列发起）
    personality,
    // X3：日记（只读「想对他说什么」，给上下文用）
    diary,
    // 2026-11-24 睡眠整理：他的作息档案（只读最近几天的摘要，只桌面）
    routine: {
      contextBlock: ({ channel = 'desktop' } = {}) => dreamer.contextBlock({ channel }),
      recent: (n) => dreamer.recent({ days: n }),
      run: (day) => dreamer.run({ day }),
    },
    // X28：媒体状态（audio 适配器发来的 session 事件，留一份给上下文）
    media: { block: () => mediaBlock() },
    calendar: {
      contextBlock: () => calendar.contextBlock(),
      upcoming: (days) => calendar.upcoming(days),
    },
    media: { block: () => mediaBlock() },
    // X6：情绪状态（只桌面给；读+记账，不参与决策）
    affect: affectCfg.enabled
      ? {
        blockFor: (channel) => affectCfg.channels.includes(String(channel))
          ? (affect.summary({ maxChars: affectCfg.maxChars }) || '')
          : '',
        record: (m) => affect.record(m),
        current: () => affect.current(),
      }
      : null,
    // X7：语义检索（null 也行，调用方会退回关键词）
    semantic,
    // X12：内部时钟（只读摘要；写由中枢自己定时 flush）
    clock: {
      summary: () => clock.summary(),
      days: () => clock.days(),
      totalMs: () => clock.totalMs(),
      sessionMs: () => clock.sessionMs(),
    },
    // Phase 5：事件环只读（上下文用；适配器拿不到原对象）
    // 2026-11-15：门面要把 env.* 也带上 —— 只转 recent 的话，上下文里永远没有「现在的环境」
    events: {
      recent: (q) => eventRing.recent(q),
      environment: (q) => eventRing.environment(q),
    },
    // Phase 6：浏览器只读门面（启停不在适配器手里）
    browser,
  });
  bus.emitFromHub({ type: 'metric', payload: { id: 'files.mode', label: '文件权限', value: filesMode === 'machine' ? '整机' : '工作区', level: filesMode === 'machine' ? 'warn' : 'ok' } });
  // 2026-12-03：群白名单也进指标，信息面板「其他」能直接看到当前放行了哪些群。
  bus.emitFromHub({ type: 'metric', payload: { id: 'qq.groups', label: 'QQ 群白名单', value: (config.adapters?.qq?.config?.allowGroups ?? []).map(String).join('、') || '无', level: 'ok' } });
  // 2026-11-27：启动时播报完全权限状态；若还是开着，额外给一条醒目提醒（防止忘了关）
  actions.emitFullAccessMetric();
  if (isFullAccess()) {
    bus.emitFromHub({
      type: 'notice',
      payload: {
        title: '完全权限仍开着', level: 'warn', chat: false, channel: 'desktop',
        text: '灵溪启动时发现完全权限还开着：危险动作不再逐次确认。去信息面板点「权限·全」可关掉。',
      },
    });
  }
  await registry.load(config.adapters);
  // 2026-11-20：MCP 预热（不阻塞启动）。目录要进来，她第一句话就知道有哪些外部工具。
  mcp.loadAll().then((r) => {
    const up = Object.keys(r).length;
    if (up) log.info('hub', `MCP 已连上：${up} 个服务器`);
  }).catch((err) => log.warn('hub', `MCP 预热失败（不影响对话）：${String(err?.message ?? err)}`));
  // 日记定时：每天到点写一次；已有、或材料不够就跳过
  const diaryAt = String(config.diary?.writeAt ?? '23:50');
  const diaryTimer = setInterval(() => {
    try {
      const d = new Date();
      const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      if (hm < diaryAt) return;
      const day = dateKey(d);
      diaryWriter.exists(day).then(async (yes) => {
        if (yes) return;
        const sections = await gatherDiarySections(day);
        const total = ['desktop', 'qq', 'dsh', 'memory'].reduce((n, k) => n + (sections[k]?.length ?? 0), 0);
        if (total < 5) return;
        await diaryWriter.write({ day, sections });
      }).catch(() => {});
    } catch { /* 忽略 */ }
  }, 10 * 60_000);
  if (typeof diaryTimer.unref === 'function') diaryTimer.unref();

  // 睡眠整理定时：每天到点整理「昨天」（那时昨天才是完整的一天）；已有/材料不够自动跳过。
  // 跟日记同一套「到点 + 幂等」模式，失败静默，绝不打断对话。
  const dreamCfg = config.dream ?? {};
  const dreamAt = String(dreamCfg.writeAt ?? '00:20');
  let dreamTimerRef = null;
  if (dreamCfg.enabled !== false) {
    dreamTimerRef = setInterval(() => {
      try {
        const d = new Date();
        const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        if (hm < dreamAt) return;
        const yesterday = dateKey(new Date(d.getTime() - 86_400_000));
        dreamer.run({ day: yesterday }).catch(() => {});
      } catch { /* 忽略 */ }
    }, 10 * 60_000);
    if (typeof dreamTimerRef.unref === 'function') dreamTimerRef.unref();
  }

  // 晨间简报定时：每天早上到点生成一份，只报不做；已有/材料为空跳过。
  // 生成后推一条桌面 notice（不进对话面板，安静提示），他随时能看完整版。
  const briefCfg = config.brief ?? {};
  const briefAt = String(briefCfg.writeAt ?? '08:00');
  const briefDir = path.join(dataDir, 'brief');

  // 2026-11-27：补做成功后推一条 QQ 私聊（他常不开电脑，桌面通知收不到）。
  // 收件人只取 allowUsers[0] 并写死 qq:private:，绝不推群；白名单校验仍由 sendToQQ 统一做。
  async function pushBriefToQQ(text) {
    const body = String(text ?? '').trim();
    if (!body) return { ok: false, skipped: 'empty' };
    if (briefCfg.pushQQ === false) return { ok: false, skipped: 'disabled' };
    const qqEntry = registry.get?.('qq');
    const users = (qqEntry?.instance?.config?.allowUsers ?? []).map(String);
    const to = users[0] ? `qq:private:${users[0]}` : '';
    if (!to) return { ok: false, error: 'QQ 白名单里没有用户' };
    // sendText 内部按 maxReplyChars(400) 截；这里留标题余量，避免正文被截在半句。
    const msg = `晨间简报｜${body.slice(0, 350)}`;
    try {
      const r = await sendToQQ({ text: msg, target: to });
      if (!r?.ok) log?.write?.('warn', 'brief', `简报推 QQ 失败：${r?.error ?? '未知'}`);
      return r;
    } catch (err) {
      log?.write?.('warn', 'brief', `简报推 QQ 异常：${String(err?.message ?? err)}`);
      return { ok: false, error: String(err?.message ?? err) };
    }
  }

  // 一天只推一次：成功写标记；QQ 没连上时下次 tick 重试，成功后不再重复打扰。
  async function pushBriefOnce(day) {
    if (briefCfg.pushQQ === false) return { ok: false, skipped: 'disabled' };
    const stamp = path.join(briefDir, `${day}.qq.json`);
    if (existsSync(stamp)) return { ok: false, skipped: 'already' };
    let v = null;
    try { v = await briefer.view(); } catch { return { ok: false, error: '读简报失败' }; }
    if (!v?.ok || !v.text || String(v.day ?? '') !== String(day)) return { ok: false, skipped: 'no-brief' };
    const r = await pushBriefToQQ(v.text);
    if (r?.ok) {
      try { await writeFile(stamp, JSON.stringify({ day, at: Date.now(), via: r.via, to: r.to }), 'utf8'); } catch { /* 标记写失败最多重推一次，不打断 */ }
    }
    return r;
  }

  let briefTimerRef = null;
  if (briefCfg.enabled !== false) {
    briefTimerRef = setInterval(() => {
      try {
        const d = new Date();
        const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        if (hm < briefAt) return;
        const day = dateKey(d);
        briefer.run({ day }).then((r) => {
          if (r?.ok && r.text) {
            bus.emitFromHub({ type: 'notice', payload: { title: '晨间简报', text: String(r.text).slice(0, 200), level: 'info', quiet: true } });
          }
          // 新生成或「已生成」都确保 QQ 推送到位；失败下次 tick 再试，不重复打扰。
          pushBriefOnce(day).catch(() => {});
        }).catch(() => {});
      } catch { /* 忽略 */ }
    }, 10 * 60_000);
    if (typeof briefTimerRef.unref === 'function') briefTimerRef.unref();
  }

  // 预测执行定时：不常驻打扰，只在简报生成后跟着产一次提议（一天一份，落盘 + 记命中率）。
  // 由 brief 定时器在生成成功后调用 forecast；这里仅登记开关，让 featureManifest 能治理。
  const forecastCfg = config.forecast ?? {};
  if (forecastCfg.enabled !== false && briefTimerRef) {
    // 简报推送后接着预测：用同一批材料产提议 → 交给执行器消费 auto 标记。
    // 用一个包装把两件事串起来，避免改 briefer 本体；失败静默，不打断简报。
    const originalRun = briefer.run.bind(briefer);
    briefer.run = async (args) => {
      const r = await originalRun(args);
      if (r?.ok) {
        try {
          const inputs = await gatherBriefInputs();
          const items = briefer.collectItems({ ...inputs, now: new Date() });
          await forecaster.propose({
            items: items.map((it) => ({ ...it, kind: 'draft_local' })),
            toolIdFor: forecastToolFor,
            argsFor: forecastArgsFor,
          });
          await forecastExecutor.runAuto();
        } catch { /* 预测/执行失败都不影响简报 */ }
      }
      return r;
    };
  }

  // 2026-11-25 团本指挥看图循环：默认关着，只有他显式 raid_watch on 才跑。
  // 串行 + 重入锁：截图/模型调用没回来之前不叠下一轮；间隔改动即时生效（tick 1s，靠时间戳判断）。
  // 只读屏幕 + 说话：desktop.screenshot() 与 registry.askBrain()，绝不调用任何键鼠动作 —— 不碰游戏。
  // 2026-12-05 帧差门控：画面没变就跳过整轮判定（省 OCR/取色/模型 token）。
  // 默认开；config.raid.frameDiff.enabled=false 可退回「每轮都判定」的老行为。
  // 门控本身失败会在 watch-loop 里退回原流程，不会挡住团本指挥。
  const raidCfgLoop = config.raid ?? {};
  if (raidCfgLoop.enabled !== false) {
    const fd = raidCfgLoop.frameDiff ?? {};
    const raidGate = fd.enabled === false ? null : makeFrameGate({
      suddenThreshold: fd.suddenThreshold ?? 40,
      minDiff: fd.minDiff ?? 6,
      accumulateThreshold: fd.accumulateThreshold ?? 120,
      cooldownMs: fd.cooldownMs ?? 8000,
    });
    const raidWatcher = makeRaidWatchLoop({
      raider,
      // 每轮截图前确认看屏授权还在（快到期自动续、被手动撤了自动重授）
      screenshot: async () => { await screenGrant.ensure(); return desktop.screenshot(); },
      makeProbe: makeRaidProbe,
      scan: scanCues,
      askBrain: (prompt, opts) => registry.askBrain(prompt, opts),
      speak: (text, opts) => speakAloud(text, opts),
      gate: raidGate,
      enabled: !!raidGate,
      now: () => Date.now(),
      log: (level, tag, msg) => { try { (log[level] ?? log.info).call(log, tag, msg); } catch { /* 忽略 */ } },
    });
    const raidLoop = setInterval(() => { void raidWatcher.tick(); }, 1000);
    raidLoop.unref?.();
  }

  // 2026-12-05 基础陪玩（解说型）看图循环：默认关，play_watch on 才跑。
  // 复用帧差门控，但独立频控（30 秒间隔 + 每天 20 次）和解说提示词；与团本指挥互斥。
  const playCfg = config.play ?? {};
  if (playCfg.enabled !== false) {
    const pfd = playCfg.frameDiff ?? raidCfgLoop.frameDiff ?? {};
    const playGate = pfd.enabled === false ? null : makeFrameGate({
      suddenThreshold: pfd.suddenThreshold ?? 40,
      minDiff: pfd.minDiff ?? 6,
      accumulateThreshold: pfd.accumulateThreshold ?? 120,
      cooldownMs: pfd.cooldownMs ?? 8000,
    });
    const playPacer = makePlayPacer({
      minGapMs: Number(playCfg.minGapSec ?? 30) * 1000 || DEFAULT_MIN_GAP_MS,
      dailyCap: Number(playCfg.dailyCap ?? DEFAULT_DAILY_CAP) || DEFAULT_DAILY_CAP,
      now: () => Date.now(),
      log: (level, tag, msg) => { try { (log[level] ?? log.info).call(log, tag, msg); } catch { /* 忽略 */ } },
    });
    const playWatcher = makePlayWatcher({
      runtime: playState,
      // 每轮截图前确认看屏授权还在（快到期自动续、被手动撤了自动重授）
      screenshot: async () => { await screenGrant.ensure(); return desktop.screenshot(); },
      readPng: (p) => readFile(p),
      gate: playGate,
      pacer: playPacer,
      askBrain: (prompt, opts) => registry.askBrain(prompt, opts),
      speak: (text, opts) => speakAloud(text, opts),
      buildPrompt: buildCommentaryPrompt,
      parse: parseCommentary,
      intervalMs: Number(playCfg.intervalSec ?? 5) * 1000 || 5000,
      now: () => Date.now(),
      log: (level, tag, msg) => { try { (log[level] ?? log.info).call(log, tag, msg); } catch { /* 忽略 */ } },
    });
    playRuntime = { pacer: playPacer, watcher: playWatcher };
    const playLoop = setInterval(() => { void playWatcher.tick(); }, 1000);
    playLoop.unref?.();
  }

  await life.start();
  selfStatus.start();

  // 2026-12-02：定时主动说话已关，开机这一条是唯一的主动出口。
  // 大脑预热可能比启动慢；没接上就 15s 后重试，最多 3 次，仍不行只记日志不打扰。
  if (config.life?.startupGreeting !== false) {
    const kickStartupGreeting = async (attempt = 0) => {
      try {
        const r = await life.startupGreeting?.();
        if (r?.ok || /已经打过招呼|关着|上一句还在想/.test(String(r?.reason ?? ''))) return;
        if (/大脑没接上/.test(String(r?.reason ?? '')) && attempt < 3) {
          setTimeout(() => kickStartupGreeting(attempt + 1), 15_000).unref?.();
          return;
        }
        log.write('warn', 'hub', `开机问候没发：${r?.reason ?? '未知原因'}`);
      } catch (err) {
        log.write('warn', 'hub', `开机问候失败：${String(err?.message ?? err)}`);
      }
    };
    setTimeout(() => kickStartupGreeting(), Number(config.life?.startupGreetingDelayMs ?? 8000)).unref?.();
  }

  // QQ 链路概览：每 30s 更新一次卡片上的「QQ」那格（2026-11-23：看 NapCat → 中枢的反连，不再看 AstrBot）
  const pushQqBridge = async () => {
    try {
      const qqInst = registry.get('qq')?.instance;
      const clients = typeof qqInst?.connected === 'function' ? qqInst.connected() : 0;
      const o = await qq.overview({ clients });
      bus.emitFromHub({
        type: 'metric',
        payload: {
          id: 'qq',
          label: 'QQ 链路',
          value: o.value,
          level: o.level,
        },
      });
    } catch { /* 不影响主流程 */ }
  };
  pushQqBridge();
  const qqBridgeTimer = setInterval(pushQqBridge, 30_000);
  qqBridgeTimer.unref?.();
  // §13.1：菜单/能力变了要推 t:'menu'（不能只有首次连接有）
  registry.onChanged = () => gateway.pushMenu();
  log.info('hub', `中枢就绪 pid=${process.pid} port=${gateway.port} 世代=${startedAt}`);
  try {
    bus.emitFromHub({ type: 'metric', payload: { id: 'uptime', label: '在岗', value: clock.summary(), level: 'ok' } });
  } catch { /* 指标发不出去不影响启动 */ }

  // OpenAI 兼容接口（给 AstrBot 当 provider 用，§13.23）
  let openai = null;
  if (config.openai?.enabled) {
    let openaiToken = config.openai.token ?? '';
    if (!openaiToken && config.openai.tokenFile) {
      try { openaiToken = (await readFile(path.resolve(root, config.openai.tokenFile), 'utf8')).trim(); } catch { /* 缺文件就空 */ }
    }
    // 通用平台通道：每把 token 一个 channel（qq / dsh / 以后任何平台）。
    // 这里只读文件不写盘；token 文件缺失时该通道就不生效，不影响其他通道。
    const channelCfgs = {};
    for (const [name, raw] of Object.entries(config.openai.channels ?? {})) {
      const cfg = typeof raw === 'string' ? { tokenFile: raw } : { ...(raw || {}) };
      if (cfg.tokenFile) {
        try { cfg.token = (await readFile(path.resolve(root, cfg.tokenFile), 'utf8')).trim(); } catch { /* 缺文件就留空 */ }
      }
      channelCfgs[name] = cfg;
    }
    openai = await startOpenAI({
      port: config.openai.port ?? 8791,
      token: openaiToken || token,
      channels: channelCfgs,
      registry,
      log,
      settings,
      // 群聊细粒度管理：config/hub.json → qq.groupPolicy。没写就用直连适配器的群白名单兜底。
      groupPolicy: config.qq?.groupPolicy ?? { groups: config.adapters?.qq?.config?.allowGroups ?? [] },
    });
  }

  // 2026-11-20：她主动说话也要出声。tts.speak 自己会 emit notice{voice:true}（带音频），
  // 所以这儿不再重复发气泡；TTS 没接上才退回「只弹气泡」。
  const speakAloud = (text, opts = {}) => {
    const t = String(text ?? '').trim();
    if (!t) return false;
    const entry = registry.get('tts');
    const inst = entry?.instance;
    if (!inst?.onAction) return false;
    // 2026-11-26 修：onAction 的第二个参数是适配器 ctx（含 emit/log/config/affect），
    // 之前直接调没传，ctx.emit 会抛 "Cannot read properties of undefined (reading 'emit')"。
    // 正常动作走 registry.findAction().handler 会带 e.ctx，这里手工调也得对齐。
    const ctx = entry.ctx ?? {};
    // 2026-11-25：长回复自动走逐句队列播报，首句不等整段；短句保持整段（省句间空档）。
    // 显式传 stream 可覆盖（团本指挥恒 true），字数阈值见 core/tts/split.js。
    Promise.resolve(inst.onAction({
      id: 'tts.speak',
      payload: { text: t, stream: shouldStreamSpeech(t, opts.stream) },
    }, ctx)).catch((err) => {
      log.warn('tts', `念不出来：${String(err?.message ?? err)}`);
    });
    return true;
  };

  // 便笺闹钟：每 20 秒扫一次，到点的念出来（念不出就退成气泡 + 提示音）
  // 2026-12-05：一次性提醒响过即删，删完把新列表推给壳，提醒页当场少一项；
  // 每天重复的只标 firedDay、不删，也就不用推。
  const memoAlarmTimer = setInterval(() => {
    try {
      const due = memos.dueNow(new Date());
      let dropped = false;
      for (const m of due) {
        const line = `该做了：${m.text}`;
        const spoken = speakAloud(line);
        bus.emitFromHub({
          type: 'notice',
          payload: {
            title: '便笺',
            text: line,
            level: 'warn',
            voice: !spoken,      // 已经在念了就不再弹一次气泡
            alarm: true,
            durationMs: 0,
          },
        });
        if (m.autoRemoved) dropped = true;
      }
      if (dropped) gateway.broadcastControl({ t: 'memos', items: memos.list() });
    } catch (err) {
      log.warn('hub', `便笺闹钟检查失败：${String(err?.message ?? err)}`);
    }
  }, 20_000);

  // 没有 correlationId 的回话，壳那边不会替它念，得由中枢补上：
  //   - 主动消息（life 那一支）
  //   - QQ / 微信等外部渠道：brain 发的 notice 只有 channel、没有 correlationId，
  //     壳端那段 tts.speak 只认「桌面自己问、带 correlationId」的回话，外部渠道只显示文字。
  // 2026-11-28：把外部渠道一并接进来，否则从微信/QQ 发消息她只打字不出声。
  // 2026-11-29：**群聊例外**——群里回话只发到群，不在本机音箱念出来。
  //   群聊是多人场景，她一答就在你旁边出声会很吵；要听，由群友自己用 QQ 语音（qq_voice）。
  //   判据用 session（qq:group:xxx），不靠 channel —— channel 只有 'qq'，分不出群/私聊。
  // 只在中枢侧合成一次（bus.subscribe 不按窗口跑），voice:true 的播报事件不再回流避免循环。
  bus.subscribe((event) => {
    try {
      if (event?.type !== 'notice') return;
      const p = event.payload ?? {};
      if (!p.chat || p.voice || !p.text) return;
      if (String(p.session ?? '').startsWith('qq:group:')) return;  // 群聊：只打字，不本地出声
      const proactive = !!p.proactive;
      const remote = !!p.channel && p.channel !== 'desktop';
      if (proactive || remote) speakAloud(p.text);
    } catch { /* 念不出就算了 */ }
  });

  // 盯盘：盘中每 N 分钟查一次，条件到了才出声（数据走 MCP 的 stock 服务器）
  const watchItemsPath = path.join(dataDir, 'watch-items.json');
  let runtimeWatchItems = [];
  try { runtimeWatchItems = JSON.parse(await readFile(watchItemsPath, 'utf8')); } catch { runtimeWatchItems = []; }
  const fetchStockQuote = async (query) => {
    const r = await mcp.call('stock', 'get_quotes_by_query', { queries: [query] });
    const text = String(r?.text ?? '');
    const at = text.indexOf('{');
    if (at < 0) return null;
    let obj;
    try { obj = JSON.parse(text.slice(at)); } catch { return null; }
    const it = obj?.results?.[0];
    if (!it) return null;
    const price = Number(it.price);
    const prev = Number(it.prevClose);
    const changePct = Number.isFinite(price) && Number.isFinite(prev) && prev > 0
      ? Number((((price - prev) / prev) * 100).toFixed(2))
      : NaN;
    return { name: it.name, code: it.code, price, prevClose: prev, changePct, volume: it.volume };
  };
  const watcher = createWatcher({
    items: [...(config.watch?.items ?? []), ...(Array.isArray(runtimeWatchItems) ? runtimeWatchItems : [])],
    fetchQuote: fetchStockQuote,
    speak: (text) => { speakAloud(text); },
    tickMs: Number(config.watch?.tickMs ?? 180_000),
    statePath: path.join(dataDir, 'watch-state.json'),
    // 她临时加的条目单独存，不写回 config；重启后接着盯
    persist: async (items) => {
      const base = new Set((config.watch?.items ?? []).map((x) => x.id));
      const extra = items.filter((x) => !base.has(x.id) && !String(x.id).startsWith('memo:'));
      try { await writeFile(watchItemsPath, JSON.stringify(extra, null, 2), 'utf8'); } catch { /* 存不下不影响这一轮 */ }
    },
    log: (level, msg) => { try { (log[level] ?? log.info).call(log, 'watch', msg); } catch { /* 忽略 */ } },
  });
  await watcher.load();
  watcher.start();

  // 应用使用观察（2026-11-24）：他手动开的软件，记下来并学进 desktop 白名单。
  // 三条硬边界：①只记进程名+exe路径，窗口标题只用于过滤不落盘；②落 data/app-usage.json 可看可删；
  // ③写白名单 = standing scope（默认授权），所以危险/系统/安装包在模块里挡掉，且 config.desktop.learnApps=false 可关。
  const appWatchConfig = { ...(config.desktop?.learnApps ?? {}) };
  // 兼容简写：learnApps: true/false
  if (typeof appWatchConfig === 'boolean') appWatchConfig.enabled = appWatchConfig;
  if (config.desktop?.enabled === false) appWatchConfig.enabled = false;
  const appUsagePath = path.join(dataDir, 'app-usage.json');
  const appWatcher = createAppWatcher({
    config: appWatchConfig,
    appRoot: root,
    tickMs: Number(config.desktop?.learnTickMs) || 60_000,
    knownKeys: () => desktop.listApps().map((a) => a.key),
    loadUsage: async () => {
      try { return JSON.parse(await readFile(appUsagePath, 'utf8')); } catch { return {}; }
    },
    saveUsage: async (usage) => { await store.writeJson(appUsagePath, usage); },
    onLearn: async ({ key, cmd, label }) => {
      // 三处要一起更新，少一处就会出现「配置里有、运行时打不开」：
      //   ① config 内存（给下次 setStanding 用）②desktop 内存 apps ③config 文件（重启后还在）
      const def = { label, cmd, args: [] };
      config.desktop ??= {};
      config.desktop.apps ??= {};
      config.desktop.apps[key] = def;
      desktop.addApp(key, def);
      permissions.setStanding([
        ...desktop.listApps().map((a) => ({ capability: 'desktop.open_app', scope: `app:${a.key}`, note: '桌面白名单' })),
        { capability: 'desktop.focus_window', scope: 'window:*', note: '桌面白名单（窗口标题不限）' },
        { capability: 'desktop.send_keys', scope: 'keys:*', note: '桌面白名单（按键另受按键白名单约束）' },
      ]);
      await store.writeJson(path.join(root, 'config', 'hub.json'), config);
    },
    scan: async () => {
      // 只列有主窗口的进程；Path 才是要学的 exe。标题只用于看「有没有窗口」，不进返回值。
      const ps = [
        '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
        "Get-Process | Where-Object { $_.MainWindowTitle -ne '' -and $_.Path } |",
        'Select-Object ProcessName,Path | ConvertTo-Json -Compress',
      ].join('\n');
      const r = await new Promise((resolve) => {
        execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
          { timeout: 20_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
          (err, stdout, stderr) => resolve({ code: err ? -1 : 0, out: String(stdout ?? ''), err: String(stderr ?? '') }));
      });
      if (r.code !== 0) throw new Error(r.err.slice(-120));
      let rows = [];
      try { rows = JSON.parse(String(r.out || '[]')); } catch { rows = []; }
      return Array.isArray(rows) ? rows : [rows];
    },
    log: (level, msg) => { try { (log[level] ?? log.info).call(log, 'app-watch', msg); } catch { /* 忽略 */ } },
  });
  await appWatcher.load();
  appWatcher.start();

  // 条件型提醒（#条件 …）落到盯盘：便笺里加一条，盯盘里就多一条；删/划掉就撤
  const syncCondMemos = () => {
    try {
      const want = new Map();
      for (const m of memos.list()) {
        if (m.done || m.kind !== 'cond' || !m.cond) continue;
        want.set(`memo:${m.id}`, m);
      }
      for (const [id, m] of want) {
        if (watcher.items.some((x) => x.id === id)) continue;
        watcher.add({
          id, name: m.text || m.cond.query, query: m.cond.query,
          field: m.cond.field, op: m.cond.op, value: m.cond.value,
          cooldownMin: 120, hoursOnly: true,
          say: `${m.text || m.cond.query}：现价 {price}（{changePct}%）`,
        }).catch(() => {});
      }
      for (const it of [...watcher.items]) {
        if (!String(it.id).startsWith('memo:')) continue;
        if (!want.has(it.id)) watcher.remove(it.id).catch(() => {});
      }
    } catch (err) {
      log.warn('watch', `同步条件提醒失败：${String(err?.message ?? err)}`);
    }
  };
  syncCondMemos();
  const condSyncTimer = setInterval(syncCondMemos, 15_000);

  // 提醒投递口：别的进程（包括 DSH 那边的我）往 inbox.jsonl 写一行，这里记成便笺
  const reminderInbox = createReminderInbox({
    dir: path.join(dataDir, 'reminders'),
    pollMs: Number(config.reminders?.pollMs ?? 5000),
    log: (level, msg) => { try { (log[level] ?? log.warn).call(log, 'reminders', msg); } catch { /* 忽略 */ } },
    onText: async (text) => { memos.add(text); },
  });
  try { await mkdir(path.join(dataDir, 'reminders'), { recursive: true }); } catch { /* 有就行 */ }
  reminderInbox.start();

  // 外部 Agent 记忆投递箱（2026-12-03）：中枢在跑时每 15 秒扫一次 data/brain/inbox/。
  // 幂等 + 先备份 + 成功才归档；失败留原地等下次，不阻塞启动/退出。
  // config.memory.inboxAutoImport=false 可关（比如只想手动跑）。
  const memoryInboxTimer = config.memory?.inboxAutoImport === false ? null : (() => {
    const run = () => importInbox({ memoryDir: path.join(dataDir, 'brain'), log })
      .catch((err) => log.warn('memory', `投递箱扫描失败：${String(err?.message ?? err)}`));
    setTimeout(run, 3000).unref?.();
    const timer = setInterval(run, 15_000);
    timer.unref?.();
    return timer;
  })();

  let stopping = false;
  // exitOnShutdown：真跑时退出码要交给壳判「主动停还是崩了」（§3.1）；
  // 测试里进程还得活着跑下一个用例，所以留个不退出的开关。
  const shouldExit = opts.exitOnShutdown !== false;
  async function shutdown(code, reason) {
    if (stopping) return;
    stopping = true;
    log.info('hub', `停止：${reason}`);
    try { await gateway.stop(); } catch { /* 已经在关 */ }
    try { await openai?.close(); } catch { /* 已经在关 */ }
    clearInterval(memoAlarmTimer);
    try { clearInterval(condSyncTimer); } catch { /* 已经在关 */ }
    try { clearInterval(diaryTimer); } catch { /* 已经在关 */ }
    try { if (dreamTimerRef) clearInterval(dreamTimerRef); } catch { /* 已经在关 */ }
    try { if (briefTimerRef) clearInterval(briefTimerRef); } catch { /* 已经在关 */ }
    try { reminderInbox?.stop(); } catch { /* 已经在关 */ }
    try { if (memoryInboxTimer) clearInterval(memoryInboxTimer); } catch { /* 已经在关 */ }
    try { watcher?.stop(); } catch { /* 已经在关 */ }
    try { appWatcher?.stop(); } catch { /* 已经在关 */ }
    clearInterval(qqBridgeTimer);
    try { await notifySrv?.close(); } catch { /* 已经在关 */ }
    // 两套引擎都要收：只收当前那套的话，刚切走过的那套进程还在后台占着显存/端口。
    try { ttsEngines ? Object.values(ttsEngines).forEach((e) => e?.stopService?.('中枢退出')) : ttsService?.stopService?.('中枢退出'); } catch { /* 忽略 */ }
    try { await clock.flush(); } catch { /* 时钟存不下来不影响退出 */ }
    clock.stop();
    life.stop();
    eventRing.stop();   // Phase 5：解绑总线，别把环和 80 条历史留在关停后的对象里
    selfStatus.stop();
    clearTimeout(backupTimer);
    clearInterval(backupEvery);
    try { await registry.stopAll(); } catch { /* 尽力而为 */ }
    actions.dispose();
    // 退出时删 runtime.json —— 只删自己写的：临时实例（diag/测试）不能删掉正在跑的中枢的
    try {
      const cur = JSON.parse(await readFile(runtimeFile, 'utf8'));
      if (cur?.pid === process.pid) await rm(runtimeFile, { force: true });
    } catch { /* 没文件或读不到就不用删 */ }
    if (!opts.skipLock) {
      try {
        const curLock = JSON.parse(await readFile(lockFile, 'utf8'));
        if (curLock?.pid === process.pid) await rm(lockFile, { force: true });
      } catch { /* 没锁文件就不用删 */ }
    }
    log.close();
    if (shouldExit) process.exit(code);
  }

  return {
    root, dataDir, startedAt, token, port: gateway.port,
    log, state, bus, registry, actions, gateway, memos, settings,
    // 2026-11-26：TTS 引擎热切换（测试/排查可查当前是哪套）
    switchTtsProvider,
    ttsEngine: () => ({ provider: ttsProvider, label: TTS_ENGINE_LABEL[ttsProvider] ?? ttsProvider }),
    // V2 T3：观察治理（测试与将来的面板要能查）
    permissions, observations, candidates,
    // V2 T4.3：目标域
    goals,
    // G6：认知图谱（T7.2 的引用索引靠它：记忆删了能找出依赖它的认知节点）
    cognition,
    // 2026-11-28：技能层（诊断/面板可查装了哪些 SKILL.md）
    skills,
    // V2.5：人格演化机制（候选/证据/门槛/版本/审计）
    personality,
    // X3：日记（只读「想对他说什么」；桌面上下文用）
    diary,
    calendar: { contextBlock: () => calendar.contextBlock(), upcoming: (d) => calendar.upcoming(d) },
    // X6：情绪状态（记下来的；测试与面板可查）
    affect: {
      record: (m) => affect.record(m),
      current: () => affect.current(),
      summary: (opts) => affect.summary(opts),
      count: () => affect.count(),
      list: (opts) => affect.list(opts),
    },
    // X12：内部时钟（测试/面板可查）
    clock: {
      summary: () => clock.summary(),
      days: () => clock.days(),
      totalMs: () => clock.totalMs(),
      sessionMs: () => clock.sessionMs(),
      flush: () => clock.flush(),
    },
    // X7：语义检索（没配就是 null，调用方回退关键词）
    semantic,
    // X11：桌面任务授权（测试/排查可读）
    guiSession,
    // 2026-11-20：改代码的任务授权 + 文件服务（测试/排查可读）
    codeSession,
    files,
    // 2026-11-20：MCP 客户端（排查用；起停由中枢管）
    mcp,
    diaryWriter,
    // 2026-11-24 睡眠整理（作息档案；排查/测试可读、可手动触发）
    dreamer,
    // 2026-11-24 第②③步：晨间简报（只报不做）+ 预测执行（只产提议、记命中率）
    briefer,
    forecaster,
    // 2026-11-27：简报补做后推 QQ 私聊（排查/测试可手动触发）
    pushBriefToQQ,
    pushBriefOnce,
    // 2026-11-25 第③步落地：auto 提议 → ActionManager 审计/审批链
    forecastExecutor,
    filesMode: filesModeCtl,
    capabilityPolicy: capabilityPolicyCtl,
    raidCompanion,
    playCompanion,
    watcher,
    localEnv,
    // 2026-11-21：任务信箱（排查/测试用）
    mailbox,
    // Phase 5：事件环（只读查询用）
    eventRing,
    // Phase 6：浏览器只读连接（测试/壳可查）
    browser,
    // B2：备份（run/list/verify/restore 都由 hub/store/backup.js 提供）
    backup,
    // 2026-11-24：应用使用观察器（测试/排查可读、可关）
    appWatcher,
    // 2026-11-24：多步任务进度表（排查/测试用）
    plans,
    // 「感官」：搜索 / 读正文 / 语音 / 看屏幕 / 桌面控制
    search, webFetch, asr, vision, desktop,
    openaiPort: openai?.port ?? null,
    life,
    runtimeFile, lockFile, shutdown,
  };
}

async function main() {
  let hub;
  try {
    hub = await createHub();
  } catch (err) {
    if (err?.code === 'ELOCKED') process.exit(1);
    console.error('中枢启动失败：', err);
    process.exit(1);
  }

  // §3.1 退出码语义：0 = 主动停，壳不重启；非 0 = 崩了，壳重启
  const onSignal = (sig) => () => hub.shutdown(0, sig);
  process.on('SIGINT', onSignal('SIGINT'));
  process.on('SIGTERM', onSignal('SIGTERM'));
  process.on('SIGBREAK', onSignal('SIGBREAK')); // Windows 控制台关闭

  // §3.1：uncaughtException 不是自愈。Node 官方明确：未捕获异常之后进程状态未定义，
  // 继续跑等于把损坏的状态往外写。只落日志 + 刷盘 + exit(1)，交给壳重启。
  process.on('uncaughtException', (err) => {
    hub.log.error('hub', 'uncaughtException，退出交给壳重启', { error: String(err?.stack ?? err) });
    hub.log.close();
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    hub.log.error('hub', 'unhandledRejection，退出交给壳重启', { error: String(reason) });
    hub.log.close();
    process.exit(1);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
