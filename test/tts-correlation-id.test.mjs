import { readAppSource } from './_app-source.mjs';
// TTS 动作 correlationId 唯一性：同毫秒多句回话不能撞号（2026-11-28 修）
// 日志证据：21:07:01 三条 tts-1795871221476，后两条被中枢「已在飞行中」拒绝，
// 结果是「合成失败：上一句还在合成」。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = readAppSource();

const results = [];
function check(name, fn) {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

check('自动 TTS 的 correlationId 含单调递增序号，不是纯 Date.now()', () => {
  ok(!/`tts-\$\{Date\.now\(\)\}`/.test(app), '还在用纯时间戳做 TTS correlationId');
  ok(/let ttsSeq = 0/.test(app), '缺单调计数器');
  ok(/`tts-\$\{\+\+ttsSeq\}-\$\{Date\.now\(\)\}`/.test(app), '自动 TTS 没用单调序号');
});

check('计数器在自动 TTS 调用之前声明', () => {
  const decl = app.indexOf('let ttsSeq = 0');
  const use = app.indexOf('`tts-${++ttsSeq}');
  ok(decl >= 0 && use >= 0 && decl < use, '声明必须在使用之前');
});

check('中枢的去重语义不变（不许为了绕过而关掉去重）', () => {
  const actions = readFileSync(path.join(ROOT, 'hub/actions.js'), 'utf8');
  ok(/已在飞行中，不许重复提交/.test(actions), '中枢去重不该被删');
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.error ? `\n    ${r.error.split('\n')[0]}` : ''}`);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
