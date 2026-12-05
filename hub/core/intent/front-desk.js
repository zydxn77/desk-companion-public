// 前台分流 —— 一句消息进来，先判「闲聊」还是「办事」（2026-11-24）
//
// 借鉴 EchoBot 的 Decision Layer，但**只借前半段**：不搞后台 Agent、不搞双份提示词，
// 只在工具清单拼进 system 之前做一次保守分流：
//   - 闲聊：这一轮不给模型看工具清单（原生 tools 参数也不传），省 token、少 OOC；
//   - 其余（含拿不准的）：一律照旧走全套工具 —— 宁可多给工具，不能该干活时她没手。
//
// 为什么不做「命中任务词 → 走工具，否则闲聊」：那会漏掉「帮我弄一下」「继续」这类
// 没有关键词但确实是任务的句子。这里反过来：**只有明确是闲聊才摘工具**，默认是任务。
//
// 三档路由模式抄 EchoBot：
//   auto       规则快筛（默认）
//   chat_only  永远闲聊（纯陪伴时刻，彻底不碰工具）
//   force_agent 永远办事（强制干活）
//
// 规则命中优先级：先排除「确认执行/待办」这类必须走工具的，再判闲聊。
// 这是纯函数，不联网、不读配置；配置由调用方传进来。

export const ROUTE_MODES = Object.freeze(['auto', 'chat_only', 'force_agent']);
export const DEFAULT_ROUTE_MODE = 'auto';

// 这些词一出现，就算长得像闲聊也别摘工具 —— 它们是任务的尾巴或确认。
// 「继续」「好了」「行」是确认执行；「查一下」「记得吗」是记忆检索；
// 「什么时候」「几点」常跟着提醒/日程。
const TASK_FIRST = [
  /(?:确认|执行吧|照做|就这么办|开始吧|继续|接着|然后呢|下一步)/,
  /(?:记(?:得|得吗|住|下来)?|查(?:一下|查|找)|搜索|搜一下|回忆|之前(?:说过|那次)|刚才)/,
  /(?:提醒|定时|闹钟|几(?:点|时)|什么时候|周[一二三四五六日末]|明天|后天|每周|每天)/,
  /(?:文件|代码|脚本|项目|仓库|目录|工作区|记忆|技能|skill|工具|tool|插件|配置|设置)/i,
  /(?:打开|运行|执行|安装|卸载|切换|关掉|关闭|重启|截(?:图|屏)|录(?:音|屏))/,
  /\[\[run:|^\/[\w-]+/,                       // 文本工具标记 / 斜杠命令
];

// 明确是闲聊的模式。短、口语、不带宾语。
const CHAT_PATTERNS = [
  /^(?:你好|嗨|哈喽|hi|hello|hey|早|早上好|中午好|下午好|晚上好|晚安|再见|拜拜|bye)[!！。.~～\s啦呀呢嘛哦]*$/i,
  /^(?:在吗|在不在|在么|睡了吗|忙吗|吃了吗|干嘛呢|干啥呢)[?？!！。.~～\s]*$/,
  /^(?:谢谢|多谢|谢啦|感谢|辛苦了|好的|收到|嗯+|哦+|啊+|行吧|好吧|ok|okay|thanks|thx)[!！。.~～\s啦呀呢嘛哦]*$/i,
  /^(?:我爱你|喜欢你|想你了|亲亲|抱抱|么么|好人|真棒|加油|厉害|可爱|好耶|呜呜|哈哈+|呵呵+|嘿嘿+)[!！。.~～\s啦呀呢嘛哦]*$/,
  /^(?:你是谁|你叫什么|介绍一下你自己|做自我介绍)[?？!！。.~～\s]*$/,
  /^(?:讲个(?:笑话|故事)|来个(?:笑话|故事)|陪我(?:聊|聊聊|聊会儿|说说话|待会|待会儿))[!！。.~～\s啦呀呢嘛哦]*$/,
];

// 图片/文件附件这一轮一律按任务走 —— 她要「看图说话」，不能没工具/没视觉上下文。
function hasAttachment(meta) {
  const images = meta?.images;
  const files = meta?.files ?? meta?.attachments;
  return (Array.isArray(images) && images.length > 0) || (Array.isArray(files) && files.length > 0);
}

export function normalizeRouteMode(value) {
  const m = String(value ?? '').trim().toLowerCase();
  return ROUTE_MODES.includes(m) ? m : DEFAULT_ROUTE_MODE;
}

/**
 * 判这一轮要不要给她工具。
 * @param {string} text 用户这一句
 * @param {object} [meta] { images, files, routeMode }
 * @returns {{route:'chat'|'agent', reason:string, mode:string}}
 */
export function routeTurn(text, meta = {}) {
  const mode = normalizeRouteMode(meta.routeMode);
  if (mode === 'chat_only') return { route: 'chat', reason: '强制闲聊模式', mode };
  if (mode === 'force_agent') return { route: 'agent', reason: '强制任务模式', mode };

  const clean = String(text ?? '').trim();
  if (!clean) return { route: 'chat', reason: '空消息', mode };
  if (hasAttachment(meta)) return { route: 'agent', reason: '这一轮带图片/文件', mode };
  if (TASK_FIRST.some((re) => re.test(clean))) return { route: 'agent', reason: '任务线索优先', mode };
  if (CHAT_PATTERNS.some((re) => re.test(clean))) return { route: 'chat', reason: '明确闲聊', mode };
  // 拿不准：照旧走全套工具，绝不误伤
  return { route: 'agent', reason: '拿不准，保守走工具', mode };
}

export const isChatty = (text, meta) => routeTurn(text, meta).route === 'chat';
