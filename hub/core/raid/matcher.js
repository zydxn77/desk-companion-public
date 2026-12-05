// DBM 式三层检测引擎 —— 「检测到了再语音提醒」（2026-11-25）
//
// 判定顺序（确定性优先，模型垫底）：
//   1) OCR 关键词：屏幕文字命中 cue.match → 直接喊
//   2) 取色：指定区域接近目标色的像素占比达标 → 直接喊
//   3) 模板：全屏找图相似度达标 → 直接喊
//   4) 以上都不中 → 调用方再走大模型看一眼（老路径，buildJudgePrompt）
//
// 本文件只做判定，不碰 IO / 中枢 / TTS：
//   - 像素读取通过 probe.color(spec) / probe.image(spec) 注入（返回 sampleColor/templateMatch 的结果）
//   - 门控仍复用 index.js 的 shouldAnnounce，由调用方组合
// 好处：关键词路径零依赖、零延迟、零 token；只有拿不准才花钱问模型。

// 字段规范化在 index.js 的 normalizeCue 里（单一真相源），这里只做判定。

const normText = (s) => String(s ?? '')
  .replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)) // 全角转半角
  .replace(/[\s,，、|/]+/g, '')
  .toLowerCase();

/** 第 1 层：OCR 关键词命中（纯函数）。 */
export function matchOcr(cue, ocr) {
  const words = Array.isArray(cue?.match) ? cue.match.map(normText).filter(Boolean) : [];
  if (!words.length) return null;
  const text = normText(ocr);
  if (!text) return null;
  const excludes = (cue.notMatch ?? []).map(normText).filter(Boolean);
  if (excludes.some((w) => text.includes(w))) return null;
  const hits = words.filter((w) => text.includes(w));
  const ok = cue.matchMode === 'all' ? hits.length === words.length : hits.length > 0;
  return ok ? { layer: 'ocr', matched: hits, text: String(ocr).slice(0, 200) } : null;
}

/**
 * 三层扫描：按 cue 顺序，每条依次试 OCR → 取色 → 模板，返回第一个命中。
 * probe = { color?: async(spec)=>sampleColor结果, image?: async(spec)=>templateMatch结果 }
 * 返回 { cue, layer, evidence } 或 null（null = 规则没命中，交给模型兜底）。
 */
export async function scanCues({ cues = [], ocr = '', probe = {}, now = Date.now() } = {}) {
  const list = (Array.isArray(cues) ? cues : []).filter((c) => c && c.enabled !== false);
  if (!list.length) return null;
  for (const cue of list) {
    // 1) OCR 关键词 —— 最常见，也最快
    const ocrHit = matchOcr(cue, ocr);
    if (ocrHit) return { cue, layer: 'ocr', evidence: ocrHit };

    // 2) 区域取色
    if (cue.color && typeof probe.color === 'function') {
      try {
        const r = await probe.color(cue.color);
        if (r?.hit) return { cue, layer: 'color', evidence: { region: r.region, ratio: r.ratio, avg: r.avg } };
      } catch { /* 取色失败不误报，继续下一条 */ }
    }

    // 3) 模板比对
    if (cue.image && typeof probe.image === 'function') {
      try {
        const r = await probe.image(cue.image);
        if (r?.hit) return { cue, layer: 'image', evidence: { file: cue.image.file, score: r.score, x: r.x, y: r.y } };
      } catch { /* 同上 */ }
    }
  }
  void now;
  return null;
}

/** 档案里有多少条是「规则型」（能走确定性检测），给 view/文档提示用。 */
export function ruleStats(cues = []) {
  const list = Array.isArray(cues) ? cues : [];
  return {
    total: list.length,
    ocr: list.filter((c) => (c.match ?? []).length).length,
    color: list.filter((c) => c.color).length,
    image: list.filter((c) => c.image).length,
    modelOnly: list.filter((c) => !(c.match ?? []).length && !c.color && !c.image).length,
  };
}
