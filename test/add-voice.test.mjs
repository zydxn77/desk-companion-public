import { readAppSource } from './_app-source.mjs';
// 2026-12-03：添加音色（本地权重导入）—— 中枢动作、三处热刷新、服务端 mtime 重载、壳侧文件选择。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createTtsRouter } from '../hub/tts-router.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const hub = readFileSync(path.resolve('hub/index.js'), 'utf8');
const actions = readFileSync(path.resolve('hub/actions.js'), 'utf8');
const gsvi = readFileSync(path.resolve('hub/tts-gsvi.js'), 'utf8');
const router = readFileSync(path.resolve('hub/tts-router.js'), 'utf8');
const server = readFileSync(path.resolve('hub/tts-server/gsv-lite-server.py'), 'utf8');
const main = readFileSync(path.resolve('shell/main.js'), 'utf8');
const preload = readFileSync(path.resolve('shell/preload.cjs'), 'utf8');
const app = readAppSource();
const html = readFileSync(path.resolve('shell/ui/index.html'), 'utf8');
const css = readFileSync(path.resolve('shell/ui/style.css'), 'utf8');

await check('中枢 addVoice：校验文件、复制进音色目录、写清单、热刷新、切换', () => {
  const seg = hub.slice(hub.indexOf('async function addVoice('), hub.indexOf('// —— TTS 引擎热切换'));
  ok(seg.length > 100, '没找到 addVoice 函数');
  ok(/safeId === 'reference'/.test(seg), '没挡住保留名 reference');
  ok(/existsSync\(file\)/.test(seg), '没校验文件存在');
  ok(/\.ckpt.*\.pth/.test(seg) && /\.wav/.test(seg), '没校验扩展名');
  ok(/copyFile\(gptSrc/.test(seg) && /copyFile\(sovitsSrc/.test(seg) && /copyFile\(refSrc/.test(seg),
    '没把三个文件复制进音色目录');
  ok(/readFile\(voicesJsonPath/.test(seg), '写清单前没重读磁盘（并发添加会互相覆盖）');
  ok(/writeFile\(voicesJsonPath/.test(seg), '没写 voices.json');
  ok(/reloadLiteVoices\(\)/.test(seg) && /reloadVoices\?\.\(\)/.test(seg), '没热刷新中枢/GSVI 内存态');
  ok(/cache\/reload/.test(seg), '没通知服务端重建固定句缓存');
  ok(/switchVoice\(safeId\)/.test(seg), '添加后没切到新音色');
  ok(/switchTtsProvider, addVoice(, deleteVoice)?(, allowQqGroup)?, speaker/.test(hub), '没把 addVoice 注入 ActionManager');
});

await check('动作注册：hub/addVoice 非危险动作', () => {
  const seg = actions.slice(actions.indexOf("if (id === 'hub/addVoice')"), actions.indexOf("if (id === 'hub/switchTtsProvider')"));
  ok(seg.length > 50 && /this\.#addVoice/.test(seg), 'hub/addVoice 没注册');
  ok(/danger: false/.test(seg), '添加音色不该走危险确认');
});

await check('路由透传 reloadVoices', async () => {
  const calls = [];
  const routerService = createTtsRouter({
    providers: { gsvi: { reloadVoices: () => { calls.push('gsvi'); return { ok: true, ids: ['x'] }; } } },
    initial: 'gsvi',
  });
  const r = routerService.service.reloadVoices();
  ok(calls[0] === 'gsvi' && r?.ok && r.ids?.[0] === 'x', '路由没把 reloadVoices 打到当前引擎');
  ok(/reloadVoices: \(\) => at\(\)\?\.reloadVoices\?\./.test(router), '路由源码没透传');
});

await check('GSVI reloadVoices：重读清单并原地更新 ids/参考音', () => {
  ok(/function reloadVoices\(\)/.test(gsvi), 'GSVI 没 reloadVoices');
  ok(/readFileSync\(voicesFile/.test(gsvi), '没重读 voices.json');
  ok(/for \(const k of Object\.keys\(voiceRefs\)\) delete voiceRefs\[k\]/.test(gsvi), '参考音缓存没清空就重建');
  ok(/liteVoiceIds = ids/.test(gsvi), '没更新音色 id 清单');
  ok(/reloadVoices\(\);\s*\/\/ 启动时装载/.test(gsvi), '启动时没装载');
  ok(/setVoice, reloadVoices,/.test(gsvi), '没在返回对象里暴露');
  const pickRef = gsvi.slice(gsvi.indexOf('const pickRef'), gsvi.indexOf('const outDir'));
  // 2026-12-03：pickRef 增加 voiceId 参数以支持场景音色按次覆盖，兼容新旧变量名
  ok(/voiceRefs\[(voiceMode|voiceId)\]/.test(pickRef), 'pickRef 没优先用音色自带参考音');
});

await check('服务端：mtime 检测 + 锁内切清单，权重按需加载', () => {
  ok(/def maybe_reload_voices\(\):/.test(server), '没 mtime 检测函数');
  ok(/os\.stat\(VOICES_FILE\)\.st_mtime_ns/.test(server), '没比对 mtime');
  ok(/_VOICES_MTIME = mtime/.test(server), '没更新 mtime 游标');
  ok(/return None/.test(server) && /return fresh/.test(server), '没遵循「返回新清单但不立即生效」约定');
  ok(/def _ensure_voices_loaded\(self\)/.test(server), '没热重载清单的函数');
  const fn = server.slice(server.indexOf('def _ensure_voices_loaded'), server.indexOf('def _clips'));
  ok(/with self\.lock:/.test(fn), '切换清单没在锁内');
  ok(/VOICES = fresh/.test(fn), '没把新清单生效');
  // 2026-12-05 起改按需加载：热重载只切清单，权重交给 _ensure_voice，避免 2.27GB 常驻
  ok(/def _ensure_voice\(self/.test(server), '缺按需加载入口');
  ok(/self\.tts\.load_sovits_model\(sp\)/.test(server), '没加载 SoVITS 权重');
  const clips = server.slice(server.indexOf('def _clips'), server.indexOf('def _phrase_hit'));
  ok(/self\._ensure_voices_loaded\(\)/.test(clips), '合成路径没触发热加载');
});

await check('壳侧：文件选择 IPC + preload 暴露 + 面板入口', () => {
  const seg = main.slice(main.indexOf("ipcMain.handle('voice:pick-files'"), main.indexOf('ipcMain.on("quick:toggle"'));
  ok(seg.length > 100 && /dialog\.showOpenDialog/.test(seg), '没弹文件选择框');
  ok(/multiSelections/.test(seg), '没允许多选');
  ok(/extensions: \['ckpt', 'pth', 'wav'\]/.test(seg), '没限制文件类型');
  ok(/files\.wav \|\|= p/.test(seg) && /files\.sovits \|\|= p/.test(seg), '没按扩展名/文件名归类');
  ok(/fromAnyUi\(event\)/.test(seg), '没校验窗口来源');
  ok(/pickVoiceFiles: \(\) => ipcRenderer\.invoke\('voice:pick-files'\)/.test(preload), 'preload 没暴露');
  ok(/pickVoiceFiles: \(\) => ipcRenderer\.invoke\('voice:pick-files'\)/.test(preload), '旧的一次多选入口不该被删掉');
  ok(/ipcMain\.handle\('voice:pick-one'/.test(main), '缺按格式逐个选文件的 IPC');
  ok(/VOICE_PICK_KINDS/.test(main) && /extensions: \['wav'\]/.test(main), '参考音没限定 .wav');
  ok(/pickVoiceFile: \(kind\) => ipcRenderer\.invoke\('voice:pick-one'/.test(preload), 'preload 没暴露 pickVoiceFile');
  ok(/api\.pickVoiceFile\?\.\(kind\)/.test(app), '向导第二步没按格式选文件');
  // 2026-12-03 13:47：记住每种文件上次目录，下次 showOpenDialog 用 defaultPath。
  ok(/voicePickDirs/.test(main) && /defaultPath: voicePickDirs\[kind\]/.test(main), '没用上次目录作 defaultPath');
  ok(/path\.dirname\(picked\)/.test(main) && /voicePickDirs\[kind\] = dir/.test(main), '选完没记住文件所在目录');
  ok(/voicePickDirs/.test(main.slice(main.indexOf('appearanceFile'), main.indexOf('appearanceFile') + 100)) || /JSON\.stringify\(\{ \.\.\.ap, voicePickDirs \}/.test(main), '目录没写进 appearance.json');
  ok(/hub\/addVoice/.test(app), '面板没发 addVoice 动作');
  ok(/＋ 添加音色（选本地权重）/.test(app), '音色列表没添加入口');
  ok(/音色列表读取中…（不影响添加）/.test(app), '音色列表没读到时把添加入口一起藏了');
});

await check('逐字稿随音色走：写清单时带上 promptText/promptLanguage', () => {
  const seg = hub.slice(hub.indexOf('async function addVoice('), hub.indexOf('// —— TTS 引擎热切换'));
  ok(/promptText: pick\(reference\?\.promptText\)/.test(seg), '没写逐字稿');
  ok(/promptLanguage/.test(seg), '没写参考音语言');
  ok(/reference: \{[\s\S]{0,80}wav: refRel/.test(seg), '没把参考音路径写进音色条目');
});

await check('两步添加向导：先命名再按格式选文件，入口在「其他」一级', () => {
  ok(/id="voiceAddEditor"/.test(html), '缺添加音色向导浮层');
  const step1 = html.slice(html.indexOf('id="voiceAddStep1"'), html.indexOf('id="voiceAddStep2"'));
  const step2 = html.slice(html.indexOf('id="voiceAddStep2"'), html.indexOf('</div>\n      </div>', html.indexOf('id="voiceAddStep2"')) + 200);
  ok(/id="voiceAddName"/.test(step1), '第一步没有名字输入');
  ok(!/voiceAddPrompt/.test(step1), '逐字稿不该还在第一步');
  ok(/data-pick="gpt"[\s\S]{0,400}data-pick="sovits"[\s\S]{0,400}data-pick="wav"/.test(step2), '第二步没按三类格式逐个选');
  ok(/id="voiceAddPrompt"/.test(step2), '逐字稿没挪到第二步选文件页');
  ok(/function openVoiceAddWizard/.test(app) && /function showVoiceAddStep/.test(app), '向导逻辑没接上');
  ok(/getElementById\('voiceAddNext'\)/.test(app) && /showVoiceAddStep\(2\)/.test(app), '第一步下一步没进第二步');
  ok(/voiceAddEditor\.on/.test(css), '向导没有显示样式');
  ok(/key: 'voiceTone', label: '音色', setting: 'voiceTone'/.test(app), '音色没提到「其他」一级清单');
  ok(/status:voiceTone/.test(app), '音色行没排进「其他」顺序表');
  ok(!/\{ label: 'TTS 音色', setting: 'voiceTone' \}/.test(app), '「声音」二级还留着旧音色入口');
});

const pass = results.filter((r) => r.ok).length;
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.ok ? '' : '\n  ' + r.error}`);
console.log(`${pass}/${results.length} 通过`);
process.exitCode = pass === results.length ? 0 : 1;
