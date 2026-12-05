// 「感官」契约测试：语音（打断 + 转写接线）/ 看屏幕 / 桌面控制
//
// 守三件事：
//   1. 语音：他开口 → 先停朗读（barge-in）→ 转写 → 当一次「他说的话」回 → 聊天面板能看见；
//      没听清要明说，不能装懂；
//   2. 看屏幕：没授权不许截，授权后截 + OCR + 写观察；
//   3. 桌面控制：默认关；开了也只许白名单软件/窗口/按键，任何越界都要报清楚。
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHub } from '../hub/index.js';
import { makeAsr } from '../hub/asr/index.js';
import { makeVision } from '../hub/vision/manager.js';
import { makeDesktop } from '../hub/desktop/control.js';
import { PermissionPolicy } from '../hub/core/permission/policy.js';
import { ObservationStore } from '../hub/core/observation/store.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };
const silentLog = { info() {}, warn() {}, error() {}, write() {} };

const tmp = await mkdtemp(path.join(tmpdir(), 'senses-'));

try {
  // —— 看屏幕 ——
  await check('看屏幕：没授权直接拒（PERMISSION_DENIED，连截图都不做）', async () => {
    const policy = new PermissionPolicy();
    await policy.load();
    const v = makeVision({ config: {}, permissions: policy, observations: new ObservationStore(), dataDir: tmp, log: silentLog });
    let err = null;
    try { await v.look({}); } catch (e) { err = e; }
    eq(err?.code, 'PERMISSION_DENIED', `应拒，实际 ${err?.code ?? err}`);
  });

  await check('看屏幕：关掉时拒（VISION_DISABLED）', async () => {
    const policy = new PermissionPolicy();
    await policy.load();
    const v = makeVision({ config: { enabled: false }, permissions: policy, dataDir: tmp, log: silentLog });
    let err = null;
    try { await v.look({}); } catch (e) { err = e; }
    eq(err?.code, 'VISION_DISABLED');
  });

  await check('OCR：一张画了字的图能读出来（不碰真实屏幕）', async () => {
    const img = path.join(tmp, 'ocr.png');
    const ps = `Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap 640,160
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.Clear([System.Drawing.Color]::White)
$font = New-Object System.Drawing.Font('Microsoft YaHei', 28)
$g.DrawString('灵溪测试 OCR 123', $font, [System.Drawing.Brushes]::Black, 20, 40)
$bmp.Save('${img.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true });
    eq(r.status, 0, `生图失败：${r.stderr}`);
    const v = makeVision({ config: { lang: 'chi_sim+eng' }, permissions: new PermissionPolicy(), observations: null, dataDir: tmp, log: silentLog });
    const text = await v.ocr(img);
    ok(/OCR|123|灵溪/.test(text), `OCR 应读出字，实际 ${JSON.stringify(text.slice(0, 80))}`);
  });

  await check('看屏幕：授权后写观察（source=system/type=window）', async () => {
    const policy = new PermissionPolicy();
    await policy.load();
    await policy.grant({ capability: 'system.read_window', scope: 'window', purpose: 'context_awareness', ttlMs: 10 * 60_000, by: 'user' });
    const store = new ObservationStore();
    const v = makeVision({ config: {}, permissions: policy, observations: store, dataDir: tmp, log: silentLog });
    const obs = await v.look({ reason: '用例' });
    ok(obs.image, '应有一张截图');
    ok(store.list({ source: 'system', type: 'window' }).length === 1, '应写一条观察');
    ok(obs.observation.permissionRef, '观察要带授权引用');
  });

  // —— 桌面控制 ——
  await check('桌面控制：默认关，任何操作都拒（DESKTOP_DISABLED）', async () => {
    const d = makeDesktop({ config: {}, log: silentLog });
    let e1 = null; try { await d.openApp('notepad'); } catch (e) { e1 = e; }
    eq(e1?.code, 'DESKTOP_DISABLED');
    let e2 = null; try { await d.sendKeys(['enter']); } catch (e) { e2 = e; }
    eq(e2?.code, 'DESKTOP_DISABLED');
  });

  await check('桌面控制：白名单外一律拒（软件 / 按键 / 窗口标题空）', async () => {
    const d = makeDesktop({ config: { enabled: true }, log: silentLog });
    let e1 = null; try { await d.openApp('powershell'); } catch (e) { e1 = e; }
    eq(e1?.code, 'APP_NOT_ALLOWED');
    ok(e1.message.includes('notepad'), '应提示可用的白名单');
    let e2 = null; try { await d.sendKeys(['alt+f4']); } catch (e) { e2 = e; }
    eq(e2?.code, 'KEY_NOT_ALLOWED');
    let e3 = null; try { await d.sendKeys(['enter', 'esc', 'tab', 'space', 'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown', 'enter']); } catch (e) { e3 = e; }
    eq(e3?.code, 'TOO_MANY_KEYS');
    let e4 = null; try { await d.focusWindow('  '); } catch (e) { e4 = e; }
    eq(e4?.code, 'NO_TITLE');
  });

  // —— ASR（真实转写可选；默认只验错误路径，免得每跑一次都等模型）——
  await check('ASR：空音频/坏音频都报清楚，不装成功', async () => {
    const asr = makeAsr({ config: {}, log: silentLog });
    let e1 = null; try { await asr.transcribeBase64(''); } catch (e) { e1 = e; }
    eq(e1?.code, 'NO_AUDIO');
    let e2 = null; try { await asr.transcribeBase64(Buffer.from('not audio').toString('base64'), { ext: 'webm' }); } catch (e) { e2 = e; }
    ok(e2 && e2.code === 'ASR_FAILED', `坏音频应 ASR_FAILED，实际 ${e2?.code}`);
  });

  // —— 中枢接线 ——
  const hub = await createHub({
    dataDir: path.join(tmp, 'data'),
    adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    config: {
      adapters: { brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmp, 'brain') } } },
      vision: { enabled: true },
      desktop: { enabled: false },
    },
  });
  await new Promise((r) => setTimeout(r, 700));
  try {
    await check('中枢：语音动作存在；他开口先停朗读（barge-in），再回话', async () => {
      let stopped = 0;
      const heard = [];
      hub.actions.attachSenses({
        asr: { transcribeBase64: async (b64) => { heard.push(String(b64).slice(0, 8)); return { ok: true, text: '今天几号', ms: 12, language: 'zh' }; } },
        vision: hub.vision,
        desktop: hub.desktop,
        stopSpeaking: () => { stopped += 1; },
      });
      const r = await hub.actions.request({ id: 'hub.voice', target: 'hub', payload: { audio: 'AAAA', ext: 'webm' }, correlationId: 'v1', origin: 'shell' });
      eq(r.state, 'done', r.error);
      eq(r.result.text, '今天几号');
      ok(r.result.reply, '应有回复');
      eq(stopped, 1, '应先停朗读');
      eq(heard.length, 1);
    });

    await check('中枢：没听清要明说（不装懂）', async () => {
      hub.actions.attachSenses({
        asr: { transcribeBase64: async () => ({ ok: true, text: '', ms: 5 }) },
        vision: hub.vision,
        desktop: hub.desktop,
        stopSpeaking: () => {},
      });
      const r = await hub.actions.request({ id: 'hub.voice', target: 'hub', payload: { audio: 'AAAA' }, correlationId: 'v2', origin: 'shell' });
      eq(r.state, 'done', r.error);
      eq(r.result.text, '');
      eq(r.result.reply, null);
    });

    await check('中枢：桌面控制默认关，动作明确拒绝', async () => {
      const r = await hub.actions.request({ id: 'desktop.openApp', target: 'hub', payload: { key: 'notepad' }, correlationId: 'd1', origin: 'shell' });
      eq(r.state, 'confirming', '危险动作先确认');
      const c = hub.actions.confirm('d1', 'shell');
      eq(c.ok, true);
      const t = await hub.actions.waitTerminal?.('d1', 4000);
      eq(t?.state, 'failed', `应失败，实际 ${t?.state}`);
      ok(/没打开|DESKTOP_DISABLED|桌面控制没打开/.test(String(t?.error ?? '')), t?.error);
    });

    await check('中枢：看屏幕动作存在且要确认（危险）', async () => {
      const r = await hub.actions.request({ id: 'vision.look', target: 'hub', payload: {}, correlationId: 'vl1', origin: 'shell' });
      eq(r.state, 'confirming');
      const c = hub.actions.confirm('vl1', 'shell');
      eq(c.ok, true);
      const t = await hub.actions.waitTerminal?.('vl1', 15000);
      eq(t?.state, 'failed', '没授权应失败');
      ok(/没有看屏幕的授权/.test(String(t?.error ?? '')), t?.error);
    });

    await check('中枢：工具清单里有 look（看屏幕），走任务授权', async () => {
      const tools = hub.registry.listTools();
      const look = tools.find((t) => t.id === 'look');
      ok(look, '应有 look');
      eq(look.danger, false);   // X13：并入任务授权，不再逐次确认
    });
  } finally {
    try { await hub.shutdown(0, 'test'); } catch { }
  }
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
