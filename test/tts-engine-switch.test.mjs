import { readAppSource } from './_app-source.mjs';
// 2026-11-26：TTS 引擎热切换 —— 路由外壳的稳定性、切换编排、动作与 UI 接线。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createTtsRouter } from '../hub/tts-router.js';
import { settingsDefaults } from '../hub/feature-manifest.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const hub = readFileSync(path.resolve('hub/index.js'), 'utf8');
const actions = readFileSync(path.resolve('hub/actions.js'), 'utf8');
const app = readAppSource();

await check('settings：ttsProvider 默认空串（按 config.tts.provider 开机）', () => {
  const d = settingsDefaults();
  ok('ttsProvider' in d, 'settings 清单缺 ttsProvider');
  ok(d.ttsProvider === '', 'ttsProvider 默认该是空串');
});

await check('路由：给下游的外壳引用稳定，切换后所有方法都打到新引擎', async () => {
  const calls = [];
  const mk = (name) => ({
    synth: async (t) => { calls.push(`${name}.synth:${t}`); return { ok: true, engine: name }; },
    speakable: (t) => `${name}:${t}`,
    health: () => { calls.push(`${name}.health`); return true; },
    warm: async () => true,
    stopService: (r) => calls.push(`${name}.stop:${r}`),
    listVoices: async () => [name],
    setVoice: (v) => calls.push(`${name}.voice:${v}`),
    info: () => ({ engine: name }),
  });
  const gsvi = mk('gsvi');
  const genie = mk('genie');
  const router = createTtsRouter({ providers: { gsvi, genie }, initial: 'gsvi' });
  const svc = router.service;   // 下游（适配器/notify/tts_synth）抓的就是这个引用
  ok((await svc.synth('你好')).engine === 'gsvi', '初始没打到 gsvi');
  ok((await svc.listVoices())[0] === 'gsvi', 'listVoices 没转发');
  ok(svc.info().engine === 'gsvi', 'info 没转发');
  ok(svc.speakable('一句') === 'gsvi:一句', 'speakable 没转发');
  ok(router.select('genie') === 'genie', 'select 没切到 genie');
  ok(svc === router.service, '切换后外壳引用变了（下游会握着旧引擎）');
  ok((await svc.synth('你好')).engine === 'genie', '切换后仍打到旧引擎');
  ok(svc.health() === true, 'health 没转发到新引擎');
  svc.setVoice('feibi');
  await svc.stopService('测试');
  ok(calls.includes('gsvi.stop:测试') === false, '不该停掉没在用的 gsvi（由中枢编排）');
  ok(calls.includes('genie.stop:测试'), 'stopService 没打到当前引擎');
  let bad = false;
  try { router.select('nope'); } catch { bad = true; }
  ok(bad, '未知引擎没被挡住');
});

