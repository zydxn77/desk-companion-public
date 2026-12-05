// X10：壳内播放（playback:'shell'）—— 零子进程、即时起播；状态跟随实际播放
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import tts from '../hub/adapters/tts/index.js';
import { validate } from '../hub/schema.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 0.1 秒的合法 wav（44 字节头 + 2400 样本）
function tinyWav() {
  const rate = 24000, n = 2400;
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  return b;
}

const tmp = await mkdtemp(path.join(tmpdir(), 'tts-shell-'));
const wavAbs = path.join(tmp, 'x.wav');
await writeFile(wavAbs, tinyWav());

function fakeCtx(events, playback) {
  return {
    config: { playback, maxChars: 120, probeMs: 600000 },
    services: {
      tts: {
        health: async () => true,
        info: () => ({ model: 'stub' }),
        synth: async () => ({ ok: true, file: 'voice-dyn/x.wav', abs: wavAbs, ms: 1 }),
      },
    },
    emit: (e) => events.push(e),
    log: () => {},
  };
}

try {
  await check('configSchema 认 playback:shell；不再吞 reference/service', async () => {
    const r1 = validate(tts.configSchema, { playback: 'shell', baseUrl: 'http://127.0.0.1:9881', maxChars: 120, probeMs: 8000 });
    ok(r1.ok, `shell 应通过：${r1.errors?.join('; ')}`);
    const r2 = validate(tts.configSchema, { playback: 'shell', reference: { wav: 'x' } });
    ok(!r2.ok, 'reference 属于 gsvi 服务配置，适配器层不该再有');
  });

  await check('shell 模式：notice 带 playAudio，不 spawn 播放器；状态先 speaking', async () => {
    const events = [];
    const ctx = fakeCtx(events, 'shell');
    await tts.start(ctx);
    await tts.onAction({ id: 'tts.speak', payload: { text: '测试一句' } }, ctx);
    const notice = events.find((e) => e.type === 'notice' && e.payload?.voice);
    ok(notice, '应有 voice notice');
    eq(notice.payload.playAudio, 'voice-dyn/x.wav', '应把相对路径交给壳');
    ok(notice.payload.durationMs > 0, '应带时长');
    ok(events.some((e) => e.type === 'metric' && e.payload?.id === 'voice.state' && e.payload.value === 'speaking'), '应先进 speaking');
    await tts.stop();
  });

  await check('shell 模式：兜底定时器会把状态收成 idle（壳没报也不会卡住）', async () => {
    const events = [];
    const ctx = fakeCtx(events, 'shell');
    await tts.start(ctx);
    await tts.onAction({ id: 'tts.speak', payload: { text: '收尾' } }, ctx);
    await sleep(2600);
    ok(events.some((e) => e.type === 'metric' && e.payload?.id === 'voice.state' && e.payload.value === 'idle'), '应兜底收 idle');
    await tts.stop();
  });

  await check('none 模式：只合成不播（不发 playAudio）', async () => {
    const events = [];
    const ctx = fakeCtx(events, 'none');
    await tts.start(ctx);
    await tts.onAction({ id: 'tts.speak', payload: { text: '不播' } }, ctx);
    const notice = events.find((e) => e.type === 'notice' && e.payload?.voice);
    ok(notice, '应有 notice');
    ok(!notice.payload.playAudio, 'none 不该给 playAudio');
    await tts.stop();
  });
} finally {
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
