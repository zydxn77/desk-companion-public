// Conversation Orchestrator —— V2 T1.3
//
// 它只拥有**流程**，不拥有领域逻辑：
//
//   拼上下文（人格 → 工具 → 记忆 → 历史 → 这一句） → 调 ModelProvider → 交回去
//
// 「取」还是调用方的（历史在 brain 的会话表里、记忆在 Memory 里、工具清单在 registry 里），
// 这样换掉任何一块都不用改这个文件。等到 T1.4 的 Context Assembly 成形，再把「取」也搬进来。
//
// 两条硬约束（以前散在 brain 的注释里，现在写进代码）：
//   1) **只能有一条 system 消息**。本地 Qwen 模板见到第二条 system 直接 400（2026-11-13 实测）；
//      所以人格 / 工具清单 / 记忆 / 外部塞进来的 system 全部拼进同一条，顺序：人格→工具→记忆→其它。
//   2) 图片读不到就跳过，不许让整轮对话失败。

import { readFile } from 'node:fs/promises';
import { composeSystem } from '../persona/index.js';

function mimeOf(p) {
  if (/\.(jpe?g)$/i.test(p)) return 'jpeg';
  if (/\.webp$/i.test(p)) return 'webp';
  return 'png';
}

export function createOrchestrator({ getProvider, collectContext = null, readImage = readFile } = {}) {
  if (typeof getProvider !== 'function') throw new Error('orchestrator 需要 getProvider()');

  // 拼这一次请求的消息数组（纯拼装，不联网；给测试与将来的 Context Assembly 复用）
  async function assemble({ text, persona, toolsPrompt = '', memoryBlock = '', diaryBlock = '', routineBlock = '', affectBlock = '', cognitiveBlock = '', skillBlock = '', summaryBlock = '', goalBlock = '', eventBlock = '', envBlock = '', calendarBlock = '', dateBlock = '', mediaBlock = '', identityBlock = '', history = [], images = [], extraMessages = [] }) {
    const sysParts = [];
    // 2026-11-29 群聊认人：先说「这句是谁说的」再给人格。身份是理解这句话的前提；
    // 它是治理级信息，不进 text、不受历史预算裁剪（selectHistory/trimHistory 都碰不到）。
    if (identityBlock) sysParts.push(String(identityBlock));
    if (persona) sysParts.push(persona);
    // 2026-11-28 会话摘要：上一轮的六分区压缩，紧跟人格（近况层），仍并入唯一 system。
    if (summaryBlock) sysParts.push(summaryBlock);
    if (dateBlock) sysParts.push(dateBlock);
    if (toolsPrompt) sysParts.push(toolsPrompt);
    // 2026-11-28 技能层：命中的工作流说明紧接工具清单（讲「怎么用」，跟「有什么」放一起）
    if (skillBlock) sysParts.push(skillBlock);
    if (memoryBlock) sysParts.push(memoryBlock);
    // X3：她自己的日记（她写给他的那段）。放在记忆之后、目标之前 —— 先「记得」，再「想做什么」。
    if (diaryBlock) sysParts.push(diaryBlock);
    // 2026-11-24 睡眠整理：他的作息档案（跟日记一样先「记得」，不参与决策）
    if (routineBlock) sysParts.push(routineBlock);
    // X6：她现在的状态（记下来的情绪，不参与决策）
    if (affectBlock) sysParts.push(affectBlock);
    // X4-C：资料里的观点（别人的话，标来源；不是她的立场）
    if (cognitiveBlock) sysParts.push(cognitiveBlock);
    // 顺序：人格 → 工具 → 记忆 → 目标 → 环境 → 刚才的事 → 外部塞进来的 system
    // （T4.4/Phase 5：目标与事件都只在这里「念」，不是记忆的一部分）
    if (goalBlock) sysParts.push(goalBlock);
    // 2026-11-15：环境（天气这类 env.* 的快照）只念最新值，不参与判断
    if (envBlock) sysParts.push(envBlock);
    if (eventBlock) sysParts.push(eventBlock);
    if (calendarBlock) sysParts.push(calendarBlock);
    if (mediaBlock) sysParts.push(mediaBlock);

    const historyRest = [];
    for (const m of Array.isArray(history) ? history : []) {
      if (m?.role === 'system') { if (m.content) sysParts.push(String(m.content)); }
      else historyRest.push(m);
    }

    const messages = [
      { role: 'system', content: composeSystem(sysParts) },
      ...historyRest,
    ];

    let lastUser = { role: 'user', content: text };
    let hasImages = false;
    if (Array.isArray(images) && images.length) {
      const parts = [{ type: 'text', text }];
      for (const p of images.slice(0, 3)) {
        try {
          // AstrBot 传过来的是 data URL（QQ 图片已被它转成 base64），
          // 桌面/工具那条路传的仍是本地路径 —— 两种都收，别再 readFile 一个 data URL。
          const url = /^data:image\//i.test(String(p))
            ? String(p)
            : `data:image/${mimeOf(p)};base64,${(await readImage(p)).toString('base64')}`;
          parts.push({ type: 'image_url', image_url: { url } });
        } catch { /* 这张读不到就跳过 */ }
      }
      if (parts.length > 1) { lastUser = { role: 'user', content: parts }; hasImages = true; }
    }
    messages.push(lastUser);
    // 原生工具回灌：assistant(tool_calls) + tool 结果必须排在触发它的 user 消息**之后**，
    // 否则 OpenAI 协议会拒（tool 消息前面得有对应 id 的 assistant 消息，且顺序不能倒）。
    // 不传就是空数组，老路径一个字节都不变。
    if (Array.isArray(extraMessages) && extraMessages.length) messages.push(...extraMessages);

    return { messages, hasImages };
  }

  // 一次对话：取上下文（若装了 assembler）→ 拼 → 调 → 回。
  // 只返回模型给的东西，记账/落盘/指标都不归这里。
  async function run({
    text, channel = 'desktop', session = 'desktop', externalMessages, images,
    persona, toolsPrompt, memoryBlock, diaryBlock, routineBlock, affectBlock, cognitiveBlock, skillBlock, summaryBlock, goalBlock, eventBlock, envBlock, history, identityBlock = '',
    model, temperature, maxTokens, timeoutMs, signal,
    // 2026-11-24 原生工具调用：tools 是 OpenAI 格式数组，emptyMessages 是回灌消息
    tools, extraMessages,
    // 2026-11-24 前台分流：闲聊轮让 assembler 别拼工具清单
    noTools = false,
  } = {}) {
    const provider = getProvider();
    if (!provider || typeof provider.complete !== 'function') throw new Error('模型 provider 没就绪');

    // T1.4：装了 ContextAssembler 就自己去取；没装就用调用方递进来的（便于单测与将来别的入口）
    const blocks = collectContext
      ? await collectContext({ channel, session, externalMessages, text, noTools })
      : { persona, toolsPrompt, memoryBlock, diaryBlock, routineBlock, affectBlock, cognitiveBlock, skillBlock, summaryBlock, goalBlock, eventBlock, envBlock, history };

    const { messages } = await assemble({ text, ...blocks, images, extraMessages, identityBlock });
    const out = await provider.complete({ messages, model, temperature, maxTokens, tools, timeoutMs, signal });
    return { ...out, messages };
  }

  return { assemble, run };
}
