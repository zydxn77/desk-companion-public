// 外部渠道回话要让桌面音箱出声（2026-11-28）
//
// 起因：用户从微信/QQ 发消息给她，她只打字不念。根因：壳端 tts.speak 只认
// 「桌面自己问、带 correlationId」的回话；brain 给外部渠道发的 notice 只有 channel，
// 没有 correlationId，所以壳端只显示文字、不触发合成。
// 修法：中枢 bus.subscribe 里把「无 correlationId 的外部渠道回话」也接进 speakAloud，
// 跟已有的 proactive 主动消息走同一套 —— 中枢只合成一次，不按窗口重复。
//
// 这里用真实 createHub + 假 GSVI 验证四件事：
//   ① QQ 回话 notice → 触发合成（voice:true）
//   ② 微信回话 notice → 触发合成
//   ③ 桌面问话 notice（带 correlationId、无 channel）→ 中枢不重复合成（交给壳端）
//   ④ 合成发出的 voice:true 播报事件不回流再合成（避免循环）
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const tmp = await mkdtemp(path.join(tmpdir(), 'channel-voice-'));
let synthCount = 0;
const notices = [];
const fakeGsvi = {
  health: async () => true,
  info: () => ({ model: '测试音色', emotion: '默认', baseUrl: 'http://127.0.0.1:9882', lastError: '' }),
  warm: async () => true,
  stopService: async () => {},
  synth: async () => { synthCount++; return { ok: true, file: 'voice-dyn/x.wav', abs: path.join(tmp, 'x.wav'), ms: 3 }; },
};

let hub = null;
try {
  hub = await createHub({
    dataDir: path.join(tmp, 'data'), adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    services: { tts: fakeGsvi },
    config: { adapters: { tts: { enabled: true, config: { probeMs: 2000, playback: 'shell', maxChars: 120 } } } },
  });
  hub.bus.subscribe((ev) => { if (ev?.type === 'notice') notices.push(ev.payload); });
  await new Promise((r) => setTimeout(r, 400));

  const voiceNotices = () => notices.filter((p) => p?.voice === true);
  const voiceTexts = () => voiceNotices().map((p) => p.text);

  for (const channel of ['qq', 'wechat']) {
    await check(`${channel} 回话 → 中枢补念一次，且带 playAudio 给壳播`, async () => {
      const before = voiceNotices().length;
      const text = `来自${channel}的一句回话`;
      hub.bus.emitFromAdapter('brain', {
        type: 'notice',
        payload: { title: '灵溪', text, level: 'info', chat: true, channel, userText: '发消息的我说的话' },
      });
      await new Promise((r) => setTimeout(r, 250));
      const fresh = voiceNotices().slice(before);
      ok(fresh.length >= 1, '应发出 voice:true 播报事件（中枢补念）');
      ok(fresh.some((p) => p.text === text), `播报内容应是回话原文，实际 ${JSON.stringify(fresh.map((p) => p.text))}`);
      ok(fresh.some((p) => p.playAudio), 'playback=shell 时播报事件必须带 playAudio，壳端才会真的播');
    });
  }

  await check('QQ 群聊回话 → 只打字，不在本机音箱念（2026-11-29）', async () => {
    const before = synthCount;
    const beforeNotices = voiceNotices().length;
    hub.bus.emitFromAdapter('brain', {
      type: 'notice',
      payload: {
        title: '灵溪', text: '群里回的一句，不该从音箱念出来', level: 'info',
        chat: true, channel: 'qq', session: 'qq:group:123456789', userText: '群友问的',
      },
    });
    await new Promise((r) => setTimeout(r, 250));
    ok(synthCount === before, `群聊回话不该触发合成（多了 ${synthCount - before} 次）`);
    ok(voiceNotices().length === beforeNotices, '群聊回话不该发出 voice:true 播报');
  });

  await check('QQ 私聊回话 → 仍照常从音箱念（没被群聊规则误伤）', async () => {
    const before = synthCount;
    hub.bus.emitFromAdapter('brain', {
      type: 'notice',
      payload: {
        title: '灵溪', text: '私聊回的一句，该念', level: 'info',
        chat: true, channel: 'qq', session: 'qq:private:12345678901', userText: '私聊问的',
      },
    });
    await new Promise((r) => setTimeout(r, 250));
    ok(synthCount > before, '私聊回话仍应触发合成');
  });

  await check('桌面问话（带 correlationId、无 channel）→ 中枢不重复合成', async () => {
    const before = voiceTexts().length;
    hub.bus.emitFromAdapter('brain', {
      type: 'notice',
      payload: { title: '灵溪', text: '桌面这一问的回话', level: 'info', chat: true },
      correlationId: 'desktop-chat-1',
    });
    await new Promise((r) => setTimeout(r, 250));
    ok(voiceTexts().length === before, '桌面问话由壳端 tts.speak 念，中枢不能再合成一次');
  });

  await check('播报事件 voice:true 不回流再合成（避免循环）', async () => {
    const before = synthCount;
    hub.bus.emitFromHub({
      type: 'notice',
      payload: { title: '灵溪', text: '已经合成的播报', level: 'info', voice: true, durationMs: 1000 },
    });
    await new Promise((r) => setTimeout(r, 250));
    ok(synthCount === before, `voice:true 事件不应再触发合成（多了 ${synthCount - before} 次）`);
  });
} finally {
  if (hub) await hub.shutdown(0, 'test');
  await rm(tmp, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
