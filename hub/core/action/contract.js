// 能力契约 —— V2 B6
//
// 为什么：13 个工具以前只有「id + 说明」，没有形状。模型给错参数，要到执行里才炸；
// 超时、成本、幂等键各写各的。这一层把三样东西钉在同一个地方：
//
//   1. **参数形状**：位置参数（`[[run:id|a|b]]`）照旧 —— 适配层把位置映射成命名参数再校验；
//   2. **超时**：默认 10s；网络/危险动作 30s（§14.4 初值）。到期按失败终态收口，别挂着；
//   3. **成本级别 + 幂等**：给人看的成本档（free/local/network/model），幂等键沿用
//      `correlationId + payloadHash`（V2 T2.1 定的那套，不另起第二本账）。
//
// 红线：**旧调用不能破**。exec 白名单工具（echo/rm/…）没有契约，直接放行；
// 只有 13 个「她的能力」走校验，且校验失败是「请求被拒」，不是抛到模型脸上。

import { CAPABILITIES } from '../../capabilities.js';

export const DEFAULT_TIMEOUT_MS = 10_000;
export const NETWORK_TIMEOUT_MS = 30_000;

const str = (extra = {}) => ({ type: 'string', ...extra });
const int = (extra = {}) => ({ type: 'number', ...extra });

// 一个契约：params 是按位置排的说明，input/output 是等价 JSON Schema（给人看、给将来的 B7 用）
function contract({ id, params = [], output = { type: 'object' }, timeoutMs = DEFAULT_TIMEOUT_MS, cost = 'local', note = '' }) {
  const properties = {};
  const required = [];
  for (const p of params) {
    properties[p.name] = { type: p.type ?? 'string', ...(p.maxLength ? { maxLength: p.maxLength } : {}), ...(p.enum ? { enum: p.enum } : {}), ...(p.pattern ? { pattern: p.pattern } : {}), ...(p.minimum != null ? { minimum: p.minimum } : {}) };
    if (p.required) required.push(p.name);
  }
  return {
    id,
    note,
    cost,
    timeoutMs,
    idempotency: 'correlationId+payloadHash',
    params,
    input: { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false },
    output,
  };
}

