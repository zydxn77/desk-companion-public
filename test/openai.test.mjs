// OpenAI 兼容接口测试：AstrBot 会用这个端点把「她」当模型
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';
import { judgeQqSession, imagesOf } from '../hub/openai.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const tmpRoot = await mkdtemp(path.join(tmpdir(), 'oai-test-'));
let hub = null;

try {
  hub = await createHub({
    dataDir: path.join(tmpRoot, 'data'),
    adaptersDir: path.resolve('hub/adapters'),
    port: 0,
    token: 'hub-token',
    skipLock: true,
    exitOnShutdown: false,
    config: {
      openai: {
        enabled: true,
        port: 0,
        token: 'lingxi-local',
        channels: {
          qq: { token: 'lingxi-local' },
          dsh: { token: 'dsh-local', session: 'dsh:default' },
        },
      },
      adapters: { brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmpRoot, 'brain') } } },
    },
  });

  await check('没 token 拒绝（401）', async () => {
    const res = await fetch(`http://127.0.0.1:${hub.openaiPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: '在吗' }] }),
    });
    ok(res.status === 401, `应 401，实际 ${res.status}`);
  });

  await check('正常请求返回 OpenAI 形状 + 她的话', async () => {
    const res = await fetch(`http://127.0.0.1:${hub.openaiPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer lingxi-local' },
      body: JSON.stringify({ model: 'lingxi', messages: [{ role: 'user', content: '在吗' }] }),
    });
    ok(res.status === 200, `应 200，实际 ${res.status}`);
    const data = await res.json();
    ok(data.object === 'chat.completion', 'object 形状');
    const text = data.choices?.[0]?.message?.content ?? '';
    ok(text.includes('在吗'), `回话应带上原话，实际：${text}`);
  });

  await check('/v1/models 列出一个模型', async () => {
    const res = await fetch(`http://127.0.0.1:${hub.openaiPort}/v1/models`, {
      headers: { authorization: 'Bearer lingxi-local' },
    });
    const data = await res.json();
    ok(Array.isArray(data.data) && data.data[0]?.id === 'lingxi', '模型列表');
  });

  await check('AstrBot 多模态 content：取出图片 data URL，丢掉文本块', async () => {
    const content = [
      { type: 'text', text: '<system_reminder>群聊: 123456789，发送者QQ: 12345678901</system_reminder>' },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } },
      { type: 'image_url', image_url: { url: 'ftp://bad/x.png' } },
    ];
    ok(JSON.stringify(imagesOf(content)) === JSON.stringify(['data:image/jpeg;base64,AAAA']),
      `只收图片 data URL，实际 ${JSON.stringify(imagesOf(content))}`);
    ok(imagesOf('纯文本').length === 0, '纯文本没有图片');
  });

  // —— 会话判定（2026-11-12：AstrBot 的提示词里没有 system_reminder，只能分层猜）——
  const ASTR = '[系统信息-当前对话对象] 安那(早点睡（ID:12345678901） 注意：历史中有多个用户发言，你是和 安那(早点睡 在对话。';

  await check('判定：带 [At:…] 归到群（私聊不会有 @）', async () => {
    const r = judgeQqSession(`${ASTR} [At:12345678902|你] ========== 以上全部是历史消息`);
    ok(r.session === 'qq:group', `应 qq:group，实际 ${r.session}`);
  });

  await check('判定：提示词里有「群聊 123456789」就用群号', async () => {
    const r = judgeQqSession(`${ASTR} 群聊 123456789 的上下文`);
    ok(r.session === 'qq:group:123456789', `应 qq:group:123456789，实际 ${r.session}`);
  });

  await check('判定：只有用户 ID、没有 @ 或私聊标记 → 判不出（不给私聊）', async () => {
    // 2026-11-15 审核改口：群消息没人 @ 时和私聊长得一模一样，只有用户 ID 不足以判成私聊。
    // 判成私聊会让「群聊不排危险确认」失效，所以宁可判不出。
    const r = judgeQqSession(ASTR);
    ok(r.session === 'qq', `应判不出（qq），实际 ${r.session}`);
    ok(String(r.why).includes('分不清'), `原因要写清楚，实际 ${r.why}`);
  });

  await check('判定：明确的私聊标记 + 用户 ID → 私聊', async () => {
    const r = judgeQqSession(`${ASTR} [私聊] 在吗`);
    ok(r.session === 'qq:private:12345678901', `应 qq:private:12345678901，实际 ${r.session}`);
  });

  await check('判定：老式 <system_reminder> 里的群号仍然优先', async () => {
    const r = judgeQqSession('<system_reminder>群号: 123456789 用户 12345678901</system_reminder> 在吗');
    ok(r.session === 'qq:group:123456789', `应 qq:group:123456789，实际 ${r.session}`);
  });

  await check('判定：Reminder 里的 User ID 不再单独判成私聊（除非显式开 trustPromptIdentity）', async () => {
    const raw = '<system_reminder>User ID: 12345678901, Nickname: 安那, 时间: 2026-11-12 20:46:30</system_reminder> 在吗';
    ok(judgeQqSession(raw).session === 'qq', '默认判不出');
    ok(judgeQqSession(raw, { trustPromptIdentity: true }).session === 'qq:private:12345678901', '开了开关才认提示词身份');
  });

  await check('判定：什么线索都没有才退回 qq', async () => {
    const r = judgeQqSession('在吗');
    ok(r.session === 'qq', `应 qq，实际 ${r.session}`);
  });

  await check('群对话关掉后：群里那条不回，也不叫大脑', async () => {
    await hub.settings.set('qqGroupChat', false);
    const before = (await readFile(path.join(tmpRoot, 'brain', 'chat.jsonl'), 'utf8').catch(() => ''))
      .split('\n').filter(Boolean).length;
    const res = await fetch(`http://127.0.0.1:${hub.openaiPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer lingxi-local' },
      body: JSON.stringify({ model: 'lingxi', messages: [{ role: 'user', content: `${ASTR} [At:12345678902|你] 群里再说一句` }] }),
    });
    ok(res.status === 200, `应 200，实际 ${res.status}`);
    const data = await res.json();
    ok((data.choices?.[0]?.message?.content ?? 'x') === '', `回复应为空，实际「${data.choices?.[0]?.message?.content}」`);
    const after = (await readFile(path.join(tmpRoot, 'brain', 'chat.jsonl'), 'utf8').catch(() => ''))
      .split('\n').filter(Boolean).length;
    ok(after === before, `不该写对话记录（大脑没被叫），前 ${before} 后 ${after}`);
  });

  // 复核 Phase4-4 #3：有 @ 但没群号时 judge 给的是 'qq:group'，那是所有群的共享桶，
  // 不换掉的话不同群/不同人在反思里会被压成「他说的」。
  await check('判不出群号：落 qq:group:unjudged，不落共享的 qq:group', async () => {
    await hub.settings.set('qqGroupChat', true);   // 先开群对话，否则这条根本不回
    const res = await fetch(`http://127.0.0.1:${hub.openaiPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer lingxi-local' },
      body: JSON.stringify({ model: 'lingxi', messages: [{ role: 'user', content: `${ASTR} [At:12345678902|你] 群里没群号的一句` }] }),
    });
    ok(res.status === 200, `应 200，实际 ${res.status}`);
    const raw = await readFile(path.join(tmpRoot, 'brain', 'chat.jsonl'), 'utf8').catch(() => '');
    const rows = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    ok(rows.some((r) => r.session === 'qq:group:unjudged'), '应落独立桶');
    ok(!rows.some((r) => r.session === 'qq:group'), '不该再出现共享的 qq:group');
  });

  await check('群对话开回来：群里那条又能回', async () => {
    await hub.settings.set('qqGroupChat', true);
    const res = await fetch(`http://127.0.0.1:${hub.openaiPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer lingxi-local' },
      body: JSON.stringify({ model: 'lingxi', messages: [{ role: 'user', content: `${ASTR} [At:12345678902|你] 群里第三句` }] }),
    });
    const data = await res.json();
    ok(String(data.choices?.[0]?.message?.content ?? '').length > 0, '应真有回复');
  });

  await check('切换动作：hub/toggleGroupChat 能改状态并广播指标', async () => {
    const r = await hub.actions.request({ id: 'hub/toggleGroupChat', target: 'hub', payload: {}, correlationId: 'gchg-1', origin: 'shell' });
    ok(r.state === 'done', `应 done，实际 ${r.state} ${r.error ?? ''}`);
    ok(hub.settings.get('qqGroupChat') === false, '开关应变成关');
    await hub.settings.set('qqGroupChat', true);
  });

  // 2026-11-14 Qwen 复核 #1：判不出会话时 judge 退回裸 'qq'，那个键是所有判不出消息共用的
  // ——历史会串、危险动作的确认也会串。到大脑这里必须换成独立的一格。
  await check('判不出会话：落到 qq:unjudged，不落裸 qq（否则多人共用一张表）', async () => {
    const res = await fetch(`http://127.0.0.1:${hub.openaiPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer lingxi-local' },
      body: JSON.stringify({ model: 'lingxi', messages: [{ role: 'user', content: '什么线索都没有的一句' }] }),
    });
    ok(res.status === 200, `应 200，实际 ${res.status}`);
    const raw = await readFile(path.join(tmpRoot, 'brain', 'chat.jsonl'), 'utf8').catch(() => '');
    const rows = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    ok(rows.some((r) => r.session === 'qq:unjudged'), '应落 qq:unjudged');
    ok(!rows.some((r) => r.session === 'qq'), '不该再出现裸 qq 会话');
  });

  await check('端到端：带群号的请求在 chat.jsonl 里落 qq:group:<号>，不落 qq', async () => {
    const res = await fetch(`http://127.0.0.1:${hub.openaiPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer lingxi-local' },
      body: JSON.stringify({ model: 'lingxi', messages: [{ role: 'user', content: `${ASTR} 群聊 123456789 [At:12345678902|你] 群里说一句` }] }),
    });
    ok(res.status === 200, `应 200，实际 ${res.status}`);
    const raw = await readFile(path.join(tmpRoot, 'brain', 'chat.jsonl'), 'utf8').catch(() => '');
    const rows = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const mine = rows.filter((r) => String(r.text ?? '').includes('群里说一句') || r.role === 'assistant');
    ok(rows.some((r) => r.session === 'qq:group:123456789'), `应出现 session=qq:group:123456789，实际 ${JSON.stringify([...new Set(rows.map((r) => r.session))])}`);
    ok(mine.length >= 1, '应有本轮记录');
  });

  // —— 通用平台通道：DSH / 以后任何平台，只要发自己的 token 就落自己的 channel ——
  await check('通用通道：DSH token 落 channel=dsh / session=dsh:default', async () => {
    const res = await fetch(`http://127.0.0.1:${hub.openaiPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer dsh-local' },
      body: JSON.stringify({ model: 'lingxi', messages: [{ role: 'user', content: 'DSH 测试一句' }] }),
    });
    ok(res.status === 200, `应 200，实际 ${res.status}`);
    const raw = await readFile(path.join(tmpRoot, 'brain', 'chat.jsonl'), 'utf8').catch(() => '');
    const rows = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    ok(rows.some((r) => r.channel === 'dsh' && r.session === 'dsh:default' && String(r.text).includes('DSH 测试一句')),
      `应落 dsh 通道默认会话，实际 ${JSON.stringify([...new Set(rows.map((r) => `${r.channel}/${r.session}`))])}`);
    const data = await res.json();
    ok(String(data.choices?.[0]?.message?.content ?? '').length > 0, '通用通道也要有回复');
  });

  await check('通用通道：X-Lingxi-Session 覆盖默认 session', async () => {
    const res = await fetch(`http://127.0.0.1:${hub.openaiPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer dsh-local',
        'x-lingxi-session': 'dsh:projA',
      },
      body: JSON.stringify({ model: 'lingxi', messages: [{ role: 'user', content: 'DSH 指定会话一句' }] }),
    });
    ok(res.status === 200, `应 200，实际 ${res.status}`);
    const raw = await readFile(path.join(tmpRoot, 'brain', 'chat.jsonl'), 'utf8').catch(() => '');
    const rows = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    ok(rows.some((r) => r.channel === 'dsh' && r.session === 'dsh:projA' && String(r.text).includes('DSH 指定会话一句')),
      '应落 header 指定的会话');
  });

  await check('通用通道：不认识的 token 仍然 401', async () => {
    const res = await fetch(`http://127.0.0.1:${hub.openaiPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer unknown-token' },
      body: JSON.stringify({ messages: [{ role: 'user', content: '不该被处理' }] }),
    });
    ok(res.status === 401, `应 401，实际 ${res.status}`);
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  try { await hub?.shutdown(0, 'test'); } catch {}
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
