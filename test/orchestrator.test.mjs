// V2 T1.3 契约测试：Conversation Orchestrator + Intent 解析
//
// 验流程，不验大脑：拼出来的消息长什么样、九条约束有没有守住、意图拆得对不对。
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createOrchestrator } from '../hub/core/conversation/orchestrator.js';
import { parseIntent, stripIntent } from '../hub/core/conversation/intent.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (a !== b) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const tmp = await mkdtemp(path.join(tmpdir(), 'orch-test-'));
const pngPath = path.join(tmp, '一张图.png');
const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
await writeFile(pngPath, png);

// 假 provider：记下收到什么，回一句固定的话
function fakeProvider(text = '好。', usage = { totalTokens: 9 }) {
  const calls = [];
  return {
    calls,
    id: 'fake',
    async complete(args) { calls.push(args); return { text, usage, model: 'fake-model' }; },
  };
}

try {
  await check('拼上下文：只有一条 system，顺序是 人格→工具→记忆→外部 system', async () => {
    const orch = createOrchestrator({ getProvider: () => fakeProvider() });
    const { messages } = await orch.assemble({
      text: '在吗',
      persona: '人格段',
      toolsPrompt: '工具段',
      memoryBlock: '记忆段',
      history: [
        { role: 'user', content: '上一句' },
        { role: 'system', content: '外部塞的 system' },
        { role: 'assistant', content: '上一答' },
      ],
    });
    eq(messages.filter((m) => m.role === 'system').length, 1, 'system 只能一条');
    eq(messages[0].content, '人格段\n\n工具段\n\n记忆段\n\n外部塞的 system', '拼接顺序');
    eq(messages.slice(1).map((m) => m.content).join('|'), '上一句|上一答|在吗', '历史顺序 + 这一句在最后');
  });

  await check('拼上下文：空的段不占位，不会拼出多余空行', async () => {
    const orch = createOrchestrator({ getProvider: () => fakeProvider() });
    const { messages } = await orch.assemble({ text: '嗯', persona: '只有人格', toolsPrompt: '', memoryBlock: '', history: [] });
    eq(messages[0].content, '只有人格');
    eq(messages.length, 2);
  });

  await check('图片：读得到的挂成 image_url（正确 mime），读不到的跳过不报错', async () => {
    const orch = createOrchestrator({ getProvider: () => fakeProvider() });
    const { messages, hasImages } = await orch.assemble({
      text: '看图',
      persona: 'p',
      images: [pngPath, path.join(tmp, '根本没有这张.png')],
    });
    const last = messages.at(-1);
    ok(Array.isArray(last.content), '带图时应是 parts 数组');
    eq(last.content.length, 2, '只挂成功的一张（文字 + 一张图）');
    eq(JSON.stringify(last.content[0]), JSON.stringify({ type: 'text', text: '看图' }), '第一段应是原文');
    ok(last.content[1].image_url.url.startsWith('data:image/png;base64,'), '应是 png 的 data url');
    eq(hasImages, true);
  });

  await check('图片：一张都读不到时退回纯文本，不产生半截 parts', async () => {
    const orch = createOrchestrator({ getProvider: () => fakeProvider() });
    const { messages, hasImages } = await orch.assemble({ text: '看图', persona: 'p', images: [path.join(tmp, 'x.png')] });
    eq(messages.at(-1).content, '看图');
    eq(hasImages, false);
  });

  await check('run：把 model/temperature/maxTokens/timeoutMs 原样交给 provider，并回传 text/usage', async () => {
    const p = fakeProvider('回了', { totalTokens: 12 });
    const orch = createOrchestrator({ getProvider: () => p });
    const out = await orch.run({
      text: '问', persona: 'p', history: [],
      model: 'm1', temperature: 0.3, maxTokens: 64, timeoutMs: 1234,
    });
    eq(p.calls.length, 1);
    eq(p.calls[0].model, 'm1');
    eq(p.calls[0].temperature, 0.3);
    eq(p.calls[0].maxTokens, 64);
    eq(p.calls[0].timeoutMs, 1234);
    eq(out.text, '回了');
    eq(out.usage.totalTokens, 12);
    ok(Array.isArray(out.messages) && out.messages.length >= 2, 'run 应把拼好的 messages 一起回传（便于排错）');
  });

  await check('run：provider 没就绪时给明确错误，不去猜', async () => {
    const orch = createOrchestrator({ getProvider: () => null });
    let err = null;
    try { await orch.run({ text: 'x', persona: 'p' }); } catch (e) { err = e; }
    ok(err && /provider 没就绪/.test(err.message), `应报 provider 没就绪，实际 ${err?.message}`);
  });

  await check('createOrchestrator：不给 getProvider 直接拒绝', async () => {
    let err = null;
    try { createOrchestrator({}); } catch (e) { err = e; }
    ok(err && /getProvider/.test(err.message), '应报缺 getProvider');
  });

  // —— Intent ——
  await check('意图：带参数 / 不带参数 / 多个标记取第一个', async () => {
    const a = parseIntent('给你看。\n[[run:echo|你好|世界]]');
    eq(a.toolId, 'echo');
    eq(a.args.join(','), '你好,世界');
    eq(a.rest, '给你看。');
    const b = parseIntent('[[run:set-volume]]');
    eq(b.toolId, 'set-volume');
    eq(b.args.length, 0);
    const c = parseIntent('[[run:one|1]] [[run:two|2]]');
    eq(c.toolId, 'one');
  });

  await check('意图：没有标记就是 null；空 id 也不当意图', async () => {
    eq(parseIntent('随便说一句'), null);
    eq(parseIntent(''), null);
    eq(parseIntent('[[run:]]'), null);
  });

  await check('意图：rest 只去掉标记本身，正文其余原样（不吞换行与标点）', async () => {
    const a = parseIntent('前面一句。\n[[run:echo|参数]]\n后面一句。');
    ok(a.rest.includes('前面一句。') && a.rest.includes('后面一句。'), a.rest);
    ok(!a.rest.includes('[[run:'), 'rest 里不该还有标记');
  });

  await check('stripIntent：所有标记都抹掉，供外发渠道兜底', async () => {
    eq(stripIntent('甲[[run:a|1]]乙[[run:b]]丙'), '甲 乙 丙');
    eq(stripIntent('没有标记'), '没有标记');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
