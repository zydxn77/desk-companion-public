import { readAppSource } from './_app-source.mjs';
// 2026-12-03 16:00：把用户自己的两个 .pyw 游戏辅助脚本挂进「其他」面板。
// 17:12 分发适配：两个 pyw 收进 tools/game-scripts/，路径随本体走 installer/relocate.mjs；
//                 Python 解释器自动探测；配置清空成模板。
// 约束：停止必须提权 + 不带 /F（脚本要写回设置/还原窗口）；
//       状态按命令行扫进程（脚本会 UAC 自我提权、PID 会变），不信任 spawn 返回的 PID。
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GAME_SCRIPTS, GAME_SCRIPT_DIR, PYTHONW, resolvePythonw, SCAN_COMMAND,
  parseProcessRows, matchScript, pidsFor, buildStatus, statusValue,
  launchSpec, buildStopCommand, metricId,
} from '../shell/game-scripts.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const app = readAppSource();
const mainJs = read('shell/main.js');
const preload = read('shell/preload.cjs');
const html = read('shell/ui/index.html');

const results = [];
const check = (name, fn) => {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
};
const ok = (c, w) => { if (!c) throw new Error(w); };

check('脚本入口表：随灵溪分发，路径相对本体，不残留本机绝对路径', () => {
  const yaoye = GAME_SCRIPTS.find((s) => s.id === 'yaoye');
  const keyflood = GAME_SCRIPTS.find((s) => s.id === 'keyflood');
  ok(yaoye && keyflood, '两个脚本定义不全');
  ok(yaoye.file === path.join(GAME_SCRIPT_DIR, '摇曳游戏窗口.pyw'), '摇曳没放进 tools/game-scripts');
  ok(keyflood.file === path.join(GAME_SCRIPT_DIR, '按键连发-摇曳.pyw'), '按键连发没放进 tools/game-scripts');
  ok(existsSync(yaoye.file) && existsSync(keyflood.file), '脚本文件没真放进来');
  for (const s of GAME_SCRIPTS) {
    ok(!s.file.includes('<用户名>') && !s.file.includes('OneDrive'), `${s.id} 路径还带本机痕迹`);
  }
  ok(PYTHONW.endsWith('pythonw.exe'), '启动必须走 pythonw，不弹控制台');
  ok(path.isAbsolute(PYTHONW), 'pythonw 没探测到绝对路径');
  ok(typeof resolvePythonw === 'function', '缺 Python 自动探测');
});

check('分发配置：个人路径与按键方案已清空成模板', () => {
  const cfg = read('tools/game-scripts/摇曳游戏窗口.json');
  ok(!/<用户名>|OneDrive|Edge|冒险岛/.test(cfg), '摇曳配置还带本机路径/窗口标题');
  const j = JSON.parse(cfg);
  ok(j.image.enabled === false && j.image.dir === '' && j.image.window_title === '', '图片提醒没清成关闭模板');
  const kf = read('tools/game-scripts/按键连发-摇曳.pyw');
  const seg = kf.slice(kf.indexOf('_EMBEDDED_SETTINGS = r"""'), kf.indexOf('# ==== 内嵌设置 END ===='));
  ok(/"keys": ""/.test(seg) && /"macro_enabled": false/.test(seg) && /"combo_enabled": false/.test(seg), '按键连发内嵌设置没清空');
  ok(!/ctrl \| alt|left a 73/.test(seg), '还留着你的宏方案');
});

