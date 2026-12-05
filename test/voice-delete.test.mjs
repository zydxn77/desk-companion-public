import { readAppSource } from './_app-source.mjs';
// 2026-12-04 删除音色：所有音色可删（含底模/自训/社区）、删主线级联隐藏场景、留底、删清单+权重目录、热刷新、危险动作确认条。
import { readFileSync } from 'node:fs';
import path from 'node:path';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const hub = readFileSync(path.resolve('hub/index.js'), 'utf8');
const actions = readFileSync(path.resolve('hub/actions.js'), 'utf8');
const caps = readFileSync(path.resolve('hub/capabilities.js'), 'utf8');
const contract = readFileSync(path.resolve('hub/core/action/contract.js'), 'utf8');
const matrix = readFileSync(path.resolve('hub/core/permission/capability-matrix.js'), 'utf8');
const app = readAppSource();
const css = readFileSync(path.resolve('shell/ui/style.css'), 'utf8');

await check('中枢 deleteVoice：全音色可删、级联隐藏场景、留底、删清单+目录、热刷新、音色回退', () => {
  const seg = hub.slice(hub.indexOf('async function deleteVoice('), hub.indexOf('// —— TTS 引擎热切换'));
  ok(seg.length > 200, '没找到 deleteVoice 函数');
  ok(!/id === 'reference'/.test(seg), '还在挡 reference，用户要求所有音色都能删');
  ok(!/内置音色/.test(seg), '还在限制只有自定义音色能删');
  ok(/v\.hiddenInMenu/.test(seg) && /dependents/.test(seg), '删主线没级联隐藏场景，会留下指向已删权重的坏条目');
  ok(/voices\.removed\.json/.test(seg) && /_removedAt/.test(seg), '删除前没把条目留底');
  ok(/至少保留一个音色/.test(seg), '没拦住把音色删光');
  ok(/delete raw\[k\]/.test(seg), '没从 voices.json 删条目');
  ok(/writeFile\(voicesJsonPath/.test(seg), '没写回音色清单');
  ok(/rm\(path\.join\(root, 'vendor', 'gsvlite-models', id\)/.test(seg), '没删权重目录');
  ok(/recursive: true, force: true/.test(seg), '删目录没用 recursive/force');
  ok(/stillUsed/.test(seg) && /pointsAt/.test(seg), '共用权重目录没保护，删一个会把另一个弄坏');
  ok(/reloadLiteVoices\(\)/.test(seg) && /reloadVoices\?\.\(\)/.test(seg) && /cache\/reload/.test(seg), '没热刷新三处内存态');
  ok(/toDelete\.includes\(active\)/.test(seg) && /opts\[0\]\?\.id/.test(seg), '删当前音色没回退到剩余第一个');
  ok(!/switchVoice\('reference'\)/.test(seg), '回退还写死 reference，它自己也可能被删了');
  ok(/id: 'voice\.voices'/.test(seg) && /id: 'voice\.tone'/.test(seg), '没广播音色列表/当前值让面板立刻刷新');
  ok(/switchTtsProvider, addVoice, deleteVoice, allowQqGroup, speaker/.test(hub), '没把 deleteVoice 注入 ActionManager');
  ok(/case 'voice_delete'/.test(hub), 'runTool 没接 voice_delete');
});

await check('动作注册：hub/deleteVoice 危险动作 + 注入构造', () => {
  const seg = actions.slice(actions.indexOf("if (id === 'hub/deleteVoice')"), actions.indexOf("if (id === 'hub/qqAllowGroup')"));
  ok(seg.length > 50 && /this\.#deleteVoice/.test(seg), 'hub/deleteVoice 没注册');
  ok(/danger: true/.test(seg), '删音色没锁确认条');
  ok(/deleteVoice,/.test(actions.slice(actions.indexOf('constructor({'), actions.indexOf('constructor({') + 400)), '构造函数没接 deleteVoice');
  ok(/#deleteVoice = null/.test(actions), '缺私有字段');
});

await check('能力/契约/策略：voice_delete 危险、锁定必须确认', () => {
  ok(/id: 'voice_delete'[^}]*danger: true/.test(caps), '能力清单没把删音色标成危险');
  ok(/voice_delete: contract\(\{/.test(contract), '缺 voice_delete 契约');
  const seg = contract.slice(contract.indexOf('voice_delete: contract('), contract.indexOf('qq_voice: contract('));
  ok(/pattern: '\^\[a-z0-9_-\]\{1,64\}\$'/.test(seg), '音色 id 契约没限小写字母/数字/下划线/连字符');
  ok(/timeoutMs: 60_000/.test(seg) && /cost: 'local'/.test(seg), '契约超时/成本不对');
  const locked = matrix.slice(matrix.indexOf('LOCKED_TO_ASK'), matrix.indexOf(';', matrix.indexOf('LOCKED_TO_ASK')));
  ok(/'voice_delete'/.test(locked) && /'hub\/deleteVoice'/.test(locked), '没把删音色锁进 LOCKED_TO_ASK（fullAccess 会跳过确认）');
});

await check('壳侧：音色浮层给所有音色挂「删」，走危险动作确认条', () => {
  const seg = app.slice(app.indexOf("if (setting === 'voiceTone')"), app.indexOf('// 2026-12-03 12:27 添加音色两步向导'));
  ok(!/deletable/.test(seg), '还在用旧的「只删自定义」判据');
  ok(/\n\s*del: id,/.test(seg), '音色项没带 del 标记（所有音色都要能删）');
  ok(/if \(o\.del\)/.test(app), '选项浮层没渲染删除按钮');
  ok(/className = 'opt-del'/.test(app) && /del\.textContent = '删'/.test(app), '删除按钮文案/类名不对');
  ok(/sendDangerAction\('hub\/deleteVoice', \{ id: o\.del \}/.test(app), '删除没走危险动作确认条');
  ok(/row\.append\(b, del\)/.test(app), '删除按钮没和主选项放同一行');
  ok(/#setOptList \.opt-row/.test(css) && /#setOptList \.opt-del/.test(css), '缺行内删除按钮样式');
  ok(/color: var\(--bad\)/.test(css), '删除态没走主题危险色令牌');
});

await check('契约校验：合法 id 通过，非法 id 被拒', async () => {
  const { validateArgs } = await import('../hub/core/action/contract.js');
  const good = validateArgs('voice_delete', ['custom-mx74u9te']);
  ok(good.ok, `合法 id 被拒：${JSON.stringify(good.error ?? '')}`);
  // reference 是合法格式，中枢现在也接受删它（见上面「全音色可删」断言）。
  for (const bad of ['', '自定义', 'a b', '../../etc/passwd', 'a'.repeat(65)]) {
    const r = validateArgs('voice_delete', [bad]);
    ok(!r.ok, `非法 id「${bad}」居然通过了契约`);
  }
});

const pass = results.filter((r) => r.ok).length;
for (const r of results) console.log(`${r.ok ? 'ok' : 'not ok'} - ${r.name}${r.ok ? '' : `\n  ${r.error}`}`);
console.log(`# tests ${results.length}\n# pass ${pass}\n# fail ${results.length - pass}`);
if (pass !== results.length) process.exitCode = 1;