await check('中枢编排：两套引擎都建、切时收旧预热新、写 settings、广播指标', () => {
  ok(/createTtsRouter\(\{ providers: ttsEngines, initial: initialProvider \}\)/.test(hub), '没建双引擎路由');
  ok(/savedProvider = String\(settings\.get\('ttsProvider'\)/.test(hub), '开机没读回上次选的引擎');
  ok(/settings\.set\('ttsProvider', next\)/.test(hub), '切换没写 settings');
  ok(/ttsEngines\?\.\[prev\]\?\.stopService\?\./.test(hub), '切换没收掉旧引擎');
  ok(/ttsRouter\.select\(next\)/.test(hub), '切换没换路由目标');
  ok(/id: 'voice\.engine'/.test(hub), '缺语音引擎指标');
  ok(/switchTtsProvider, addVoice(, deleteVoice)?(, allowQqGroup)?, speaker: \{ sendToQQ \}/.test(hub), '没注入 ActionManager');
  ok(/ttsEngine: \(\) => \(\{ provider: ttsProvider/.test(hub), '中枢没暴露当前引擎');
  const seg = hub.slice(hub.indexOf('async function switchTtsProvider'), hub.indexOf('// 「她说一句到 QQ」'));
  ok(/\['gsvi', 'genie'\]\.includes\(next\)/.test(seg), '没校验引擎名');
  ok(/Promise\.resolve\(ttsService\.warm\?\.\(\)\)/.test(seg), '切过去没异步预热');
  ok(seg.indexOf('settings.set') < seg.indexOf('ttsRouter.select'), '应先记设置再切');
  ok(/Object\.values\(ttsEngines\)\.forEach\(\(e\) => e\?\.stopService\?\./.test(hub), '退出时没把两套都收掉');
});

await check('语音格：voice.impl 跟当前引擎走，GSVI/Genie 文案端口各自正确', () => {
  ok(/const emitVoiceImpl = \(\) =>/.test(hub), '没有按引擎发 voice.impl 的函数');
  const seg = hub.slice(hub.indexOf('const emitVoiceImpl'), hub.indexOf('// 信息卡三组设置行'));
  ok(/ttsProvider === 'genie'/.test(seg), '没按当前引擎分支');
  ok(/Genie · 轻量/.test(seg), 'Genie 文案缺了');
  ok(/config\.genie\?\.baseUrl/.test(seg), 'Genie 端口没读自己的 baseUrl');
  // GSVI 两套服务都要显示：格子短文案 `GSVI 9881/9880`，悬停全称带 api.py/gsvi.py
  ok(/modelService\?\.baseUrl/.test(seg), '没读 GSVI 模型音色服务的端口');
  ok(/id: 'voice\.model'/.test(seg), '没单独发 voice.model 指标');
  ok(/参考音克隆 api\.py/.test(seg) && /模型音色 gsvi\.py/.test(seg), '两格悬停全称缺了某套服务');
  // 2026-11-26：V4 归档后 enabled=false，不能只看 baseUrl 把已禁用服务显示成正常态；
  // 禁用时干脆不发指标，让引擎专属格整格收起（UI 靠 view.metrics.has(id) 判断）。
  ok(/modelService\?\.enabled !== false/.test(seg), '没看模型音色服务的 enabled');
  ok(/if \(!msOn\) return;/.test(seg), '禁用时没跳过 voice.model 指标（格子不会收起）');
  ok(!/已禁用/.test(seg), '禁用时不该再显示「已禁用」文案占位');
  // Genie 分支不该发 voice.model（UI 靠没值收起那格）
  const genieSeg = seg.slice(0, seg.indexOf('} else {'));
  ok(!/id: 'voice\.model'/.test(genieSeg), 'Genie 时不该发模型音色指标');
  // 切换动作和定时刷新都要刷新这一格，不能只开机发一次
  ok(/emitVoiceImpl\(\);/.test(seg), '开机没发语音格');
  const switchSeg = hub.slice(hub.indexOf('async function switchTtsProvider'), hub.indexOf('// 「她说一句到 QQ」'));
  ok(/emitVoiceImpl\(\)/.test(switchSeg), '切换后没立即刷新语音格');
  const settingSeg = hub.slice(hub.indexOf('const emitSettingMetrics'), hub.indexOf('emitSettingMetrics\(\)\.catch'));
  ok(/emitVoiceImpl\(\)/.test(settingSeg), '定时刷新没带上语音格');
  // 旧的硬编码位置不该再发 voice.impl（否则每 20s 又刷回 GSVI · 9881）
  const uiSeg = hub.slice(hub.indexOf('const emitUiMetrics'), hub.indexOf('emitUiMetrics()'));
  ok(!/id: 'voice\.impl'/.test(uiSeg), 'emitUiMetrics 里还留着硬编码的 voice.impl');
});

await check('中枢动作：hub/switchTtsProvider 注册、非危险、带 provider 参数', () => {
  ok(/if \(id === 'hub\/switchTtsProvider'\)/.test(actions), '动作没注册');
  const seg = actions.slice(actions.indexOf("if (id === 'hub/switchTtsProvider')"), actions.indexOf('if (id === RELOAD_ACTION)'));
  ok(/danger: false/.test(seg), '换引擎不该弹危险确认');
  ok(/payload\?\.provider/.test(seg), '动作没接 provider 参数');
  const ctor = actions.slice(actions.indexOf('constructor('), actions.indexOf('constructor(') + 400);
  ok(/switchTtsProvider/.test(ctor), '构造函数没注入 switchTtsProvider');
});

await check('UI：「语音引擎」并入声音二级，两个选项走 hub/switchTtsProvider', () => {
  ok(/petal\?\.label === '声音'/.test(app) && /label: '语音引擎', setting: 'ttsEngine'/.test(app),
    '其他浮层缺语音引擎入口');
  ok(/if \(setting === 'ttsEngine'\)/.test(app), '缺选项定义');
  ok(/hub\/switchTtsProvider', \{ provider \}/.test(app), 'UI 没发切换动作');
  ok(/'voice\.engine'/.test(app), 'UI 没读引擎指标');
  const html = readFileSync(path.resolve('shell/ui/index.html'), 'utf8');
  ok(/15 项 ›/.test(html), '其他浮层项数没算上名字行');
  ok(/data-k="voice\.model" data-engine-only="gsvi"/.test(html), '信息卡缺引擎专属的「语音 · 模型音色」格');
  ok(/'voice\.model'/.test(app), 'CELLS 没纳入模型音色格');
  ok(/engineOnly && !view\.metrics\.has\(id\)/.test(app), 'UI 没处理引擎专属格的隐藏');
});

const pass = results.filter((r) => r.ok).length;
for (const r of results) {
  if (!r.ok) console.error(`FAIL ${r.name}\n${r.error}`);
}
console.log(`tts-engine-switch: ${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
