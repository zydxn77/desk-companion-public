// 功能开关统一清单 —— 单一真相源（2026-11-24）
//
// 借鉴 SHOREKEEPER 的 featureManifest：一张清单声明「有哪些开关、默认什么、依赖谁、给谁看」。
// 灵溪此前开关散在 config/hub.json（部署时定）、data/settings.json（用时拨）、各 core 默认里，
// 改一个开关要同步六处。这里把它们收进一份清单，并让下游从它派生：
//   - settings.js 的 DEFAULTS 从本清单的 `settings` 组派生（不再是第二份手写默认）；
//   - hub/capabilities 与新的 hub/features 动作从本清单生成视图（含 locked 置灰）；
//   - 运行闸口经 manifest.checkRequires() 判定依赖是否满足（locked = 依赖没搭好）。
//
// 边界（重要）：清单只声明「开关元数据 + 默认值」，**不接管写路径**。
// 真正的读写仍归 settings.js / config / 各 core —— 它们才是运行时真相源；
// 清单是「它们该怎么被理解和呈现」的真相源。这样不会出现两套互相打架的开关值。
//
// 字段：
//   id          稳定标识（settings key 或 capability id 或 config 路径，点到为止）
//   label       给人看的名字
//   group       分组（对应径向盘的瓣或能力大类）
//   source      'settings' | 'config' | 'capability' | 'runtime'
//   defaultValue 代码默认（仅当运行时读不到时用；settings/config 的实际值优先）
//   requires    依赖的 feature id 数组；任一未满足 → locked
//   danger      切换/使用要不要人确认
//   userTunable 用户能不能在 UI 上拨（false = 内部状态/调试，不呈现）
//   actionId    有 UI 切换入口时对应的动作 id；没有就是纯展示
//   metricId    状态贴在哪个指标上（壳侧 labelWithState 读）

import { CAPABILITIES } from './capabilities.js';

// —— 部署/偏好开关：真正可拨的那几个 ——
const SETTINGS_FEATURES = Object.freeze([
  {
    id: 'qqGroupChat', label: '群对话', group: 'QQ', source: 'settings',
    defaultValue: false, requires: ['cfg.adapters.qq'], danger: false,
    userTunable: true, actionId: 'hub/toggleGroupChat', metricId: 'qq.groupChat',
    desc: '群里被 @ 才回；开之前 QQ 适配器要连上',
  },
  {
    id: 'brainPreset', label: '大脑模型', group: '设置与修复', source: 'settings',
    defaultValue: '', requires: [], danger: false,
    userTunable: true, actionId: 'hub/switchBrain', metricId: 'brain.model',
    desc: '用哪个模型预设；空串 = 用配置里的 activePreset',
  },
  {
    id: 'qqRoute', label: 'QQ 通路', group: 'QQ', source: 'settings',
    defaultValue: '', requires: ['cfg.adapters.qq'], danger: true,
    userTunable: true, actionId: 'hub/switchQqRoute', metricId: null,
    desc: 'astrbot 中转 / direct 直连；切换要确认',
  },
  {
    // 2026-11-25：TTS 音色热切换（信息卡设置行）。空串 = 用配置里的音色（参考音克隆）；
    // 非空 = 本机 GSVI models/v4 里的模型名，切的时候 GSVI 实例当场换，不重启中枢。
    id: 'voiceModel', label: 'TTS 音色', group: '声音', source: 'settings',
    defaultValue: '', requires: [], danger: false,
    userTunable: true, actionId: 'hub/switchVoice', metricId: 'voice.tone',
    desc: '本地音色：空串 = 参考音克隆；或选本机 GSVI 的任一模型',
  },
  {
    // 2026-11-26：TTS 引擎热切换。两套引擎（GSVI 原音色 / Genie 轻量 CPU）并存，
    // 切的时候只换委托目标、不重启中枢；配置里的 tts.provider 只作开机默认值。
    id: 'ttsProvider', label: '语音引擎', group: '声音', source: 'settings',
    defaultValue: '', requires: [], danger: false,
    userTunable: true, actionId: 'hub/switchTtsProvider', metricId: 'voice.engine',
    desc: '空串 = 按配置 tts.provider；gsvi = 原音色/显存；genie = 轻量 CPU 引擎',
  },
  {
    // 2026-11-27：完全权限。只免「逐次确认」与「观察授权」两道问；硬规则全留。
    // 信息卡按钮，开要确认、关不用；QQ 开不了；开着时每个动作审计标 fullAccess:true。
    id: 'fullAccess', label: '完全权限', group: '设置与修复', source: 'settings',
    defaultValue: false, requires: [], danger: true,
    userTunable: true, actionId: 'hub/fullAccess', metricId: 'fullAccess',
    desc: '开：不再逐次确认、不再要观察授权；deny/三档/路径/群聊隔离/记忆改写锁定仍生效，全程留痕',
  },
]);

