// 合成语音文件工具测试（2026-11-24）
//
// 起因：他让「合成一句语音给别的软件用」，她回「我没法直接生成语音文件」，
// 还甩了一段 PowerShell 让他自己跑。根因是工具清单里没有「合成到文件」这一项 ——
// TTS 在她那边只是菜单里给人点的「说一句」。这里验三件事：
//   ① 工具在清单 + 契约齐（不破坏契约自检）
//   ② 能把文字合成 wav 落到桌面（用 voiceOutDir 隔离，不写真桌面）
//   ③ 文件名安全：路径穿越 / 分隔符被洗掉，只会落在输出目录里
//   ④ 端到端：模型输出 [[run:tts_synth|...]] → 真出文件 + 回话带路径
import { mkdtemp, rm, writeFile, mkdir, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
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

function makeWav(seconds = 1) {
  const rate = 24000, dataSize = rate * 2 * seconds;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii'); buf.writeUInt32LE(36 + dataSize, 4); buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii'); buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii'); buf.writeUInt32LE(dataSize, 40);
  return buf;
}

const tmp = await mkdtemp(path.join(tmpdir(), 'tts-synth-test-'));
const outDir = path.join(tmp, 'desktop');
await mkdir(outDir, { recursive: true });

const calls = [];
const fakeGsvi = {
  health: async () => true,
  info: () => ({ model: '测试音色', emotion: '默认', baseUrl: 'http://127.0.0.1:9880', lastError: '' }),
  warm: async () => true,
  stopService: async () => {},
  synth: async (text, opts = {}) => {
    calls.push({ text, raw: opts.raw });
    if (String(text).includes('失败')) return { ok: false, error: '服务没起来' };
    const abs = path.join(tmp, `synth-${calls.length}.wav`);
    await writeFile(abs, makeWav(1));
    return { ok: true, file: `voice-dyn/synth-${calls.length}.wav`, abs, ms: 3 };
  },
};

