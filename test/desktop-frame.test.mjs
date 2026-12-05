// X15：0–1000 比例坐标换算
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { toPixels, parseSize, pngSize } from '../hub/core/desktop/frame.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const tmp = await mkdtemp(path.join(tmpdir(), 'frame-'));
try {
  await check('0–1000 → 像素：四角与中点', async () => {
    const frame = { w: 1000, h: 500 };
    eq(toPixels(0, 0, frame), { x: 0, y: 0 });
    eq(toPixels(500, 500, frame), { x: 500, y: 250 });
    eq(toPixels(1000, 1000, frame), { x: 1000, y: 500 });
  });

  await check('越界夹住；没有画面尺寸时返回 null', async () => {
    const frame = { w: 800, h: 600 };
    eq(toPixels(-50, 1200, frame), { x: 0, y: 600 });
    eq(toPixels(300, 300, null), null);
  });

  await check('parseSize / pngSize', async () => {
    eq(parseSize('1983x1050'), { w: 1983, h: 1050 });
    eq(parseSize('abc'), null);
    // 最小 PNG：签名 + IHDR（宽 2 高 3）
    const b = Buffer.alloc(33);
    b.write('PNG', 1, 'ascii');
    b.writeUInt32BE(2, 16);
    b.writeUInt32BE(3, 20);
    const f = path.join(tmp, 't.png');
    await writeFile(f, b);
    eq(await pngSize(f), { w: 2, h: 3 });
    eq(await pngSize(path.join(tmp, 'nope.png')), null);
  });
} finally {
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
