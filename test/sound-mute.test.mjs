import { readAppSource } from './_app-source.mjs';
// 2026-12-03：时间旁的 ♪ = 灵溪静音开关。
// 契约：静音只把音量乘 0，播放链路照常走；切静音后正在播/已排程的声音立刻归零，跨窗同步。
import { readFileSync } from 'node:fs';
import path from 'node:path';

const results = [];
const check = (name, fn) => {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
};
const ok = (c, w) => { if (!c) throw new Error(w); };

const html = readFileSync(path.resolve('shell/ui/index.html'), 'utf8');
const css = readFileSync(path.resolve('shell/ui/style.css'), 'utf8');
const app = readAppSource();
const gapless = readFileSync(path.resolve('shell/ui/voice-gapless.js'), 'utf8');

check('① 卡头右侧喇叭是可点击的静音开关（沿用 #soundToggle）', () => {
  ok(/id="soundToggle"[^>]*class="head-icon-btn"[^>]*type="button"/.test(html),
    '卡头静音喇叭不是按钮，点了没反应');
  ok(/aria-pressed="false"/.test(html), '静音开关缺 aria-pressed 状态');
  ok(!/#soundToggle \{ display: none !important/.test(css), '静音开关被 CSS 隐藏');
  const at = css.indexOf('body[data-view="card"] #card #cardHeadBtns button {');
  ok(at > -1 && /cursor:\s*default/.test(css.slice(at, at + 360)),
    '卡头按钮不该变手形（用户偏好默认光标）');
});

check('② 静音 = 音量 0，不是 return 掉播放', () => {
  ok(/function mutedVolume\(v\) \{\s*return soundMuted \? 0 :/.test(app), '缺统一的静音音量换算');
  for (const fn of ['playSound', 'playVoiceRandom', 'beep']) {
    const at = app.indexOf(`function ${fn}(`);
    ok(at > -1, `缺 ${fn}`);
    const body = app.slice(at, at + 220);
    ok(!/if \(soundMuted \|\| !SOUND_OWNER\) return;/.test(body), `${fn} 仍在用静音直接 return（会打断状态机）`);
  }
  ok(/const peak = soundMuted \? 0\.0001 : 0\.11/.test(app), '合成 beep 静音时没压峰值，且 exponentialRamp 不能直接给 0');
  ok(/g\.gain\.exponentialRampToValueAtTime\(peak/.test(app), 'beep 没用静音峰值');
});

check('③ TTS 与提示音全部吃静音系数', () => {
  ok(/function tagAudioVolume\(a, v\)/.test(app) && /a\.__baseVolume = base/.test(app), '缺基准音量标记，恢复时不知道原音量');
  // 旧逐块 Audio 队列（TTS）
  const makeAt = app.indexOf('function makeVoiceAudio(');
  ok(/tagAudioVolume\(a, volume \?\? 0\.85\)/.test(app.slice(makeAt, makeAt + 260)), 'TTS 旧队列没吃静音');
  // 提示音 / 语音片段
  const fileAt = app.indexOf('function playFile(');
  ok(/tagAudioVolume\(a, volume\)/.test(app.slice(fileAt, fileAt + 500)), '提示音没吃静音');
  // 无缝 Web Audio 引擎由总闸控制
  ok(/gaplessEngine\?\.setMasterGain\?\.\(factor\)/.test(app), '无缝引擎没接到静音总闸');
});

check('④ 切换静音立刻作用于正在播/已预加载的声音', () => {
  const at = app.indexOf('function refreshAudioVolumes()');
  const body = app.slice(at, at + 520);
  for (const ref of ['voiceActive', 'currentAudio', 'preloadedChunk?.audio']) {
    ok(body.includes(ref), `没把 ${ref} 一起静音，切开关时那段声音还在响`);
  }
  ok(/mutedVolume\(a\.__baseVolume\)/.test(body), '恢复时没还原到基准音量');
  ok(/applySoundToggle\(\)/.test(app) && /if \(applyNow\) refreshAudioVolumes\(\)/.test(app), '点按钮后没立刻应用新音量');
});

check('⑤ 静音态跨窗同步（出声的是圆标窗/最近手势窗）', () => {
  ok(/window\.addEventListener\('storage', \(e\) =>/.test(app), '没监听 storage，卡片窗改了出声窗不知道');
  const at = app.indexOf("window.addEventListener('storage'");
  const body = app.slice(at, at + 320);
  ok(/e\.key !== 'sounds'/.test(body), 'storage 监听没过滤 sounds 键');
  ok(/soundMuted = next/.test(body) && /applySoundToggle\(\)/.test(body), '同步后没刷新 UI 与音量');
  ok(/localStorage\.setItem\('sounds', soundMuted \? 'off' : 'on'\)/.test(app), '静音态没持久化');
});

check('⑥ 无缝引擎总闸：已排程的块也能立刻静音/恢复', () => {
  ok(/function setMasterGain\(v\)/.test(gapless) && /return \{ schedule, stop, invalidateSink, state, setMasterGain \}/.test(gapless),
    '引擎没暴露静音总闸');
  ok(/masterGain\.connect\(ctx\.destination\)/.test(gapless), '主路没建总闸节点');
  ok(/monitorMasterGain\.connect\(monitorCtx\.destination\)/.test(gapless), '本地监听路没建总闸节点');
  ok(/gain\.connect\(masterGain \|\| c\.destination\)/.test(gapless), '主路没走总闸');
  ok(/mgain\.connect\(monitorMasterGain \|\| mc\.destination\)/.test(gapless), '监听路没走总闸');
  const at = gapless.indexOf('function setMasterGain(');
  ok(/setTargetAtTime\(masterValue/.test(gapless.slice(at, at + 600)), '总闸切换没走平滑过渡，会爆音');
});

check('⑦ UI 文案明确是「静音/音量 0」，不是「禁止播放」', () => {
  ok(/灵溪静音：点一下把音量调到 0/.test(app), '开关 title 没说清是音量归零');
  ok(/灵溪静音了（音量为 0）/.test(app), '静音提示文案不对');
  ok(/setAttrIfChanged\(btn/.test(app) && /btn\.classList\.toggle\('off', soundMuted\)/.test(app),
    '按钮刷新没做幂等，会闪烁');
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? '' : `\n     ${r.error}`}`);
console.log(`sound-mute: ${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exitCode = 1;
