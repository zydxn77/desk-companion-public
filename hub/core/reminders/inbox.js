// 提醒投递口（2026-11-20）
//
// 为什么要它：DSH 那边的灵溪没有会话就不跑，发不出任何东西；桌面中枢是常驻的。
// 所以「让她到点提醒我」这件事要落到桌面：别的进程往
//   data/reminders/inbox.jsonl
// 里写一行（纯文本，或 {"text":"…"}），中枢下一拍就把它记成便笺——
// 便笺带 @时间 就会到点变成气泡 + 语音。
//
// 处理完用改名归档（.done），不会重复提醒。

import { readFile, rename, access } from 'node:fs/promises';
import path from 'node:path';

export function createReminderInbox({ dir, onText, log = () => {}, pollMs = 5000 } = {}) {
  const file = path.join(dir, 'inbox.jsonl');
  let timer = null;

  async function tick() {
    try { await access(file); } catch { return 0; }
    let raw = '';
    try { raw = await readFile(file, 'utf8'); } catch { return 0; }
    const lines = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (!lines.length) return 0;

    let done = 0;
    for (const line of lines) {
      let text = line;
      try {
        const j = JSON.parse(line);
        text = String(j?.text ?? j?.memo ?? '').trim();
      } catch { /* 纯文本就是整行 */ }
      if (!text) continue;
      try {
        await onText?.(text);
        done += 1;
      } catch (err) {
        log('warn', `提醒没记上：${String(err?.message ?? err)}`);
      }
    }
    try { await rename(file, path.join(dir, `inbox-${Date.now()}.done`)); } catch { /* 归档失败下次再说 */ }
    return done;
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => { tick().catch(() => {}); }, pollMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  return { file, tick, start, stop };
}

export default createReminderInbox;
