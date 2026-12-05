// 2026-11-25：TTS 音色热切换 —— 设置默认值、GSVI 实例切音色、中枢动作与指标接线。
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createGsvi } from '../hub/tts-gsvi.js';
import { settingsDefaults } from '../hub/feature-manifest.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const actions = readFileSync(path.resolve('hub/actions.js'), 'utf8');
const hub = readFileSync(path.resolve('hub/index.js'), 'utf8');

await check('settings：voiceModel 有默认值，空串 = 参考音克隆', () => {
  const d = settingsDefaults();
  ok('voiceModel' in d, 'settings 清单缺 voiceModel');
  ok(d.voiceModel === '', 'voiceModel 默认该是空串（用配置音色）');
});

const tmp = await mkdtemp(path.join(os.tmpdir(), 'lingxi-voice-'));
try {
  // 2026-11-25：listVoices 现在只列「有权重 + 自带参考音」的完整模型，
  // 临时目录要按真实结构造文件，否则会被新过滤挡掉。
  for (const name of ['鸣潮-中文-吟霖_ZH', '原神-中文-芙宁娜_ZH']) {
    const base = path.join(tmp, 'models', 'v4', name);
    const emo = path.join(base, 'reference_audios', '中文', 'emotions');
    await mkdir(emo, { recursive: true });
    await writeFile(path.join(base, 'g-e10.ckpt'), 'fake');
    await writeFile(path.join(base, 'g_e10_s370_l32.pth'), 'fake');
    // 真实文件名是「…逐字稿。.wav」：末尾有个 ASCII 点做扩展名分隔符
    await writeFile(path.join(emo, '【默认】测试用的一句逐字稿。.wav'), 'fake');
  }
  await mkdir(path.join(tmp, 'models', 'v4', '鸣潮-中文-桃祈_ZH'), { recursive: true });
  const gsvi = createGsvi({
    config: { model: '鸣潮-中文-坎特蕾拉_ZH', service: { dir: tmp } },
    appRoot: tmp,
    log: null,
  });

  await check('GSVI：候选音色从 models/v4 目录读，不写死在前端', async () => {
    const voices = await gsvi.listVoices();
    ok(Array.isArray(voices), 'listVoices 没返回数组');
    ok(voices.includes('鸣潮-中文-吟霖_ZH'), '漏了吟霖模型');
    ok(voices.includes('原神-中文-芙宁娜_ZH'), '漏了芙宁娜模型');
    ok(!voices.includes('鸣潮-中文-桃祈_ZH'), '空目录（没权重没参考音）不该出现在候选里');
  });

  await check('GSVI：切到某模型后 model 跟着换，切回 reference 恢复配置音色', () => {
    ok(gsvi.info().voice === 'reference', '默认应是参考音克隆');
    gsvi.setVoice('鸣潮-中文-吟霖_ZH');
    ok(gsvi.info().model === '鸣潮-中文-吟霖_ZH', 'setVoice 没换 model_name');
    ok(gsvi.info().voice === '鸣潮-中文-吟霖_ZH', 'setVoice 没换 voice 模式');
    gsvi.setVoice('reference');
    ok(gsvi.info().model === '鸣潮-中文-坎特蕾拉_ZH', '切回参考音没恢复原音色');
    ok(gsvi.info().voice === 'reference', '切回参考音没恢复 voice 模式');
  });

  await check('合成：模型音色走 gsvi.py 的 /infer_single，参考音模式不走', () => {
    const seg = readFileSync(path.resolve('hub/tts-gsvi.js'), 'utf8');
    // 2026-12-03：场景判断按次覆盖成 useVoice，兼容新旧变量名
    ok(/const useModel = (voiceMode|useVoice) !== 'reference'/.test(seg), '没按音色分流');
    ok(/const useRefCfg = useModel \? null : pickRef\(opts\.mood(?:, useVoice)?\)/.test(seg), '模型音色仍在拼外部参考音');
    ok(/\$\{modelBaseUrl\}\/infer_single/.test(seg), '模型音色没走 gsvi.py 的 /infer_single');
    ok(/model_name: model/.test(seg), '/infer_single 没带 model_name');
    ok(/text_lang: '中文'/.test(seg), 'gsvi.py 语言参数该用「中文」');
  });
} finally {
  await rm(tmp, { recursive: true, force: true });
}

await check('中枢动作：hub/switchVoice 注册、非危险、带 voice 参数', () => {
  ok(/if \(id === 'hub\/switchVoice'\)/.test(actions), '动作没注册');
  const seg = actions.slice(actions.indexOf("if (id === 'hub/switchVoice')"), actions.indexOf("if (id === RELOAD_ACTION)"));
  ok(/danger: false/.test(seg), '换音色不该弹危险确认');
  ok(/payload\?\.voice/.test(seg), '动作没接 voice 参数');
  ok(/switchVoice/.test(actions.slice(actions.indexOf('constructor('), actions.indexOf('constructor(') + 300)), '构造函数没注入 switchVoice');
});

await check('中枢指标：广播候选/当前值，重启后恢复上次的音色', () => {
  for (const id of ['brain.presets', 'brain.preset', 'voice.voices', 'voice.tone']) {
    ok(hub.includes(`id: '${id}'`), `缺指标 ${id}`);
  }
  ok(/settings\.get\('voiceModel'\)/.test(hub), '重启后没读回音色设置');
  ok(/(?:gsvi|ttsService)\?\.setVoice\?.\(/.test(hub), '重启后没让 TTS provider 应用音色');
  // 2026-12-03：注入参数后来加了 addVoice，写死整串顺序会误报——只要求三项都在同一构造块里。
  const amSeg = hub.slice(hub.indexOf('new ActionManager({'), hub.indexOf('new ActionManager({') + 500);
  ok(/switchVoice/.test(amSeg) && /switchTtsProvider/.test(amSeg) && /speaker: \{ sendToQQ \}/.test(amSeg),
    'switchVoice/switchTtsProvider 没注入 ActionManager');
});

const pass = results.filter((r) => r.ok).length;
for (const r of results) {
  if (!r.ok) console.error(`FAIL ${r.name}\n${r.error}`);
}
console.log(`voice-switch: ${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
