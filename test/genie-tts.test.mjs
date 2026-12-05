// Genie-TTS provider 契约测试：用本地 HTTP 桩代替 Python 桥，不依赖 genie-tts 安装。
//
//   node test/genie-tts.test.mjs
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createGenie } from '../hub/tts-genie.js';
import { createHub } from '../hub/index.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

function makeWav(seconds = 1) {
  const rate = 24000;
  const size = rate * 2 * seconds;
  const buf = Buffer.alloc(44 + size);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + size, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(size, 40);
  return buf;
}

const tmpRoot = await mkdtemp(path.join(tmpdir(), 'genie-tts-test-'));
const spoken = [];
let up = true;
const server = createServer(async (req, res) => {
  if (req.url === '/health') {
    res.writeHead(up ? 200 : 503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: up }));
    return;
  }
  if (req.url === '/speak' && req.method === 'POST') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    spoken.push(body);
    if (body.text === '慢句') await sleep(250);
    res.writeHead(200, { 'content-type': 'audio/wav' });
    res.end(makeWav(1));
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const appRoot = tmpRoot;
const cfg = {
  baseUrl,
  character: 'feibi',
  maxChars: 40,
  service: { managed: false },
};
const provider = createGenie({ config: cfg, appRoot, log: { info() {}, warn() {} } });
let hub = null;

try {
  await check('provider 形状与 GSVI 一致', async () => {
    for (const k of ['synth', 'speakable', 'health', 'warm', 'stopService', 'listVoices', 'setVoice', 'info']) {
      ok(typeof provider[k] === 'function', `缺少 ${k}`);
    }
    ok(await provider.health() === true, 'health 应为 true');
    ok(provider.info().provider === 'genie-tts', 'info 应报 provider');
  });

  await check('speakable：raw 短句照念，非 raw 滤掉代码', async () => {
    ok(provider.speakable('嗯，我在。') === '', '短句在非 raw 模式下应被筛掉');
    ok(provider.speakable('这是一句正常的人话，应该被保留下来。').length > 0, '正常句子应保留');
    ok(provider.speakable('```js\nconst a = 1;\n```') === '', '代码块应被滤掉');
  });

  await check('synth：落 wav 到 voice-dyn，返回 file/abs/ms', async () => {
    const r = await provider.synth('你好，这是一句测试。', { raw: true });
    ok(r.ok === true, `应成功，实际 ${r.error ?? ''}`);
    ok(r.file.startsWith('voice-dyn/') && r.file.endsWith('.wav'), `file 不对：${r.file}`);
    ok(r.abs === path.join(appRoot, 'shell', 'assets', 'sounds', 'voice-dyn', path.basename(r.file)), 'abs 路径不对');
    ok(r.ms >= 0, 'ms 应有值');
    ok(spoken.at(-1).text === '你好，这是一句测试。', '文本应原样送到桥');
    ok(spoken.at(-1).voice === 'feibi', `默认音色应 feibi，实际 ${spoken.at(-1).voice}`);
  });

  await check('同一时刻只允许一句合成', async () => {
    const [a, b] = await Promise.all([
      provider.synth('慢句', { raw: true }),
      provider.synth('第二句', { raw: true }),
    ]);
    ok(a.ok === true, `第一句应成功，实际 ${a.error ?? ''}`);
    ok(b.ok === false && /上一句还在合成/.test(b.error), `第二句应被串行挡下，实际 ${b.error ?? ''}`);
  });

  await check('服务没起来时给出固定错误文案（适配器特判）', async () => {
    up = false;
    const r = await provider.synth('喂', { raw: true });
    ok(r.ok === false && r.error === '合成服务没起来', `错误文案不对：${r.error}`);
    up = true;
  });

  await check('音色列表与热切换', async () => {
    const voices = await provider.listVoices();
    ok(voices.includes('feibi') && voices.includes('mika'), '应含预置音色');
    const r = provider.setVoice('mika');
    ok(r.ok && r.voice === 'mika', '应切到 mika');
    await provider.synth('换音色试试', { raw: true });
    ok(spoken.at(-1).voice === 'mika', `桥应收到 mika，实际 ${spoken.at(-1).voice}`);
    provider.setVoice('reference');
  });

  await check('中枢按 config.tts.provider=genie 选中新引擎，tts.speak 走通', async () => {
    hub = await createHub({
      dataDir: path.join(tmpRoot, 'data'),
      adaptersDir: path.resolve('hub/adapters'),
      port: 0,
      token: 't',
      skipLock: true,
      exitOnShutdown: false,
      config: {
        tts: { provider: 'genie' },
        genie: { ...cfg, maxChars: 120 },
        adapters: {
          tts: { enabled: true, config: { probeMs: 2000, playback: 'none', maxChars: 120 } },
        },
      },
    });
    await sleep(400);
    const r = await hub.actions.request({
      id: 'tts.speak', payload: { text: '嗯，我在。' }, correlationId: 'genie1', origin: 'shell',
    });
    ok(r.state === 'done', `动作应 done，实际 ${r.state} ${r.error ?? ''}`);
    ok(spoken.at(-1)?.text === '嗯，我在。', '应经新引擎合成');
    const files = await readdir(path.join(appRoot, 'shell', 'assets', 'sounds', 'voice-dyn'));
    ok(files.some((f) => f.endsWith('.wav')), '应有 wav 落盘');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  try { await hub?.shutdown(0, 'test'); } catch {}
  await new Promise((r) => server.close(r));
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
