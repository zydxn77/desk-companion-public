// 字幕正文的切句（2026-11-17 从 tools/cog-extract.mjs 提出来，给抽取器与候选器共用）。
//
// 两条现实：
//   1. ASR 正文常常一逗到底，没有句号；
//   2. 30 秒一条的 SRT 不是语义句，锚证据要按句子定位，不能按时间轴。
// 所以先按句末标点切；超长句再按逗号/顿号切成 ≤ 90 字的片段，最后把过短的碎片并回去。

export function splitSentences(text) {
  const rough = String(text).split(/(?<=[。？！?!])/).map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const p of rough) {
    if (p.length <= 90) { out.push(p); continue; }
    let buf = '';
    for (const seg of p.split(/(?<=[,，、;；])/)) {
      if ((buf + seg).length > 90 && buf) { out.push(buf.trim()); buf = ''; }
      buf += seg;
    }
    if (buf.trim()) out.push(buf.trim());
  }
  const merged = [];
  for (const p of out) {
    if (merged.length && p.length < 6) merged[merged.length - 1] += p;
    else merged.push(p);
  }
  return merged;
}
