// 2026-11-29 Blender 后台建模接入用例
// 守三条：白名单指向真 blender.exe（不是 launcher）、skill 只在桌面命中、模板确实走 bpy 批处理。
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createSkillRegistry } from '../hub/core/skill/index.js';
import { toKey } from '../hub/core/app-watch/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const root = path.resolve('.');
const hubPath = path.join(root, 'config', 'hub.json');
const skillPath = path.join(root, 'data', 'skills', 'blender-batch', 'SKILL.md');
const templatePath = path.join(root, 'data', 'skills', 'blender-batch', 'templates', 'blender_batch.py');

try {
  await check('hub.json: blender 白名单指向真 exe，不是 launcher', async () => {
    const cfg = JSON.parse(await readFile(hubPath, 'utf8'));
    const app = cfg.desktop?.apps?.blender;
    ok(app, 'desktop.apps.blender 不存在');
    eq(app.cmd, 'F:\\blender\\blender.exe', 'cmd');
    eq(app.label, 'Blender 5.3.0', 'label');
    eq(app.args, [], 'args');
    ok(!/launcher/i.test(app.cmd), '不能指向 launcher');
    eq(toKey(app.cmd), 'blender', '应用观察器学到的 key 要与白名单一致');
  });

  await check('skill: blender-batch 命中桌面、误入 QQ 时被挡', async () => {
    const r = createSkillRegistry({ dataDir: path.join(root, 'data') });
    eq((await r.reload()).errors, []);
    const s = r.list().find((x) => x.id === 'blender-batch');
    ok(s, 'blender-batch 没被加载');
    eq(s.channel, 'desktop', 'channel');
    const q = '用 blender 建个模型';
    eq(r.match({ query: q, channel: 'desktop' }).some((x) => x.id === 'blender-batch'), true, '桌面应命中');
    eq(r.match({ query: q, channel: 'qq' }).some((x) => x.id === 'blender-batch'), false, 'QQ 不该命中');
    const block = r.contextBlock({ query: q, channel: 'desktop' });
    ok(block.includes('blender_batch.py'), '要让模型先读模板');
    ok(block.includes('code_run'), '要让模型走 code_run');
    ok(block.includes('120000'), '后台 Blender 要放宽超时');
  });

  await check('模板: 用 blender -b -P 跑 bpy，保存 .blend，可选出 PNG', async () => {
    const t = await readFile(templatePath, 'utf8');
    ok(t.includes('BLENDER = r"F:\\blender\\blender.exe"'), 'BLENDER 路径不对');
    ok(!t.includes('blender-launcher.exe'), '模板不该调用 launcher');
    ok(t.includes('"-b"') && t.includes('"-P"') && t.includes('"--factory-startup"'), '不是后台 bpy 调用');
    ok(t.includes('import bpy'), '缺 bpy');
    ok(t.includes('bpy.ops.wm.save_as_mainfile'), '没保存 .blend');
    ok(t.includes('bpy.ops.render.render(write_still=True)'), '缺 PNG 渲染分支');
    ok(t.includes('bpy.context.scene.camera = cam'), '渲染分支要补相机，否则 cannot render');
    for (const shape of ['cube', 'sphere', 'cylinder', 'cone', 'torus']) {
      ok(t.includes(`shape == "${shape}"`), `缺形状 ${shape}`);
    }
    ok(!/shell\s*=\s*True/.test(t), '不许 shell=True');
  });
} catch (err) {
  results.push({ ok: false, name: '用例脚本整体', error: String(err?.stack ?? err) });
  console.error(err);
}

const passed = results.filter((r) => r.ok).length;
console.log(`\nBlender 后台建模：${passed}/${results.length}`);
if (passed !== results.length) process.exitCode = 1;
