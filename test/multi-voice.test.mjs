// 2026-11-27：GSV-Lite 多音色（参考音克隆 / 自训 lingxi-e10 …）
// voices.json 单一数据源；hub 菜单列全部音色；合成按 voice 字段选权重；服务端按 voice 选权重。
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGsvi } from '../hub/tts-gsvi.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const APP = path.resolve('.');
const voicesPath = path.join(APP, 'vendor', 'gsvlite-models', 'voices.json');
const voices = JSON.parse(readFileSync(voicesPath, 'utf8'));
const ids = Object.keys(voices).filter((k) => !k.startsWith('_'));

await check('voices.json：含参考音克隆 + 自训音色，权重路径齐全', () => {
  ok(ids.includes('reference'), '缺参考音克隆');
  ok(ids.includes('lingxi-e10'), '缺 lingxi-e10 自训音色');
  ok(ids.includes('lingxi-v2'), '缺 lingxi-v2 标点归一重训音色');
  for (const id of ids) {
    ok(voices[id]?.gpt && voices[id]?.sovits, `${id} 权重路径不全`);
    ok(voices[id]?.label && voices[id]?.group, `${id} 缺 label/group`);
  }
});

await check('中枢：voiceMeta 读 voices.json 的 label/group，多音色各自显示', () => {
  const hub = readFileSync(path.join(APP, 'hub/index.js'), 'utf8');
  ok(/LITE_VOICES\[id\]/.test(hub), 'voiceMeta 没按音色 id 查表');
  ok(/vendor', 'gsvlite-models', 'voices\.json'/.test(hub) || /gsvlite-models.*voices\.json/.test(hub),
    '中枢没读 voices.json');
  ok(!/voiceName/.test(hub.slice(hub.indexOf('function voiceMeta'), hub.indexOf('async function switchVoice'))),
    '旧的 voiceName 单音色逻辑还在');
});

