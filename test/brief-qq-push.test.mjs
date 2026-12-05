// 晨间简报补做后推 QQ 私聊：只发白名单私聊、一天一次、失败可重试、不打断本地简报。
// 用 mock QQ 适配器，不碰真 QQ 桥。
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const dir = await mkdtemp(path.join(tmpdir(), 'brief-qq-'));
const dataDir = path.join(dir, 'data');
let hub;

try {
  const config = {
    brief: { enabled: true, writeAt: '08:00', pushQQ: true },
    forecast: { enabled: false },
    adapters: {},
  };
  hub = await createHub({
    dataDir, adaptersDir: path.resolve('hub/adapters'), port: 0, token: 't',
    skipLock: true, exitOnShutdown: false, config,
  });
  ok(typeof hub.pushBriefToQQ === 'function', '应暴露 pushBriefToQQ');
  ok(typeof hub.pushBriefOnce === 'function', '应暴露 pushBriefOnce');

  const calls = [];
  const fakeQq = {
    status: 'online',
    instance: {
      config: { allowUsers: ['12345678901'], allowGroups: ['123456789'] },
      _sockets: new Set([{}]),
      sendText: (to, text) => { calls.push({ to, text }); return { ok: true }; },
    },
  };
  const origGet = hub.registry.get?.bind(hub.registry);
  hub.registry.get = (id) => (id === 'qq' ? fakeQq : origGet?.(id));

  await check('推 QQ：只发白名单私聊，带标题与正文', async () => {
    const r = await hub.pushBriefToQQ('早上好，今天有三件事。');
    ok(r?.ok, `应成功：${JSON.stringify(r)}`);
    ok(calls.length === 1, '只发一条');
    ok(calls[0].to === 'qq:private:12345678901', `收件人应是白名单私聊：${calls[0].to}`);
    ok(calls[0].text.startsWith('晨间简报｜'), '应带标题');
    ok(calls[0].text.includes('早上好'), '正文应在');
  });

  await check('白名单没用户时拒发，绝不落到群', async () => {
    const saved = fakeQq.instance.config.allowUsers;
    fakeQq.instance.config.allowUsers = [];
    const before = calls.length;
    const r = await hub.pushBriefToQQ('内容');
    ok(r?.ok === false && /白名单/.test(String(r.error)), `应拒发：${JSON.stringify(r)}`);
    ok(calls.length === before, '不应发出');
    fakeQq.instance.config.allowUsers = saved;
  });

  await check('空文本跳过', async () => {
    const r = await hub.pushBriefToQQ('   ');
    ok(r?.skipped === 'empty', `应跳过：${JSON.stringify(r)}`);
  });

  await check('pushQQ:false 时不发', async () => {
    config.brief.pushQQ = false;
    const before = calls.length;
    const r = await hub.pushBriefToQQ('内容');
    ok(r?.skipped === 'disabled', `应跳过：${JSON.stringify(r)}`);
    ok(calls.length === before, '不应发出');
    config.brief.pushQQ = true;
  });

  await check('pushBriefOnce：推成功后写标记，同一天不再重复', async () => {
    await mkdir(path.join(dataDir, 'brief'), { recursive: true });
    await writeFile(
      path.join(dataDir, 'brief', 'latest.json'),
      JSON.stringify({ day: '2026-11-27', text: '今日简报正文', updatedAt: new Date().toISOString(), byModel: false }),
      'utf8',
    );
    const before = calls.length;
    const r1 = await hub.pushBriefOnce('2026-11-27');
    ok(r1?.ok, `首次应成功：${JSON.stringify(r1)}`);
    ok(calls.length === before + 1, '应发一条');
    const r2 = await hub.pushBriefOnce('2026-11-27');
    ok(r2?.skipped === 'already', `第二次应跳过：${JSON.stringify(r2)}`);
    ok(calls.length === before + 1, '不应重复发');
  });

  await check('QQ 没连上：失败不抛、不写标记，下次仍可重试', async () => {
    const savedStatus = fakeQq.status;
    fakeQq.status = 'offline';
    const r1 = await hub.pushBriefOnce('2026-11-28');
    ok(r1 && typeof r1 === 'object', `失败也应有结果：${JSON.stringify(r1)}`);
    fakeQq.status = savedStatus;
    // 标记未写，QQ 恢复后应能推成功
    await writeFile(
      path.join(dataDir, 'brief', 'latest.json'),
      JSON.stringify({ day: '2026-11-28', text: '隔日简报', updatedAt: new Date().toISOString(), byModel: false }),
      'utf8',
    );
    const before = calls.length;
    const r2 = await hub.pushBriefOnce('2026-11-28');
    ok(r2?.ok, `QQ 恢复后应补推成功：${JSON.stringify(r2)}`);
    ok(calls.length === before + 1, '应补发一条');
  });

} finally {
  if (hub) await hub.shutdown(0, 'test').catch(() => {});
  await rm(dir, { recursive: true, force: true });
}

for (const r of results) console.log(`${r.ok ? 'ok' : 'not ok'} - ${r.name}${r.error ? `\n  ${r.error}` : ''}`);
console.log(`\n# pass ${results.filter((r) => r.ok).length} / ${results.length}`);
if (results.some((r) => !r.ok)) process.exitCode = 1;
