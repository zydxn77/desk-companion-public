#!/usr/bin/env node
// ③ P0 验收脚本（2026-11-28）：跑真实混音下的流式 ASR，产出首字延迟 / CPU 实测报告。
//
// 用法：
//   node tools/asr-spike.mjs                    # 造混音 + 常态 + 压力 两轮
//   node tools/asr-spike.mjs --wav <16k.wav>    # 用你自己的真游戏录音跑
//
// 默认素材是「现成语音 + 低音量提示音」的近似混音（不是真游戏录音），报告会如实标注；
// 有真实游戏混音时传 --wav 覆盖，数据才算规划原文意义上的验收。
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeStreamAsr } from '../hub/asr/stream.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const pick = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const voice = path.join(ROOT, 'docs', 'voice-test-chun-2026-11-16.wav');
const bg = path.join(ROOT, 'shell', 'assets', 'sounds', 'chun-alarm-1.mp3');
const outDir = path.join(ROOT, 'data', 'asr-spike');
const mix = path.join(outDir, 'mix-16k.wav');
const wav = pick('--wav', mix);
const custom = args.includes('--wav');

const asr = makeStreamAsr();
const env = await asr.ready();
console.log('=== 环境 ===');
console.log(JSON.stringify(env, null, 2));
if (!env.ok) { console.error('环境不齐，先装 vendor/asr-stream-venv 与模型'); process.exit(2); }

if (!custom) {
  console.log('\n=== 造近似混音（语音 + 低音量提示音，非真游戏录音）===');
  await asr.makeMix({ voice, bg, out: mix, bgVolume: 0.12 });
  console.log(mix);
}

const cases = [
  { label: '常态', realtime: true, stress: false },
  { label: 'CPU 压力（模拟 TTS + 游戏同时跑）', realtime: true, stress: true },
];
const results = [];
for (const c of cases) {
  console.log(`\n=== ${c.label} ===`);
  try {
    const r = await asr.spike({ wav, realtime: c.realtime, stress: c.stress });
    results.push({ case: c.label, ...r });
    console.log(`首字延迟 : ${r.first_token_ms} ms   ${r.first_token_ms === null ? '(窗口内没出字)' : (r.first_token_ms < 1000 ? '✓ 过 1s 线' : '✗ 超 1s')}  [边说边出]`);
    console.log(`文字定稿 : ${r.text_stable_ms} ms   [从开口到定稿，音频 ${Math.round(r.audio_seconds * 1000)}ms]`);
    console.log(`说完补齐 : ${r.flush_ms} ms   ${r.flush_ms < 1000 ? '✓' : '✗'}  [说完时还需补多少]`);
    console.log(`整段耗时 : ${r.total_ms} ms / 音频 ${r.audio_seconds}s`);
    console.log(`纯解码   : ${r.decode_ms} ms  (RTF ${r.rtf})`);
    console.log(`CPU / 内存: ${r.cpu_percent}% / ${r.rss_mb} MB`);
    console.log(`识别结果 : ${r.text}`);
  } catch (err) {
    results.push({ case: c.label, ok: false, error: String(err?.message ?? err) });
    console.error('失败：', err?.message ?? err);
  }
}

const report = {
  at: new Date().toISOString(),
  source: custom ? wav : `${voice} + ${bg}（近似混音，非真游戏录音）`,
  engine: 'sherpa-onnx 1.13.8 / streaming-zipformer-zh-14M int8 / CPU',
  verdict: (() => {
    const all = results.every((r) => r.ok && r.first_token_ms !== null);
    const first = all && results.every((r) => r.first_token_ms < 1000);
    // 复核修：不能只看 flush_ms —— 必须确认文字真的定稿了（text_stable_ms 非 null）
    // 且落在真实音频结束的 1s 内。flush_ms 现在就是从 audio_end_ms 起算的。
    const tail = all && results.every((r) =>
      r.text_stable_ms !== null && Number.isFinite(r.text_stable_ms)
      && r.flush_ms < 1000);
    if (first) return '两种负载首字延迟都 <1s，④ P2/P3 可以按原口径排';
    if (tail) return '首字延迟（边说边出）>1s，但说完时文字已定稿、收尾补齐 <1s：插话场景可用（说完即拿到完整文本）；实时字幕口径未过线，如实标注、另调引擎或验收口径';
    return '两种口径都未过 1s，按规划先别排 ④ P2/P3，回头调引擎或验收口径';
  })(),
  results,
};
await mkdir(outDir, { recursive: true });
await writeFile(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2), 'utf8');
console.log('\n=== 结论 ===');
console.log(report.verdict);
console.log(`报告：${path.join(outDir, 'report.json')}`);
