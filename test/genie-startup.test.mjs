// 2026-11-26：Genie 桥启动失败的回归 —— 不能再出现 hub\hub 路径 / 空等超时 / 锁死代说。
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createGenie } from '../hub/tts-genie.js';

// Genie 已归档到项目外 I:/语音系统归档/Genie/，测试兼容旧位置
const bridgeFile = path.resolve(existsSync(path.resolve('hub/genie_bridge.py'))
  ? 'hub/genie_bridge.py' : 'I:/语音系统归档/Genie/genie_bridge.py');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const src = readFileSync(path.resolve('hub/tts-genie.js'), 'utf8');
const cfg = JSON.parse(readFileSync(path.resolve('config/hub.json'), 'utf8'));

await check('配置：桥脚本不带 hub/ 前缀，代码两种写法都能识别', () => {
  ok(cfg.genie.service.script === 'genie_bridge.py', `配置的 script 应是 genie_bridge.py，实际 ${cfg.genie.service.script}`);
  ok(/startsWith\('hub\/'\)/.test(src), '代码没兼容 script: hub/genie_bridge.py 的写法');
});

await check('info：报出实际脚本路径与启动错误，排障不用翻日志', () => {
  const p = createGenie({
    config: { service: { script: 'hub/genie_bridge.py', managed: false } },
    appRoot: 'I:/desk-companion',
  });
  const info = p.info();
  ok(info.script === path.resolve('I:/desk-companion', 'hub/genie_bridge.py'), `脚本路径拼错：${info.script}`);
  ok('startError' in info, 'info 没暴露 startError');
});

await check('脚本缺失：预热立刻失败，不等完整超时', async () => {
  const p = createGenie({
    config: {
      baseUrl: 'http://127.0.0.1:18769',
      service: { script: 'genie_bridge_NOT_EXIST.py', managed: true, python: 'python', startTimeoutMs: 60000 },
    },
    appRoot: 'I:/desk-companion',
  });
  const t0 = Date.now();
  const up = await p.warm();
  const ms = Date.now() - t0;
  ok(up === false, '脚本不存在却预热成功');
  ok(ms < 5000, `脚本缺失应秒级失败，实际等了 ${ms}ms`);
  ok(/ENOENT|不存在/.test(p.info().startError), `错误信息不对：${p.info().startError}`);
});

await check('服务没起来：synth 报统一文案，但日志侧留真实原因；不长时间占锁', async () => {
  const p = createGenie({
    config: {
      baseUrl: 'http://127.0.0.1:18770',
      service: { script: 'genie_bridge_NOT_EXIST.py', managed: true, python: 'python', startTimeoutMs: 60000 },
    },
    appRoot: 'I:/desk-companion',
  });
  const t0 = Date.now();
  const r = await p.synth('这是一句测试的话，应该被正常合成。', { raw: true });
  ok(r.ok === false, '服务没起来却合成成功');
  ok(r.error === '合成服务没起来', `错误文案变了：${r.error}`);
  ok(Date.now() - t0 < 5000, 'synth 不该空等超时');
  // 再发一句：不该因为上一句失败就报「上一句还在合成」
  const r2 = await p.synth('再来一句，确认锁没有卡住。', { raw: true });
  ok(r2.error !== '上一句还在合成', `锁卡住了：${r2.error}`);
});

await check('源码：先 ensure 再占 busy 锁；子进程 stderr 有留痕', () => {
  const iEnsure = src.indexOf('if (!(await ensure()))');
  const iBusy = src.indexOf('busy = true', src.indexOf('async function synth'));
  ok(iEnsure >= 0 && iBusy >= 0 && iEnsure < iBusy, '合成锁仍架在服务启动外面');
  ok(/c\.stderr\?\.on\('data'/.test(src), '没收集子进程 stderr，启动失败看不到原因');
  ok(/childGone/.test(src), '子进程崩了还在空等超时');
});

await check('源码：Windows GBK 环境下强制 UTF-8（✔ 不再把桥启动搞挂）', () => {
  ok(/PYTHONIOENCODING:\s*'utf-8'/.test(src), 'spawn 环境没设 PYTHONIOENCODING');
  ok(/PYTHONUTF8:\s*'1'/.test(src), 'spawn 环境没设 PYTHONUTF8');
  const py = readFileSync(bridgeFile, 'utf8');
  ok(/reconfigure\(encoding="utf-8"/.test(py), '桥脚本没把 stdout/stderr 重配成 UTF-8');
});

const pass = results.filter((r) => r.ok).length;
for (const r of results) if (!r.ok) console.error(`FAIL ${r.name}\n${r.error}`);
console.log(`genie-startup: ${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
