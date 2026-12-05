// Gate 1：双实例拒绝、退出后端口释放、无残留锁（1.18 / 1.19）
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const tmp = await mkdtemp(path.join(tmpdir(), 'lifecycle-'));
const dataDir = path.join(tmp, 'data');
const mk = () => createHub({
  dataDir,
  adaptersDir: path.resolve('hub/adapters'),
  port: 0,
  token: 't',
  exitOnShutdown: false,
  config: { adapters: {} },
});

let hub = null;
try {
  hub = await mk();

  await check('双实例：第二个中枢被拒（不写坏数据）', async () => {
    // 锁按 pid 判活，必须真的起第二个进程
    const hubUrl = pathToFileURL(path.resolve('hub/index.js')).href;
    const adaptersUrl = pathToFileURL(path.resolve('hub/adapters')).href;
    const script = `
      import { createHub } from ${JSON.stringify(hubUrl)};
      try {
        const h = await createHub({ dataDir: ${JSON.stringify(dataDir)}, adaptersDir: ${JSON.stringify(adaptersUrl.replace('file:///', ''))}, port: 0, token: 't', exitOnShutdown: false, config: { adapters: {} } });
        await h.shutdown(0, 'test');
        console.log('STARTED');
        process.exit(9);
      } catch (e) {
        console.log('REFUSED ' + e.message);
        process.exit(3);
      }
    `;
    const scriptFile = path.join(tmp, 'second.mjs');
    await writeFile(scriptFile, script, 'utf8');
    let out = '';
    let code = 0;
    try {
      out = execFileSync(process.execPath, [scriptFile], { encoding: 'utf8', timeout: 20000 });
    } catch (e) {
      code = e.status ?? -1;
      out = String(e.stdout ?? '') + String(e.stderr ?? '');
    }
    ok(code === 3 || /REFUSED/.test(out), `第二个实例应被拒，实际 code=${code} out=${out.slice(0, 200)}`);
    ok(/锁|lock|running|占用/i.test(out), `应说明锁，实际：${out.slice(0, 200)}`);
  });

  await check('退出：中枢关闭后端口释放', async () => {
    const port = hub.port;
    await hub.shutdown(0, 'test');
    hub = null;
    let reachable = true;
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-hub-token': 't' } });
      await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); setTimeout(() => rej(new Error('超时')), 1500); });
      ws.close();
    } catch { reachable = false; }
    ok(!reachable, `端口 ${port} 还连得上，没收干净`);
  });

  await check('退出后锁释放：同目录能再起一个', async () => {
    hub = await mk();
    ok(hub && hub.port > 0, '应能重新起');
  });
} finally {
  try { await hub?.shutdown(0, 'test'); } catch { /* 已退 */ }
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
