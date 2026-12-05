// 看屏幕（截图 + OCR）—— 「感官」第 6 样里的视觉半边
//
// 边界（和浏览器那套同一原则）：
//   * 只读：只截屏、只识别文字，不点击、不输入；
//   * 默认要授权（system.read_window / window），带 TTL，写观察；
//   * 截图落 data/vision/，认得就留、认不得也留（便于回查），不往外发；
//   * 本地 VL（Qwen3.5-9B）目前不可用（ComfyUI 的 llama_cpp DLL 坏了），
//     所以 v1 用 tesseract 读文字 —— 能看报错、看网页、看文档，但不是「理解画面」。

import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

function run(cmd, args, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch { /* 已退 */ } }, timeoutMs);
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', (d) => { err += String(d); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out, err: String(e?.message ?? e) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
}

const PS_CAPTURE = (out) => `
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)
$bmp.Save('${out.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
`;

export function makeVision({ config = {}, log, permissions, observations, dataDir = 'data', now = () => Date.now() } = {}) {
  const cfg = { enabled: true, tesseract: 'tesseract', lang: 'chi_sim+eng', maxChars: 4000, timeoutMs: 25000, ocrBackend: 'auto', ...config };
  const dir = path.join(dataDir, 'vision');

  async function requireGrant() {
    const chk = permissions?.check?.({ capability: 'system.read_window', scope: 'window' });
    if (!chk?.allowed) {
      const e = new Error(`没有看屏幕的授权（system.read_window / window）：${chk?.reason ?? '未授权'}`);
      e.code = 'PERMISSION_DENIED';
      throw e;
    }
    return chk.grant;
  }

  async function capture() {
    await mkdir(dir, { recursive: true });
    const out = path.join(dir, `shot-${now()}.png`);
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_CAPTURE(out)], { timeoutMs: 20000 });
    if (r.code !== 0) throw Object.assign(new Error(`截图失败：${r.err.slice(-200)}`), { code: 'CAPTURE_FAILED' });
    return out;
  }

  // X13：Windows 自带 OCR（Windows.Media.Ocr）优先；坏了/没有就退回 tesseract。
  // 零安装，中文比 tesseract 少点乱码（实测仍受截图清晰度限制）。
  const WIN_OCR = (img) => `
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Storage.StorageFile, Windows.Foundation, ContentType = WindowsRuntime]
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]
function Await($op, $type) { $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); $t.Wait(-1) | Out-Null; $t.Result }
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync('${String(img).replace(/'/g, "''")}')) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if (-not $engine) { Write-Output 'NO_ENGINE'; exit 3 }
$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
$result.Text
`;

  async function ocrWindows(imagePath) {
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_OCR(imagePath)], { timeoutMs: Number(cfg.timeoutMs) || 25000 });
    if (r.code !== 0) throw new Error(String(r.err || r.out).slice(-160));
    return String(r.out ?? '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  }

  async function ocr(imagePath) {
    if (cfg.ocrBackend !== 'tesseract') {
      try {
        const t = await ocrWindows(imagePath);
        // 中文被按 GBK 解出来会是一串 U+FFFD：那不是「识别成功」，要回退
        const bad = (t.match(/\uFFFD/g) ?? []).length;
        if (t && bad <= Math.max(3, t.length * 0.05)) return t.slice(0, Number(cfg.maxChars) || 4000);
        if (t) log?.warn?.('vision', 'Windows OCR 返回乱码，退回 tesseract');
      } catch (err) {
        log?.warn?.('vision', `Windows OCR 不行，退回 tesseract：${String(err?.message ?? err)}`);
      }
    }
    const r = await run(cfg.tesseract, [imagePath, 'stdout', '-l', String(cfg.lang), '--psm', '6'], { timeoutMs: Number(cfg.timeoutMs) || 25000 });
    if (r.code !== 0) throw Object.assign(new Error(`OCR 失败：${r.err.slice(-200)}`), { code: 'OCR_FAILED' });
    return String(r.out ?? '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, Number(cfg.maxChars) || 4000);
  }

  // 看一次：授权 → 截图 → OCR → 写观察
  async function look({ reason = '' } = {}) {
    if (!cfg.enabled) throw Object.assign(new Error('看屏幕被关掉了'), { code: 'VISION_DISABLED' });
    const grant = await requireGrant();
    const t0 = now();
    const image = await capture();
    const text = await ocr(image);
    let observation = null;
    try {
      // 门面优先（自己 check、替我们填 permissionRef）；直接给 store 时用 grant.id 补
      if (typeof observations?.observe === 'function') {
        observation = observations.observe({
          source: 'system', type: 'window',
          data: { text, image: path.basename(image), reason: String(reason).slice(0, 120) },
          ttlMs: 5 * 60_000,
        });
      } else if (typeof observations?.add === 'function') {
        observation = observations.add({
          source: 'system', type: 'window',
          data: { text, image: path.basename(image), reason: String(reason).slice(0, 120) },
          permissionRef: grant?.id ?? '',
          ttlMs: 5 * 60_000,
        });
      }
    } catch (err) {
      log?.warn?.('vision', `观察没写进 store：${String(err?.message ?? err)}`);
    }
    log?.info?.('vision', `看了一次屏幕：${text.length} 字 / ${now() - t0}ms`);
    return { text, image, chars: text.length, ms: now() - t0, observation, grant };
  }

  return { look, capture, ocr, config: () => ({ enabled: cfg.enabled, lang: cfg.lang }) };
}
