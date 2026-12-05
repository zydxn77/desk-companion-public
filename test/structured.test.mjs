// B7 试点：结构化输出通道能不能用（不切换协议，先证明通道与退化路径）
import http from 'node:http';
import { extractJson, validateShape, structuredAsk, jsonHint } from '../hub/model/structured.js';
import { parseIntent } from '../hub/core/conversation/intent.js';
import { createProvider } from '../hub/model/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

let mode = 'fenced';
const stub = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const content = mode === 'fenced'
    ? '```json\n[{"text":"他在准备考试","why":"连续三天提到复习"}]\n```'
    : mode === 'prose'
      ? '我觉得他最近在准备考试，因为一直在复习。'
      : mode === 'badshape'
        ? '[{"why":"没有 text 字段"}]'
        : '[{"text":"好"}]';
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage: { total_tokens: 20 } }));
});
await new Promise((r) => stub.listen(0, '127.0.0.1', r));
const provider = createProvider({ driver: 'openai-compat', baseUrl: `http://127.0.0.1:${stub.address().port}`, model: 'x', apiKey: 'k', timeoutMs: 5000 });

try {
  await check('解析：带围栏 / 带解释 / 嵌套括号都能取出 JSON', async () => {
    eq(extractJson('```json\n[{"a":1}]\n```').value, [{ a: 1 }]);
    eq(extractJson('先说一句。\n{"a":{"b":[1,2]}}\n后面还有').value, { a: { b: [1, 2] } });
    eq(extractJson('no json here').ok, false);
    eq(extractJson('[{"a":1}').ok, false, '没闭合要报错');
    // 字符串里的括号不许干扰配对
    eq(extractJson('[{"a":"} ] {"}]').value, [{ a: '} ] {' }]);
  });

  await check('形状校验：数组/对象、必填字段、空值都拦', async () => {
    eq(validateShape([{ text: 'x' }], { kind: 'array', fields: ['text'] }).ok, true);
    eq(validateShape([{ text: '  ' }], { kind: 'array', fields: ['text'] }).ok, false, '空白值不算有');
    eq(validateShape({ text: 'x' }, { kind: 'array' }).ok, false, '要数组给了对象');
    eq(validateShape([1, 2], { kind: 'array' }).ok, false, '项目不是对象');
    eq(validateShape({ text: 'x' }, { kind: 'object', fields: ['text'] }).ok, true);
  });

  await check('端到端：提示词约束 → 拿回结构化结果（试点通过）', async () => {
    mode = 'fenced';
    const r = await structuredAsk({
      provider, model: 'x', kind: 'array', fields: ['text', 'why'], maxTokens: 256,
      messages: [{ role: 'user', content: '他最近在忙什么？' }],
    });
    ok(r.ok, `应解析成功：${r.error ?? ''}`);
    eq(r.value[0].text, '他在准备考试');
    ok(r.usage, 'token 用量要能带回来（接 B5 记账）');
  });

  await check('退化：模型不守规矩时返回 {ok:false}，不抛、不猜', async () => {
    mode = 'prose';
    const a = await structuredAsk({ provider, model: 'x', kind: 'array', fields: ['text'], messages: [] });
    eq(a.ok, false);
    ok(a.error.includes('没有 JSON') || a.error.includes('JSON'), `错误要说清原因，实际 ${a.error}`);
    mode = 'badshape';
    const b = await structuredAsk({ provider, model: 'x', kind: 'array', fields: ['text'], messages: [] });
    eq(b.ok, false);
    ok(b.error.includes('缺 text'), `要指出缺哪个字段，实际 ${b.error}`);
  });

  await check('旧文本协议不受影响：[[run:]] 仍能解析（不切换的底线）', async () => {
    const intent = parseIntent('我跑一下。\n[[run:echo|hello]]');
    ok(intent, '文本协议要继续可用');
    eq(intent.rest, '我跑一下。');
    ok(jsonHint({ kind: 'array', fields: ['text'] }).includes('不要解释'), '提示词要说清只要 JSON');
  });
} finally {
  try { stub.close(); } catch { /* 忽略 */ }
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