check('进程扫描：单条 JSON / 多条 / 坏数据都能解析，按命令行 token 匹配', () => {
  const rows = parseProcessRows(JSON.stringify([
    { ProcessId: 111, CommandLine: '"C:\\Python\\pythonw.exe" "I:\\摇曳游戏窗口.pyw"' },
    { ProcessId: 222, CommandLine: 'pythonw.exe C:\\Users\\<用户名>\\OneDrive\\桌面\\按键连发-摇曳.pyw' },
    { ProcessId: 333, CommandLine: 'some other app' },
  ]));
  ok(rows.length === 3, '多条进程没全解析');
  const one = parseProcessRows(JSON.stringify({ ProcessId: 9, CommandLine: '摇曳游戏窗口.exe' }));
  ok(one.length === 1 && one[0].pid === 9, '单条对象没兜住');
  ok(parseProcessRows('not json').length === 0, '坏数据没兜住');
  const yaoye = GAME_SCRIPTS.find((s) => s.id === 'yaoye');
  const keyflood = GAME_SCRIPTS.find((s) => s.id === 'keyflood');
  ok(matchScript(rows[0].cmd, yaoye), '摇曳 .pyw 没匹配到');
  ok(matchScript(one[0].cmd, yaoye), '摇曳 .exe 版没匹配到');
  ok(matchScript(rows[1].cmd, keyflood), '按键连发没匹配到');
  ok(!matchScript(rows[2].cmd, yaoye) && !matchScript(rows[2].cmd, keyflood), '无关进程被误判成脚本');
  ok(pidsFor(rows, yaoye).join() === '111', 'PID 提取不对');
  const st = buildStatus(rows);
  ok(st.yaoye.running && st.keyflood.running && st.yaoye.pids[0] === 111, '状态汇总不对');
  ok(statusValue(st.yaoye) === '运行中' && statusValue(buildStatus([]).yaoye) === '未运行', '状态文案不对');
  ok(metricId('yaoye') === 'gameScript.yaoye', 'metric id 不对');
  ok(!/[一-龥]/.test(SCAN_COMMAND), '扫描命令里别写中文，PowerShell 命令行编码不可靠');
});