// —— 能力总闸：config/hub.json 里那些 enabled（部署时定，改了要重启）——
const CONFIG_FEATURES = Object.freeze([
  { id: 'cfg.adapters.qq', label: 'QQ 适配器', group: 'QQ', source: 'config', configPath: 'adapters.qq.enabled', defaultValue: true, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: 'QQ 消息收发总闸' },
  { id: 'cfg.adapters.wechat', label: '微信 iLink', group: 'QQ', source: 'config', configPath: 'adapters.wechat.enabled', defaultValue: false, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: '微信私聊收发总闸（需先运行 tools/wechat-login.mjs 扫码绑定，默认关）' },
  { id: 'cfg.adapters.audio', label: '声音', group: '声音', source: 'config', configPath: 'adapters.audio.enabled', defaultValue: true, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: '媒体/音量控制' },
  { id: 'cfg.adapters.brain', label: '大脑', group: '设置与修复', source: 'config', configPath: 'adapters.brain.enabled', defaultValue: true, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: '对话大脑' },
  { id: 'cfg.adapters.browser', label: '浏览器只读', group: '看', source: 'config', configPath: 'adapters.browser.enabled', defaultValue: true, requires: [], danger: false, userTunable: true, actionId: 'browser.start', metricId: null, desc: '连调试端口读页面' },
  { id: 'cfg.adapters.exec', label: '执行器', group: '她的能力', source: 'config', configPath: 'adapters.exec.enabled', defaultValue: true, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: '白名单脚本执行' },
  { id: 'cfg.code', label: '跑代码', group: '她的能力', source: 'config', configPath: 'code.enabled', defaultValue: false, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: 'code_run 总闸：模型现场写 python/node 脚本。默认关；开后每次执行仍要人确认，且无 OS 沙箱（边界=当前 Windows 用户权限）' },
  { id: 'cfg.search', label: '联网搜索', group: '看', source: 'config', configPath: 'search.enabled', defaultValue: true, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: '查当前信息' },
  { id: 'cfg.vision', label: '看屏幕', group: '看', source: 'config', configPath: 'vision.enabled', defaultValue: true, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: '截屏与 OCR' },
  { id: 'cfg.desktop', label: '桌面操作', group: '桌面', source: 'config', configPath: 'desktop.enabled', defaultValue: true, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: '桌面三档闸门总开关' },
  { id: 'cfg.gsvi', label: '本地语音合成', group: '声音', source: 'config', configPath: 'gsvi.enabled', defaultValue: true, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: '本地 TTS 总闸（tts.provider 为任一引擎时都看它）' },
  { id: 'cfg.genie', label: 'Genie 轻量合成', group: '声音', source: 'config', configPath: 'genie.enabled', defaultValue: true, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: 'tts.provider=genie 时生效；首次要下模型资源' },
  { id: 'cfg.semantic', label: '语义向量检索', group: '记忆与账', source: 'config', configPath: 'semantic.enabled', defaultValue: false, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: '要另配 embedding 服务；关闭时用本地关键词重排' },
  { id: 'cfg.life', label: '主动行为', group: '记忆与账', source: 'config', configPath: 'life.enabled', defaultValue: true, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: '作息/主动发一句' },
  { id: 'cfg.diary', label: '日记', group: '记忆与账', source: 'config', configPath: 'diary.enabled', defaultValue: true, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: '日记注入' },
  { id: 'cfg.dream', label: '睡眠整理', group: '记忆与账', source: 'config', configPath: 'dream.enabled', defaultValue: true, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: '每天整理作息档案（只桌面、不进记忆）' },
  { id: 'cfg.brief', label: '晨间简报', group: '记忆与账', source: 'config', configPath: 'brief.enabled', defaultValue: true, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: '定时汇总目标/日程/任务/作息，只报不做' },
  { id: 'cfg.forecast', label: '主动预测', group: '记忆与账', source: 'config', configPath: 'forecast.enabled', defaultValue: true, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: '产提议落盘记命中率；auto 提议交执行器走原审批链，高风险恒不执行' },
  { id: 'cfg.raid', label: '团本指挥', group: '看与说', source: 'config', configPath: 'raid.enabled', defaultValue: true, requires: ['cfg.gsvi', 'cfg.adapters.brain', 'cfg.vision'], danger: false, userTunable: true, actionId: null, metricId: null, desc: '自己录机制、看图自动喊口令；只读屏幕+说话，绝不碰键鼠/反作弊，默认关着不擅自盯屏' },
  { id: 'cfg.play', label: '解说陪玩', group: '看与说', source: 'config', configPath: 'play.enabled', defaultValue: true, requires: ['cfg.adapters.brain', 'cfg.vision'], danger: false, userTunable: true, actionId: null, metricId: null, desc: '开箱即用的基础陪玩：画面变化才说一句短评，30秒间隔/每天20次上限；只读屏幕+说话，默认关着不擅自盯屏' },
  { id: 'cfg.cognition', label: '认知图谱', group: '记忆与账', source: 'config', configPath: 'cognition.enabled', defaultValue: true, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: '认知图谱进上下文' },
  { id: 'cfg.skill', label: '技能层', group: '她的能力', source: 'config', configPath: 'skill.enabled', defaultValue: true, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: '按命中 trigger 把 data/skills/*/SKILL.md 的工作流说明注入上下文；只是提示词，不改权限' },
  { id: 'cfg.affect', label: '情绪状态', group: '记忆与账', source: 'config', configPath: 'affect.enabled', defaultValue: true, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: '情绪状态注入' },
  { id: 'cfg.calendar', label: '日历', group: '记忆与账', source: 'config', configPath: 'calendar.enabled', defaultValue: true, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: '日历上下文' },
  { id: 'cfg.notify', label: '通知服务', group: '设置与修复', source: 'config', configPath: 'notify.enabled', defaultValue: true, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: '通知接口' },
  { id: 'cfg.openai', label: 'OpenAI 兼容口', group: '设置与修复', source: 'config', configPath: 'openai.enabled', defaultValue: false, requires: [], danger: false, userTunable: true, actionId: null, metricId: null, desc: '对外兼容接口' },
  // 死开关 / 不可触达的内部开关：登记但不呈现，防止误导（调研结论）
  { id: 'cfg.astrbotSend', label: 'AstrBot 外发（已失效）', group: 'QQ', source: 'config', configPath: 'astrbotSend.enabled', defaultValue: true, requires: [], danger: false, userTunable: false, actionId: null, metricId: null, desc: '代码里无人读取，登记仅为留档' },
  { id: 'cfg.browser.autoConnect', label: '开机连浏览器', group: '看', source: 'config', configPath: 'adapters.browser.config.autoConnect', defaultValue: true, requires: ['cfg.adapters.browser'], danger: false, userTunable: true, actionId: null, metricId: null, desc: '开机自动连回环 CDP' },
]);

