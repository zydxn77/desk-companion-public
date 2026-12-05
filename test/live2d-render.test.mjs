// Live2D 渲染冒烟测试（2026-11-24）
// 验证：vendor 资源完整 / 模型描述与引用齐全 / 页面结构正确 / 渲染与联动代码挂接齐全。
// 真机 WebGL 渲染需在 Electron 里目视确认（本测试不启动 GUI）。
import { readFile, access } from 'node:fs/promises';
import path from 'node:path';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const eq = (a, b, w) => { if (a !== b) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };
const ok = (c, w) => { if (!c) throw new Error(w ?? '应成立'); };

const ROOT = path.resolve('shell');
const html = await readFile(path.join(ROOT, 'ui/live2d.html'), 'utf8');
const js = await readFile(path.join(ROOT, 'ui/live2d.js'), 'utf8');
const preload = await readFile(path.join(ROOT, 'live2d-preload.cjs'), 'utf8');
const main = await readFile(path.join(ROOT, 'main.js'), 'utf8');

try {
  await check('vendor 三件套齐全且非空', async () => {
    for (const f of ['pixi.min.js', 'live2dcubismcore.min.js', 'cubism4.min.js']) {
      const st = await readFile(path.join(ROOT, `ui/vendor/${f}`));
      ok(st.length > 10000, `${f} 体积异常：${st.length}`);
    }
    const pixi = await readFile(path.join(ROOT, 'ui/vendor/pixi.min.js'), 'utf8');
    ok(pixi.includes('6.5.10'), 'Pixi 版本不是 6.5.10');
    const c4 = await readFile(path.join(ROOT, 'ui/vendor/cubism4.min.js'), 'utf8');
    ok(c4.includes('PIXI.live2d'), 'cubism4 没注册 PIXI.live2d');
  });

  await check('模型描述与全部引用文件齐全', async () => {
    const base = path.join(ROOT, 'live2d/hiyori/runtime');
    const model = JSON.parse(await readFile(path.join(base, 'hiyori_pro_t11.model3.json'), 'utf8'));
    ok(model.FileReferences.Moc, '缺 Moc');
    await access(path.join(base, model.FileReferences.Moc));
    for (const tex of model.FileReferences.Textures) await access(path.join(base, tex));
    await access(path.join(base, model.FileReferences.Physics));
    await access(path.join(base, model.FileReferences.Pose));
    for (const group of Object.values(model.FileReferences.Motions)) {
      for (const m of group) await access(path.join(base, m.File));
    }
    ok(model.Groups.some((g) => g.Name === 'LipSync'), '缺口型参数组');
    ok(model.Groups.some((g) => g.Name === 'EyeBlink'), '缺眨眼参数组');
  });

  await check('PNG 纹理完整（IEND 收尾）', async () => {
    for (const f of ['texture_00.png', 'texture_01.png']) {
      const b = await readFile(path.join(ROOT, `live2d/hiyori/runtime/hiyori_pro_t11.2048/${f}`));
      eq(b.subarray(-8, -4).toString('ascii'), 'IEND', `${f} 不完整`);
    }
  });

  await check('HTML 按序加载 vendor 与渲染脚本', () => {
    const order = ['pixi.min.js', 'live2dcubismcore.min.js', 'cubism4.min.js', 'live2d.js'].map((f) => html.indexOf(f));
    ok(order.every((i) => i >= 0), '有脚本没引');
    ok(order.every((v, i) => i === 0 || v > order[i - 1]), '脚本顺序不对：cubism4 必须在 pixi 之后');
    ok(html.includes('id="stage"'), '缺舞台容器');
    ok(html.includes('id="close"'), '缺关闭按钮');
  });

  await check('渲染代码含四种联动', () => {
    ok(/PIXI\.live2d\.Live2DModel\.from/.test(js), '没加载模型');
    ok(/focusController\.focus/.test(js), '缺鼠标跟随');
    ok(/model\.motion\(['"]Tap['"]/.test(js), '缺点击动作');
    ok(/setParameterValueById/.test(js), '缺口型参数写入');
    ok(/onMood\?\./.test(js) && /model\.expression/.test(js), '缺表情联动');
    ok(/dragMove\?\./.test(js), '缺拖动');
  });

  await check('preload 暴露四个具名事件通道', () => {
    for (const k of ['onSpeak', 'onMood', 'dragMove', 'onReset', 'close', 'ready']) {
      ok(preload.includes(k), `preload 缺 ${k}`);
    }
    ok(!/ipcRenderer\s*=|exposeInMainWorld\('ipcRenderer'/.test(preload), '不能直接暴露 ipcRenderer');
  });

  await check('主进程：窗口创建 + 口型/情绪转发 + 开关齐全', () => {
    ok(main.includes('live2d-preload.cjs'), '窗口没用专用 preload');
    ok(main.includes("'live2d:drag-move'"), '缺拖动 IPC');
    ok(main.includes("'live2d:toggle'"), '缺开关 IPC');
    ok(main.includes("live2dBroadcast('live2d:speak', true)"), '缺开口广播');
    ok(main.includes("live2dBroadcast('live2d:mood'"), '缺情绪广播');
    ok(main.includes("msg.t === 'tts.stop'"), '缺停播处理');
    ok(/event\.sender !== live2dWin/.test(main), 'IPC 没校验来源窗口');
  });

  await check('TTS 通知带 mood 给 Live2D', async () => {
    const tts = await readFile(path.join(ROOT, '../hub/adapters/tts/index.js'), 'utf8');
    ok(tts.includes('...(mood ? { mood } : {})'), 'TTS 没把 mood 带出来');
    ok(tts.includes('voice: true, durationMs: ms'), '缺语音时长（口型靠它收尾）');
  });
} finally { /* 无外部资源 */ }

const pass = results.filter((r) => r.ok).length;
console.log(`\n${pass}/${results.length} 通过`);
if (pass !== results.length) process.exitCode = 1;