check('启动/停止命令：pythonw + 脚本路径；taskkill 提权且不带 /F', () => {
  const s = GAME_SCRIPTS[0];
  const spec = launchSpec(s);
  ok(spec.cmd === PYTHONW && spec.args[0] === s.file, '启动参数不对');
  ok(spec.opts.windowsHide === true && spec.opts.detached === true, '没隐藏窗口或没脱离父进程');
  const cmd = buildStopCommand(1234);
  ok(/taskkill\.exe/.test(cmd) && /\/PID'?,?\s*'1234'/.test(cmd), '停止命令没带 PID');
  ok(/-Verb RunAs/.test(cmd), '停止没提权——普通进程杀不掉 UAC 提权后的脚本');
  ok(!/\/F/.test(cmd), '带了 /F 强杀：脚本来不及写回设置/还原窗口');
  let threw = false;
  try { buildStopCommand('; calc.exe'); } catch { threw = true; }
  ok(threw, '非法 PID 没拦住，命令注入风险');
});

check('主进程：本地 IPC 已接、轮询状态、提权停止、不改 hub 能力体系', () => {
  ok(/import \{ GAME_SCRIPTS, SCAN_COMMAND, parseProcessRows, buildStatus, statusValue, launchSpec, buildStopCommand, metricId \} from '\.\/game-scripts\.js'/.test(mainJs), '主进程没引入脚本模块');
  for (const ch of ['gameScript:list', 'gameScript:start', 'gameScript:stop']) {
    ok(new RegExp(`ipcMain\\.handle\\('${ch}'`).test(mainJs), `缺 ${ch} 通道`);
  }
  const seg = mainJs.slice(mainJs.indexOf("ipcMain.handle('gameScript:list'"), mainJs.indexOf('// —— 面板置顶开关') > mainJs.indexOf("ipcMain.handle('gameScript:list'") ? mainJs.indexOf('// —— 面板置顶开关') : mainJs.length);
  ok(/fromAnyUi\(event\)/.test(mainJs.slice(mainJs.indexOf("ipcMain.handle('gameScript:start'"), mainMsSafe())), '启停没做来源校验');
  ok(/buildStopCommand\(pid\)/.test(mainJs), '停止没走提权命令');
  ok(!/spawnSync\('powershell\.exe'/.test(mainJs), '还在同步跑 PowerShell：每轮 WMI 会把主进程冻住，鼠标会卡');
  ok(/function scanGameScripts\(\) \{\s*return new Promise/.test(mainJs), '进程扫描没改成异步');
  ok(/function stopGameScriptPid\(pid\) \{\s*return new Promise/.test(mainJs), '提权停止没改成异步，UAC 期间会卡主进程');
  ok(/if \(gameScriptScanning\) return/.test(mainJs), '缺并发保护，扫描请求会堆积');
  ok(/setInterval\(refreshGameScripts, 15000\)/.test(mainJs), '轮询频率没降到 15s');
  const listSeg = mainJs.slice(mainJs.indexOf("ipcMain.handle('gameScript:list'"), mainJs.indexOf("ipcMain.handle('gameScript:start'"));
  ok(!/refreshGameScripts\(\)/.test(listSeg), '查状态还在触发 WMI 扫描，打开面板会卡半秒');
  ok(/startGameScriptPolling\(\);/.test(mainJs), '开机没启动轮询');
  ok(/type: 'metric'[\s\S]{0,200}metricId\(s\.id\)/.test(mainJs), '状态没推指标给 UI');
  ok(!/GAME_SCRIPTS/.test(read('hub/capabilities.js')) && !/GAME_SCRIPTS/.test(read('hub/core/action/contract.js')),
    '别把本地脚本塞进模型能力/契约体系');
  function mainMsSafe() { return mainJs.indexOf("ipcMain.handle('gameScript:stop'") + 2000; }
});

check('preload：三个通道都暴露给渲染层', () => {
  ok(/gameScriptList: \(\) => ipcRenderer\.invoke\('gameScript:list'\)/.test(preload), '缺 gameScriptList');
  ok(/gameScriptStart: \(id\) => ipcRenderer\.invoke\('gameScript:start', String\(id\)\)/.test(preload), '缺 gameScriptStart');
  ok(/gameScriptStop: \(id\) => ipcRenderer\.invoke\('gameScript:stop', String\(id\)\)/.test(preload), '缺 gameScriptStop');
});

check('「其他」面板：两行入口 + 状态显示 + 选项浮层接线', () => {
  ok(app.includes("{ key: 'yaoye', label: '摇曳窗口', setting: 'yaoye' }"), '缺摇曳窗口行');
  ok(app.includes("{ key: 'keyflood', label: '按键连发', setting: 'keyflood' }"), '缺按键连发行');
  ok(app.includes("'status:yaoye', 'status:keyflood'"), '两行没排进统一清单顺序表');
  ok(app.includes("'gameScript.yaoye', 'gameScript.keyflood'"), '两行状态没进指标白名单');
  ok(app.includes("if (key === 'yaoye')") && app.includes("if (key === 'keyflood')"), 'otherValue 没读脚本状态');
  const seg = app.slice(app.indexOf("if (setting === 'yaoye' || setting === 'keyflood')"), app.indexOf('return [];', app.indexOf("if (setting === 'yaoye' || setting === 'keyflood')")));
  ok(/api\.gameScriptStart\?\.\(setting\)/.test(seg) && /api\.gameScriptStop\?\.\(setting\)/.test(seg), '选项没调启停通道');
  ok(/danger: true/.test(seg) && /弹 UAC/.test(seg), '关闭项没标注提权确认');
  ok(/api\.gameScriptList\?\./.test(app), '操作后没拉权威状态');
  ok(/15 项 ›/.test(html), '「其他」入口项数没加这两个');
});

for (const r of results) console.log(`${r.ok ? 'ok' : 'not ok'} - ${r.name}${r.ok ? '' : '\n  ' + r.error}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n# tests ${results.length}\n# pass ${results.length - failed}\n# fail ${failed}`);
process.exitCode = failed ? 1 : 0;
