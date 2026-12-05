import { readAppSource } from './_app-source.mjs';
// 2026-11-26：音色按模型版本/来源分组 —— 中枢给每项带 group，
// Genie 不再硬塞 reference 假候选；浮层按组插小标题；信息卡两行顺序不动。
import { readFileSync } from 'node:fs';
import path from 'node:path';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const hub = readFileSync(path.resolve('hub/index.js'), 'utf8');
const app = readAppSource();
const css = readFileSync(path.resolve('shell/ui/style.css'), 'utf8');
const html = readFileSync(path.resolve('shell/ui/index.html'), 'utf8');

await check('中枢：音色候选带 group，GSVI 分 V4 训练模型 / V2 参考音克隆', () => {
  const seg = hub.slice(hub.indexOf('const GENIE_ROLE_LABEL'), hub.indexOf('async function switchVoice'));
  ok(/function voiceMeta\(id\)/.test(seg), '缺音色元数据函数');
  ok(/V4 · 训练模型音色/.test(seg), 'GSVI 模型音色没标 V4');
  ok(/V2 · 参考音克隆/.test(seg), 'GSVI 参考音克隆没标 V2');
  ok(/\.\.\.voiceMeta\(id\)/.test(seg), '候选没带上 group/label');
});

await check('中枢：Genie 分支列预置角色（+ 配置有参考音才分组），不塞 reference', () => {
  const seg = hub.slice(hub.indexOf('async function voiceOptions'), hub.indexOf('async function switchVoice'));
  ok(/ttsProvider === 'genie'/.test(seg), '没按引擎分支');
  ok(/V2 · 预置角色/.test(hub), 'Genie 预置角色没分组');
  ok(/V2 · 自定义参考音/.test(hub), 'Genie 参考音没分组');
  ok(/config\.genie\?\.references/.test(hub.slice(hub.indexOf('const GENIE_ROLE_LABEL'), hub.indexOf('async function switchVoice'))),
    '没读参考音配置来分组');
  const genieSeg = seg.slice(0, seg.indexOf('return ['));
  ok(!/id: 'reference'/.test(genieSeg), 'Genie 分支不该硬塞 reference 假候选');
  const cfg = JSON.parse(readFileSync(path.resolve('config/hub.json'), 'utf8'));
  ok(Object.keys(cfg.genie?.references ?? {}).length === 0, '用户要求清空的 Genie 参考音又回来了');
});

await check('中枢：当前音色按引擎实际挂着的音色取，不显示旧值', () => {
  const seg = hub.slice(hub.indexOf('const emitSettingMetrics'), hub.indexOf('emitSettingMetrics().catch'));
  ok(/ttsService\?\.info\?\.\(\)?\.voice|info\?\.\(\)\?\.voice/.test(seg) || /info\?\.\(\)\?\.voice/.test(seg),
    '没读引擎实际音色');
  ok(/opts\.some\(\(o\) => o\.id === active\)/.test(seg), '没核对实际音色在候选里');
  const switchSeg = hub.slice(hub.indexOf('async function switchTtsProvider'), hub.indexOf('// 「她说一句到 QQ」'));
  ok(/id: 'voice\.voices'/.test(switchSeg) && /id: 'voice\.tone'/.test(switchSeg), '切引擎后没立刻重发音色列表/当前值');
});

await check('UI：音色浮层按 group 插小标题，选项与标题分开渲染', () => {
  const seg = app.slice(app.indexOf("if (setting === 'voiceTone')"), app.indexOf('return [];'));
  ok(/groupTitle/.test(seg), '没生成分组标题项');
  ok(/lastGroup/.test(seg) && /g !== lastGroup/.test(seg), '没按组切换插标题');
  // 2026-11-28：openSetOpt 从 initTheme 局部函数改成顶层名字 + initTheme 注入，
  // 老断言只认 `function openSetOpt` 会把切片切空，跟着改。
  const openStart = app.indexOf('openSetOpt = (setting');
  const open = app.slice(openStart, app.indexOf('cardSettings', openStart));
  ok(/if \(o\.groupTitle\)/.test(open), '渲染没识别分组标题');
  ok(/className = 'opt-group'/.test(open), '分组标题没用 opt-group 样式');
});

await check('CSS/HTML：分组标题有样式；声音二级只留引擎，音色已提到「其他」一级', () => {
  ok(/#setOptList \.opt-group \{/.test(css), '缺分组标题样式');
  const merged = app.slice(app.indexOf("if (petal?.label === '声音')"), app.indexOf('if (!items.length)'));
  ok(merged.includes("label: '语音引擎'"), '声音二级缺语音引擎');
  ok(!merged.includes("label: 'TTS 音色'"), '声音二级还留着旧音色入口');
  ok(/key: 'voiceTone', label: '音色', setting: 'voiceTone'/.test(app), '音色没进「其他」一级清单');
  ok(/data-k="voice\.engine"/.test(html) === false, '引擎行由 JS 生成，HTML 不该写死');
});

const pass = results.filter((r) => r.ok).length;
for (const r of results) if (!r.ok) console.error(`FAIL ${r.name}\n${r.error}`);
console.log(`voice-groups: ${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