// 13 个能力，一条一条写清楚。位置参数 = 模型 `[[run:id|a|b]]` 里的 a、b。
export const CONTRACTS = Object.freeze({
  web_search: contract({
    id: 'web_search',
    params: [{ name: 'query', required: true, maxLength: 200 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, items: { type: 'array' } } },
    timeoutMs: NETWORK_TIMEOUT_MS,
    cost: 'network',
    note: '一次出网搜索；参数里的多个位置会拼成一句查询',
  }),
  // 2026-12-01：搜索之后的下一步 —— 读回正文。只读，不跑页面脚本。
  web_fetch: contract({
    id: 'web_fetch',
    params: [{ name: 'url', required: true, maxLength: 8192 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, title: { type: 'string' }, content: { type: 'string' }, chars: { type: 'integer' } } },
    timeoutMs: 30000,
    cost: 'network',
    note: '读一页网页正文并转成 markdown；取不到正文会明说，不会给空壳',
  }),
  look: contract({
    id: 'look',
    params: [],
    output: { type: 'object', properties: { text: { type: 'string' } } },
    timeoutMs: NETWORK_TIMEOUT_MS,
    cost: 'local',
    note: '截屏 + OCR，本地跑；不传参数',
  }),
  browser_tabs: contract({
    id: 'browser_tabs',
    params: [],
    output: { type: 'object', properties: { tabs: { type: 'array' } } },
    timeoutMs: NETWORK_TIMEOUT_MS,
    cost: 'local',
    note: '读当前标签页；没授权会被权限层拒',
  }),
  // 2026-11-30：DOM 级点击。params 顺序：文字 / CSS 选择器 / 第几个（可选）。
  browser_click: contract({
    id: 'browser_click',
    params: [
      { name: 'byText', type: 'string', required: false, note: '要点的可见文字（按钮名/链接文字），与 bySelector 二选一' },
      { name: 'bySelector', type: 'string', required: false, note: 'CSS 选择器，与 byText 二选一' },
      { name: 'index', type: 'integer', required: false, default: 0, note: '同名第几个，0 起' },
    ],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, clicked: { type: 'string' }, url: { type: 'string' } } },
    timeoutMs: NETWORK_TIMEOUT_MS,
    cost: 'local',
    note: 'DOM 级点击网页按钮/播放键：认元素不认坐标，窗口挪了也不点偏。要点网页里的东西优先用它。需要浏览器开调试端口（9222），没授权会被权限层拒',
  }),
  goal_list: contract({
    id: 'goal_list',
    params: [],
    output: { type: 'object', properties: { goals: { type: 'array' } } },
    cost: 'free',
  }),
  goal_add: contract({
    id: 'goal_add',
    params: [{ name: 'title', required: true, maxLength: 200 }, { name: 'detail', maxLength: 500 }],
    output: { type: 'object', properties: { goal: { type: 'object' } } },
    cost: 'free',
    note: '只能提 PROPOSED，确认归用户',
  }),
  goal_progress: contract({
    id: 'goal_progress',
    params: [
      { name: 'id', required: true, maxLength: 64 },
      { name: 'progress', required: true, type: 'number', minimum: 0 },
      { name: 'note', maxLength: 200 },
    ],
    output: { type: 'object', properties: { goal: { type: 'object' } } },
    cost: 'free',
  }),
  memory_search: contract({
    id: 'memory_search',
    params: [{ name: 'query', maxLength: 100 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, items: { type: 'array' } } },
    cost: 'free',
  }),
  memory_add: contract({
    id: 'memory_add',
    params: [{ name: 'text', required: true, maxLength: 500 }],
    output: { type: 'object', properties: { fact: { type: 'object' } } },
    cost: 'free',
    note: 'M1：模型经这里落 model 出处',
  }),
  memory_correct: contract({
    id: 'memory_correct',
    params: [{ name: 'id', required: true, maxLength: 64 }, { name: 'text', required: true, maxLength: 500 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'string' } } },
    cost: 'free',
    note: '危险动作（danger 在能力清单里）：改记忆要人确认',
  }),
  memory_retract: contract({
    id: 'memory_retract',
    params: [{ name: 'id', required: true, maxLength: 64 }, { name: 'note', maxLength: 200 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, status: { type: 'string' } } },
    cost: 'free',
  }),
  desktop_open: contract({
    id: 'desktop_open',
    params: [{ name: 'key', required: true, maxLength: 40 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' } } },
    timeoutMs: NETWORK_TIMEOUT_MS,
    cost: 'local',
    note: '白名单软件名（notepad/calc/explorer…），未知名字由桌面控制层拒',
  }),
  desktop_focus: contract({
    id: 'desktop_focus',
    params: [{ name: 'title', required: true, maxLength: 120 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' } } },
    timeoutMs: NETWORK_TIMEOUT_MS,
    cost: 'local',
  }),
  desktop_keys: contract({
    id: 'desktop_keys',
    params: [{ name: 'keys', required: true, maxLength: 200 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' } } },
    timeoutMs: NETWORK_TIMEOUT_MS,
    cost: 'local',
    note: '逗号分隔的按键；白名单在桌面控制层',
  }),
  // X11：GUI 操作（危险，每次确认）。坐标是屏幕像素，允许负值（多屏）。
  desktop_windows: contract({
    id: 'desktop_windows',
    params: [],
    output: { type: 'object', properties: { windows: { type: 'array' } } },
    timeoutMs: NETWORK_TIMEOUT_MS,
    cost: 'local',
    note: '只读：列有标题的窗口',
  }),
  desktop_look: contract({
    id: 'desktop_look',
    params: [],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, path: { type: 'string' }, size: { type: 'string' } } },
    timeoutMs: NETWORK_TIMEOUT_MS,
    cost: 'local',
    note: '截前台窗口成 PNG；路径给回模型（要看内容走 look/OCR）',
  }),
  desktop_click: contract({
    id: 'desktop_click',
    params: [
      { name: 'x', required: true, type: 'number', minimum: 0, maximum: 1000 },
      { name: 'y', required: true, type: 'number', minimum: 0, maximum: 1000 },
      { name: 'button', maxLength: 8 },
    ],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, x: { type: 'number' }, y: { type: 'number' } } },
    timeoutMs: NETWORK_TIMEOUT_MS,
    cost: 'local',
    note: '危险：点屏幕坐标；组合键点击暂不支持',
  }),
  desktop_type: contract({
    id: 'desktop_type',
    params: [{ name: 'text', required: true, maxLength: 300 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, chars: { type: 'number' } } },
    timeoutMs: NETWORK_TIMEOUT_MS,
    cost: 'local',
    note: '危险：剪贴板+Ctrl+V 输入，会覆盖剪贴板',
  }),
  desktop_scroll: contract({
    id: 'desktop_scroll',
    params: [
      { name: 'x', required: true, type: 'number', minimum: 0, maximum: 1000 },
      { name: 'y', required: true, type: 'number', minimum: 0, maximum: 1000 },
      { name: 'direction', maxLength: 8 },
      { name: 'amount', type: 'number', minimum: 1, maximum: 10 },
    ],
    output: { type: 'object', properties: { ok: { type: 'boolean' } } },
    timeoutMs: NETWORK_TIMEOUT_MS,
    cost: 'local',
    note: '危险：在坐标处滚动，幅度 1–10',
  }),
  desktop_drag: contract({
    id: 'desktop_drag',
    params: [
      { name: 'x1', required: true, type: 'number', minimum: 0, maximum: 1000 },
      { name: 'y1', required: true, type: 'number', minimum: 0, maximum: 1000 },
      { name: 'x2', required: true, type: 'number', minimum: 0, maximum: 1000 },
      { name: 'y2', required: true, type: 'number', minimum: 0, maximum: 1000 },
    ],
    output: { type: 'object', properties: { ok: { type: 'boolean' } } },
    timeoutMs: NETWORK_TIMEOUT_MS,
    cost: 'local',
    note: '危险：按住左键从一点拖到另一点',
  }),
  // 2026-11-20：文件四件。路径都是相对工作区；内容会落盘，所以给足超时但限制体积。
  open_url: contract({
    id: 'open_url',
    params: [{ name: 'url', required: true, maxLength: 500 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, url: { type: 'string' } } },
    timeoutMs: 10_000,
    cost: 'local',
    note: '只接受 http/https；实际打开由壳调系统浏览器',
  }),
  local_env: contract({
    id: 'local_env',
    params: [{ name: 'detail', required: false, maxLength: 10 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } } },
    timeoutMs: 30_000,
    cost: 'local',
    note: '缓存 60 秒；带 full 时略过缓存重探',
  }),
  file_list: contract({
    id: 'file_list',
    params: [{ name: 'path', required: false, maxLength: 300 }, { name: 'depth', type: 'number', minimum: 1, maximum: 3 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, entries: { type: 'array' } } },
    timeoutMs: 15_000,
    cost: 'local',
    note: '列目录，depth 默认 1；.git / private / node_modules 不列',
  }),
  file_read: contract({
    id: 'file_read',
    params: [{ name: 'path', required: true, maxLength: 300 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } } },
    timeoutMs: 15_000,
    cost: 'local',
    note: '读一个文件；超过 200KB 拒读',
  }),
  file_grep: contract({
    id: 'file_grep',
    params: [{ name: 'pattern', required: true, maxLength: 200 }, { name: 'path', required: false, maxLength: 300 }, { name: 'max', type: 'number', minimum: 1, maximum: 200 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, hits: { type: 'array' } } },
    timeoutMs: 30_000,
    cost: 'local',
    note: '按正则找，默认 50 条命中',
  }),
  file_write: contract({
    id: 'file_write',
    params: [{ name: 'path', required: true, maxLength: 300 }, { name: 'text', required: true, maxLength: 400_000 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, bytes: { type: 'number' } } },
    timeoutMs: 30_000,
    cost: 'local',
    note: '整份写（会覆盖）；要任务授权',
  }),
  file_edit: contract({
    id: 'file_edit',
    params: [{ name: 'path', required: true, maxLength: 300 }, { name: 'find', required: true, maxLength: 4000 }, { name: 'replace', required: false, maxLength: 4000 }, { name: 'all', required: false, maxLength: 10 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, replaced: { type: 'number' } } },
    timeoutMs: 30_000,
    cost: 'local',
    note: '按片段替换；片段不唯一时要 all=all；要任务授权',
  }),
  mcp_tools: contract({
    id: 'mcp_tools',
    params: [{ name: 'server', required: false, maxLength: 60 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, servers: { type: 'array' } } },
    timeoutMs: 90_000,
    cost: 'local',
    note: '列 MCP 服务器上的工具；首次调用会真的把服务器起起来',
  }),
  mcp_call: contract({
    id: 'mcp_call',
    params: [{ name: 'server', required: true, maxLength: 60 }, { name: 'tool', required: true, maxLength: 80 }, { name: 'argsJson', required: false, maxLength: 4000 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } } },
    timeoutMs: 90_000,
    cost: 'network',
    note: '参数是 JSON 文本；要 query 的先 mcp_tools 看形状',
  }),
  // 2026-11-27：Windows Computer Use Pro 专用契约。server 固定 windows-mcp，
  // 模型只能给窗口/控件/文字，拼不了任意 MCP 工具名（通用 mcp_call 另留 ask 兜底）。
  win_list: contract({
    id: 'win_list',
    params: [{ name: 'query', required: false, maxLength: 80 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } } },
    timeoutMs: 30_000,
    cost: 'local',
    note: '列窗口：返回 hwnd、进程、DPI 矩形、UIPI 状态；窗口重名时用它消歧。只读',
  }),
  win_inspect: contract({
    id: 'win_inspect',
    params: [{ name: 'window', required: true, maxLength: 120 }, { name: 'view', required: false, maxLength: 20 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } } },
    timeoutMs: 90_000,
    cost: 'local',
    note: '看窗口：view 取 controls/text/ocr/image，默认 controls；要给窗口标题或 hwnd:。只读，不移动鼠标',
  }),
  win_act: contract({
    id: 'win_act',
    params: [{ name: 'window', required: true, maxLength: 120 }, { name: 'target', required: true, maxLength: 200 }, { name: 'operation', required: true, maxLength: 40 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } } },
    timeoutMs: 90_000,
    cost: 'local',
    note: '后台操作控件：不移动用户鼠标。window 用 hwnd: 或标题，target 用控件名/automation_id，operation 取 invoke/focus/set_value/toggle/select/expand/collapse。危险，要授权+确认；禁止指向灵溪自己的窗口',
  }),
  win_type: contract({
    id: 'win_type',
    params: [{ name: 'window', required: true, maxLength: 120 }, { name: 'text', required: true, maxLength: 3000 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } } },
    timeoutMs: 90_000,
    cost: 'local',
    note: '往指定窗口输入中文/多行文字：私密剪贴板 + 回读校验，验不过不自动回车。危险，要授权+确认',
  }),
  watch_add: contract({
    id: 'watch_add',
    // 2026-11-21（异源复核 #2）：必填必须排在可选前面。
    // 位置参数是按契约顺序取的，可选夹在必填中间时，`|沪深300|2500` 会把 2500 当成 field，
    // `|沪深300|||2500` 又会在丢掉空位后整体前移 —— 两种写法都错。
    params: [
      { name: 'query', required: true, maxLength: 40 },
      { name: 'value', required: true, type: 'number' },
      { name: 'field', required: false, enum: ['price', 'changePct', 'volume'] },
      { name: 'op', required: false, enum: ['>=', '<=', '>', '<'] },
      { name: 'say', required: false, maxLength: 200 },
      { name: 'cooldownMin', required: false, type: 'number', minimum: 0, maximum: 1440 },
    ],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, item: { type: 'object' } } },
    timeoutMs: 15_000,
    cost: 'local',
    note: '加一条盯盘条件；运行时加的存 data/watch-items.json，重启还在',
  }),
  diary_write: contract({
    id: 'diary_write',
    params: [],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, day: { type: 'string' } } },
    timeoutMs: 120_000,
    cost: 'network',
    note: '写当天日记；已有就不再写，说得太少会拒',
  }),
  // 2026-11-24 睡眠整理：作息档案的看与手动整理（只读/幂等，不进记忆不改人格）
  routine_view: contract({
    id: 'routine_view',
    params: [{ name: 'days', required: false, type: 'number', minimum: 1, maximum: 7 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } } },
    timeoutMs: 10_000,
    cost: 'free',
    note: '看最近几天的作息档案（睡眠整理每天写好的），只桌面',
  }),
  routine_run: contract({
    id: 'routine_run',
    params: [{ name: 'day', required: false, maxLength: 10 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, day: { type: 'string' } } },
    timeoutMs: 120_000,
    cost: 'network',
    note: '手动整理某天作息；已有不覆盖，材料太少会拒',
  }),
  // 2026-11-24 第②③步：晨间简报 + 预测执行（都只读/只产提议，不触发任何动作）
  brief_view: contract({
    id: 'brief_view',
    params: [{ name: 'withEvidence', required: false, maxLength: 8 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' }, day: { type: 'string' } } },
    timeoutMs: 10_000,
    cost: 'free',
    note: '看最近一份晨间简报；带 1 连依据一起看',
  }),
  brief_run: contract({
    id: 'brief_run',
    params: [{ name: 'day', required: false, maxLength: 10 }, { name: 'force', required: false, maxLength: 8 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, day: { type: 'string' }, text: { type: 'string' } } },
    timeoutMs: 120_000,
    cost: 'network',
    note: '手动生成某天晨间简报；已有不覆盖，材料为空会拒',
  }),
  forecast_view: contract({
    id: 'forecast_view',
    params: [{ name: 'limit', required: false, type: 'number', minimum: 1, maximum: 50 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, items: { type: 'array' } } },
    timeoutMs: 10_000,
    cost: 'free',
    note: '看最近的预测提议与命中率；只读不执行',
  }),
  forecast_run: contract({
    id: 'forecast_run',
    params: [],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, proposals: { type: 'array' } } },
    timeoutMs: 30_000,
    cost: 'local',
    note: '根据眼前的事预测几个方向并落盘；判为 auto 的立刻交执行器走原审批链，高风险恒不执行',
  }),
  forecast_feedback: contract({
    id: 'forecast_feedback',
    params: [{ name: 'id', required: true, maxLength: 40 }, { name: 'outcome', required: true, maxLength: 8 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, outcome: { type: 'string' } } },
    timeoutMs: 10_000,
    cost: 'local',
    note: '给一条预测记命中/落空（outcome=hit/miss），回流命中率',
  }),
  forecast_exec: contract({
    id: 'forecast_exec',
    params: [{ name: 'id', required: true, maxLength: 64 }, { name: 'force', required: false, maxLength: 8 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, state: { type: 'string' }, needConfirm: { type: 'boolean' } } },
    timeoutMs: 30_000,
    cost: 'local',
    note: '把一条预测提议送进执行器，走 ActionManager 原审批链；高风险恒不执行',
  }),
  raid_add: contract({
    id: 'raid_add',
    params: [
      { name: 'boss', required: true, maxLength: 60 },
      { name: 'name', required: true, maxLength: 24 },
      { name: 'say', required: true, maxLength: 120 },
      { name: 'hint', required: false, maxLength: 300 },
      { name: 'phase', required: false, maxLength: 24 },
      { name: 'cooldownMs', required: false, type: 'number', minimum: 0, maximum: 300000 },
      { name: 'rule', required: false, maxLength: 600 },
    ],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, cue: { type: 'object' }, error: { type: 'string' } } },
    timeoutMs: 10_000,
    cost: 'local',
    note: '录一条副本机制。前 6 参：副本|机制名|喊什么|画面特征|阶段|冷却毫秒。第 7 参 rule 是 JSON：{"match":"分散,散开","matchMode":"any|all","notMatch":"已解除","color":{"rgb":"#ff0000","x":0,"y":0,"w":8,"h":8,"tol":40,"ratio":0.6},"image":{"file":"tpl.png","threshold":0.86}}。也可直接写逗号串当关键词。只写档案，不碰游戏',
  }),
  raid_template: contract({
    id: 'raid_template',
    params: [{ name: 'path', required: true, maxLength: 500 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, file: { type: 'string' }, error: { type: 'string' } } },
    timeoutMs: 10_000,
    cost: 'local',
    note: '把一张模板图片复制进 data/raid/templates/，录机制的 image 规则用文件名引用它',
  }),
  raid_remove: contract({
    id: 'raid_remove',
    params: [{ name: 'boss', required: true, maxLength: 60 }, { name: 'cue', required: true, maxLength: 60 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, name: { type: 'string' }, error: { type: 'string' } } },
    timeoutMs: 10_000,
    cost: 'local',
    note: '删一条已录的副本机制（按机制名或 id）',
  }),
  raid_list: contract({
    id: 'raid_list',
    params: [],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, items: { type: 'array' }, text: { type: 'string' } } },
    timeoutMs: 10_000,
    cost: 'local',
    note: '列出所有副本档案与机制条数；只读',
  }),
  raid_view: contract({
    id: 'raid_view',
    params: [],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, watching: { type: 'boolean' }, text: { type: 'string' } } },
    timeoutMs: 10_000,
    cost: 'local',
    note: '看当前副本的机制、开关与冷却状态；只读',
  }),
  raid_watch: contract({
    id: 'raid_watch',
    params: [
      { name: 'boss', required: false, maxLength: 60 },
      { name: 'watching', required: true, maxLength: 8 },
      { name: 'intervalSec', required: false, type: 'number', minimum: 2, maximum: 120 },
    ],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, state: { type: 'object' } } },
    timeoutMs: 10_000,
    cost: 'local',
    note: '开关自动看图指挥（on/off）。只读屏幕+说话，绝不碰游戏输入；默认关',
  }),
  play_watch: contract({
    id: 'play_watch',
    params: [{ name: 'mode', required: false, maxLength: 8 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, watching: { type: 'boolean' } } },
    timeoutMs: 10_000,
    cost: 'local',
    note: '开关基础陪玩（解说型，on/off）。画面变化才说一句短评；只读屏幕+说话，默认关',
  }),
  play_view: contract({
    id: 'play_view',
    params: [],
    output: { type: 'object', properties: { ok: { type: 'boolean' } } },
    timeoutMs: 10_000,
    cost: 'local',
    note: '看基础陪玩的开关、频控和统计；只读',
  }),
  raid_call: contract({
    id: 'raid_call',
    params: [{ name: 'cue', required: true, maxLength: 60 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, name: { type: 'string' }, say: { type: 'string' } } },
    timeoutMs: 15_000,
    cost: 'local',
    note: '手动喊一条已录的指挥语（逐句流式播报）；不走冷却门控',
  }),
  dsh_task: contract({
    id: 'dsh_task',
    params: [{ name: 'text', required: true, maxLength: 2000 }, { name: 'urgent', required: false, maxLength: 10 }, { name: 'due', required: false, maxLength: 32 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'string' } } },
    timeoutMs: 10_000,
    cost: 'local',
    note: '写文件信箱，不启动进程；DSH 下次会话读走',
  }),
  web_ask: contract({
    id: 'web_ask',
    params: [{ name: 'question', required: true, maxLength: 1000 }, { name: 'url', required: false, maxLength: 300 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, url: { type: 'string' } } },
    timeoutMs: 15_000,
    cost: 'local',
    note: '只开网页 + 剪贴板，不自动提交（B3 半自动）',
  }),
  watch_list: contract({
    id: 'watch_list',
    params: [],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, items: { type: 'array' } } },
    timeoutMs: 10_000,
    cost: 'local',
    note: '列出盯盘条件与上次触发时间',
  }),
  // 2026-11-24：多步任务的进度表（原生 tool calling 的「干活」补丁）
  plan_new: contract({
    id: 'plan_new',
    params: [
      { name: 'title', required: true, maxLength: 200 },
      { name: 'steps', required: true, maxLength: 4000 },
    ],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, plan: { type: 'object' } } },
    cost: 'free',
    note: 'steps 可以是 JSON 数组，也可以用 | 分隔；最多 20 步',
  }),
  plan_next: contract({
    id: 'plan_next',
    params: [],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, step: { type: 'object' } } },
    cost: 'free',
    note: '当前任务做到哪一步；崩溃重启后靠它续上',
  }),
  plan_step: contract({
    id: 'plan_step',
    params: [
      { name: 'i', required: true, type: 'number', minimum: 1, maximum: 20 },
      { name: 'status', required: true, maxLength: 12, enum: ['todo', 'doing', 'done', 'blocked'] },
      { name: 'note', maxLength: 200 },
    ],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, plan: { type: 'object' } } },
    cost: 'free',
    note: '标一步的状态；i 从 1 开始',
  }),
  plan_finish: contract({
    id: 'plan_finish',
    params: [{ name: 'note', maxLength: 200 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, plan: { type: 'object' } } },
    cost: 'free',
    note: '提议完成任务表；归档留痕，是否收尾仍归人',
  }),
  // 2026-11-27：本地当场念一句。复用中枢 speakAloud（同一套 GSVI 实例），
  // 只在本机出声、不外发。首次合成可能要拉起 GSVI，给足超时。
  tts_speak: contract({
    id: 'tts_speak',
    params: [{ name: 'text', required: true, maxLength: 300 }],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' }, error: { type: 'string' } } },
    timeoutMs: 200_000,
    cost: 'local',
    note: '用本地音色把一句话当场念出来（桌面音箱出声）。只出声、不存文件、不发 QQ；没有「语音开关」',
  }),
  // 2026-11-24：合成语音到文件。首次合成可能要拉起 GSVI（几十秒），给足超时。
  tts_synth: contract({
    id: 'tts_synth',
    params: [
      { name: 'text', required: true, maxLength: 500 },
      { name: 'file', maxLength: 120 },
    ],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, file: { type: 'string' }, path: { type: 'string' } } },
    timeoutMs: 200_000,
    cost: 'local',
    note: '用本地 GSVI 合成 wav 存桌面；只出文件不出声，文件名可选且只认安全字符',
  }),
  // 2026-11-26：把一句话预生成进固定句缓存（改 hub/tts-server/gsv-lite-phrases.json + 通知服务热重载）。
  // 首次预生成 1~3s，服务重启后可能要等模型加载，给足超时。danger 由 capabilities 声明。
  tts_save_phrase: contract({
    id: 'tts_save_phrase',
    params: [
      { name: 'text', required: true, maxLength: 60 },
      { name: 'mood', maxLength: 10 },
    ],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' }, mood: { type: 'string' }, count: { type: 'number' }, reloaded: { type: 'boolean' } } },
    timeoutMs: 200_000,
    cost: 'local',
    note: '一句常用话 → 预生成缓存；第二参数可给 calm/happy/sad 或中文语气，默认 calm。最多 50 条，重复存会回绝，需确认',
  }),
  // 2026-12-03：把群号加进 QQ 白名单（写 config/hub.json，只增不删，锁定为必须确认）。
  qq_allow_group: contract({
    id: 'qq_allow_group',
    params: [
      { name: 'groupId', required: true, pattern: '^\\d{5,12}$', maxLength: 12 },
    ],
    output: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' }, added: { type: 'boolean' }, group: { type: 'string' },
        groups: { type: 'array', items: { type: 'string' } }, text: { type: 'string' }, error: { type: 'string' },
      },
    },
    timeoutMs: 30_000,
    cost: 'local',
    note: '把一个 QQ 群号加进白名单，让他以后能在群里回话。只有他明确说「把群 X 加白名单 / 让这个群能回话」才用；群号必须是他给的 5–12 位数字，不能拿私聊号当群号，也不能自己猜群。只加不删，改完立即生效；危险操作，要他确认后才写配置',
  }),
  // 2026-12-03：删除自定义音色。只删用户导入的，保护内置；危险操作，锁定必须确认。
  voice_delete: contract({
    id: 'voice_delete',
    params: [
      { name: 'id', required: true, pattern: '^[a-z0-9_-]{1,64}$', maxLength: 64 },
    ],
    output: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' }, id: { type: 'string' }, label: { type: 'string' },
        voice: { type: 'string' }, text: { type: 'string' }, error: { type: 'string' },
      },
    },
    timeoutMs: 60_000,
    cost: 'local',
    note: '删掉一个自己导入的音色（权重+清单一起删，不可恢复）。内置音色/reference 不许删。只有他明确说「删掉音色 X / 不要这个音色了」才用，音色名要他先确认；危险操作，必须他确认后才执行',
  }),
  // 2026-11-25：文字 → 本地音色合成 → QQ 群语音消息（NapCat record 段）。danger 由 capabilities 声明。
  qq_voice: contract({
    id: 'qq_voice',
    // 2026-11-29：groupId 从必填改选填。必填时原生 function calling 的 schema 会逼着模型
    // 先问「哪个群」——可白名单只有一个群时这问题纯属多余，他已被问烦。
    // 省略群号是安全的：runQqVoice 只在白名单恰好一个群时自动填那个群，多群仍要求写明，
    // 且目标始终过白名单校验。放开 schema 不等于放开收件人。
    params: [
      { name: 'groupId', required: false, maxLength: 24 },
      { name: 'text', required: true, maxLength: 500 },
    ],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, group: { type: 'string' }, text: { type: 'string' } } },
    timeoutMs: 200_000,
    cost: 'network',
    note: '把一段文字合成成语音发到 QQ 群。**只要群里有人明确要求「发语音 / 用语音 / 念出来 / 语音消息」才用这个工具**（本人或群友都算）；「说一句 / 发一句 / 在群里说」一律用 send_qq 发文字，她自己绝不主动发语音。参数：群号（9 位数字，可省略）+ 要说的话。白名单只有一个群时直接省略群号、工具会自动发到那个群，不要反问用户是哪个群；只有白名单有多个群才需要写群号。白名单在配置里设好了，不要去翻配置文件。对外发消息，走确认链',
  }),
  // 2026-11-25：文字消息发 QQ。补契约让原生 function calling 下能带参数——
  // 之前没契约 → schema 是空对象 → 模型只能输出空 args → 一直"内容是空的"。
  send_qq: contract({
    id: 'send_qq',
    params: [
      { name: 'target', required: false, maxLength: 60 },
      { name: 'text', required: false, maxLength: 1000 },
    ],
    output: { type: 'object', properties: { ok: { type: 'boolean' }, to: { type: 'string' }, error: { type: 'string' } } },
    timeoutMs: 30_000,
    cost: 'network',
    note: '给 QQ 发一条文字消息。第一个参数是群号（9 位数字）或会话标识（qq:group:xxx），第二个是要发的内容。白名单只有一个群时群号可省略，省略就发那个群，不要反问用户是哪个群；要发私聊写 qq:private:号。白名单在配置里设好了，不要翻配置文件。对外发消息，走确认链',
  }),
  // 2026-11-27 V1.1：跑一次性脚本。代码里常有 | 换行，位置传参必被拆开 → 必须 JSON 形式。
  // 参数顺序即位置顺序：lang / code / reason / timeoutMs。
  code_run: contract({
    id: 'code_run',
    params: [
      { name: 'lang', required: true, enum: ['python', 'node'] },
      { name: 'code', required: true, maxLength: 40_000 },
      { name: 'reason', required: true, maxLength: 300 },
      { name: 'timeoutMs', type: 'number', minimum: 1000 },
    ],
    output: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' }, status: { type: 'string' }, stdout: { type: 'string' },
        stderr: { type: 'string' }, taskId: { type: 'string' }, error: { type: 'string' },
      },
    },
    timeoutMs: 120_000,
    cost: 'local',
    note: '跑 python/node 一次性脚本。必须用 JSON 形式 [[run:code_run|{"lang":"python","code":"...","reason":"...","timeoutMs":30000}]]，代码里有 | 换行时位置传参会被拆坏。危险，要人确认；确认界面显示完整代码。代码在指定目录启动，实际边界是当前 Windows 用户权限，不保证限制在工作目录内',
  }),
});

