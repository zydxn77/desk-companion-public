// 微信适配器接线测试：真实 registry 能加载 wechat、菜单可见、开关与凭据边界
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';
import adapter from '../hub/adapters/wechat/index.js';
import { getFeature } from '../hub/feature-manifest.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (a !== b) throw new Error(`${w}：期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await check('适配器满足 §2.6 契约形状', () => {
  eq(adapter.apiVersion, 1, 'apiVersion');
  eq(adapter.id, 'wechat', 'id');
  for (const k of ['start', 'stop', 'onAction']) ok(typeof adapter[k] === 'function', `${k} 必须是函数`);
  ok(adapter.configSchema && adapter.configSchema.additionalProperties === false, 'configSchema 必须严格');
  ok(Array.isArray(adapter.actions) && adapter.actions.length === 0, '不声明可执行动作');
});

await check('configSchema 拒绝多余字段', async () => {
  const { validate } = await import('../hub/schema.js');
  const bad = validate(adapter.configSchema, { nonsense: 1 });
  ok(!bad.ok, '多余字段应报错');
  const good = validate(adapter.configSchema, { allowUsers: ['x'] });
  ok(good.ok, '合法字段应通过');
  ok(good.value.credentialsFile.endsWith('credentials.json'), '默认值应填入');
});

await check('feature-manifest 有微信开关且默认关', () => {
  const f = getFeature('cfg.adapters.wechat');
  ok(f, '缺少开关声明');
  eq(f.configPath, 'adapters.wechat.enabled', '配置路径');
  eq(f.defaultValue, false, '默认关');
});

const tmp = await mkdtemp(path.join(tmpdir(), 'wechat-conn-'));
let hub = null;
try {
  await check('registry 加载 wechat 适配器并上报未绑定状态', async () => {
    hub = await createHub({
      dataDir: path.join(tmp, 'data'),
      adaptersDir: path.resolve('hub/adapters'),
      port: 0, token: 't', skipLock: true, exitOnShutdown: false,
      config: {
        adapters: {
          brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmp, 'brain') } },
          wechat: { enabled: true, config: { allowUsers: ['peer1'], logicQq: '99999' } },
        },
      },
    });
    await sleep(400);
    const caps = hub.registry.capabilities();
    const we = caps.find((e) => e.id === 'wechat');
    ok(we, `wechat 应在能力清单里，实际 ${JSON.stringify(caps.map((e) => e.id))}`);
    ok(we.status === 'online', `应 online，实际 ${we.status}`);
    eq(hub.registry.healthView().wechat, 'online', 'health 里的状态');
  });

  await check('菜单里有微信状态项', () => {
    const items = hub.gateway.menuItems();
    const found = items.find((i) => i.id === 'wechat.status' || i.id === 'wechat:wechat.status');
    ok(found, `应有微信菜单项，实际 ${JSON.stringify(items.map((i) => i.id).slice(0, 12))}`);
  });
} finally {
  try { await hub?.shutdown(0, 'test'); } catch {}
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  await rm(tmp, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}
