// 对话里的「提醒我…」→ 桌面便笺闹钟的落库桥（2026-12-03）
//
// 背景：QQ 说「晚上11.58提醒我抢东西」以前只产出聊天文本，没有任何一步落库，
// 所以她嘴上答应了、到点却不响。这里在本地做一层轻量识别：
//   1. 必须有提醒意图（提醒/记得/叫我/别忘/闹钟/到点）
//   2. parseDue 必须能解析出具体时间（中文写法或 @HH:MM）
//   3. 写成规范行 `抢东西 @23:58` 丢进 data/reminders/inbox.jsonl
//      —— 中枢已有的 inbox 轮询会转成便笺，20 秒扫描到点播报。
//
// 为什么走 inbox 而不是直接 memos.add：这正是「别的进程让桌面记提醒」的既有契约，
// 归档、失败隔离、重试那套都现成；也让这个桥保持纯函数式、不依赖 MemoStore 实例。

import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { parseDue } from '../../memos.js';

const REMIND_INTENT = /(提醒|记得|叫我|别忘|闹钟|到点)/;
const DEDUPE_MS = 60_000;
const seen = new Map();

function dedupe(text, hhmm, repeat, now) {
  const key = `${text}|${hhmm}|${repeat ?? ''}`;
  const last = seen.get(key);
  if (last && now.getTime() - last < DEDUPE_MS) return false;
  seen.set(key, now.getTime());
  if (seen.size > 300) {
    for (const [k, t] of seen) if (now.getTime() - t > DEDUPE_MS) seen.delete(k);
  }
  return true;
}

/**
 * 从一句用户的话里抓提醒意图。没有匹配返回 null（不写文件、不改聊天）。
 * 返回值是 Promise<{line, text, hhmm, repeat, file} | null>，永不 reject。
 */
export function captureReminderFromChat(text, { dataDir = null, file = null, now = new Date(), log = null } = {}) {
  const raw = String(text ?? '').trim();
  if (!raw || raw.length > 300 || !REMIND_INTENT.test(raw)) return null;

  const due = parseDue(raw, now);
  if (due?.kind !== 'time' || !due.hhmm || !due.dueAt) return null;
  if (!dedupe(due.text, due.hhmm, due.repeat, now)) return null;

  const target = file ?? (dataDir ? path.join(dataDir, 'reminders', 'inbox.jsonl') : null);
  if (!target) return null;

  const line = `${due.text} @${due.repeat === 'daily' ? '每天' : ''}${due.hhmm}`;
  return (async () => {
    try {
      await mkdir(path.dirname(target), { recursive: true });
      await appendFile(target, `${line}\n`, 'utf8');
      return { line, text: due.text, hhmm: due.hhmm, repeat: due.repeat ?? null, file: target };
    } catch (err) {
      log?.write?.('warn', 'reminders', `对话提醒没记上：${String(err?.message ?? err)}`);
      return null;
    }
  })();
}

export default captureReminderFromChat;
