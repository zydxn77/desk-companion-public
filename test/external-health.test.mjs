// 2026-12-01：外部节点（AstrBot / NapCat）健康探活契约。
// 它们不是中枢适配器，但要在星图第 4 轨当星体显示 —— 靠探活写进 health.json 的 adapters。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_EXTERNAL_NODES, mergeExternalAdapters, probePort, probeExternalNodes,
} from '../hub/external-health.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => ok(a === b, `${w ?? ''} 期望 ${JSON.stringify(b)}，实得 ${JSON.stringify(a)}`);

await check('默认端口与 watchdog 一致：AstrBot 6199 / NapCat 6099', () => {
  eq(DEFAULT_EXTERNAL_NODES.astrbot, 6199, 'AstrBot 端口');
  eq(DEFAULT_EXTERNAL_NODES.napcat, 6099, 'NapCat 端口');
});

await check('合并：只放白名单节点，online/offline 映射正确，不改原字典', () => {
  const base = { qq: 'online', brain: 'offline' };
  const out = mergeExternalAdapters(base, { astrbot: true, napcat: false, evil: true });
  eq(out.astrbot, 'online', '探活成功');
  eq(out.napcat, 'offline', '探活失败');
  eq(out.qq, 'online', '原适配器保留');
  eq(out.evil, undefined, '非白名单键不得混入');
  eq(base.astrbot, undefined, '不能改原字典');
  // 非 true 一律 offline，避免脏值被当成在线
  eq(mergeExternalAdapters({}, { astrbot: 'yes' }).astrbot, 'offline', '脏值应离线');
  eq(mergeExternalAdapters({}, null).qq, undefined, '无探活结果不造键');
});

await check('probePort：可注入 net，连上 online / 拒绝与超时 offline', async () => {
  // 假 socket：模拟 connect / error / timeout 三种事件
  const mk = (fire) => ({
    setTimeout() {},
    destroy() {},
    once(ev, cb) { if (ev === fire) queueMicrotask(() => cb()); },
  });
  eq(await probePort(6199, 100, { createConnection: () => mk('connect') }), true, 'connect');
  eq(await probePort(6199, 100, { createConnection: () => mk('error') }), false, 'error');
  eq(await probePort(6199, 100, { createConnection: () => mk('timeout') }), false, 'timeout');
  // 非法端口不尝试连接
  let called = false;
  eq(await probePort(0, 100, { createConnection: () => { called = true; return mk('connect'); } }), false, '非法端口');
  eq(called, false, '非法端口不该建连接');
});

await check('probeExternalNodes：并发探全部节点，结果按名字归位', async () => {
  const probe = async (p) => p === 6199;
  const r = await probeExternalNodes({ astrbot: 6199, napcat: 6099 }, probe);
  eq(r.astrbot, true, 'astrbot');
  eq(r.napcat, false, 'napcat');
});

await check('网关接线：定时探活 + health.json 合并外部节点', () => {
  const gw = readFileSync(path.resolve('hub/gateway.js'), 'utf8');
  ok(/from '\.\/external-health\.js'/.test(gw), '网关没导入外部健康模块');
  ok(/mergeExternalAdapters\(this\.registry\.healthView\(\), this\.#externalStatus\)/.test(gw),
    '写 health.json 时没合并探活结果');
  ok(/setInterval\(refresh, EXTERNAL_PROBE_MS\)/.test(gw), '缺独立探活定时器');
  ok(/clearInterval\(this\.#externalTimer\)/.test(gw), '停止时没清探活定时器');
  const hub = readFileSync(path.resolve('hub/index.js'), 'utf8');
  ok(/DEFAULT_EXTERNAL_NODES/.test(hub) && /externalNodes,/.test(hub), '中枢没注入外部节点配置');
  ok(/config\.externalNodes === false \? null/.test(hub), '缺禁用开关');
});

await check('星图接线：AstrBot/NapCat 走第 4 轨、有中文名、有 tag', () => {
  const brain = readFileSync(path.resolve('shell/ui/brain.html'), 'utf8');
  for (const n of ['astrbot', 'napcat']) {
    ok(new RegExp('\\b' + n + ':\\s*\\{ label:').test(brain), `${n} 没进 ADAPTERS`);
    ok(new RegExp('data-kind="adapter" data-id="' + n + '"').test(brain), `${n} 没进面板 tag`);
  }
  ok(/astrbot:\s*\{ label: 'AstrBot' \}/.test(brain) && /napcat:\s*\{ label: 'NapCat' \}/.test(brain), '中文标签不对');
});

const pass = results.filter((r) => r.ok).length;
for (const r of results) {
  if (!r.ok) console.error(`FAIL ${r.name}\n${r.error}`);
}
console.log(`external-health: ${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
