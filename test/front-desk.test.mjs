// 前台分流（2026-11-24）：只拦截明确闲聊，其余照旧走全套工具
import { routeTurn, isChatty, ROUTE_MODES, normalizeRouteMode } from '../hub/core/intent/front-desk.js';
import { createContextAssembler } from '../hub/core/context/index.js';
import { createOrchestrator } from '../hub/core/conversation/orchestrator.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const eq = (a, b, w) => { if (a !== b) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };
const ok = (c, w) => { if (!c) throw new Error(w ?? '应成立'); };

try {
  await check('明确闲聊 → chat', () => {
    for (const s of ['你好', '嗨！', '早上好', '在吗', '谢谢啦', '嗯', '哈哈哈哈', '晚安', '你是谁', '陪我聊会儿']) {
      eq(routeTurn(s).route, 'chat', `「${s}」该判闲聊`);
    }
  });

  await check('任务句 → agent（含没有关键词的续话）', () => {
    for (const s of ['帮我写个爬虫', '继续', '下一步', '查一下记忆里我电脑配置', '提醒我九点开会', '打开 notepad', '这个改成明天九点', '帮我弄一下']) {
      eq(routeTurn(s).route, 'agent', `「${s}」该判任务`);
    }
  });

  await check('任务线索优先：像闲聊但带任务尾巴仍走 agent', () => {
    eq(routeTurn('好的，继续').route, 'agent');
    eq(routeTurn('记得吗').route, 'agent');
    eq(routeTurn('嗯，打开吧').route, 'agent');
  });

  await check('带图片/文件一律 agent（看图说话不能没工具）', () => {
    eq(routeTurn('好看吗', { images: ['/tmp/a.png'] }).route, 'agent');
    eq(routeTurn('好看吗', { files: ['/tmp/a.pdf'] }).route, 'agent');
    eq(routeTurn('好看吗').route, 'agent', '拿不准也走 agent');
  });

  await check('三档模式：chat_only / force_agent / auto', () => {
    eq(routeTurn('帮我写个爬虫', { routeMode: 'chat_only' }).route, 'chat');
    eq(routeTurn('你好', { routeMode: 'force_agent' }).route, 'agent');
    eq(routeTurn('你好', { routeMode: 'auto' }).route, 'chat');
    eq(normalizeRouteMode('乱写'), 'auto');
    eq(ROUTE_MODES.length, 3);
  });

  await check('isChatty 是 routeTurn 的便捷包装', () => {
    ok(isChatty('晚安'));
    ok(!isChatty('继续'));
  });

  await check('端到端：noTools 让 assembler 不拼工具清单，普通轮照拼', async () => {
    const assembler = createContextAssembler({
      getPersona: () => '你是灵溪',
      getToolsPrompt: () => '【你可以调用本机工具】\n- file_read（读文件）',
    });
    const chat = await assembler.collect({ text: '你好', noTools: true });
    eq(chat.toolsPrompt, '', '闲聊轮工具清单应为空');
    const work = await assembler.collect({ text: '写个爬虫', noTools: false });
    ok(work.toolsPrompt.includes('file_read'), '任务轮该有工具清单');
  });

  await check('端到端：orchestrator 把 noTools 传到 collectContext', async () => {
    let seen = null;
    const orch = createOrchestrator({
      getProvider: () => ({ complete: async () => ({ text: 'ok' }) }),
      collectContext: async (args) => { seen = args.noTools; return { persona: 'p' }; },
    });
    await orch.run({ text: '你好', noTools: true });
    eq(seen, true);
    await orch.run({ text: '写爬虫' });
    eq(seen, false, '默认不传应为 false');
  });
} finally { /* 无外部资源 */ }

const pass = results.filter((r) => r.ok).length;
console.log(`\n${pass}/${results.length} 通过`);
if (pass !== results.length) process.exitCode = 1;
