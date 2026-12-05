// PCM → WAV 编码（语音转文字用）
//
// AudioSource 给的是 16k/mono Int16Array 帧；本机 faster-whisper 吃 WAV。
// 以前这条路要先落临时文件再转，现在直接在渲染内存里拼成标准 44 字节头 WAV，
// 走 asr:transcribe 一次 IPC 送过去，不落磁盘、不改中枢动作状态机。
//
// 纯函数、无副作用：Node 里可直接 require 单测，浏览器挂 window.PcmWav。
(function (root) {
  'use strict';

  const SAMPLE_RATE = 16000;
  const CHANNELS = 1;
  const BITS = 16;
  const BYTES_PER_SAMPLE = BITS / 8;

  /** Int16Array 帧数组 → 标准 PCM WAV ArrayBuffer。空帧直接报错，不编造静音。 */
  function encodeWav(frames) {
    const list = Array.isArray(frames) ? frames : [frames];
    let total = 0;
    for (const f of list) total += f?.length ?? 0;
    if (!total) throw new Error('没有音频帧');

    const dataBytes = total * CHANNELS * BYTES_PER_SAMPLE;
    const buf = new ArrayBuffer(44 + dataBytes);
    const v = new DataView(buf);
    const ascii = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };

    ascii(0, 'RIFF');       v.setUint32(4, 36 + dataBytes, true);
    ascii(8, 'WAVE');       ascii(12, 'fmt ');
    v.setUint32(16, 16, true);                       // fmt chunk 长度
    v.setUint16(20, 1, true);                        // PCM（非压缩）
    v.setUint16(22, CHANNELS, true);
    v.setUint32(24, SAMPLE_RATE, true);
    v.setUint32(28, SAMPLE_RATE * CHANNELS * BYTES_PER_SAMPLE, true);  // byte rate
    v.setUint16(32, CHANNELS * BYTES_PER_SAMPLE, true);                // block align
    v.setUint16(34, BITS, true);
    ascii(36, 'data');      v.setUint32(40, dataBytes, true);

    let off = 44;
    for (const f of list) {
      if (!f) continue;
      for (let i = 0; i < f.length; i++) { v.setInt16(off, f[i], true); off += 2; }
    }
    return buf;
  }

  /** Int16Array 帧数组 → 裸 PCM ArrayBuffer（真流式 ASR 逐帧喂，不需要 WAV 头）。 */
  function encodePcm(frames) {
    const list = Array.isArray(frames) ? frames : [frames];
    let total = 0;
    for (const f of list) total += f?.length ?? 0;
    if (!total) throw new Error('没有音频帧');
    const buf = new ArrayBuffer(total * BYTES_PER_SAMPLE);
    const v = new DataView(buf);
    let off = 0;
    for (const f of list) {
      if (!f) continue;
      for (let i = 0; i < f.length; i++) { v.setInt16(off, f[i], true); off += 2; }
    }
    return buf;
  }

  /** Int16Array 帧数组 → 裸 PCM base64（给流式 ASR 的 feed 命令）。 */
  function toPcmBase64(frames) { return toBase64(encodePcm(frames)); }

  /** ArrayBuffer → base64。分块避免长字符串把 btoa 的栈打爆。 */
  function toBase64(buf) {
    const bytes = new Uint8Array(buf);
    let bin = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    if (typeof btoa === 'function') return btoa(bin);
    return Buffer.from(bytes).toString('base64');
  }

  const api = Object.freeze({ SAMPLE_RATE, CHANNELS, BITS, encodeWav, encodePcm, toBase64, toPcmBase64 });
  root.PcmWav = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