let hub = null;
try {
  await check('清单与契约：tts_synth 在能力里，契约自检不缺项', async () => {
    ok(capabilityIds().includes('tts_synth'), '能力清单应有 tts_synth');
    eq(missingContracts(), [], '每个能力都要有契约');
  });

  hub = await createHub({
    dataDir: path.join(tmp, 'data'), adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    voiceOutDir: outDir,
    services: { tts: fakeGsvi },
    config: {
      adapters: {
        tts: { enabled: true, config: { probeMs: 2000, playback: 'none', maxChars: 120 } },
      },
    },
  });
  await new Promise((r) => setTimeout(r, 400));

  await check('合成到文件：文字 → wav 落盘，回话带桌面路径，raw 不筛', async () => {
    const r = await hub.registry.runTool('tts_synth', ['检测到目标出现，检测到目标出现', '目标提醒']);
    eq(r.ok, true, r.error ?? '应成功');
    eq(r.file, '目标提醒.wav');
    ok(r.path.startsWith(outDir), `路径应落在输出目录，实际 ${r.path}`);
    ok(r.text.includes('目标提醒.wav'), '回话应告诉她文件在哪');
    const names = await readdir(outDir);
    ok(names.includes('目标提醒.wav'), `桌面应有这个文件，实际 ${JSON.stringify(names)}`);
    const last = calls.at(-1);
    eq(last.text, '检测到目标出现，检测到目标出现');
    eq(last.raw, true, '要原样合成，不能走 speakable 筛掉短句');
  });

  await check('文件名安全：分隔符/穿越符被洗掉，只落在输出目录里', async () => {
    const r = await hub.registry.runTool('tts_synth', ['你好', '../../evil\\名字']);
    eq(r.ok, true, r.error ?? '应成功');
    ok(!/[\\/]/.test(r.file), `文件名不该带路径分隔符，实际 ${r.file}`);
    const abs = path.resolve(r.path);
    ok(abs.startsWith(path.resolve(outDir) + path.sep), `不能写到目录外，实际 ${abs}`);
    eq((await readdir(outDir)).filter((f) => f.endsWith('.wav')).length, 2, '应只产出两个 wav');
  });

  await check('默认文件名：不传第二个参数也有名字', async () => {
    const r = await hub.registry.runTool('tts_synth', ['默认名']);
    eq(r.ok, true, r.error ?? '应成功');
    ok(/^灵溪语音-\d+\.wav$/.test(r.file), `默认名格式不对：${r.file}`);
  });

  await check('合成失败：带原因回来，不假装成功', async () => {
    const r = await hub.registry.runTool('tts_synth', ['这句会失败']);
    eq(r.ok, false, '应失败');
    ok(String(r.error).includes('服务没起来'), `错误要带原因，实际 ${r.error}`);
  });

  await check('空文本被拒', async () => {
    const r = await hub.registry.runTool('tts_synth', ['   ']);
    eq(r.ok, false, '应拒');
    ok(String(r.error).includes('没有要合成'), `错误信息不对：${r.error}`);
  });

  await check('提示词：明确要求用 tts_synth，不许甩 PowerShell', async () => {
    const brain = hub.registry.get('brain')?.instance;
    const prompt = brain?._toolsPrompt?.(brain._ctx ?? { config: {}, tools: () => [] }) ?? '';
    // 2026-11-28：合成语音话术迁到 data/skills/voice-local/SKILL.md（技能层命中时注入），
    // 读新真相源 + 旧位置兼容
    const fs = await import('node:fs/promises');
    const skillSrc = await fs.readFile(path.resolve('data/skills/voice-local/SKILL.md'), 'utf8');
    const brainSrc = await fs.readFile(path.resolve('hub/adapters/brain/index.js'), 'utf8');
    const src = `${skillSrc}\n${brainSrc}`;
    ok(src.includes('tts_synth'), '提示词要写 tts_synth');
    ok(src.includes('不要甩 PowerShell'), '提示词要禁止甩 PowerShell');
  });

  // —— 端到端：模型吐出文本标记 → 工具执行 → 真出文件 ——
  await check('端到端：模型输出 [[run:tts_synth|...]] → wav 落盘', async () => {
    const before = (await readdir(outDir)).length;
    let round = 0;
    const stub = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        // 第一轮原生工具循环探测（见标记→落回老路径），第二轮老路径执行标记，
        // 第三轮回灌（_askFollowup）回正常话，别再吐标记把它自己清掉。
        const n = round++;
        const content = n < 2
          ? '合成好了 [[run:tts_synth|目标出现|e2e提醒]]'
          : '已经帮你存成音频文件了。';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      });
    });
    await new Promise((r) => stub.listen(0, '127.0.0.1', r));
    let e2e = null;
    try {
      e2e = await createHub({
        dataDir: path.join(tmp, 'e2e-data'), adaptersDir: path.resolve('hub/adapters'),
        port: 0, token: 't', skipLock: true, exitOnShutdown: false,
        voiceOutDir: outDir, services: { tts: fakeGsvi },
        config: {
          adapters: {
            brain: { enabled: true, config: { driver: 'openai-compat', baseUrl: `http://127.0.0.1:${stub.address().port}`, model: 'x', storageDir: path.join(tmp, 'e2e-brain'), toolsEnabled: true } },
            exec: { enabled: true, config: { tools: [] } },
          },
        },
      });
      const answer = await e2e.registry.askBrain('合成目标出现的语音', { channel: 'desktop', session: 'desktop' });
      ok(answer.length > 0 && !answer.includes('[[run:'), `回话不该残留工具标记，实际 ${answer}`);
      const names = await readdir(outDir);
      ok(names.length > before, '端到端后桌面应多出 wav');
      ok(names.includes('e2e提醒.wav'), `应有 e2e提醒.wav，实际 ${JSON.stringify(names)}`);
    } finally {
      await e2e?.shutdown(0, 'test');
      await new Promise((r) => stub.close(r));
    }
  });
} finally {
  await hub?.shutdown(0, 'test');
  await rm(tmp, { recursive: true, force: true });
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n${pass}/${results.length} 通过`);
if (pass !== results.length) process.exitCode = 1;
