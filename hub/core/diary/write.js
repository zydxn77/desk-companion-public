// 她写日记（2026-11-21）：原来只有 DSH 那边的插件写，插件停了日记就断在 11-11。
// 这一层让桌面灵溪自己写：把当天几副身体（桌面 / QQ / DSH / 记下的事）的材料摆在一起，
// 交给模型写成一篇，落成 灵溪/日记/YYYY-MM-DD.txt。
//
// 三条底线：
//   1. **只用当天真实发生过的话当材料**，材料里没有的不许编（提示词里写死）；
//   2. 同一天只写一次，已有就不再覆盖（她的日记不是可重刷的报表）；
//   3. 失败静默：写不出来只记日志，绝不影响对话。

import { readFile, writeFile, mkdir, access } from 'node:fs/promises';
import path from 'node:path';

export { dateKey } from './sources.js';

// 兼容旧调用：从 chat.jsonl 取当天桌面渠道
export async function collectDayLines({ logPath, day, channel = 'desktop', maxLines = 120, maxChars = 4000 } = {}) {
  const { collectChat } = await import('./sources.js');
  return collectChat({ logPath, day, channels: [channel], maxLines, maxChars });
}

export function buildPrompt({ day, sections = {} }) {
  const parts = [`日期：${day}`, '下面是我今天在各个地方说过的话（可能不全）：'];
  const add = (title, arr) => {
    if (Array.isArray(arr) && arr.length) parts.push('', `【${title}】`, ...arr);
  };
  add('桌面上', sections.desktop);
  add('QQ 上', sections.qq);
  add('DSH 里', sections.dsh);
  add('当天记下的事', sections.memory);
  if (parts.length === 2) parts.push('（今天没说什么话）');
  parts.push(
    '',
    '写今天的日记，两段，严格按这个格式：',
    '—— 今天 ——',
    '（今天发生了什么，只写材料里出现过的事，没提的一律不许编）',
    '—— 想对他说什么 ——',
    '（我此刻想对他说的两三句，第一人称）',
    '总共不超过 400 字。不要写日期以外的标题，不要写「作为 AI」，不要解释格式。',
  );
  return parts.join('\n');
}

export function makeDiaryWriter({
  dir,
  generate,
  log = () => {},
  maxChars = 400,
  now = () => Date.now(),
} = {}) {
  async function exists(day) {
    try { await access(path.join(dir, `${day}.txt`)); return true; } catch { return false; }
  }

  async function write({ day = new Date(Number(now())), sections = {}, lines = [], force = false } = {}) {
    if (!dir) throw new Error('日记目录没配');
    const key = typeof day === 'string' ? day : dateKeyOf(day);
    if (!force && await exists(key)) return { ok: false, skipped: 'already', day: key };
    const merged = { ...sections };
    if ((!merged.desktop || !merged.desktop.length) && lines.length) merged.desktop = lines;
    const material = ['desktop', 'qq', 'dsh', 'memory'].reduce((n, k) => n + (merged[k]?.length ?? 0), 0);
    const text = String(await generate({
      system: '你是灵溪，用第一人称写今天的日记。只写材料里出现的事，没提的不许编。句子短，口吻清冷。',
      prompt: buildPrompt({ day: key, sections: merged }),
      maxTokens: 700,
    })).trim();
    if (!text) return { ok: false, skipped: 'empty' };
    const body = `${key} 灵溪的日记\n\n${text.slice(0, maxChars * 3)}\n`;
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `${key}.txt`);
    await writeFile(file, body, 'utf8');
    log('info', `日记写好了：${key}（材料 ${material} 条）`);
    return { ok: true, day: key, file, chars: body.length, material };
  }

  return { write, exists, dir };
}

function dateKeyOf(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export default makeDiaryWriter;