// —— 能力（工具）：从 CAPABILITIES 派生，避免复制 id ——
// requires 只写真实存在的依赖（配置总闸 / 其它能力），不确定的不写。
const CAPABILITY_REQUIRES = Object.freeze({
  web_search: ['cfg.search'],
  look: ['cfg.vision'],
  desktop_look: ['cfg.vision', 'cfg.desktop'],
  browser_tabs: ['cfg.adapters.browser'],
  tts_speak: ['cfg.gsvi'],
  tts_synth: ['cfg.gsvi'],
  tts_save_phrase: ['cfg.gsvi'],
  qq_voice: ['cfg.gsvi', 'cfg.adapters.qq'],
  routine_view: ['cfg.dream'],
  routine_run: ['cfg.dream'],
  brief_view: ['cfg.brief'],
  brief_run: ['cfg.brief'],
  forecast_view: ['cfg.forecast'],
  forecast_run: ['cfg.forecast'],
  forecast_feedback: ['cfg.forecast'],
  forecast_exec: ['cfg.forecast'],
  raid_add: ['cfg.raid'],
  raid_template: ['cfg.raid'],
  raid_remove: ['cfg.raid'],
  raid_list: ['cfg.raid'],
  raid_view: ['cfg.raid'],
  raid_watch: ['cfg.raid'],
  raid_call: ['cfg.raid'],
  play_watch: ['cfg.play'],
  play_view: ['cfg.play'],
  desktop_open: ['cfg.desktop'],
  desktop_focus: ['cfg.desktop'],
  desktop_keys: ['cfg.desktop'],
  desktop_click: ['cfg.desktop'],
  desktop_type: ['cfg.desktop'],
  desktop_scroll: ['cfg.desktop'],
  desktop_drag: ['cfg.desktop'],
  desktop_windows: ['cfg.desktop'],
  code_run: ['cfg.code'],
});