await check('中枢：voiceOptions 按 listVoices 列全部音色且去重', () => {
  const hub = readFileSync(path.join(APP, 'hub/index.js'), 'utf8');
  const seg = hub.slice(hub.indexOf('async function voiceOptions'), hub.indexOf('async function switchVoice'));
  ok(/new Set\(models/.test(seg), '音色列表没去重');
});

await check('tts-gsvi：多音色 id 随请求体 voice 字段传给服务端', () => {
  const seg = readFileSync(path.join(APP, 'hub/tts-gsvi.js'), 'utf8');
  ok(/liteVoiceIds/.test(seg), '没读音色清单');
  // 2026-12-03：场景判断可能按次覆盖成 useVoice，兼容新旧变量名
  ok(/voice: (voiceMode|useVoice)/.test(seg), '请求体没带 voice 字段');
  ok(/\.\.\(!useModel && liteVoiceIds\.includes\((voiceMode|useVoice)\)/.test(seg), 'voice 字段没限定在参考音路线');
  // 2026-12-03：菜单只列可见音色（场景音色合并成一个自动入口），内部仍用全部
  ok(/if \((liteVoiceIds|menuVoiceIds)\.length\) return \[\.\.\.(liteVoiceIds|menuVoiceIds)\]/.test(seg),
    'listVoices 没返回音色清单');
});

await check('tts-gsvi：自训音色走 GSV-Lite 参考音路线（不误判成 modelService）', () => {
  const seg = readFileSync(path.join(APP, 'hub/tts-gsvi.js'), 'utf8');
  ok(/const useModel = (voiceMode|useVoice) !== 'reference' && !liteVoiceIds\.includes\((voiceMode|useVoice)\)/.test(seg),
    'useModel 判据没排除音色清单里的自训音色（e10/v2 会被判去未启用的 9880）');
});

await check('服务端：按请求 voice 选权重，两处合成共用 _voice_paths', () => {
  const srv = readFileSync(path.join(APP, 'hub/tts-server/gsv-lite-server.py'), 'utf8');
  ok(/def _voice_paths\(req\)/.test(srv), '服务端缺音色选权重函数');
  ok(/VOICES\.get\(vid\)/.test(srv), '没按 voice id 查权重');
  ok(/gpt_model=gpt_model/.test(srv) && /sovits_model=sovits_model/.test(srv), 'infer_stream 没指定权重');
  // 2026-12-05：改成按需加载，不再启动时遍历全部 26 套权重（2.27GB 常驻）。
  // 启动时只加载 DEFAULT_VOICE，其余在 _ensure_voice 里按请求音色加载。
  ok(/def _ensure_voice\(self, gp, sp\)/.test(srv), '缺按需加载音色权重的方法');
  ok(/self\._ensure_voice\(gpt_model, sovits_model\)/.test(srv), '合成前没确保音色权重已加载');
  ok(!/for vid, v in VOICES\.items\(\):/.test(srv), '还在启动时遍历加载全部音色权重');
  ok(/\/voices/.test(srv), '缺 /voices 端点');
});

await check('权重 LRU：按权重对淘汰、底模常驻、共享权重不误卸', () => {
  const srv = readFileSync(path.join(APP, 'hub/tts-server/gsv-lite-server.py'), 'utf8');
  ok(/GSVLITE_VOICE_LRU_MAX", "2"/.test(srv), '缺 LRU 上限配置（默认 2）');
  ok(/collections\.OrderedDict\(\)/.test(srv), '缺权重 LRU 结构');
  ok(/self\._pinned_paths/.test(srv), '缺底模常驻路径集合');
  ok(/self\.tts\.unload_gpt_model\(gp\)/.test(srv), 'LRU 淘汰没卸 GPT 权重');
  ok(/self\.tts\.unload_sovits_model\(sp\)/.test(srv), 'LRU 淘汰没卸 SoVITS 权重');
  ok(/self\._voice_lru\.move_to_end\(key\)/.test(srv), '使用过的权重没刷新最近顺序');
  ok(/self\._path_referenced\(gp, True\)/.test(srv), '卸 GPT 前没查其他权重对是否还在用');
  ok(/self\._path_referenced\(sp, False\)/.test(srv), '卸 SoVITS 前没查其他权重对是否还在用');
});

await check('听感修复：overlap 默认 5（3 有停顿/句尾回音），hub 拉起服务时显式传 5', () => {
  const srv = readFileSync(path.join(APP, 'hub/tts-server/gsv-lite-server.py'), 'utf8');
  ok(/GSVLITE_OVERLAP_LEN", "5"/.test(srv), '服务端默认 overlap 还是 3');
  const hub = readFileSync(path.join(APP, 'hub/tts-gsvi.js'), 'utf8');
  ok(/refWarmEnv\.GSVLITE_OVERLAP_LEN = String\(cfg\.overlapLen \?\? 5\)/.test(hub), 'hub 没显式传 overlap 默认值 5');
});

await check('听感修复：长句默认分块 50（25 会切 4 块顿挫），hub 支持 streamChunkTokens 透传', () => {
  const srv = readFileSync(path.join(APP, 'hub/tts-server/gsv-lite-server.py'), 'utf8');
  ok(/stream_chunk = 50/.test(srv), '服务端默认分块没统一到 50');
  ok(!/len\(text\) <= 20/.test(srv), '旧的「短句 12」分块逻辑还在（18 字句会切 6 块顿挫）');
  const hub = readFileSync(path.join(APP, 'hub/tts-gsvi.js'), 'utf8');
  ok(/cfg\.streamChunkTokens \? \{ streamChunkTokens: Number\(cfg\.streamChunkTokens\) \}/.test(hub), 'hub 没透传 streamChunkTokens');
});

await check('两全方案：首块 12 token 快开口 + 后续 50 token 少切块（库补丁）', () => {
  const srv = readFileSync(path.join(APP, 'hub/tts-server/gsv-lite-server.py'), 'utf8');
  ok(/first_chunk_tokens = 12/.test(srv), '服务端首块 token 默认不是 12');
  ok(/first_chunk_tokens=first_chunk_tokens/.test(srv), '服务端没把首块参数传给 infer_stream');
  ok(/firstChunkTokens/.test(srv), '服务端不支持请求体覆盖 firstChunkTokens');
  // 库补丁：两版 t2s_model 都要有首块独立边界，且 TTS.py 透传
  const VENV = path.join(APP, 'vendor/gsvlite-venv/Lib/site-packages/gsv_tts');
  for (const rel of ['GPT_SoVITS/GPT/t2s_model.py', 'GPT_SoVITS/GPT/t2s_model_flash_attn.py']) {
    const m = readFileSync(path.join(VENV, rel), 'utf8');
    ok(/first_chunk_tokens: int = 0/.test(m), `${rel} 缺 first_chunk_tokens 参数`);
    ok(/next_boundary = first_chunk_tokens/.test(m), `${rel} 首块边界没用 first_chunk_tokens`);
    ok(/next_boundary = idx \+ stream_chunk/.test(m), `${rel} 后续块没切回 stream_chunk`);
    ok(!/idx % stream_chunk == 0/.test(m), `${rel} 还在用旧的取模边界`);
  }
  const tts = readFileSync(path.join(VENV, 'TTS.py'), 'utf8');
  ok(/first_chunk_tokens=first_chunk_tokens/.test(tts), 'TTS.py 没把首块参数透传给 t2s_model');
});

// 运行时：临时 appRoot 造 voices.json，验证 listVoices 返回音色清单
const tmp = path.join(os.tmpdir(), `lingxi-multi-voice-${Date.now()}`);
try {
  mkdirSync(path.join(tmp, 'vendor', 'gsvlite-models'), { recursive: true });
  writeFileSync(path.join(tmp, 'vendor', 'gsvlite-models', 'voices.json'),
    JSON.stringify({ reference: { label: '参考音克隆', group: 'V2 · 底模克隆', gpt: 'a.ckpt', sovits: 'a.pth' },
      'lingxi-e10': { label: 'lingxi e10', group: 'V2 · 自训音色', gpt: 'b.ckpt', sovits: 'b.pth' } }), 'utf8');
  const gsvi = createGsvi({ config: { model: 'x' }, appRoot: tmp, log: null });
  await check('运行时：listVoices 返回两个音色 id', async () => {
    const voices = await gsvi.listVoices();
    ok(voices.includes('reference') && voices.includes('lingxi-e10'), `音色清单不对：${voices}`);
  });
  await check('运行时：setVoice 切到 lingxi-e10 再切回，状态正确', () => {
    gsvi.setVoice('lingxi-e10');
    ok(gsvi.info().voice === 'lingxi-e10', '切音色没生效');
    gsvi.setVoice('reference');
    ok(gsvi.info().voice === 'reference', '切回参考音没生效');
  });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

for (const r of results) console.log(`${r.ok ? '通过' : '失败'}: ${r.name}${r.error ? '\n  ' + r.error : ''}`);
console.log(`# multi-voice: ${results.filter((r) => r.ok).length}/${results.length} 通过`);
if (results.some((r) => !r.ok)) process.exitCode = 1;
