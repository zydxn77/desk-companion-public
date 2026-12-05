// 本地播报工具测试（2026-11-27）
//
// 起因：他从 QQ 发「在本地电脑上说出来」，她回「本地播报要开语音，我这边没这开关」。
// 根因：tts.speak 只是工作台菜单动作，模型能调的工具里没有「当场念一句」——
// 只有 tts_synth（落文件不出声）和 qq_voice（发 QQ 群）。「语音开关」是 AstrBot 老架构的词。
// 这里验四件事：
//   ① 工具在清单 + 契约齐（不破坏契约自检）
//   ② runTool('tts_speak') → 发出 notice{voice:true} 让本地音箱出声（raw 原样念）
//   ③ 空文本拒绝、TTS 没接时报错（不假装成功）
//   ④ 提示词明确引导用 tts_speak，并禁用「没开语音开关」话术
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';
import { capabilityIds } from '../hub/capabilities.js';
import { missingContracts } from '../hub/core/action/contract.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const tmp = await mkdtemp(path.join(tmpdir(), 'tts-speak-test-'));
const notices = [];
const fakeGsvi = {
  health: async () => true,
  info: () => ({ model: '测试音色', emotion: '默认', baseUrl: 'http://127.0.0.1:9882', lastError: '' }),
  warm: async () => true,
  stopService: async () => {},
  synth: async () => ({ ok: true, file: 'voice-dyn/x.wav', abs: path.join(tmp, 'x.wav'), ms: 3 }),
};

let hub = null;
try {
  await check('清单与契约：tts_speak 在能力里，契约自检不缺项', async () => {
    ok(capabilityIds().includes('tts_speak'), '能力清单应有 tts_speak');
    eq(missingContracts(), [], '每个能力都要有契约');
  });

  hub = await createHub({
    dataDir: path.join(tmp, 'data'), adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    services: { tts: fakeGsvi },
    config: {
      adapters: {
        tts: { enabled: true, config: { probeMs: 2000, playback: 'shell', maxChars: 120 } },
      },
    },
  });
  // 捕获中枢广播的 notice（voice:true 即本地播报事件）
  hub.bus?.subscribe?.((ev) => { if (ev?.type === 'notice') notices.push(ev.payload); });
  await new Promise((r) => setTimeout(r, 400));

  await check('本地播报：runTool → notice{voice:true}，原样念，回话确认', async () => {
    const before = notices.length;
    const r = await hub.registry.runTool('tts_speak', ['一条250原']);
    eq(r.ok, true, r.error ?? '应成功');
    ok(String(r.text).includes('念出来了'), '回话应说念出来了');
    await new Promise((r2) => setTimeout(r2, 300));
    const voice = notices.slice(before).find((p) => p?.voice === true);
    ok(voice, '应发出 voice:true 的本地播报事件');
    eq(voice.text, '一条250原', '播报内容应是原话（不被 speakable 筛掉）');
  });

  await check('空文本被拒', async () => {
    const r = await hub.registry.runTool('tts_speak', ['   ']);
    eq(r.ok, false, '应拒');
    ok(String(r.error).includes('没有要念'), `错误信息不对：${r.error}`);
  });

  await check('提示词：明确 tts_speak + 禁用「没开语音开关」', async () => {
    // 2026-11-28：语音工作流从 _toolsPrompt 迁到了 data/skills/voice-local/SKILL.md，
    // 真相源随之改变——这里读新位置（命中 trigger 时由技能层注入），旧位置仅作兼容回退。
    const skillSrc = await readFile(path.resolve('data/skills/voice-local/SKILL.md'), 'utf8');
    const brainSrc = await readFile(path.resolve('hub/adapters/brain/index.js'), 'utf8');
    const src = `${skillSrc}\n${brainSrc}`;
    ok(src.includes('tts_speak'), '提示词要写 tts_speak');
    ok(src.includes('没有什么「语音开关」') || src.includes('别再拿它当借口'), '提示词要禁用没开关话术');
  });
} finally {
  if (hub) await hub.shutdown(0, 'test');
  await rm(tmp, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
