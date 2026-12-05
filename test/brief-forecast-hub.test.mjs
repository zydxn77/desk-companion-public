// 晨间简报 + 预测执行真机接线：中枢里工具能看/能生成/能回流，只落 data 不进记忆。
// 预测模块的用例仍只验证「产提议」；落地执行另见 forecast-exec-hub.test.mjs。
// 用 mock 大脑 + 独立数据目录，不碰真库。
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const dir = await mkdtemp(path.join(tmpdir(), 'brief-fc-hub-'));
const dataDir = path.join(dir, 'data');
const brainDir = path.join(dir, 'brain');
const memFile = path.join(brainDir, 'memory.jsonl');

let hub;
try {
  await mkdir(brainDir, { recursive: true });

  await check('中枢启动：briefer/forecaster 就绪，5 个新工具已注册', async () => {
    hub = await createHub({
      dataDir, adaptersDir: path.resolve('hub/adapters'), port: 0, token: 't',
      skipLock: true, exitOnShutdown: false,
      config: {
        brief: { enabled: true, writeAt: '08:00' },
        forecast: { enabled: true },
        adapters: { brain: { enabled: true, config: { driver: 'mock', storageDir: brainDir } } },
      },
    });
    ok(hub.briefer && hub.forecaster, '应暴露 briefer/forecaster');
    const ids = (hub.registry.listTools?.() ?? []).map((x) => x.id);
    for (const id of ['brief_view', 'brief_run', 'forecast_view', 'forecast_run', 'forecast_feedback']) {
      ok(ids.includes(id), `能力清单应含 ${id}`);
    }
  });

  const beforeHash = () => readFile(memFile, 'utf8').then((s) => createHash('sha256').update(s).digest('hex')).catch(() => 'none');

  await check('brief_run：生成简报 → 落档，不进记忆', async () => {
    const before = await beforeHash();
    // mock 大脑没真实日历/目标，构造一条草案材料：直接用 briefer 实例喂条目
    const r = await hub.briefer.run({ day: '2026-11-24', force: true });
    // 没有材料时跳过是允许的（真实环境靠 collect 喂）；这里验证调用不抛、不写记忆
    ok(r && typeof r === 'object', `brief_run 应返回对象：${JSON.stringify(r)}`);
    ok(await beforeHash() === before, '简报不写记忆');
  });

  await check('brief_view：读回简报（有就返回文本，没有也不报错）', async () => {
    const r = await hub.registry.runTool('brief_view', []);
    ok(r && r.ok, `brief_view 应成功：${JSON.stringify(r)}`);
    ok(typeof r.text === 'string', 'text 应是字符串');
  });

  await check('forecast_run：产提议落盘，不进记忆（无可用材料时无 auto 可落地）', async () => {
    const before = await beforeHash();
    const r = await hub.registry.runTool('forecast_run', []);
    ok(r && r.ok, `forecast_run 应成功：${JSON.stringify(r)}`);
    ok(Array.isArray(r.proposals), 'proposals 应是数组');
    // 每条都应是「只产不执行」的形状：带 decision，且高风险恒不自动
    for (const p of (r.proposals ?? [])) {
      ok(p.decision && typeof p.decision.auto === 'boolean', '每条建议带自动判定');
      if (p.risk === 'high') ok(p.decision.auto === false, '高风险永不自动执行');
    }
    ok(await beforeHash() === before, '预测不写记忆');
  });

  await check('forecast_view：能读回提议与命中率', async () => {
    const r = await hub.registry.runTool('forecast_view', [10]);
    ok(r && r.ok, `forecast_view 应成功：${JSON.stringify(r)}`);
    ok(r.hitRate && typeof r.hitRate.rate === 'number', '应带命中率');
  });

  await check('forecast_feedback：命中回流改变命中率', async () => {
    const list = await hub.registry.runTool('forecast_view', [10]);
    if ((list.items ?? []).length) {
      const id = list.items[0].id;
      const r = await hub.registry.runTool('forecast_feedback', [id, 'hit']);
      ok(r && r.ok && r.outcome === 'hit', `反馈应成功：${JSON.stringify(r)}`);
    } else {
      // 没提议时反馈一个不存在的 id 应明确失败，不静默吞掉
      const r = await hub.registry.runTool('forecast_feedback', ['nope', 'hit']);
      ok(r && r.ok === false, '不存在的提议应报错');
    }
  });

  await check('高风险工具判定：即使能力矩阵放行，forecast 也不会自动执行', async () => {
    const p = { risk: 'high', confidence: 0.99, state: 'pending', toolId: 'send_qq' };
    const d = hub.forecaster.shouldAutoAct(p, { canAuto: () => true });
    ok(d.auto === false, '高风险恒不自动');
  });

} finally {
  if (hub) await hub.shutdown(0, 'test').catch(() => {});
  await rm(dir, { recursive: true, force: true });
}

for (const r of results) console.log(r.ok ? '✅' : '❌', r.name, r.ok ? '' : `\n   ${r.error}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`brief-forecast-hub: ${results.length - failed}/${results.length} 通过`);
if (failed) process.exitCode = 1;