export function contractFor(id) {
  return CONTRACTS[String(id ?? '')] ?? null;
}

export function listContracts() {
  return Object.values(CONTRACTS).map((c) => ({ ...c }));
}

// 契约层自检：能力清单里每一个都要有契约（少一条就是「新能力没写形状」）
export function missingContracts() {
  return CAPABILITIES.map((c) => c.id).filter((id) => !CONTRACTS[id]);
}

class ContractError extends Error {
  constructor(message, code = 'BAD_ARGS') {
    super(message);
    this.name = 'ContractError';
    this.code = code;
  }
}

// 位置参数 → 命名参数 → 校验。返回 { ok, params, error }
// 多余的位置参数不静默丢掉：多数工具按「拼成一句」处理，这里只做长度与必填校验，拼接交给 runTool。
export function validateArgs(toolId, args = []) {
  const c = contractFor(toolId);
  if (!c) return { ok: true, params: {}, contract: null };   // exec 白名单工具：不在契约范围
  const list = (Array.isArray(args) ? args : []).map((a) => String(a ?? '').trim());
  const params = {};
  // 必填按位置取；尾部可选参数允许缺省
  for (let i = 0; i < c.params.length; i++) {
    const def = c.params[i];
    const raw = list[i];
    if (raw == null || raw === '') {
      if (def.required) return { ok: false, error: badArgs(`${c.id} 缺参数「${def.name}」`), contract: c };
      continue;
    }
    if (def.type === 'number') {
      const n = Number(raw);
      if (!Number.isFinite(n)) return { ok: false, error: badArgs(`${c.id} 的参数「${def.name}」要是数字，实际「${raw}」`), contract: c };
      if (def.minimum != null && n < def.minimum) return { ok: false, error: badArgs(`${c.id} 的参数「${def.name}」不能小于 ${def.minimum}`), contract: c };
      params[def.name] = n;
      continue;
    }
    if (def.maxLength && raw.length > def.maxLength) {
      return { ok: false, error: badArgs(`${c.id} 的参数「${def.name}」太长（${raw.length} > ${def.maxLength}）`), contract: c };
    }
    if (def.enum && !def.enum.includes(raw)) {
      return { ok: false, error: badArgs(`${c.id} 的参数「${def.name}」只能是 ${def.enum.join('/')}`), contract: c };
    }
    if (def.pattern) {
      let re;
      try { re = new RegExp(def.pattern); } catch { /* 契约写错了就当没有这层 */ }
      if (re && !re.test(raw)) {
        return { ok: false, error: badArgs(`${c.id} 的参数「${def.name}」格式不对（应匹配 ${def.pattern}）`), contract: c };
      }
    }
    params[def.name] = raw;
  }
  return { ok: true, params, contract: c };
}

