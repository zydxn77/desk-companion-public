// X9：参考音合成（GPT-SoVITS 零样本）—— 有参考音走 POST /，没有就退回 model 模式
import http from 'node:http';
import { mkdtemp, mkdir, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createGsvi } from '../hub/tts-gsvi.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const WAV = Buffer.from('RIFF....WAVEfmt ');   // 只要非空字节；adapter 不解析

function makeServer() {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/api') { res.writeHead(200); return res.end('ok'); }
    if (req.method === 'POST' && req.url === '/') {
      let body = '';
      for await (const chunk of req) body += chunk;
      calls.push({ route: '/', body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'audio/wav' });
      return res.end(WAV);
    }
    if (req.method === 'POST' && req.url === '/infer_single') {
      let body = '';
      for await (const chunk of req) body += chunk;
      calls.push({ route: '/infer_single', body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ audio_url: `http://127.0.0.1:${server.address().port}/out.wav` }));
    }
    if (req.url === '/out.wav') { res.writeHead(200, { 'content-type': 'audio/wav' }); return res.end(WAV); }
    res.writeHead(404); res.end('no');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, calls })));
}

const tmp = await mkdtemp(path.join(tmpdir(), 'tts-ref-'));
const refWav = path.join(tmp, 'ref.wav');
await writeFile(refWav, WAV);

try {
  await check('参考音模式：POST / 带 refer_wav_path + prompt_text + 正文，产物落盘', async () => {
    const { server, port, calls } = await makeServer();
    try {
      const g = createGsvi({
        config: { baseUrl: `http://127.0.0.1:${port}`, reference: { wav: refWav, promptText: '你好呀', promptLanguage: 'zh' }, service: { idleMs: 60000 } },
        appRoot: path.join(tmp, 'app'),
        log: null,
      });
      const r = await g.synth('说一句测试', { raw: true });
      ok(r.ok, `应成功，实际 ${r.error}`);
      ok(r.file.startsWith('voice-dyn/'), '产物应落在 voice-dyn');
      const st = await stat(r.abs);
      ok(st.size > 0, 'wav 应有字节');
      const call = calls.find((c) => c.route === '/');
      ok(call, '应走参考音路由 /');
      eq(call.body.refer_wav_path, refWav);
      eq(call.body.prompt_text, '你好呀');
      eq(call.body.text, '说一句测试');
      eq(call.body.prompt_language, 'zh');
      eq(g.info().reference, refWav);
    } finally { server.close(); }
  });

  await check('采样参数与多参考音：topP/temperature/speed 与 inp_refs 原样进 POST /', async () => {
    const { server, port, calls } = await makeServer();
    try {
      const extra = [path.join(tmp, 'extra.wav')];
      await writeFile(extra[0], WAV);
      const g = createGsvi({
        config: {
          baseUrl: `http://127.0.0.1:${port}`,
          reference: { wav: refWav, promptText: '你好呀', promptLanguage: 'zh' },
          topK: 20, topP: 0.6, temperature: 0.6, speed: 0.95,
          inpRefs: [refWav, ...extra],
          service: { idleMs: 60000 },
        },
        appRoot: path.join(tmp, 'app-param'),
        log: null,
      });
      const r = await g.synth('参数测试', { raw: true });
      ok(r.ok, r.error);
      const call = calls.find((c) => c.route === '/');
      eq(call.body.top_k, 20, 'top_k');
      eq(call.body.top_p, 0.6, 'top_p');
      eq(call.body.temperature, 0.6, 'temperature');
      eq(call.body.speed, 0.95, 'speed');
      eq(call.body.inp_refs, [refWav, ...extra], 'inp_refs 应把多条参考音原样带上');
    } finally { server.close(); }
  });

  await check('参考音文件不在：仍走 / 但省略 refer_wav_path，让服务用默认参考音', async () => {
    const { server, port, calls } = await makeServer();
    try {
      const g = createGsvi({
        config: { baseUrl: `http://127.0.0.1:${port}`, reference: { wav: path.join(tmp, 'no-such.wav'), promptText: 'x' }, service: { idleMs: 60000 } },
        appRoot: path.join(tmp, 'app2'),
        log: null,
      });
      const r = await g.synth('退回模式测试', { raw: true });
      ok(r.ok, `应成功，实际 ${r.error}`);
      ok(calls.some((c) => c.route === '/'), '仍应走参考音路由 /（服务用默认音频）');
      ok(!calls.some((c) => c.route === '/infer_single'), '不该走 /infer_single');
      const call = calls.find((c) => c.route === '/');
      ok(!call.body.refer_wav_path, '缺失的参考音路径不该传给服务');
    } finally { server.close(); }
  });

  await check('speakable 仍按原样筛（参考音不改变筛选）', async () => {
    const { server, port } = await makeServer();
    try {
      const g = createGsvi({ config: { baseUrl: `http://127.0.0.1:${port}`, reference: { wav: refWav, promptText: '你好呀' } }, appRoot: path.join(tmp, 'app3'), log: null });
      eq(g.speakable('```js\nconsole.log(1)\n```\n你好呀，今天怎么样？'), '你好呀，今天怎么样？');
    } finally { server.close(); }
  });
} finally {
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
