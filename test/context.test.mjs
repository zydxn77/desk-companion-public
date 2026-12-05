// V2 T1.4 契约测试：Context Assembly
//
// 重点守那条血换来的规则（2026-11-12 QQ 群串话）：
//   调用方给了外部上下文（哪怕是空数组）→ 一律以它为准，不许回落共享历史。
import { selectHistory, createContextAssembler } from '../hub/core/context/index.js';
import { createOrchestrator } from '../hub/core/conversation/orchestrator.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const shared = [
  { role: 'user', text: '私聊第一句', channel: 'qq', ts: 1 },
  { role: 'assistant', text: '私聊回一', channel: 'qq', ts: 2 },
  { role: 'user', text: '私聊第二句', channel: 'qq', ts: 3 },
];

try {
  await check('没给外部上下文：用共享历史，并把 {text} 转成 {content}', async () => {
    const h = selectHistory({ sharedHistory: shared, limit: 12 });
    eq(h.map((m) => m.content), ['私聊第一句', '私聊回一', '私聊第二句']);
    eq(h.every((m) => typeof m.content === 'string' && m.role), true, '每条都要有 role 和字符串 content');
  });

  await check('给了外部上下文（非空）：以外部为准，一条共享历史都不许带进来', async () => {
    const h = selectHistory({
      externalMessages: [{ role: 'user', content: '群里只 @ 了一句' }],
      sharedHistory: shared,
      limit: 12,
    });
    eq(h.map((m) => m.content), ['群里只 @ 了一句']);
  });

  await check('给了空数组：也算「给了」，必须返回空历史（不许回落）', async () => {
    eq(selectHistory({ externalMessages: [], sharedHistory: shared, limit: 12 }), []);
  });

  await check('limit：只保留最后 N 条，顺序不变', async () => {
    const h = selectHistory({ sharedHistory: shared, limit: 2 });
    eq(h.map((m) => m.content), ['私聊回一', '私聊第二句']);
  });

  await check('limit=0：合法值，表示「不带历史」（不许被当成缺省塞 12 条）', async () => {
    eq(selectHistory({ sharedHistory: shared, limit: 0 }), []);
    eq(selectHistory({ externalMessages: [{ role: 'user', content: '外部' }], limit: 0 }), []);
  });

  await check('给了非数组（字符串/对象）：当空历史处理，不许回落共享历史（fail-closed）', async () => {
    eq(selectHistory({ externalMessages: '一串字符串', sharedHistory: shared, limit: 12 }), []);
    eq(selectHistory({ externalMessages: { items: [{ role: 'user', content: 'x' }] }, sharedHistory: shared, limit: 12 }), []);
  });

  await check('explicit null 当「没给」，仍可用共享历史', async () => {
    const h = selectHistory({ externalMessages: null, sharedHistory: shared, limit: 12 });
    eq(h.map((m) => m.content), ['私聊第一句', '私聊回一', '私聊第二句']);
  });

  await check('脏数据：没有 role 或没有正文的行被丢掉，但不崩', async () => {
    const h = selectHistory({
      sharedHistory: [{ role: 'user', text: '好' }, { role: '', text: '无角色' }, { role: 'assistant' }, null],
      limit: 10,
    });
    eq(h.map((m) => m.content), ['好']);
    eq(selectHistory({}), []);
    eq(selectHistory(), []);
  });

  await check('assembler：人格按渠道取，工具/记忆各取各的，getter 可以是异步的', async () => {
    const seen = [];
    const asm = createContextAssembler({
      getPersona: async (channel) => { seen.push(channel); return `人格:${channel}`; },
      getToolsPrompt: () => '工具段',
      getMemoryBlock: async () => '记忆段',
      getSharedHistory: (session) => (session === 'qq:group:1' ? shared : []),
      getHistoryLimit: () => 2,
    });
    const c = await asm.collect({ channel: 'qq', session: 'qq:group:1' });
    eq(seen, ['qq'], '人格应问的是 qq 渠道');
    eq(c.persona, '人格:qq');
    eq(c.toolsPrompt, '工具段');
    eq(c.memoryBlock, '记忆段');
    eq(c.history.map((m) => m.content), ['私聊回一', '私聊第二句']);
  });

  await check('assembler：外部上下文原样透传到历史选择（优先级没被中间层吃掉）', async () => {
    const asm = createContextAssembler({
      getPersona: () => 'p',
      getToolsPrompt: () => '',
      getMemoryBlock: () => '',
      getSharedHistory: () => shared,
      getHistoryLimit: () => 12,
    });
    const c = await asm.collect({ channel: 'qq', session: 'qq:group:1', externalMessages: [{ role: 'user', content: '外部一条' }] });
    eq(c.history.map((m) => m.content), ['外部一条']);
  });

  await check('assembler：一个 getter 都没给时也不崩，返回空块', async () => {
    const asm = createContextAssembler();
    const c = await asm.collect({});
    // X3（2026-11-16）：加了日记块（diaryBlock），空上下文时也是空串
    // 2026-11-28：加了技能块（skillBlock）与会话摘要块（summaryBlock），空上下文时也是空串
    eq(c, { persona: '', toolsPrompt: '', memoryBlock: '', diaryBlock: '', routineBlock: '', affectBlock: '', cognitiveBlock: '', skillBlock: '', summaryBlock: '', goalBlock: '', eventBlock: '', calendarBlock: '', dateBlock: '', mediaBlock: '', envBlock: '', history: [] });
  });

  await check('作息块：getter 拿渠道、内容进 routineBlock（渠道门由 getter 定）', async () => {
    const seen = [];
    const asm = createContextAssembler({
      getRoutineBlock: (ch) => { seen.push(ch); return ch === 'desktop' ? '【作息】他常深夜聊' : ''; },
    });
    const desk = await asm.collect({ channel: 'desktop' });
    eq(desk.routineBlock, '【作息】他常深夜聊');
    const qq = await asm.collect({ channel: 'qq:private:1' });
    eq(qq.routineBlock, '');
    eq(seen, ['desktop', 'qq:private:1']);
  });

  await check('assemble：data URL 图片直接透传，不当成本地路径读盘', async () => {
    const orch = createOrchestrator({
      getProvider: () => ({ id: 'mock', chat: async () => ({ text: 'ok' }) }),
      readImage: async () => { throw new Error('data URL 不该读盘'); },
    });
    const out = await orch.assemble({ text: '看图', images: ['data:image/png;base64,AAAA'] });
    const last = out.messages.at(-1);
    eq(out.hasImages, true, 'hasImages');
    eq(last.content[1].image_url.url, 'data:image/png;base64,AAAA', '原样透传');
  });

  await check('assembler：默认渠道 desktop、默认会话 desktop', async () => {
    const seen = [];
    const asm = createContextAssembler({
      getPersona: (ch) => { seen.push(ch); return 'p'; },
      getSharedHistory: (s) => { seen.push(s); return []; },
    });
    await asm.collect();
    eq(seen, ['desktop', 'desktop']);
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
