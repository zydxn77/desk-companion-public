// Genie 自定义参考音测试：验证 config.genie.references 能变成可选音色并经桥传下去。
// 不依赖真实 genie-tts：用 HTTP 桩 + 假 wav 文件，桥脚本本身做静态契约检查。
//
//   node test/genie-references.test.mjs
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createGenie } from '../hub/tts-genie.js';

// 2026-11-26：Genie 已归档到项目外 I:/语音系统归档/Genie/；测试兼容旧位置。
const bridgeFile = path.resolve(existsSync(path.resolve('hub/genie_bridge.py'))
  ? 'hub/genie_bridge.py' : 'I:/语音系统归档/Genie/genie_bridge.py');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

function makeWav() {
  const size = 48000;
  const buf = Buffer.alloc(44 + size);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + size, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(24000, 24);
  buf.writeUInt32LE(48000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(size, 40);
  return buf;
}

const tmpRoot = await mkdtemp(path.join(tmpdir(), 'genie-refs-test-'));
const spoken = [];
const server = createServer(async (req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.url === '/speak' && req.method === 'POST') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    spoken.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(200, { 'content-type': 'audio/wav' });
    res.end(makeWav());
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));

try {
  // 三段参考音，其中一段故意指向不存在的文件——应被过滤掉。
  for (const name of ['calm', 'happy']) {
    await writeFile(path.join(tmpRoot, `${name}.wav`), makeWav());
  }
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const cfg = {
    baseUrl,
    character: 'feibi',
    service: { managed: false },
    references: {
      calm: { wav: `${tmpRoot}/calm.wav`, promptText: '平静的一句', promptLanguage: 'zh' },
      happy: { wav: 'happy.wav', promptText: '开心的一句', promptLanguage: 'zh' }, // 相对路径
      missing: { wav: 'no-such.wav', promptText: '不存在', promptLanguage: 'zh' },
    },
  };
  const provider = createGenie({ config: cfg, appRoot: tmpRoot, log: { info() {}, warn() {} } });

  await check('参考音色进入列表，缺文件的被过滤', async () => {
    const voices = await provider.listVoices();
    ok(voices.includes('calm') && voices.includes('happy'), `参考音色没进列表：${voices}`);
    ok(!voices.includes('missing'), '不存在的 wav 不应暴露成音色');
    ok(voices.includes('feibi') && voices.includes('mika'), '内置音色应保留');
    ok(provider.info().moods.join(',') === 'calm,happy', `moods 不对：${provider.info().moods}`);
  });

  await check('切到参考音色后合成命令带着该音色名', async () => {
    provider.setVoice('calm');
    const r = await provider.synth('换成平静的语气说一句。', { raw: true });
    ok(r.ok === true, `应成功，实际 ${r.error ?? ''}`);
    ok(spoken.at(-1).voice === 'calm', `桥应收到 calm，实际 ${spoken.at(-1).voice}`);
  });

  await check('桥脚本读取环境变量并共用底模切参考音', async () => {
    const src = await readFile(bridgeFile, 'utf8');
    ok(/GENIE_REFERENCES/.test(src), '桥没读 GENIE_REFERENCES');
    ok(/set_reference_audio\(/.test(src), '桥没调 set_reference_audio');
    ok(/BASE_MODEL/.test(src), '桥没做共用底模');
    ok(/character_name=state\["model"\]/.test(src), 'tts 没用挂参考音的角色名');
    const js = await readFile(path.resolve('hub/tts-genie.js'), 'utf8');
    ok(/GENIE_REFERENCES: JSON\.stringify\(references\)/.test(js), 'provider 没把参考音传给桥');
  });

  await check('Genie 自定义参考音已按用户要求清空；代码能力保留可随时加回', async () => {
    const hubCfg = JSON.parse(await readFile(path.resolve('config/hub.json'), 'utf8'));
    const refs = hubCfg.genie?.references ?? {};
    ok(Object.keys(refs).length === 0, `genie.references 应为空，实际 ${Object.keys(refs)}`);
    // GSVI 那边的参考音克隆还在用同一批 wav，文件不能删
    ok(hubCfg.gsvi?.references?.calm?.wav, 'GSVI 参考音配置不该被动');
    // 桥和 provider 仍支持 references，将来加回配置即生效
    const src = await readFile(bridgeFile, 'utf8');
    ok(/REF_MAP/.test(src), '桥的参考音能力被删了');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  await new Promise((r) => server.close(r));
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