// JSON 形式的意图（`[[run:file_write|{"path":"a.js","text":"x"}]]`）按**契约名**取参：
// 按键序取会把 `{"text":..,"path":..}` 的 path 和 text 对调（2026-11-21 异源复核 #3）。
// 返回按契约顺序排好的位置参数，交给 validateArgs 照旧校验。
export function bindJsonArgs(toolId, json) {
  const c = contractFor(toolId);
  if (!c) return { ok: true, args: [], contract: null };   // exec 白名单工具：没有契约，按位置放
  const obj = json && typeof json === 'object' && !Array.isArray(json) ? json : {};
  const known = new Set(c.params.map((p) => p.name));
  const extra = Object.keys(obj).filter((k) => !known.has(k));
  // 多出来的键要报错：`{"content":...}` 这种写错名字的，静默丢掉等于改一个空文件
  if (extra.length) return { ok: false, error: badArgs(`${c.id} 没有这些参数：${extra.join('、')}`), contract: c };
  const args = c.params.map((p) => {
    const v = obj[p.name];
    return v == null ? '' : (typeof v === 'string' ? v : String(v));
  });
  return { ok: true, args, contract: c };
}

function badArgs(message) {
  return new ContractError(message, 'BAD_ARGS');
}

export { ContractError };

// 超时：到期按失败收口（调用方把 error 写进终态），不悬挂
export function withTimeout(promise, ms, label = '工具') {
  const limit = Number(ms) > 0 ? Number(ms) : DEFAULT_TIMEOUT_MS;
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new ContractError(`${label}超时（${limit}ms）`, 'TIMEOUT')), limit);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// 执行一个能力：按它自己的契约超时收口。timeoutMs 只给自检/调用方显式缩短用（模型给不了）。
export function runWithContract(toolId, work, { timeoutMs } = {}) {
  const c = contractFor(toolId);
  const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : (c?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  return withTimeout(work, limit, `工具 ${toolId} `);
}