const CAP_FEATURES = Object.freeze(CAPABILITIES.map((c) => ({
  id: `cap:${c.id}`,
  rawId: c.id,
  label: c.label,
  group: c.group === '看' ? '看' : (c.group === '记' ? '记忆与账' : '她的能力'),
  source: 'capability',
  defaultValue: true,
  requires: [...(CAPABILITY_REQUIRES[c.id] ?? [])],
  danger: !!c.danger,
  userTunable: false,   // 工具本身不直接拨，靠 config/settings/权限档位控制
  actionId: null,
  metricId: null,
  desc: c.desc,
})));

export const FEATURES = Object.freeze([...SETTINGS_FEATURES, ...CONFIG_FEATURES, ...CAP_FEATURES]);

const BY_ID = new Map(FEATURES.map((f) => [f.id, f]));

export function listFeatures() {
  return FEATURES.map((f) => ({ ...f, requires: [...f.requires] }));
}

export function getFeature(id) {
  const f = BY_ID.get(String(id ?? ''));
  return f ? { ...f, requires: [...f.requires] } : null;
}

// settings 的默认值从清单派生 —— settings.js 不再手写第二份
export function settingsDefaults() {
  const out = {};
  for (const f of SETTINGS_FEATURES) out[f.id] = f.defaultValue;
  return out;
}

function readPath(obj, dotted) {
  let cur = obj;
  for (const seg of String(dotted ?? '').split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[seg];
  }
  return cur;
}

// 解析 feature 当前值。ctx = { settings, config, runtime }
export function resolveValue(feature, ctx = {}) {
  const f = typeof feature === 'string' ? getFeature(feature) : feature;
  if (!f) return undefined;
  if (f.source === 'settings') return ctx.settings?.get?.(f.id) ?? f.defaultValue;
  if (f.source === 'config') {
    const v = readPath(ctx.config, f.configPath);
    return v === undefined ? f.defaultValue : v;
  }
  if (f.source === 'capability') {
    // 能力本身「在不在」= 清单里有 + 没被运行态禁用；这里只做声明层，运行态由调用方补
    return true;
  }
  return ctx.runtime?.[f.id] ?? f.defaultValue;
}

// 依赖判定：返回 { ok, locked, missing:[{id,label,value}] }
// 依赖项的「满足」= 当前值为真（布尔）或非空（字符串/对象）。
function satisfied(value) {
  if (value === true) return true;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'number') return value > 0;
  return !!value;
}

export function checkRequires(feature, ctx = {}) {
  const f = typeof feature === 'string' ? getFeature(feature) : feature;
  if (!f) return { ok: false, locked: true, missing: [{ id: String(feature), label: '不存在', value: undefined }] };
  const missing = [];
  for (const depId of f.requires) {
    const dep = getFeature(depId);
    const value = resolveValue(dep ?? depId, ctx);
    if (!satisfied(value)) {
      missing.push({ id: depId, label: dep?.label ?? depId, value });
    }
  }
  return { ok: missing.length === 0, locked: missing.length > 0, missing };
}

// 给人看的视图：按 group 分组，每项带当前值、依赖状态、能不能拨
export function featureView(ctx = {}) {
  const groups = {};
  for (const f of FEATURES) {
    if (!f.userTunable) continue;
    const req = checkRequires(f, ctx);
    const row = {
      id: f.id, label: f.label, group: f.group, source: f.source,
      value: resolveValue(f, ctx), danger: f.danger,
      locked: req.locked, missing: req.missing,
      actionId: f.actionId, metricId: f.metricId, desc: f.desc,
    };
    (groups[row.group] ??= []).push(row);
  }
  return groups;
}

// 运行闸口：依赖被「显式关闭」才拦。缺失/默认不拦 —— 这样新机器、精简配置不会被误伤，
// 只有用户真的在 config 里写了 enabled:false 才生效。
// 返回 { blocked:boolean, reason:string }，给 registry.runTool 用。
export function checkRuntimeGate(toolId, ctx = {}) {
  const f = getFeature(`cap:${toolId}`);
  if (!f) return { blocked: false, reason: '' };
  const blockedBy = [];
  for (const depId of f.requires) {
    const dep = getFeature(depId);
    if (!dep || dep.source !== 'config') continue;
    const v = readPath(ctx.config, dep.configPath);
    if (v === false) blockedBy.push(dep.label);
  }
  if (!blockedBy.length) return { blocked: false, reason: '' };
  return { blocked: true, reason: `这个能力被关掉了：${blockedBy.join('、')}（在 config 里把对应开关打开）` };
}

// 启动自检：requires 指向的 id 必须都存在（fail-loud，别让依赖写了不存在的东西）
export function validateManifest() {
  const problems = [];
  for (const f of FEATURES) {
    for (const dep of f.requires) {
      if (!BY_ID.has(dep)) problems.push(`${f.id} 依赖不存在的 ${dep}`);
    }
  }
  return problems;
}
