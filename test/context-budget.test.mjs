// B3 上下文预算测试：估算口径 / 分块配额 / 人格块保底 / 压缩顺序
import { createContextAssembler, DEFAULT_BUDGET } from '../hub/core/context/index.js';
import { estimateTokens, estimateMessages } from '../hub/core/context/token-estimator.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const lines = (n, tag) => Array.from({ length: n }, (_, i) => `- ${tag} 第 ${i} 条：这是一行用来占预算的正文，长度差不多。`).join('\n');

try {
  await check('估算：空文本 0；中文约 0.75 token/字；英文约 4 字符 1 token', async () => {
    eq(estimateTokens(''), 0);
    const cjk = estimateTokens('一'.repeat(100));   // 75 + 1
    ok(cjk >= 70 && cjk <= 80, `中文 100 字应约 76 token，实际 ${cjk}`);
    const ascii = estimateTokens('a'.repeat(400));  // 100 + 1
    ok(ascii >= 95 && ascii <= 105, `英文 400 字符应约 101 token，实际 ${ascii}`);
    ok(estimateTokens('一二三') > estimateTokens('一二'), '单调');
    eq(estimateMessages([{ role: 'user', content: '你好' }, { role: 'assistant', content: '嗯' }]),
      estimateTokens('你好') + 4 + estimateTokens('嗯') + 4, '消息要加固定开销');
  });

  await check('超长上下文：总量装进预算，人格块一字不动，历史只留最近的', async () => {
    const persona = '【人格】\n' + '我是灵溪，清冷严格，话不多。'.repeat(20);
    const asm = createContextAssembler({
      budget: { windowTokens: 4096, inputRatio: 0.6 },
      getPersona: () => persona,
      getToolsPrompt: () => '【你可以调用本机工具】\n' + lines(40, '工具'),
      getMemoryBlock: () => '【你记得的事】\n' + lines(60, '记忆'),
      getGoalBlock: () => '【当前目标】\n' + lines(20, '目标'),
      getEventBlock: () => '【刚才】\n' + lines(30, '事件'),
      getEnvBlock: () => '【现在】\n' + lines(20, '环境'),
      getSharedHistory: () => Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `第 ${i} 句：` + '说的是一段比较长的话，用来把历史撑爆。'.repeat(3) })),
      getHistoryLimit: () => 40,
    });
    const c = await asm.collect({});
    const total = estimateTokens(c.persona) + estimateTokens(c.toolsPrompt) + estimateTokens(c.memoryBlock)
      + estimateTokens(c.goalBlock) + estimateTokens(c.eventBlock) + estimateTokens(c.calendarBlock) + estimateTokens(c.dateBlock) + estimateTokens(c.mediaBlock) + estimateTokens(c.envBlock) + estimateMessages(c.history);
    ok(total <= c.budget.limitTokens, `总量 ${total} 应 ≤ 预算 ${c.budget.limitTokens}`);
    eq(c.persona, persona, '人格块必须完整');
    ok(c.history.length > 0 && c.history.length < 40, '历史应被压缩但至少留一条');
    eq(c.history.at(-1).content.slice(0, 4), '第 39', '留下的是最近那句');
    ok(c.budget.cut.includes('history'), '应记录历史被压过');
    ok(['memory', 'event', 'goal', 'env', 'tools'].some((k) => c.budget.cut.includes(k)), '低优先级块也应被压');
  });

  await check('人格块自己就超预算：不许截断她，如实标 overBudget', async () => {
    const persona = '【人格】\n' + '很长的人格说明。'.repeat(500);
    const asm = createContextAssembler({
      budget: { windowTokens: 512, inputRatio: 0.6 },
      getPersona: () => persona,
      getSharedHistory: () => [],
    });
    const c = await asm.collect({});
    eq(c.persona, persona, '人格块不许被截');
    eq(c.budget.overBudget, true, '超预算要标记');
  });

  await check('记忆块压缩：保留开头标题，尾巴标「按预算省了」，不留半行', async () => {
    const asm = createContextAssembler({
      budget: { windowTokens: 2048, inputRatio: 0.6, memoryTokens: 120 },
      getMemoryBlock: () => '【你记得的事】\n' + lines(80, '记忆'),
      getSharedHistory: () => [],
    });
    const c = await asm.collect({});
    ok(c.memoryBlock.startsWith('【你记得的事】'), '标题要留着');
    ok(estimateTokens(c.memoryBlock) <= 160, `压缩后应接近配额，实际 ${estimateTokens(c.memoryBlock)}`);
    ok(c.memoryBlock.includes('按预算省了'), '要标出被省掉的');
    ok(c.budget.cut.includes('memory'), '记录压缩');
  });

  await check('空 getter：各块空串、历史空，且诊断信息不污染序列化结果', async () => {
    const asm = createContextAssembler({});
    const c = await asm.collect({});
    eq(JSON.stringify(c), JSON.stringify({ persona: '', toolsPrompt: '', memoryBlock: '', diaryBlock: '', routineBlock: '', affectBlock: '', cognitiveBlock: '', skillBlock: '', summaryBlock: '', goalBlock: '', eventBlock: '', calendarBlock: '', dateBlock: '', mediaBlock: '', envBlock: '', history: [] }));
    ok(c.budget && Number.isFinite(c.budget.limitTokens), 'budget 非枚举属性要能读到');
    eq(JSON.stringify(c).includes('budget'), false, '序列化里不许出现 budget');
  });

  await check('history 配额单独生效：前面的块装满了，历史只留最近一条', async () => {
    const asm = createContextAssembler({
      budget: { windowTokens: 1024, inputRatio: 0.6, historyTokens: 30 },
      getPersona: () => '短人格',
      getSharedHistory: () => Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: '句子'.repeat(20) + i })),
      getHistoryLimit: () => 10,
    });
    const c = await asm.collect({});
    ok(c.history.length <= 2, `历史应被压到很少，实际 ${c.history.length}`);
    eq(c.history.at(-1).content.slice(-1), '9', '最近那句要在');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
