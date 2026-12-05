// 换模型循环测试（2026-11-24）
//  bug：从 deepseek 点「换模型」会切到没启动的本地 Ollama/LM Studio，她直接哑掉，
//       看起来像「切不到」。修法是循环时跳过连不上的预设。
//  这里验纯函数 nextReachablePreset + 真实 probeLocalPort，不碰 hub、不碰网络模型。
import { nextReachablePreset, probeLocalPort } from '../hub/index.js';
import http from 'node:http';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (a !== b) throw new Error(`${w ?? ''} 期望 ${b}，实际 ${a}`); };

// 模拟用户那台机器的预设：deepseek/ark 在线，两个本地模型没启动
const presets = {
  deepseek: { label: 'DeepSeek', noKey: false, apiKeyFile: 'private/deepseek-key.txt' },
  ollama: { label: '本地 Ollama', noKey: true, baseUrl: 'http://127.0.0.1:11434/v1' },
  lmstudio: { label: '本地 LM Studio', noKey: true, baseUrl: 'http://127.0.0.1:1234/v1' },
  ark: { label: '火山方舟', noKey: false, apiKeyFile: 'private/ark-key.txt' },
};
const online = new Set(['deepseek', 'ark']);
const reachable = async (name) => online.has(name);

try {
  await check('从 deepseek 循环：跳过 ollama/lmstudio，直接切到 ark', async () => {
    const next = await nextReachablePreset(presets, 'deepseek', reachable);
    eq(next, 'ark', '不该停在没启动的 ollama');
  });

  await check('从 ark 循环：绕回 deepseek（跳过两个本地）', async () => {
    const next = await nextReachablePreset(presets, 'ark', reachable);
    eq(next, 'deepseek');
  });

  await check('从 ollama（哑模型）循环：也能跳到下一个可用的 ark', async () => {
    const next = await nextReachablePreset(presets, 'ollama', reachable);
    eq(next, 'ark', '从哑模型出发要能自救');
  });

  await check('全都不在线：返回空串（调用方据此报错，不切进死胡同）', async () => {
    const next = await nextReachablePreset(presets, 'deepseek', async () => false);
    eq(next, '', '全离线应返回空');
  });

  await check('只有一个预设：不切自己，返回空', async () => {
    const next = await nextReachablePreset({ only: {} }, 'only', async () => true);
    eq(next, '');
  });

  await check('probeLocalPort：真起一个端口能探到', async () => {
    const srv = http.createServer((_q, r) => r.end('ok'));
    await new Promise((res) => srv.listen(0, '127.0.0.1', res));
    const port = srv.address().port;
    const up = await probeLocalPort(`http://127.0.0.1:${port}/v1`, 800);
    srv.close();
    eq(up, true, '活端口应探到');
  });

  await check('probeLocalPort：没起的端口探不到（不误判）', async () => {
    // 用 1 号端口，正常不会有服务
    const up = await probeLocalPort('http://127.0.0.1:1/v1', 500);
    eq(up, false, '死端口应探不到');
  });
} finally {
  const pass = results.filter((r) => r.ok).length;
  console.log(`\n—— ${pass}/${results.length} 通过 ——`);
  if (pass !== results.length) process.exitCode = 1;
}
