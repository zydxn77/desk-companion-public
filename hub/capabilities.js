// 她的能力清单 —— 单一真相源
//
// 为什么要单独一份：这些能力（工具）会越来越多，也会换实现。
// 清单在**这里**，工具提供者按清单注册；以后想换掉某一项（比如把 OCR 换成视觉模型），
// 只改对应那条的 impl 绑定，不用动清单、不用动壳。
//
// 字段：
//   id      工具 id（模型输出 [[run:<id>|...]] 用的就是它）
//   label   给人看的名字（径向盘「她的能力」也读它）
//   desc    给模型看的说明（写清参数）
//   danger  要不要人确认（true = 走 ActionManager 的确认）
//   group   分组（给人看：看/记/做）
//   impl    实现绑定名（在 hub/index.js 的 runTool 里对应一个 case；换实现就换这里）
export const CAPABILITIES = Object.freeze([
  { id: 'web_search', label: '联网搜索', desc: '查当前信息（新闻/价格/版本/文档），参数：查询词', danger: false, group: '看', impl: 'search.search' },
  // 2026-12-01：搜索之后想细看某一条 —— 读回 markdown 正文（只读，不执行页面脚本）
  { id: 'web_fetch', label: '读网页正文', desc: '给一个链接，读回它的 markdown 正文（默认截到 8000 字）。搜索到有用的那一条、想细看就用它，参数：链接', danger: false, group: '看', impl: 'fetch.page' },
  { id: 'look', label: '看屏幕', desc: '截屏并读出屏幕上的文字（要授权；只读文字，不是理解画面）', danger: false, group: '看', impl: 'vision.look' },
  { id: 'browser_tabs', label: '看浏览器标签页', desc: '读当前标签页（要他先授权；只读）', danger: false, group: '看', impl: 'browser.listTabs' },
  // 2026-11-30：DOM 级点击 —— 认网页元素不认屏幕坐标，窗口挪了/被挡也不点偏。
  { id: 'browser_click', label: '点网页里的东西', desc: '点网页里的按钮/链接/播放键（认元素不认坐标，不点偏）。参数：要点的可见文字，或 CSS 选择器；可选第几个。要点网页里的按钮优先用它，desktop_click 是兜底', danger: false, group: '做', impl: 'browser.click' },
  { id: 'goal_list', label: '看目标', desc: '列出当前目标（含状态与进度），参数：无', danger: false, group: '记', impl: 'goals.list' },
  { id: 'goal_add', label: '提一个目标', desc: '提一个目标候选（只能 PROPOSED，要他点头才作数），参数：标题', danger: false, group: '记', impl: 'goals.create' },
  { id: 'goal_progress', label: '记目标进度', desc: '参数：目标id、进度0-1、备注（可选）', danger: false, group: '记', impl: 'goals.apply(progress)' },
  { id: 'memory_search', label: '翻记忆', desc: '按关键词找记得的事，参数：关键词（可空）', danger: false, group: '记', impl: 'brain.memory.list' },
  { id: 'memory_add', label: '记一件事', desc: '参数：要记的一句话', danger: false, group: '记', impl: 'brain.memory.add' },
  { id: 'memory_correct', label: '改记忆', desc: '参数：记忆id、新正文（旧正文会进历史）', danger: true, group: '记', impl: 'brain.memory.correct' },
  { id: 'memory_retract', label: '撤回记忆', desc: '参数：记忆id、原因（软撤，记录还在）', danger: true, group: '记', impl: 'brain.memory.retract' },
  { id: 'desktop_open', label: '打开一个软件', desc: '从白名单开软件，参数：软件名（notepad/calc/explorer 之类）', danger: false, group: '做', impl: 'desktop.openApp' },
  { id: 'desktop_focus', label: '把窗口叫到前面', desc: '按窗口标题子串找并前置，参数：标题片段', danger: false, group: '做', impl: 'desktop.focusWindow' },
  { id: 'desktop_keys', label: '发一组按键', desc: '白名单按键（enter/esc/tab/方向/ctrl+s 等），参数：按键，用逗号分隔', danger: false, group: '做', impl: 'desktop.sendKeys' },
  // X11：复刻 dsh-orb 的「手」。**不是每次确认**：由「任务授权」在要用时自动开、这一轮结束/超时自动关。
  // 危险确认那一层在这一组上关掉，但闸门换成：只桌面、必须有一次任务授权、每次动作都进审计。
  { id: 'desktop_windows', label: '列打开的窗口', desc: '列出有标题的窗口（进程/标题），参数：无', danger: false, group: '看', impl: 'desktop.windows' },
  { id: 'desktop_look', label: '截当前窗口', desc: '把前台窗口截成图片并给出路径，参数：无', danger: false, group: '看', impl: 'desktop.screenshot' },
  { id: 'desktop_click', label: '点一下', desc: '在截图的 0–1000 比例坐标点鼠标，参数：x,y，可选 button=left/right', danger: false, group: '做', impl: 'desktop.click' },
  { id: 'desktop_type', label: '输入文字', desc: '把文字粘进当前焦点（剪贴板+Ctrl+V），参数：文字（≤300字）', danger: false, group: '做', impl: 'desktop.type' },
  { id: 'desktop_scroll', label: '滚一下', desc: '在截图 0–1000 比例坐标处滚动，参数：x,y，可选 direction=up/down，amount=1-10', danger: false, group: '做', impl: 'desktop.scroll' },
  { id: 'desktop_drag', label: '拖一下', desc: '从截图 0–1000 比例坐标拖到另一点，参数：x1,y1,x2,y2', danger: false, group: '做', impl: 'desktop.drag' },

  // 2026-11-20：给她「读文件、改代码」的手。读默认放行，写/改要一次「任务授权」；
  // 路径一律相对工作区，跑不出根目录，.git / private / node_modules 不让碰。
  { id: 'open_url', label: '打开网页', desc: '参数：网址，或用别名（dsh = DSH 网页）；系统默认浏览器打开。他要开网页就直接调它，别反问网址', danger: false, group: '做', impl: 'shell.openExternal' },
  { id: 'local_env', label: '看本机环境', desc: '系统/CPU/shell/已装工具链（含注册表 PATH，治「装了却找不到」），参数：可选 full', danger: false, group: '看', impl: 'env.local' },
  { id: 'file_list', label: '列目录', desc: '列工作区里的文件，参数：目录（默认 .；换根写 ws: 或 project:），可选 depth=1-3', danger: false, group: '看', impl: 'files.list' },
  { id: 'file_read', label: '读文件', desc: '读一个文件的内容，参数：路径（相对工作区；别的根写 ws:xxx）', danger: false, group: '看', impl: 'files.read' },
  { id: 'file_grep', label: '搜内容', desc: '在工作区里按关键字找，参数：关键字，可选 目录、max=命中上限', danger: false, group: '看', impl: 'files.grep' },
  { id: 'file_write', label: '写文件', desc: '整份写一个文件（会覆盖），参数：路径、内容。要任务授权', danger: false, group: '做', impl: 'files.write' },
  { id: 'file_edit', label: '改一段', desc: '按片段替换：参数：路径、原片段、新片段。要任务授权', danger: false, group: '做', impl: 'files.edit' },
  // 2026-11-27 V1.1：跑一次性脚本（python/node）。danger:true → 走 ActionManager 确认链。
  // 安全契约：代码在指定目录启动，实际边界是当前 Windows 用户权限，不保证限制在工作目录内。
  { id: 'code_run', label: '跑一段代码', desc: '跑 python/node 脚本做批量处理/统计/测试。必须用 JSON 形式传参：{"lang":"python","code":"...","reason":"...","timeoutMs":30000}。危险，要人确认；确认时会显示完整代码。代码在指定工作目录启动，执行范围以当前 Windows 用户权限为边界，不保证只能访问工作目录', danger: true, group: '做', impl: 'code.run' },

  // 2026-11-20：MCP。一个看目录、一个调一次；服务器清单在 config.mcp.servers
  { id: 'mcp_tools', label: '看 MCP 工具', desc: '列 MCP 服务器上有哪些工具、要什么参数，参数：服务器名（可空）', danger: false, group: '看', impl: 'mcp.listAll' },
  { id: 'mcp_call', label: '调 MCP 工具', desc: '参数：服务器名、工具名、参数JSON（如 {"queries":["600519"]}）', danger: false, group: '看', impl: 'mcp.call' },
  // 2026-11-27：Windows Computer Use Pro 专用能力。拆出来是为了让确认条说得清
  // 「操作哪个窗口、做什么」，也便于逐项授权；通用 mcp_call 保留 ask 作兜底闸门。
  { id: 'win_list', label: '列窗口句柄', desc: '列出窗口的 hwnd/进程/DPI 矩形/UIPI 状态，参数：无（只读）', danger: false, group: '看', impl: 'mcp.call' },
  { id: 'win_inspect', label: '看窗口内容', desc: '读一个窗口的控件树/文字/OCR/截图，参数：窗口标题或 hwnd、视图(controls/text/ocr/image)（只读）', danger: false, group: '看', impl: 'mcp.call' },
  { id: 'win_act', label: '后台操作控件', desc: '不移动鼠标地操作窗口控件（invoke/focus/set_value 等）。参数：窗口、控件定位、动作。危险，要授权+确认', danger: true, group: '做', impl: 'mcp.call' },
  { id: 'win_type', label: '往窗口输入', desc: '用私密剪贴板往指定窗口输入中文/多行文字。参数：窗口、文字。危险，要授权+确认', danger: true, group: '做', impl: 'mcp.call' },
  // 2026-11-20：盯盘。「沪深300 到 2500 点提醒我」→ watch_add|沪深300|2500|price|>=
  // 2026-11-21：数值提到第 2 位（必填在前）—— 不带字段/比较符的写法也要能直接用
  { id: 'watch_add', label: '加一条盯盘', desc: '参数：标的（如沪深300）、数值（如 2500）、可选字段(price/changePct/volume)、可选比较符(>=/<=/>/<)、可选说话模板、可选冷却分钟', danger: false, group: '做', impl: 'watch.add' },
  { id: 'watch_list', label: '看盯盘清单', desc: '列出正在盯的条件与上次触发时间，参数：无', danger: false, group: '看', impl: 'watch.list' },
  // 2026-11-21：任务信箱 + 半自动问网页版
  { id: 'diary_write', label: '写今天的日记', desc: '把今天的对话写成日记（已有就不覆盖；说得太少会拒），参数：无', danger: false, group: '记', impl: 'diary.write' },
  // 2026-11-24 睡眠整理：作息是「关于他的事实」，独立档案，不进记忆也不改人格
  { id: 'routine_view', label: '看他的作息', desc: '看最近几天的作息档案（睡眠整理每天自动写好），参数：可选天数', danger: false, group: '记', impl: 'dream.contextBlock' },
  { id: 'routine_run', label: '整理某天作息', desc: '手动整理某天的作息档案（已有不覆盖），参数：日期 YYYY-MM-DD（默认昨天）', danger: false, group: '记', impl: 'dream.run' },
  // 2026-11-24 第②③步：晨间简报（只报不做）+ 预测执行（只产提议不执行、记命中率）
  { id: 'brief_view', label: '看晨间简报', desc: '看最近一份晨间简报（目标/日程/任务/作息汇总，只报不做），参数：可选 1 表示连依据一起看', danger: false, group: '看', impl: 'brief.view' },
  { id: 'brief_run', label: '生成简报', desc: '手动生成某天的晨间简报（已有不覆盖），参数：可选日期 YYYY-MM-DD、可选 1 强制重生成', danger: false, group: '记', impl: 'brief.run' },
  { id: 'forecast_view', label: '看接下来的提议', desc: '看预测出的候选方向与命中率（只提议、不执行），参数：可选条数', danger: false, group: '看', impl: 'forecast.view' },
  { id: 'forecast_run', label: '预测下一步', desc: '根据眼前的目标/日程/任务预测几个方向并落盘；判为 auto 的会立刻交给执行器（走原审计/审批链，高风险恒不执行），参数：无', danger: false, group: '看', impl: 'forecast.propose' },
  { id: 'forecast_feedback', label: '记预测准不准', desc: '给一条预测提议记命中或落空，参数：提议id、outcome(hit/miss)', danger: false, group: '记', impl: 'forecast.resolve' },
  { id: 'forecast_exec', label: '执行预测提议', desc: '把一条提议送进执行器：走原审计/审批链，人确认后才动手。参数：提议id，可选 1 强制试（只跳 auto 判据，高风险与总闸仍拦）', danger: false, group: '做', impl: 'forecast.executeProposal' },
  { id: 'raid_add', label: '录一条团本机制', desc: '录副本机制：副本|机制名|喊什么|画面特征|阶段|冷却毫秒|规则JSON。规则支持 OCR 关键词(match)、取色(color)、模板图(image)——检测到就喊，不用每次问模型。也可简写关键词串', danger: false, group: '记', impl: 'raid.addCue' },
  { id: 'raid_template', label: '存一张团本模板图', desc: '把模板图片存进 data/raid/templates/，录机制的 image 规则按文件名引用它', danger: false, group: '记', impl: 'raid.template' },
  { id: 'raid_remove', label: '删一条团本机制', desc: '删掉一条已录的机制，参数：副本、机制名或id', danger: false, group: '记', impl: 'raid.removeCue' },
  { id: 'raid_list', label: '看录过哪些副本', desc: '列出所有副本档案和机制条数，参数：无', danger: false, group: '看', impl: 'raid.list' },
  { id: 'raid_view', label: '看当前副本机制', desc: '看当前副本的全部机制、开关与冷却状态，参数：无', danger: false, group: '看', impl: 'raid.view' },
  { id: 'raid_watch', label: '开关看图指挥', desc: '开/关自动看图喊机制。参数 副本|on或off|间隔秒；默认关，不擅自盯屏幕', danger: false, group: '做', impl: 'raid.setActive' },
  { id: 'raid_call', label: '手动喊一条机制', desc: '立刻喊出一条已录的指挥语（流式播报），参数：机制名或id', danger: false, group: '做', impl: 'raid.call' },
  // 2026-12-05 基础陪玩（解说型）：不用录档案，画面变化才说一句，和团本指挥互斥
  { id: 'play_watch', label: '开关解说陪玩', desc: '开/关基础陪玩（解说型）。参数 on或off；画面变化才说一句，默认关，只读屏幕+说话', danger: false, group: '做', impl: 'play.toggle' },
  { id: 'play_view', label: '看解说陪玩状态', desc: '看基础陪玩的开关、今日次数和统计，参数：无', danger: false, group: '看', impl: 'play.view' },
  { id: 'dsh_task', label: '交给 DSH', desc: '参数：任务描述，可选 urgent=1、可选期限；写进信箱，等 DSH 那边执行', danger: false, group: '做', impl: 'mailbox.send' },
  { id: 'web_ask', label: '问网页版', desc: '参数：问题；也可写成（网址, 问题）。只开网页并把问题放剪贴板，回车由人按', danger: false, group: '做', impl: 'web.ask' },
  // 2026-11-24：多步任务的进度表。step 状态只有模型能改，finish 是「提议完成」——
  // 真正收尾仍归人（跟 goal 的 PROPOSED 一个口径）。崩溃后 plan_next 能接着做。
  { id: 'plan_new', label: '建任务表', desc: '参数：任务标题、步骤（标点和中文逗号都当分隔符；步骤里本身有逗号就用字符串数组）。最多 20 步', danger: false, group: '做', impl: 'plan.create' },
  { id: 'plan_next', label: '下一步', desc: '看当前任务做到哪一步（崩溃后靠它恢复），参数：无', danger: false, group: '看', impl: 'plan.next' },
  { id: 'plan_step', label: '标记步骤', desc: '参数：第几步（从 1 开始）、状态(todo/doing/done/blocked)、可选备注', danger: false, group: '做', impl: 'plan.step' },
  { id: 'plan_finish', label: '完成任务表', desc: '提议收尾当前任务（仍需人确认），参数：可选备注', danger: false, group: '做', impl: 'plan.finish' },
  // 2026-11-24：把文字用本地 GSVI 合成成 wav 文件，给别的软件用（图片提醒、闹钟……）。
  // 跟「说一句」的区别：这个只落文件、不弹气泡不出声；模型以前没这个工具，只能甩 PowerShell。
  { id: 'tts_synth', label: '合成语音文件', desc: '把一段文字用本地音色合成 wav 文件存到桌面（给别的软件用，不当场念）。参数：要说的话、可选文件名（默认 灵溪语音-时间戳.wav）', danger: false, group: '做', impl: 'tts.synth' },
  // 2026-11-27：本地当场念一句（桌面音箱出声）。之前只有工作台菜单能「说一句」，
  // QQ/打字明确要求「在本地说出来」时她没工具、搬旧架构的「没开语音开关」当借口。
  // 只在本机出声、不外发，danger:false；复用中枢 speakAloud 的同一套 GSVI 实例。
  { id: 'tts_speak', label: '本地念一句话', desc: '把一句话用本地音色当场念出来（桌面音箱出声，不存文件、不发 QQ）。参数：要说的话。只在本地出声，没有「语音开关」，别再说没开', danger: false, group: '做', impl: 'tts.speak' },
  // 2026-11-26：他说「把这句存成常用语音 / 记住这句常说的话」，就预生成进缓存，之后开口接近 0ms。
  // 会改配置并占一点内存，走确认链（danger:true → 默认 ask）。
  { id: 'tts_save_phrase', label: '存常用语音', desc: '把一句话预生成成常用语音，之后说这句接近 0ms 开口。参数：要说的话、可选语气（calm/happy/sad 或 平静/开心/伤心，默认平静）。最多 50 条，需确认', danger: true, group: '做', impl: 'tts.savePhrase' },
  // 2026-12-03：把群号加进 QQ 群白名单。写 config/hub.json，锁定为必须确认，只增不删。
  { id: 'qq_allow_group', label: '加 QQ 群白名单', desc: '把一个 QQ 群号加进白名单（只加不删，改完立即生效）。只有他明确说「把群 X 加白名单 / 让这个群能回话」才用；参数：群号（5–12 位数字，不是私聊号）。必须他确认后才能写', danger: true, group: '做', impl: 'qq.allowGroup' },
  // 2026-12-03：删除用户自己导入的音色。删权重文件+清单条目，不可逆，锁定必须确认。
  { id: 'voice_delete', label: '删除音色', desc: '删掉一个自己导入的音色（权重文件和参考音一起删，不可恢复）。内置音色不许删。只有他明确说「删掉音色 X / 不要这个音色了」才用，并要他先确认音色名；参数：音色 id', danger: true, group: '做', impl: 'voice.delete' },
  // 2026-11-25：代说打的字 → 合成语音 → 发成 QQ 群语音消息（NapCat record 段）。
  { id: 'qq_voice', label: '发 QQ 语音到群', desc: '把一段文字用本地音色合成后作为一条 QQ 语音消息发到指定群。只要群里有人明确要求「发语音 / 用语音 / 念出来 / 语音消息」才用（本人或群友都算），她自己绝不主动发；普通「说一句 / 发一句 / 在群里说」一律发文字。参数：群号（可省略）|要说的话。白名单只有一个群时别写群号也别问，工具自动发那个群；多个群才需要写。白名单已在配置里设好，不要为此去读或搜配置文件，只有真不在白名单时工具才会回「群不在白名单」，照着回话即可。对外发消息，需确认', danger: true, group: '做', impl: 'qq.sendVoice' },
]);

export function listCapabilities() {
  return CAPABILITIES.map((c) => ({ ...c }));
}

export function capabilityIds() {
  return CAPABILITIES.map((c) => c.id);
}

export function getCapability(id) {
  return CAPABILITIES.find((c) => c.id === String(id ?? '')) ?? null;
}
