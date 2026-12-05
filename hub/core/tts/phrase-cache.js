// 常用语音缓存的写入端（2026-11-26）。
// 服务端 hub/tts-server/gsv-lite-server.py 按 hub/tts-server/gsv-lite-phrases.json 预生成短句，
// 命中 /stream 直接放缓存音频（接近 0ms 开口）。这里让模型一句话就能往里加句子，
// 写完通知服务端热重载；服务端也会自己按 mtime 兜底重载，所以通知失败不算失败。
import { readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { drain } from '../http-drain.js';

export const PHRASE_REL = path.join('hub', 'tts-server', 'gsv-lite-phrases.json');
// 50 条约 10MB 内存；服务端启动时每条预生成 1~3s，故 config.gsvi.service.startTimeoutMs 放宽到 300s
export const MAX_PHRASES = 50;
export const MAX_CHARS = 60;

const MOODS = Object.freeze({
  calm: 'calm', '平静': 'calm', '默认': 'calm', '普通': 'calm',
  happy: 'happy', '开心': 'happy', '高兴': 'happy',
  sad: 'sad', '伤心': 'sad', '难过': 'sad', '悲伤': 'sad',
});

export function normalizeMood(v) {
  return MOODS[String(v ?? '').trim()] ?? 'calm';
}

/** 把一句话存进固定句缓存。返回 { ok, text, mood, count, reloaded, ... } */
export async function savePhrase({ root, baseUrl, text, mood }) {
  const clean = String(text ?? '').trim();
  if (!clean) return { ok: false, error: '没有要存的句子' };
  if ([...clean].length > MAX_CHARS) return { ok: false, error: `常用句最多 ${MAX_CHARS} 字` };
  // 只留单行，避免模型把整段回复塞进来把缓存撑爆
  const oneLine = clean.split(/\r?\n/)[0].trim();
  const m = normalizeMood(mood);
  const file = path.join(root, PHRASE_REL);

  let data = { phrases: [] };
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    if (parsed && typeof parsed === 'object') data = parsed;
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      // 配置坏了不要直接覆盖：宁可拒绝，也别把用户之前存的句子洗掉
      return { ok: false, error: `常用语音配置文件读不出来：${String(err?.message ?? err)}` };
    }
  }
  const phrases = Array.isArray(data.phrases) ? data.phrases : [];
  const dup = phrases.find((p) => String(p?.text ?? '').trim() === oneLine && normalizeMood(p?.mood) === m);
  if (dup) return { ok: false, error: `这句（${m}）已经在常用语音里了，不用重复存`, text: oneLine, mood: m, count: phrases.length };
  if (phrases.length >= MAX_PHRASES) {
    return { ok: false, error: `常用语音最多 ${MAX_PHRASES} 条，先去掉几句再存`, count: phrases.length };
  }

  const next = { ...data, phrases: [...phrases, { text: oneLine, mood: m }] };
  const tmp = `${file}.tmp`;
  await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  await rename(tmp, file);

  // 通知常驻服务立刻重建缓存（预生成每条 1~3s）；失败也不回报失败——服务端按 mtime 会兜底重载。
  let reloaded = false;
  let reloadError = '';
  try {
    const url = String(baseUrl ?? 'http://127.0.0.1:9882').replace(/\/+$/, '');
    const res = await fetch(`${url}/cache/reload`, {
      method: 'POST',
      signal: AbortSignal.timeout(120000),
    });
    reloaded = res.ok;
    if (!res.ok) reloadError = `HTTP ${res.status}`;
    await drain(res);   // 只关心状态码：body 必须读完，否则 undici 崩中枢
  } catch (err) {
    reloadError = String(err?.message ?? err);
  }
  return {
    ok: true,
    text: oneLine,
    mood: m,
    count: phrases.length + 1,
    reloaded,
    reloadError,
    text_reply: `存好了：「${oneLine}」（${m}）。下次说这句会直接用缓存开口。${reloaded ? '' : `（服务重载没回话：${reloadError}，它自己会按文件变化重载）`}`,
  };
}
