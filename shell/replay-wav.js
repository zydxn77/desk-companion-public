// 历史回放的整句拼装（2026-12-04）。
//
// 合成时为了首块快出声，GSV-Lite 把一句切成 ~10 块 wav；回放时不需要「流式」，
// 把同一次发声的块直接拼成整句，只发一次 IPC、只解码一次、一次播完。
// 纯函数，Node 下可直接单测；格式对不上就返回 null，调用方退回逐块播（不冒险改变音色）。
const HEADER = 44;

export function readWavInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < HEADER) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  if (buf.toString('ascii', 12, 16) !== 'fmt ') return null;
  const fmtLen = buf.readUInt32LE(16);
  if (fmtLen < 16 || buf.length < 20 + fmtLen) return null;
  const format = buf.readUInt16LE(20);
  const channels = buf.readUInt16LE(22);
  const sampleRate = buf.readUInt32LE(24);
  const bits = buf.readUInt16LE(34);
  // 只认标准 44 字节布局（本项目 GSVI 流式块就是它写的；额外 chunk 不冒险解析）
  if (buf.toString('ascii', 36, 40) !== 'data') return null;
  const dataLen = buf.readUInt32LE(40);
  if (format !== 1 || bits !== 16 || channels < 1 || !sampleRate) return null;
  if (HEADER + dataLen > buf.length) return null;
  return { channels, sampleRate, bits, data: buf.subarray(HEADER, HEADER + dataLen) };
}

/** 同格式 wav 块 → 一个整句 wav；只有一块就原样返回，拼不了返回 null。 */
export function concatWavBuffers(buffers) {
  const list = Array.isArray(buffers) ? buffers : [buffers];
  if (!list.length) return null;
  if (list.length === 1) return Buffer.isBuffer(list[0]) ? list[0] : null;

  const infos = list.map(readWavInfo);
  if (infos.some((x) => !x)) return null;
  const a = infos[0];
  if (!infos.every((x) => x.channels === a.channels && x.sampleRate === a.sampleRate && x.bits === a.bits)) return null;
  const total = infos.reduce((s, x) => s + x.data.length, 0);
  if (!total) return null;

  const out = Buffer.alloc(HEADER + total);
  const bytesPerSample = a.bits / 8;
  const blockAlign = a.channels * bytesPerSample;
  out.write('RIFF', 0, 'ascii'); out.writeUInt32LE(36 + total, 4);
  out.write('WAVE', 8, 'ascii'); out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20);
  out.writeUInt16LE(a.channels, 22); out.writeUInt32LE(a.sampleRate, 24);
  out.writeUInt32LE(a.sampleRate * blockAlign, 28);
  out.writeUInt16LE(blockAlign, 32); out.writeUInt16LE(a.bits, 34);
  out.write('data', 36, 'ascii'); out.writeUInt32LE(total, 40);
  let off = HEADER;
  for (const x of infos) { x.data.copy(out, off); off += x.data.length; }
  return out;
}
