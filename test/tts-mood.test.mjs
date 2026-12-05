// X11：语气档位 —— 状态选参考音（gsvi 侧按 mood 选文件；adapter 侧按 affect 选档）
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createGsvi } from '../hub/tts-gsvi.js';
import { Bus } from '../hub/bus.js';
import tts from '../hub/adapters/tts/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const WAV = Buffer.from('RIFF....WAVEfmt ');
function makeServer() {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/api') { res.writeHead(200); return res.end('ok'); }
    if (req.method === 'POST' && req.url === '/') {
      let body = '';
      for await (const c of req) body += c;
      calls.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'audio/wav' });
      return res.end(WAV);
    }
    if (req.method === 'POST' && req.url === '/infer_single') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ audio_url: `http://127.0.0.1:${server.address().port}/o.wav` }));
    }
    if (req.url === '/o.wav') { res.writeHead(200, { 'content-type': 'audio/wav' }); return res.end(WAV); }
    res.writeHead(404); res.end('no');
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, port: server.address().port, calls })));
}

const tmp = await mkdtemp(path.join(tmpdir(), 'tts-mood-'));

try {
  await check('gsvi：mood 选对应参考音；未知档退回 calm', async () => {
    const { server, port, calls } = await makeServer();
    try {
      const files = {};
      for (const m of ['calm', 'happy', 'sad']) {
        files[m] = path.join(tmp, `${m}.wav`);
        await writeFile(files[m], WAV);
      }
      const g = createGsvi({
        config: {
          baseUrl: `http://127.0.0.1:${port}`,
          references: {
            calm: { wav: files.calm, promptText: '平静原文' },
            happy: { wav: files.happy, promptText: '高兴原文' },
            sad: { wav: files.sad, promptText: '失落原文' },
          },
          reference: { wav: files.calm, promptText: '平静原文' },
          service: { idleMs: 60000, managed: false },
        },
        appRoot: path.join(tmp, 'app'),
        log: null,
      });
      eq(g.info().moods, ['calm', 'happy', 'sad']);
      const r1 = await g.synth('测试', { raw: true, mood: 'happy' });
      ok(r1.ok, r1.error);
      eq(calls.at(-1).refer_wav_path, files.happy);
      eq(calls.at(-1).prompt_text, '高兴原文');
      const r2 = await g.synth('测试', { raw: true, mood: 'sad' });
      ok(r2.ok, r2.error);
      eq(calls.at(-1).refer_wav_path, files.sad);
      const r3 = await g.synth('测试', { raw: true, mood: 'nope' });
      ok(r3.ok, r3.error);
      eq(calls.at(-1).refer_wav_path, files.calm, '未知档应退回 calm');
      const r4 = await g.synth('测试', { raw: true });
      ok(r4.ok, r4.error);
      eq(calls.at(-1).refer_wav_path, files.calm, '不传 mood 走默认');
    } finally { server.close(); }
  });

  await check('adapter：affect 状态决定 mood（被夸→happy，被怼/夜里/出错→sad，其余→calm）', async () => {
    const moods = [];
    // 2026-11-25 回归：emit 必须走真总线。之前这里是空函数，漏掉了「notice 白名单没有 mood」
    // 的 bug —— 合成成功但广播被拒，用户只听到发声失败。
    const notices = [];
    const bus = new Bus({ startedAt: Date.now(), log: null, onEvent: () => {} });
    bus.subscribe((e) => { if (e.type === 'notice') notices.push(e); });
    const mkCtx = (cur) => ({
      config: { playback: 'none', maxChars: 120, probeMs: 600000 },
      services: {
        tts: {
          health: async () => true,
          info: () => ({ model: 'stub' }),
          synth: async (_t, opts) => { moods.push(opts?.mood); return { ok: true, file: 'voice-dyn/x.wav', abs: path.join(tmp, 'x.wav'), ms: 1 }; },
        },
      },
      affect: { current: () => cur },
      emit: (e) => bus.emitFromAdapter('tts', e),
      log: () => {},
    });
    await tts.start(mkCtx([]));
    await tts.onAction({ id: 'tts.speak', payload: { text: '一' } }, mkCtx([{ kind: 'praise', value: 1.2 }]));
    await tts.onAction({ id: 'tts.speak', payload: { text: '二' } }, mkCtx([{ kind: 'rebuke', value: 1.1 }]));
    await tts.onAction({ id: 'tts.speak', payload: { text: '三' } }, mkCtx([{ kind: 'night', value: 0.6 }]));
    await tts.onAction({ id: 'tts.speak', payload: { text: '四' } }, mkCtx([{ kind: 'turn', value: 0.3 }]));
    await tts.onAction({ id: 'tts.speak', payload: { text: '五' } }, mkCtx([]));
    await tts.stop();
    eq(moods, ['happy', 'sad', 'calm', 'calm', '']);
    eq(notices.map((n) => n.payload.mood), ['happy', 'sad', 'calm', 'calm', undefined], '五条播报都要真的广播出去');
  });

  await check('总线：流式播报的 stream 字段放行，未知字段仍拒收', async () => {
    const bus = new Bus({ startedAt: Date.now(), log: null, onEvent: () => {} });
    const e = bus.emitFromAdapter('tts', {
      type: 'notice',
      payload: { title: '灵溪', text: '口令', level: 'info', voice: true, durationMs: 900, mood: 'calm', stream: true, playAudio: 'voice-dyn/x.wav' },
    });
    ok(e.payload.stream === true && e.payload.mood === 'calm', 'stream / mood 应原样通过');
    let rejected = false;
    try { bus.emitFromAdapter('tts', { type: 'notice', payload: { title: 'x', smuggled: 1 } }); }
    catch { rejected = true; }
    ok(rejected, '未知字段仍须被拒（不许夹私货）');
  });
} finally {
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
