// 唐语歌 v2ProPlus 19 场景音色：清单完整、权重/参考音路径都在、逐字稿不空。
// 场景共用同一套 ckpt/pth（服务端按路径去重，只加载一份），靠参考音+逐字稿区分语气。
import { readFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';

const APP = path.resolve('.');
const MODELS = path.join(APP, 'vendor', 'gsvlite-models');
const voices = JSON.parse(readFileSync(path.join(MODELS, 'voices.json'), 'utf8'));
const ids = Object.keys(voices).filter((k) => !k.startsWith('_'));

const tyIds = ids.filter((id) => id.startsWith('tangyuge-'));
console.log(`唐语歌音色数：${tyIds.length}`);
if (tyIds.length !== 19) throw new Error(`期望 19 个唐语歌场景音色，实际 ${tyIds.length}`);

const EXPECTED_GROUPS = ['主线严肃', '日常问候', '情绪互动'];
const groups = new Set();
for (const id of tyIds) {
  const v = voices[id];
  if (!v?.gpt || !v?.sovits) throw new Error(`${id} 缺权重路径`);
  if (!v.label || !v.group) throw new Error(`${id} 缺 label/group`);
  if (!v.reference?.wav || !v.reference?.promptText) throw new Error(`${id} 缺参考音或逐字稿`);
  const gp = path.join(MODELS, v.gpt);
  const sp = path.join(MODELS, v.sovits);
  const rp = path.join(MODELS, v.reference.wav);
  if (!existsSync(gp) || statSync(gp).size < 1000000) throw new Error(`${id} GPT 权重缺失或过小`);
  if (!existsSync(sp) || statSync(sp).size < 1000000) throw new Error(`${id} SoVITS 权重缺失或过小`);
  if (!existsSync(rp) || statSync(rp).size < 10000) throw new Error(`${id} 参考音缺失或过小`);
  if (!/v2ProPlus|唐语歌/.test(v.group)) throw new Error(`${id} group 没标 v2ProPlus`);
  groups.add(v.group.split('·').slice(-1)[0].trim());
}
for (const g of EXPECTED_GROUPS) if (!groups.has(g)) throw new Error(`缺分组：${g}`);

// 所有场景必须共用同一套权重（否则会重复加载进显存）
const weightPairs = new Set(tyIds.map((id) => `${voices[id].gpt}|${voices[id].sovits}`));
if (weightPairs.size !== 1) throw new Error(`权重不统一，共 ${weightPairs.size} 套`);

// 每个参考音文件不能复用（场景音色靠不同参考音区分）
const refs = tyIds.map((id) => voices[id].reference.wav);
if (new Set(refs).size !== refs.length) throw new Error('有场景复用了同一段参考音');

// 2026-12-03：菜单合并成一个「自动场景」——只有主线可见，其余 18 条内部自动挑。
const hidden = tyIds.filter((id) => voices[id].hiddenInMenu === true);
if (hidden.length !== 18) throw new Error(`期望 18 条隐藏场景音色，实际 ${hidden.length}`);
if (voices['tangyuge-v2proplus'].hiddenInMenu) throw new Error('自动场景入口不该被隐藏');
if (!/自动场景/.test(voices['tangyuge-v2proplus'].label)) throw new Error('主线没改名为自动场景');

// listVoices 按 hiddenInMenu 过滤，但内部 liteVoiceIds 仍保留全部
const gsvi = readFileSync(path.join(APP, 'hub', 'tts-gsvi.js'), 'utf8');
if (!/menuVoiceIds = ids\.filter\(\(id\) => !raw\[id\]\?\.hiddenInMenu\)/.test(gsvi)) {
  throw new Error('listVoices 没按 hiddenInMenu 过滤');
}
if (!/if \(menuVoiceIds\.length\) return \[\.\.\.menuVoiceIds\]/.test(gsvi)) {
  throw new Error('listVoices 没返回菜单可见项');
}
if (!/pickSceneVoice\(\{[\s\S]{0,160}knownIds: liteVoiceIds/.test(gsvi)) {
  throw new Error('自动判断的 knownIds 要用全部音色（含隐藏项）');
}

console.log(`✓ ${tyIds.length} 个场景音色（菜单 1 自动 / 隐藏 ${hidden.length}），${groups.size} 个分组，权重 1 套，参考音 ${new Set(refs).size} 段`);
