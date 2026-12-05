// 多来源日记（2026-11-21）：桌面 / QQ / DSH / 记下的事，都算她的一天
import { buildPrompt, makeDiaryWriter, dateKey } from '../hub/core/diary/write.js';
import { collectChat, collectDsh, collectMemory, decodeSessionFrames } from '../hub/core/diary/sources.js';
import { extractSection } from '../hub/core/diary/index.js';
import { mkdtemp, rm, writeFile, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { zstdCompressSync } from 'node:zlib';
import path from 'node:path';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w ?? '应成立'); };
const eq = (a, b, w) => { if (a !== b) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const dir = await mkdtemp(path.join(tmpdir(), 'diary2-'));
const day = '2026-11-21';

try {
  // —— 桌面 / QQ ——
  const chatLog = path.join(dir, 'chat.jsonl');
  await writeFile(chatLog, [
    { ts: '2026-11-21T01:00:00.000Z', role: 'user', text: '面板改好了吗', channel: 'desktop', session: 'desktop' },
    { ts: '2026-11-21T01:00:01.000Z', role: 'assistant', text: '好了。', channel: 'desktop', session: 'desktop' },
    { ts: '2026-11-21T02:00:00.000Z', role: 'user', text: 'QQ 上问一句', channel: 'qq', session: 'qq:private:1' },
    { ts: '2026-11-21T03:00:00.000Z', role: 'user', text: '群里别人说话', channel: 'qq', session: 'qq:group:9' },
    { ts: '2026-11-20T03:00:00.000Z', role: 'user', text: '昨天的事', channel: 'desktop', session: 'desktop' },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  await check('桌面：只取当天桌面渠道', async () => {
    const rows = await collectChat({ logPath: chatLog, day, channels: ['desktop'] });
    eq(rows.length, 2);
    ok(rows[0].startsWith('他：'), '应是「他：」开头');
    ok(!rows.join('').includes('昨天'), '不该带昨天');
  });

  await check('QQ：私聊算、群聊不算', async () => {
    const rows = await collectChat({ logPath: chatLog, day, channels: ['qq'] });
    eq(rows.length, 1);
    ok(rows[0].includes('QQ 上问一句'), '应只有私聊那条');
    ok(!rows.join('').includes('群里别人'), '群聊不该进来');
  });

  // —— DSH 会话（多帧 zstd） ——
  const sessionsRoot = path.join(dir, 'sessions', 'slug');
  const sessDir = path.join(sessionsRoot, 'session-x');
  await mkdir(sessDir, { recursive: true });
  const events = [
    { type: 'user/message', time: Date.parse('2026-11-21T01:10:00Z'), data: { message: { role: 'user', content: [{ type: 'text', text: '帮我看下日记' }] } } },
    { type: 'assistant/message', time: Date.parse('2026-11-21T01:10:05Z'), data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '不该进日记的思考' }, { type: 'text', text: '嗯，日记补上了。' }] } } },
    { type: 'assistant/message', time: Date.parse('2026-11-20T01:10:05Z'), data: { message: { role: 'assistant', content: [{ type: 'text', text: '昨天说的' }] } } },
    { type: 'tool/call', time: Date.parse('2026-11-21T01:10:06Z'), data: {} },
  ];
  const frames = Buffer.concat(events.map((e) => zstdCompressSync(Buffer.from(JSON.stringify(e) + '\n', 'utf8'))));
  await writeFile(path.join(sessDir, 'session.v4.jsonl.zstd'), frames);

  await check('DSH：多帧能解开', async () => {
    const chunks = decodeSessionFrames(await readFile(path.join(sessDir, 'session.v4.jsonl.zstd')));
    ok(chunks.length === events.length, `应解出 ${events.length} 帧，实际 ${chunks.length}`);
  });

  // 真实会话里 user/message 的形状是 data.content，不是 data.message.content
  await check('DSH：user/message 的 data.content 也能读', async () => {
    const altRoot = path.join(dir, 'sessions-alt');
    const altDir = path.join(altRoot, 'slug', 'session-y');
    await mkdir(altDir, { recursive: true });
    const ev = [
      { type: 'user/message', time: Date.parse('2026-11-21T06:00:00Z'), data: { role: 'user', content: [{ type: 'text', text: '在吗' }] } },
    ];
    await writeFile(path.join(altDir, 'session.v4.jsonl.zstd'), Buffer.concat(ev.map((e) => zstdCompressSync(Buffer.from(JSON.stringify(e) + '\n', 'utf8')))));
    const rows = await collectDsh({ sessionsRoot: altRoot, day });
    eq(rows.length, 1);
    ok(rows[0] === '他：在吗', `实际 ${rows[0]}`);
  });

  await check('DSH：只取当天的人话，跳过思考与工具', async () => {
    const rows = await collectDsh({ sessionsRoot: path.join(dir, 'sessions'), day });
    eq(rows.length, 2);
    ok(rows[0].includes('帮我看下日记'), '应带上他说的话');
    ok(rows[1].includes('日记补上了'), '应带上她回的话');
    ok(!rows.join('').includes('不该进日记的思考'), '思考不该进来');
    ok(!rows.join('').includes('昨天说的'), '昨天的不该进来');
  });

  // —— 记下的事 ——
  const memoryPath = path.join(dir, 'memory.jsonl');
  await writeFile(memoryPath, JSON.stringify({ text: '他喜欢短句', createdAt: Date.parse('2026-11-21T05:00:00Z') }) + '\n', 'utf8');
  const dshMem = path.join(dir, '长期记忆.md');
  await writeFile(dshMem, `# 记忆\n\n  **${day}：桌面灵溪长出手脚**。MCP 与文件权限。\n`, 'utf8');

  await check('记忆：中枢与 DSH 两边当天记下的都算', async () => {
    const rows = await collectMemory({ memoryPath, dshMemoryPath: dshMem, day });
    ok(rows.some((r) => r.includes('短句')), '应带中枢那条');
    ok(rows.some((r) => r.includes('长出手脚')), '应带 DSH 那条');
  });

  // —— 提示词与落盘 ——
  await check('提示词分段、写明不许编', async () => {
    const p = buildPrompt({ day, sections: { desktop: ['他：a'], qq: ['他：b'], dsh: ['我：c'], memory: ['记下：d'] } });
    ok(p.includes('【桌面上】') && p.includes('【QQ 上】') && p.includes('【DSH 里】') && p.includes('【当天记下的事】'), '四段都在');
    ok(p.includes('不许编'), '要防编造');
  });

  await check('写盘：材料条数统计、两段可取', async () => {
    const diaryDir = path.join(dir, 'diary');
    const w = makeDiaryWriter({ dir: diaryDir, generate: async () => '—— 今天 ——\n写完了。\n\n—— 想对他说什么 ——\n早点睡。' });
    const r = await w.write({ day, sections: { desktop: ['他：a'], qq: ['他：b'], dsh: ['我：c'], memory: ['记下：d'] } });
    ok(r.ok, r.error);
    eq(r.material, 4);
    const raw = await readFile(path.join(diaryDir, `${day}.txt`), 'utf8');
    eq(extractSection(raw, '想对他说什么'), '早点睡。');
  });

  await check('同一天不覆盖', async () => {
    const diaryDir = path.join(dir, 'diary');
    let called = 0;
    const w = makeDiaryWriter({ dir: diaryDir, generate: async () => { called += 1; return 'x'; } });
    const r = await w.write({ day, sections: { desktop: ['他：a'] } });
    eq(r.skipped, 'already');
    eq(called, 0);
  });

  await check('dateKey 补零', async () => {
    eq(dateKey(new Date(2026, 0, 5)), '2026-01-05');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.error ? '  ' + r.error : ''}`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  await rm(dir, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}
