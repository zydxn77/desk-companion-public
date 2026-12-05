import { readAppSource } from './_app-source.mjs';
// 界面显示名可配置 + 对话框文案统一（2026-12-02）
// 用户要求：代码里的 lingxi 标识符不改；界面上看到的「灵溪」要能改。
// 守住两件事：①「灵溪对话框」统一成「对话框」；②显示名一处改、全界面跟着变。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');
const html = read('shell/ui/index.html');
const app = readAppSource();
const css = read('shell/ui/style.css');
const dialogueJs = read('shell/ui/dialogue.js');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const no = (c, w) => { if (c) throw new Error(w); };

await check('对话框文案统一：界面不再出现「灵溪对话框」', () => {
  for (const [file, src] of [['index.html', html], ['app.js', app], ['style.css', css], ['dialogue.js', dialogueJs]]) {
    no(/灵溪对话框/.test(src), `${file} 还留着旧文案`);
  }
  ok(/<span>对话框<\/span>/.test(html), '设置组标题没改成「对话框」');
  ok(/label: '对话框'/.test(app), '花瓣 / 「其他」行标签没改成「对话框」');
  ok(/flash\('对话框：开 \/ 关'\)/.test(app), '开关提示没改成「对话框」');
});

await check('显示名真相源：localStorage 持久化，默认「灵溪」', () => {
  ok(/const DISPLAY_NAME_KEY = 'displayName'/.test(app), '缺显示名存储键');
  ok(/const DEFAULT_DISPLAY_NAME = '灵溪'/.test(app), '缺默认值');
  ok(/localStorage\.getItem\(DISPLAY_NAME_KEY\)/.test(app), '启动时没读回显示名');
  ok(/localStorage\.setItem\(DISPLAY_NAME_KEY, v\)/.test(app), '改名后没持久化');
  ok(/function displayName\(\)/.test(app) && /function setDisplayName\(/.test(app), '缺取值 / 改名函数');
  ok(/applyDisplayName\(\);/.test(app), '启动时没把显示名刷到界面');
});

await check('一处改名全界面跟：信息卡标题 / 星图中心 / 确认框 / 对话者', () => {
  const apply = app.slice(app.indexOf('function applyDisplayName'), app.indexOf('function setDisplayName'));
  ok(/cardTitle/.test(apply), '信息卡标题没接显示名');
  ok(/ringCenterText/.test(apply), '星图中心没接显示名');
  ok(/confirmTitle/.test(apply), '确认框标题没接显示名');
  ok(/title = displayName\(\)/.test(app), '确认框默认标题没用显示名');
  ok(/ringSlots\[next\]\.label : displayName\(\)/.test(app), '星图回退文案没用显示名');
  ok(/role === 'user' \? '你' : displayName\(\)/.test(app), '对话者标签没用显示名');
});

await check('「其他」名字行 + 输入浮层 + 右键返回', () => {
  ok(/\{ key: 'agentName', label: '名字', setting: 'agentName' \}/.test(app), '「其他」缺名字行');
  ok(/'status:agentName'/.test(app), '排序表缺名字行');
  ok(/if \(key === 'agentName'\) return displayName\(\)/.test(app), '名字行取值没接显示名');
  ok(/setting === 'agentName'[\s\S]{0,80}openNameEditor\(\)/.test(app), '名字行没打开浮层');
  ok(/id="nameEditor"/.test(html) && /id="nameInput"/.test(html) && /id="nameSave"/.test(html), '缺名字浮层控件');
  ok(/#nameEditor\.on \{ display: flex; \}/.test(css), '缺名字浮层样式');
  ok(/\['nameEditor',/.test(app), '名字浮层没注册右键返回');
  ok(/15 项 ›/.test(html), '「其他」入口项数没算上名字行');

  const commit = app.slice(app.indexOf('function commitName'), app.indexOf("getElementById('nameSave')"));
  ok(/setDisplayName\(v\)/.test(commit), '保存没调用 setDisplayName');
  ok(/updateOtherEditor\(\)/.test(commit), '保存后没刷新「其他」清单');
});

for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
for (const r of results.filter((x) => !x.ok)) console.log(`\n${r.name}\n${r.error}\n`);
console.log(`\n${results.filter((x) => x.ok).length}/${results.length} 通过`);
process.exitCode = results.some((x) => !x.ok) ? 1 : 0;
