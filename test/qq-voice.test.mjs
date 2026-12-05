// 2026-11-25：发 QQ 群语音工具 —— 代说打字 → GSVI 合成 → NapCat record 段。
// 覆盖：白名单校验（群号必须在 allowGroups）、danger:true、合成+发送端到端。
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import WebSocket from 'ws';
import { createHub } from '../hub/index.js';
import { capabilityIds } from '../hub/capabilities.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const PORT = 8907;
const TOKEN = 'qq-voice-token';
const tmpRoot = await mkdtemp(path.join(tmpdir(), 'qq-voice-'));
const wavAbs = path.join(tmpRoot, 'voice.wav');
const synthCalls = [];
const fakeGsvi = {
  synth: async (text, opts = {}) => {
    synthCalls.push({ text, opts });
    return { ok: true, file: 'voice-dyn/v.wav', abs: wavAbs, ms: 1, text };
  },
};
let hub = null;
let conn = null;

try {
  hub = await createHub({
    dataDir: path.join(tmpRoot, 'data'), adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    services: { tts: fakeGsvi },
    config: {
      adapters: {
        brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmpRoot, 'brain') } },
        tts: { enabled: true, config: { probeMs: 2000, playback: 'none' } },
        qq: { enabled: true, config: { port: PORT, token: TOKEN, allowUsers: ['10001'], allowGroups: ['20001'], atOnly: true, ratePerMinute: 5 } },
      },
    },
  });
  await sleep(700);

  const got = [];
  conn = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  await new Promise((res, rej) => { conn.on('open', res); conn.on('error', rej); });
  conn.on('message', (raw) => got.push(JSON.parse(raw.toString())));

  await check('能力清单：qq_voice 已声明，且是危险动作（对外发消息要确认）', () => {
    ok(capabilityIds().includes('qq_voice'), '能力清单缺 qq_voice');
  });
  await check('能力契约：qq_voice danger:true', async () => {
    const { CAPABILITIES } = await import('../hub/capabilities.js');
    const cap = CAPABILITIES.find((c) => c.id === 'qq_voice');
    ok(cap, '能力清单缺 qq_voice');
    ok(cap.danger === true, '对外发语音要确认，应 danger:true');
  });

  await check('白名单外群：明确拒绝，不发送', async () => {
    const before = got.length;
    const r = await hub.registry.runTool('qq_voice', ['99999', '不该发出去']);
    ok(r.ok === false, '应拒绝');
    ok(/白名单/.test(r.error ?? ''), `报错应提白名单：${r.error}`);
    await sleep(300);
    ok(got.length === before, '不该有 record 段发出');
  });

  await check('提示词：把真实群号告诉模型，禁止拿私聊号当群号', async () => {
    const brain = hub.registry.get('brain')?.instance;
    const prompt = brain?._toolsPrompt?.(brain._ctx ?? { config: {}, tools: () => [] }) ?? '';
    ok(/20001/.test(prompt), `提示词应带真实群号 20001：${prompt.slice(0, 300)}`);
    ok(/别拿对话对象那串 QQ 号当群号|不是群/.test(prompt), '提示词没警告私聊号≠群号');
    ok(/不要反问用户|绝对不要反问/.test(prompt), '单群提示词应明说别反问用户「哪个群」');
    ok(/默认只发文字/.test(prompt), '提示词没写「默认文字」');
    ok(/本人或群友都算|有人明确要求/.test(prompt), '提示词没写「有人明确要求才语音，本人或群友都算」');
    ok(/qqGroups/.test(readFileSync(path.resolve('hub/index.js'), 'utf8')), '中枢没把 QQ 群号注入大脑配置');
  });

  await check('契约：qq_voice 群号选填，原生 function calling 不再逼模型问群号', async () => {
    const { contractFor } = await import('../hub/core/action/contract.js');
    const c = contractFor('qq_voice');
    ok(c, 'qq_voice 缺契约');
    ok(!(c.input?.required ?? []).includes('groupId'), 'groupId 不该是必填——必填会让 schema 逼模型先问群号');
    ok((c.input?.required ?? []).includes('text'), 'text 仍应必填，没有要念的话就没意义');
    ok(/发语音|语音消息/.test(c.note ?? '') && /send_qq/.test(c.note ?? ''), '契约没写「只有明确要求语音才用、其余走文字」');
  });

  await check('技能与能力清单：默认文字、语音要明说', async () => {
    const skill = readFileSync(path.resolve('data/skills/qq-group-send/SKILL.md'), 'utf8');
    ok(/默认.*文字/.test(skill), '技能文件没写默认发文字');
    ok(/群里有人明确说.*语音/.test(skill), '技能文件没写语音需要有人明确要求');
    ok(/群友要求/.test(skill), '技能文件没明说群友要求也算');
    const caps = readFileSync(path.resolve('hub/capabilities.js'), 'utf8');
    const line = caps.split('\n').find((l) => l.includes("id: 'qq_voice'")) ?? '';
    ok(/明确要求/.test(line), '能力清单的 qq_voice 没写「明确要求才用」');
    ok(/群友都算/.test(line), '能力清单没写群友要求也算');
  });

  await check('私聊号误当群号：纠偏到唯一白名单群，仍能发出', async () => {
    // 2026-11-25 实测：模型把对话对象的 QQ（allowUsers 里的 10001）当群号 → 之前被拒「群不在白名单」。
    // 只有一个白名单群时纠偏过去，仍落在 allowGroups 内。
    const r = await hub.registry.runTool('qq_voice', ['10001', '纠偏测试-发给唯一群']);
    ok(r.ok === true, `应纠偏后发出：${JSON.stringify(r)}`);
    ok(r.group === '20001', `应改发唯一白名单群 20001，实际 ${r.group}`);
  });

  await check('端到端：白名单群 + 文字 → 合成 → record 段发到群', async () => {
    const r = await hub.registry.runTool('qq_voice', ['20001', '所有人分散']);
    ok(r.ok === true, `应成功：${JSON.stringify(r)}`);
    ok(r.group === '20001', '群号对');
    for (let i = 0; i < 30 && !got.some((g) => g.params?.message?.[0]?.type === 'record'); i++) await sleep(100);
    const rec = got.find((g) => g.action === 'send_group_msg' && g.params?.message?.[0]?.type === 'record');
    ok(rec, 'NapCat 应收到 record 段');
    ok(rec.params.group_id === 20001, '发到指定群');
    ok(String(rec.params.message[0].data.file).includes('voice.wav'), 'file 应是合成出来的 wav');
  });

  await check('群号可省略：allowGroups 唯一时默认发那个群', async () => {
    const r = await hub.registry.runTool('qq_voice', ['默认群测试']);
    ok(r.ok === true, `应成功：${JSON.stringify(r)}`);
    ok(r.group === '20001', '应默认发到唯一白名单群');
  });

  await check('合成忙时排队等待，不再直接丢语音', async () => {
    const r = await hub.registry.runTool('qq_voice', ['20001', '合成忙也要发出去']);
    ok(r.ok === true, `应成功：${JSON.stringify(r)}`);
    const last = synthCalls[synthCalls.length - 1];
    ok(last?.opts?.wait === true, 'qq_voice 应让合成排队，而不是一句「上一句还在合成」就丢掉');
    ok((last?.opts?.waitMs ?? 0) >= 10000, '等待上限要给够，真机合成一句约 15 秒');
  });

  // 2026-11-25：用户实测「她一直说要先加白名单」，根因是她没意识到白名单早配好了。
  // 这项把真实 config 里的群号喂给同一个校验路径，证明配置真的就绪（而不是只测假群 20001）。
  await check('真实配置：config 里的群号能过运行时的 qq_voice 白名单校验', async () => {
    const real = JSON.parse(readFileSync(path.resolve('config/hub.json'), 'utf8'));
    const realGroups = (real.adapters?.qq?.config?.allowGroups ?? []).map(String);
    ok(realGroups.length > 0, 'config 里没配 allowGroups');
    // 让隔离中枢的 QQ 实例用真实白名单（假 NapCat 已在跑、fake tts 已注入，不会真发）
    const inst = hub.registry.get('qq')?.instance;
    ok(inst, '拿不到 QQ 适配器实例');
    inst.config.allowGroups = realGroups;
    for (const g of realGroups) {
      const r = await hub.registry.runTool('qq_voice', [g, '真实白名单验证-不发真群']);
      ok(r.ok === true, `真实群 ${g} 应过白名单：${JSON.stringify(r)}`);
      ok(r.group === g, `群号应是 ${g}`);
    }
    inst.config.allowGroups = ['20001'];  // 还原，别影响后面的用例
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}${r.error ? '\n   ' + r.error : ''}`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  try { conn?.close(); } catch {}
  try { await hub?.shutdown(0, 'test'); } catch {}
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
