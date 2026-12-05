// 语音链路端到端真机验证（2026-11-28）
//
// 目的：补上「合成语音 → 灵溪」这条真链路的证据，不再只靠 mock。
// 用项目里已合成、已人工核对内容的中文语音（椿），base64 喂进灵溪正在用的
// hub.voice 动作：真跑 faster-whisper 转写 → 真走大脑 → 真发 notice。
// 大脑用 mock driver（不烧 API），其余全是真的。
//
// 跑法：node tools/voice-e2e.mjs [--wav <文件>] [--expect <关键词>]
// 产物：data/asr-spike/voice-e2e.json

import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';
import { makeAsr } from '../hub/asr/index.js';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const WAV = path.resolve(flag('--wav', 'docs/voice-test-chun-2026-11-16.wav'));
// 注意：faster-whisper 默认出繁体（「回來了」），关键词用正则兼容简繁。
const EXPECT = flag('--expect', '回(來|来)了');
const expectRe = new RegExp(EXPECT);
const ROOT = path.resolve('.');

const results = [];
async function check(name, fn) {
  try { const v = await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); return v; }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); return null; }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

console.log(`语音文件：${WAV}`);
console.log(`预期关键词：${EXPECT}\n`);

const wav = await readFile(WAV);
ok(wav.length > 44, 'wav 太小');
const b64 = wav.toString('base64');

// ① 先用真 ASR 单独转一遍（不经 hub），拿到「她实际听到的文字」基准
const asr = makeAsr({ config: {}, log: { info() {}, warn() {} } });
const t0 = Date.now();
let baseline = null;
await check('真 ASR：faster-whisper 转写合成语音，出字且是中文', async () => {
  baseline = await asr.transcribeBase64(b64, { ext: 'wav' });
  ok(baseline.ok, '转写应成功');
  ok(baseline.text && baseline.text.length >= 2, `应转出文字，实际 ${JSON.stringify(baseline.text)}`);
  ok(/[\u4e00-\u9fa5]/.test(baseline.text), `应有中文，实际 ${JSON.stringify(baseline.text)}`);
  console.log(`   听到：${JSON.stringify(baseline.text)}（${baseline.ms}ms / ${baseline.seconds}s / ${baseline.python?.split(/[\\/]/).pop()}）`);
});

// ② 起真 hub，把这段语音喂进 hub.voice 动作，真走一次「停播→转写→大脑→notice」
const tmp = await mkdtemp(path.join(tmpdir(), 'voice-e2e-'));
const notices = [];
let hub = null;
let e2e = null;
let e2e_stopped = false;
try {
  hub = await createHub({
    dataDir: path.join(tmp, 'data'),
    adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    config: {
      adapters: { brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmp, 'brain') } } },
      vision: { enabled: false }, desktop: { enabled: false },
    },
  });
  hub.bus?.subscribe?.((ev) => { if (ev?.type === 'notice') notices.push(ev.payload); });
  await new Promise((r) => setTimeout(r, 600));

  await check('真链路：hub.voice 喂语音 → 停播 → 转写 → 大脑回复 → notice', async () => {
    // 挂真 asr 进 senses（大脑/停播用 hub 自己的）
    hub.actions.attachSenses({ asr, vision: hub.vision, desktop: hub.desktop, stopSpeaking: () => { e2e_stopped = true; } });
    const before = notices.length;
    const r = await hub.actions.request({
      id: 'hub.voice', target: 'hub',
      payload: { audio: b64, ext: 'wav' },
      correlationId: 'voice-e2e-1', origin: 'shell',
    });
    e2e = r;
    ok(r.state === 'done', `动作应完成，实际 ${r.state}：${r.error ?? ''}`);
    ok(r.result?.text && r.result.text.length >= 2, `应转出文字，实际 ${JSON.stringify(r.result?.text)}`);
    ok(r.result.reply, '大脑应回复');
    ok(typeof e2e_stopped === 'boolean' && e2e_stopped, '开口前应先停播（barge-in）');
    const voiceNotices = notices.slice(before).filter((n) => n?.voice === true);
    ok(voiceNotices.length >= 1, `应有 voice:true 的播报通知，实际 ${notices.slice(before).length} 条 notice`);
    ok(voiceNotices[0].userText === r.result.text, `通知里的 userText 应等于识别文本：${JSON.stringify(voiceNotices[0].userText)} vs ${JSON.stringify(r.result.text)}`);
    console.log(`   识别：${JSON.stringify(r.result.text)}`);
    console.log(`   回复：${JSON.stringify(String(r.result.reply).slice(0, 60))}`);
    console.log(`   播报通知：${voiceNotices.length} 条（voice:true）`);
  });

  await check('一致性：hub.voice 识别结果 = 单独 ASR 基准（同一段音频同一条链）', async () => {
    ok(e2e?.result?.text === baseline?.text, `两次应一致：hub=${JSON.stringify(e2e?.result?.text)} vs 单独=${JSON.stringify(baseline?.text)}`);
  });

  await check(`关键词：识别文本匹配 /${EXPECT}/（内容核对过的样本，简繁兼容）`, async () => {
    ok(expectRe.test(String(baseline?.text ?? '')), `期望匹配 /${EXPECT}/，实际 ${JSON.stringify(baseline?.text)}`);
  });
} finally {
  if (hub) await hub.shutdown(0, 'e2e').catch(() => {});
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
}

const report = {
  at: new Date().toISOString(),
  wav: path.relative(ROOT, WAV),
  expect: EXPECT,
  asr: baseline ? { text: baseline.text, ms: baseline.ms, seconds: baseline.seconds, python: baseline.python } : null,
  hubVoice: e2e ? { state: e2e.state, text: e2e.result?.text, reply: e2e.result?.reply, ms: e2e.result?.ms } : null,
  checks: results,
  passed: results.filter((r) => r.ok).length,
  total: results.length,
};
await mkdir(path.join(ROOT, 'data/asr-spike'), { recursive: true });
await writeFile(path.join(ROOT, 'data/asr-spike/voice-e2e.json'), JSON.stringify(report, null, 2));
console.log(`\n报告：data/asr-spike/voice-e2e.json（${report.passed}/${report.total}）`);
if (report.passed !== report.total) process.exitCode = 1;
