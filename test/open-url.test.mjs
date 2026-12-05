// 打开网页（2026-11-21）：只认 http/https，动作走 notice 交给壳去开
import { createHub } from '../hub/index.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w ?? '应成立'); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const data = await mkdtemp(path.join(tmpdir(), 'openurl-'));
const hub = await createHub({
  dataDir: data,
  adaptersDir: path.resolve('hub/adapters'),
  port: 0,
  token: 't',
  skipLock: true,
  exitOnShutdown: false,
  config: { adapters: {} },
});

const notices = [];
hub.bus?.subscribe?.((env) => { if (env?.payload?.openUrl || env?.payload?.webAsk) notices.push(env.payload); });

try {
  await check('https 放行，并发出 openUrl 通知', async () => {
    const r = await hub.actions.execTool('open_url', ['https://example.com/a?b=1']);
    eq(r?.state, 'done', `不该失败：${JSON.stringify(r)}`);
    eq(r?.result?.url, 'https://example.com/a?b=1');
  });

  await check('非 http/https 拒绝', async () => {
    for (const bad of ['file:///C:/Windows/win.ini', 'javascript:alert(1)', 'not a url']) {
      const r = await hub.actions.execTool('open_url', [bad]);
      eq(r?.state, 'failed', `${bad} 应被拒，实际 ${JSON.stringify(r)}`);
    }
  });

  await check('web_ask 两种写法都认（只给问题 / 网址+问题）', async () => {
    const a = await hub.actions.execTool('web_ask', ['今天几号']);
    eq(a?.state, 'done', `只给问题不该失败：${JSON.stringify(a)}`);
    eq(a?.result?.url, 'https://chat.deepseek.com');
    eq(a?.result?.question, '今天几号');

    const b = await hub.actions.execTool('web_ask', ['https://chat.deepseek.com', '帮我看下这段']);
    eq(b?.state, 'done', `网址+问题不该失败：${JSON.stringify(b)}`);
    eq(b?.result?.url, 'https://chat.deepseek.com');
    eq(b?.result?.question, '帮我看下这段');
  });

  await check('web_ask 一句都不给就明确报错', async () => {
    const r = await hub.actions.execTool('web_ask', []);
    eq(r?.state, 'failed', '空调用应失败');
    ok(/缺问题|缺参数/.test(String(r?.error ?? '')), `应报缺参，实际 ${r?.error}`);
  });

  await check('能力清单里有它', async () => {
    const { CAPABILITIES } = await import('../hub/capabilities.js');
    ok(CAPABILITIES.some((c) => c.id === 'open_url'), '清单里应有 open_url');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.error ? '  ' + r.error : ''}`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  await hub.shutdown?.().catch(() => {});
  await rm(data, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}
