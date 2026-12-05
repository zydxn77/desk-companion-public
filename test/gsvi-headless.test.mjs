// GSVI V4 无头壳测试：确认模型音色服务不再弹浏览器，
// 且参数能原样透传给 gsvi.py（runpy 以 __main__ 跑）。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

const root = process.cwd();

test('config：模型音色服务走无头壳，参考音服务按当前引擎配置', async () => {
  const cfg = JSON.parse(await readFile(path.join(root, 'config/hub.json'), 'utf8'));
  const model = cfg.gsvi?.modelService;
  assert.ok(model, '缺 modelService');
  assert.equal(path.basename(String(model.script)), 'gsvi-headless-v4.py');
  assert.equal(String(model.args?.[0]), 'gsvi-headless-v4.py', 'args 首参没换成无头壳');
  assert.match(model.args.join(' '), /-p\s+9880/, '端口参数丢了');
  assert.match(model.args.join(' '), /-d\s+cuda/, 'CUDA 参数丢了');
  // 参考音服务：2026-11-26 已切到 GSV-Lite（gsv-lite-server.py@9882），
  // 回退配置才用 api.py@9881。两者都合法，只校验指向的是能出声的服务。
  const refScript = path.basename(String(cfg.gsvi?.service?.script ?? ''));
  assert.ok(['api.py', 'gsv-lite-server.py'].includes(refScript), `参考音服务脚本异常：${refScript}`);
  if (refScript === 'gsv-lite-server.py') {
    // args 里是 {port} 模板，中枢启动时替换成实际端口（baseUrl 决定最终 9882）
    assert.match(cfg.gsvi.service.args.join(' '), /-p\s+(\{port\}|9882)/, 'GSV-Lite 端口参数丢了');
    assert.match(cfg.gsvi.baseUrl, /9882/, 'GSV-Lite baseUrl 不是 9882');
  }
});

test('无头壳：挡住 webbrowser 打开动作，仍以 __main__ 执行 gsvi.py 并透传参数', async () => {
  const shell = await readFile('J:/gsvi游戏语音/GSVI/gsvi-headless-v4.py', 'utf8');
  for (const name of ['open', 'open_new', 'open_new_tab']) {
    assert.match(shell, new RegExp(`webbrowser\\.${name}\\s*=\\s*lambda`), `没挡住 webbrowser.${name}`);
  }
  assert.match(shell, /GSVI_NO_BROWSER/);
  assert.match(shell, /runpy\.run_path/, '没有以 __main__ 执行原脚本');
  assert.match(shell, /run_name="__main__"/);
  assert.match(shell, /sys\.argv\[0\]\s*=\s*target/, '没有把 argv[0] 换成 gsvi.py');
  assert.match(shell, /"gsvi\.py"/, '没有指向 gsvi.py');
  assert.match(shell, /sys\.path\.insert/, '没有把脚本目录加入 sys.path');
});
