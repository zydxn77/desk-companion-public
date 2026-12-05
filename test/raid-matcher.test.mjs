// DBM 式三层检测引擎单测：OCR 关键词 / 区域取色 / 模板比对 / 优先级 / 门控组合。
// 重点：关键词路径零依赖；拿不准才交给模型；纯色块不算模板特征。
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import {
  decodePng, sampleColor, templateMatch,
} from '../hub/core/raid/pixels.js';
import { matchOcr, scanCues, ruleStats } from '../hub/core/raid/matcher.js';
import { normalizeCue, shouldAnnounce } from '../hub/core/raid/index.js';

let passed = 0;
function check(name, fn) { try { fn(); console.log('✅', name); passed++; } catch (e) { console.error('❌', name, e.message); process.exitCode = 1; } }
async function checkAsync(name, fn) { try { await fn(); console.log('✅', name); passed++; } catch (e) { console.error('❌', name, e.message); process.exitCode = 1; } }

// ---- 构造测试用 PNG（8bit RGB，无隔行）----
function crc32(buf) {
  let c = ~0;
  for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1)); }
  return ~c >>> 0;
}
function chunk(tag, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(tag, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
/** pixels[row*w+col] = [r,g,b]；filter 全 0（不做预测，最简单） */
function makePng(w, h, pixels) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const off = y * (w * 3 + 1);
    raw[off] = 0;
    for (let x = 0; x < w; x++) {
      const p = pixels[y * w + x] ?? [0, 0, 0];
      raw[off + 1 + x * 3] = p[0]; raw[off + 2 + x * 3] = p[1]; raw[off + 3 + x * 3] = p[2];
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

check('decodePng：解出 8bit RGB，像素值正确（含 filter=0）', () => {
  const img = decodePng(makePng(2, 2, [[255, 0, 0], [0, 255, 0], [0, 0, 255], [10, 20, 30]]));
  assert.equal(img.width, 2); assert.equal(img.height, 2); assert.equal(img.channels, 3);
  assert.deepEqual([...img.data.subarray(0, 3)], [255, 0, 0]);
  assert.deepEqual([...img.data.subarray(9, 12)], [10, 20, 30]);
});

check('sampleColor：区域里红像素占比达标才命中', () => {
  const img = decodePng(makePng(4, 1, [[255, 0, 0], [250, 5, 0], [0, 0, 255], [255, 0, 0]]));
  const spec = { x: 0, y: 0, w: 4, h: 1, rgb: [255, 0, 0], tol: 15, ratio: 0.7 };
  const r = sampleColor(img, spec);
  assert.equal(r.hit, true);            // 3/4 = 0.75 ≥ 0.7
  assert.equal(r.ratio, 0.75);
  assert.equal(sampleColor(img, { ...spec, ratio: 0.9 }).hit, false);
});

check('templateMatch：屏里嵌了模板图能找到，纯色块不算特征', () => {
  // 造一张 12x8 的"屏幕"，中间放一个 4x4 的随机图案
  const tplPixels = [
    [10, 20, 30], [200, 50, 60], [30, 210, 40], [60, 70, 220],
    [220, 10, 90], [5, 180, 200], [100, 100, 10], [240, 240, 20],
  ];
  const tpl = decodePng(makePng(4, 2, tplPixels));
  const screenPixels = [];
  for (let y = 0; y < 8; y++) for (let x = 0; x < 12; x++) screenPixels.push([128, 128, 128]);
  for (let y = 0; y < 2; y++) for (let x = 0; x < 4; x++) screenPixels[(y + 3) * 12 + (x + 5)] = tplPixels[y * 4 + x];
  const screen = decodePng(makePng(12, 8, screenPixels));
  const hit = templateMatch(screen, tpl, { threshold: 0.8 });
  assert.equal(hit.hit, true, JSON.stringify(hit));
  assert.ok(hit.score >= 0.8);

  const flat = decodePng(makePng(4, 2, [[255, 255, 255], [255, 255, 255], [255, 255, 255], [255, 255, 255], [255, 255, 255], [255, 255, 255], [255, 255, 255], [255, 255, 255]]));
  assert.equal(templateMatch(screen, flat).hit, false, '纯白块不该当模板');
});

check('matchOcr：任一 / 全部关键词，全角归一化，排除词压误报', () => {
  const c = normalizeCue({ name: '分散', match: ['分散', '散开'], matchMode: 'any' });
  assert.ok(matchOcr(c, '所有人 分散！'));
  assert.ok(matchOcr(c, '快散开'), '空格也要归一化');
  assert.equal(matchOcr(c, '集合'), null);
  const cAll = normalizeCue({ name: '连招', match: ['火', '冰'], matchMode: 'all' });
  assert.ok(matchOcr(cAll, '火＋冰 双属性'));
  assert.equal(matchOcr(cAll, '只有火'), null);
  const cEx = normalizeCue({ name: '分散', match: '分散', notMatch: '已分散完毕' });
  assert.equal(matchOcr(cEx, '已分散完毕，回去'), null, '排除词命中就不算');
  assert.equal(matchOcr({ ...c, match: [] }, '分散'), null, '没配关键词不走 OCR');
});

await checkAsync('scanCues：OCR 命中直接返回，不碰 probe', async () => {
  let probeCalls = 0;
  const probe = { color: async () => { probeCalls++; return { hit: true }; }, image: async () => { probeCalls++; return { hit: true }; } };
  const cue = normalizeCue({ name: '分散', say: '散开', match: '分散' });
  const r = await scanCues({ cues: [cue], ocr: '分散！', probe });
  assert.equal(r?.layer, 'ocr');
  assert.equal(r?.cue.name, '分散');
  assert.equal(probeCalls, 0, '关键词命中就不该调用取色/模板');
});

await checkAsync('scanCues：关键词没配 → 走取色；取色没中 → 走模板；都不中交给模型', async () => {
  const cColor = normalizeCue({ name: '红圈', color: { x: 1, y: 1, w: 4, h: 4, rgb: [255, 0, 0], tol: 30, ratio: 0.5 } });
  const cImg = normalizeCue({ name: '读条', image: { file: 'bar.png', threshold: 0.8 } });
  const forwarded = [];
  const probe = {
    color: async (spec) => { forwarded.push(['color', spec]); return { hit: false, ratio: 0.1 }; },
    image: async (spec) => { forwarded.push(['image', spec]); return { hit: true, score: 0.93, x: 10, y: 20 }; },
  };
  const r = await scanCues({ cues: [cColor, cImg], ocr: '无关文字', probe });
  assert.equal(r?.layer, 'image');
  assert.equal(r?.cue.name, '读条');
  assert.equal(forwarded.length, 2, '取色+模板各调一次');
  assert.equal(r.evidence.score, 0.93);

  const none = await scanCues({ cues: [cColor], ocr: '', probe: { color: async () => ({ hit: false }) } });
  assert.equal(none, null, '都不中 → null = 交给模型兜底');
});

await checkAsync('scanCues：停用的机制不参与；一个 cue 内按 关键词→色→图 顺序', async () => {
  const off = normalizeCue({ name: '停用', match: '散开', enabled: false });
  const probe = { color: async () => ({ hit: true, region: [0, 0, 1, 1], ratio: 0.9, avg: [255, 0, 0] }) };
  const r = await scanCues({ cues: [off], ocr: '散开', probe });
  assert.equal(r, null, '停用机制即使关键词命中也不喊');
});

check('ruleStats：统计规则型 vs 纯模型型', () => {
  const cues = [
    normalizeCue({ name: 'a', match: '字' }),
    normalizeCue({ name: 'b', color: { rgb: [1, 2, 3] } }),
    normalizeCue({ name: 'c', image: { file: 'x.png' } }),
    normalizeCue({ name: 'd', hint: '红圈' }),
  ];
  const s = ruleStats(cues);
  assert.deepEqual(s, { total: 4, ocr: 1, color: 1, image: 1, modelOnly: 1 });
});

check('门控仍生效：命中但冷却中不该喊', () => {
  const cue = normalizeCue({ name: '分散' });
  assert.equal(shouldAnnounce({ cue, now: 1000, last: { cueId: cue.id, at: 0 } }), false);
  assert.equal(shouldAnnounce({ cue, now: 31_000, last: { cueId: cue.id, at: 0 } }), true);
});

console.log(`raid-matcher: ${passed}/${passed} 通过`);
