// 2026-11-26：「存常用语音」指令 —— 能力/契约/落盘/去重/上限/热重载/端到端。
import { mkdtemp, rm, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';
import { capabilityIds, listCapabilities } from '../hub/capabilities.js';
import { CONTRACTS, missingContracts } from '../hub/core/action/contract.js';
import { checkRuntimeGate } from '../hub/feature-manifest.js';
import { savePhrase, normalizeMood, MAX_PHRASES } from '../hub/core/tts/phrase-cache.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const tmp = await mkdtemp(path.join(tmpdir(), 'save-phrase-'));
const file = path.join(tmp, 'hub', 'tts-server', 'gsv-lite-phrases.json');
await mkdir(path.dirname(file), { recursive: true });
const base = { root: tmp, baseUrl: 'http://127.0.0.1:9882' };
const reloads = [];
const origFetch = globalThis.fetch;
let reloadOk = true;
globalThis.fetch = async (url, opts) => {
  reloads.push(String(url));
  if (String(url).includes('/cache/reload')) return { ok: reloadOk, status: reloadOk ? 200 : 500 };
  return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
};

let hub = null;
try {
  await check('清单/契约/闸门：新工具已登记且需要确认', async () => {
    ok(capabilityIds().includes('tts_save_phrase'), '能力清单缺 tts_save_phrase');
    const cap = listCapabilities().find((c) => c.id === 'tts_save_phrase');
    ok(cap?.danger === true, '存常用语音要确认');
    ok(CONTRACTS.tts_save_phrase?.input?.required?.includes('text'), '契约缺 text');
    eq(missingContracts(), [], '有工具没写契约');
    eq(checkRuntimeGate('tts_save_phrase', { config: { gsvi: { enabled: false } } }).blocked, true, 'GSVI 关时应拦');
  });

  await check('语气别名归一化', () => {
    eq(normalizeMood('开心'), 'happy');
    eq(normalizeMood('难过'), 'sad');
    eq(normalizeMood(''), 'calm');
  });

  await check('首次存入：写配置 + 通知热重载', async () => {
    await writeFile(file, JSON.stringify({ phrases: [] }), 'utf8');
    const r = await savePhrase({ ...base, text: '阿锦，我在。', mood: '难过' });
    eq(r.ok, true, r.error ?? '应成功');
    eq(r.mood, 'sad');
    eq(r.count, 1);
    eq(r.reloaded, true);
    eq(reloads.at(-1), 'http://127.0.0.1:9882/cache/reload');
    const data = JSON.parse(await readFile(file, 'utf8'));
    eq(data.phrases, [{ text: '阿锦，我在。', mood: 'sad' }]);
    ok(data._说明 === undefined, '原有说明字段不该丢');
  });

  await check('重复句子/不同语气：同语气回绝，换语气可存', async () => {
    const dup = await savePhrase({ ...base, text: '阿锦，我在。', mood: 'sad' });
    eq(dup.ok, false, '同句同语气应回绝');
    const other = await savePhrase({ ...base, text: '阿锦，我在。', mood: '开心' });
    eq(other.ok, true, other.error ?? '换语气应可存');
    eq(other.mood, 'happy');
  });

  await check('参数校验：空句/超长/多行的第一行', async () => {
    eq((await savePhrase({ ...base, text: '   ' })).ok, false);
    eq((await savePhrase({ ...base, text: '字'.repeat(61) })).ok, false);
    const r = await savePhrase({ ...base, text: '第一行\n第二行不该存', mood: '平静' });
    eq(r.ok, true);
    eq(r.text, '第一行');
  });

  await check(`上限 ${MAX_PHRASES} 条`, async () => {
    await writeFile(file, JSON.stringify({ phrases: Array.from({ length: MAX_PHRASES }, (_, i) => ({ text: `句${i}`, mood: 'calm' })) }), 'utf8');
    const r = await savePhrase({ ...base, text: '再来一句' });
    eq(r.ok, false, '满了应回绝');
    ok(r.error.includes(String(MAX_PHRASES)));
  });

  await check('重载失败不算存失败（服务端按 mtime 兜底）', async () => {
    await writeFile(file, JSON.stringify({ phrases: [] }), 'utf8');
    reloadOk = false;
    const r = await savePhrase({ ...base, text: '重载失败也能存' });
    eq(r.ok, true);
    eq(r.reloaded, false);
    ok(r.text_reply.includes('服务重载没回话'));
    reloadOk = true;
  });

  await check('配置损坏时拒绝覆盖，不洗掉用户数据', async () => {
    await writeFile(file, '{bad json', 'utf8');
    const r = await savePhrase({ ...base, text: '别覆盖' });
    eq(r.ok, false);
    eq(await readFile(file, 'utf8'), '{bad json');
  });

  await check('端到端：中枢 registry.runTool 能写入并回话', async () => {
    await writeFile(file, JSON.stringify({ phrases: [] }), 'utf8');
    const fakeTts = {
      health: async () => true,
      info: () => ({ model: '测试', emotion: '默认', baseUrl: 'http://127.0.0.1:9882', lastError: '' }),
      warm: async () => true, stopService: async () => {},
    };
    hub = await createHub({
      dataDir: path.join(tmp, 'data'), adaptersDir: path.resolve('hub/adapters'), root: tmp,
      port: 0, token: 't', skipLock: true, exitOnShutdown: false,
      services: { tts: fakeTts },
      config: {
        gsvi: { enabled: true, baseUrl: 'http://127.0.0.1:9882' },
        adapters: { brain: { enabled: true, config: { driver: 'mock' } }, tts: { enabled: true, config: { probeMs: 2000 } } },
      },
    });
    const r = await hub.registry.runTool('tts_save_phrase', ['以后这句你直接说', '平静']);
    eq(r.ok, true, r.error ?? '端到端应成功');
    const data = JSON.parse(await readFile(file, 'utf8'));
    eq(data.phrases[0], { text: '以后这句你直接说', mood: 'calm' });
    ok(r.text_reply.includes('以后这句你直接说'));
  });
} finally {
  globalThis.fetch = origFetch;
  await hub?.shutdown?.();
  await rm(tmp, { recursive: true, force: true });
}

const passed = results.filter((r) => r.ok).length;
for (const r of results) if (!r.ok) console.log(r.error);
console.log(`tts-save-phrase: ${passed}/${results.length} 通过`);
process.exit(passed === results.length ? 0 : 1);
