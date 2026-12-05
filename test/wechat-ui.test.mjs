import { readAppSource } from './_app-source.mjs';
// 微信渠道在壳里的展示：来源标注、flash 文案、历史标签
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = readAppSource();

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

await check('非桌面渠道 notice：微信单独标「微信 阿锦」', () => {
  const block = app.slice(
    app.indexOf('// 别的渠道（QQ / 微信）来的'),
    app.indexOf('// 她回话了：填到对话面板里'),
  );
  ok(block && /ch === 'qq' \? 'QQ 阿锦' : ch === 'wechat' \? '微信 阿锦'/.test(block), '微信来话没单独标来源');
  ok(/chLabel = ch === 'qq' \? 'QQ' : ch === 'wechat' \? '微信'/.test(block), 'flash 文案还写死 QQ');
  ok(/!e\.correlationId && e\.payload\.channel/.test(block), '非桌面渠道判定被改坏了');
});

await check('历史面板：wechat: 会话给「微信」短标签', () => {
  const start = app.indexOf('const tag = (() => {');
  const block = app.slice(start, app.indexOf('meta.textContent', start));
  ok(/startsWith\('wechat'\)/.test(block) && /return '微信'/.test(block), '历史标签没认 wechat:');
  ok(/startsWith\('qq'\)/.test(block) && /return 'QQ'/.test(block), 'QQ 标签不能被挤掉');
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
