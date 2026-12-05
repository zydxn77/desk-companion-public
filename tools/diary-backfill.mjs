// 补写日记（2026-11-21）：把缺的那些天，用当天真实材料补上
//
//   node tools/diary-backfill.mjs --dry                 # 只看每天有多少材料
//   node tools/diary-backfill.mjs                        # 缺哪写哪（已有就不动）
//   node tools/diary-backfill.mjs --from 2026-11-12 --to 2026-11-20
//   node tools/diary-backfill.mjs --force                # 覆盖已存在的（慎用）
//
// 材料来源与运行时的日记一致：桌面/QQ 的 chat*.jsonl、DSH 会话、当天记下的记忆。
// 唯一的区别是它直接调模型，不经过中枢进程（补历史时不打扰正在跑的她）。

import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProvider } from '../hub/model/index.js';
import { makeDiaryWriter } from '../hub/core/diary/write.js';
import { collectChat, collectDsh, collectMemory, dateKey } from '../hub/core/diary/sources.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const dry = args.includes('--dry');
const force = args.includes('--force');
const from = arg('from', '2026-11-12');
const to = arg('to', '2026-11-20');

function daysBetween(a, b) {
  const out = [];
  const start = new Date(`${a}T00:00:00`);
  const end = new Date(`${b}T00:00:00`);
  for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) out.push(dateKey(new Date(d)));
  return out;
}

async function loadConfig() {
  return JSON.parse(await readFile(path.join(ROOT, 'config', 'hub.json'), 'utf8'));
}

async function chatLogs() {
  const dir = path.join(ROOT, 'data', 'brain');
  let names = [];
  try { names = await readdir(dir); } catch { return []; }
  return names.filter((n) => /^chat.*\.jsonl$/.test(n)).sort().map((n) => path.join(dir, n));
}

async function main() {
  const cfg = await loadConfig();
  const brain = cfg.adapters?.brain?.config ?? {};
  const dir = cfg.diary?.dir;
  if (!dir) throw new Error('config.diary.dir 没配');

  let apiKey = '';
  if (brain.apiKeyFile) {
    try { apiKey = (await readFile(path.resolve(ROOT, brain.apiKeyFile), 'utf8')).trim(); } catch { /* 下面会报 */ }
  }
  const provider = dry ? null : createProvider({ ...brain, apiKey });
  const generate = dry
    ? async () => '（dry）'
    : async ({ system, prompt, maxTokens }) => {
      const out = await provider.complete({
        messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: prompt }],
        model: brain.model,
        temperature: 0.8,
        maxTokens,
        timeoutMs: 120_000,
      });
      return String(out?.text ?? '').trim();
    };

  const writer = makeDiaryWriter({ dir, generate, log: (l, m) => console.log(`[${l}] ${m}`) });
  const logs = await chatLogs();
  console.log(`材料日志 ${logs.length} 份 | 目标 ${from} → ${to}${dry ? '（dry）' : ''}`);

  for (const day of daysBetween(from, to)) {
    const chat = await collectChat({ logPaths: logs, day, channels: ['desktop', 'qq'] });
    const desktop = chat.filter((l) => true).slice(0, 40);
    const dsh = await collectDsh({ sessionsRoot: path.join(process.env.USERPROFILE ?? '', '.dsh', 'sessions'), day });
    const memory = await collectMemory({
      memoryPath: path.join(ROOT, 'data', 'brain', 'memory.jsonl'),
      dshMemoryPath: path.join(process.env.USERPROFILE ?? '', '.dsh', 'memory', '长期记忆.md'),
      day,
    });
    const total = desktop.length + dsh.length + memory.length;
    const exists = await writer.exists(day);
    if (total < 3) { console.log(`${day}  材料 ${total} 条 → 跳过（太少）`); continue; }
    if (exists && !force) { console.log(`${day}  材料 ${total} 条 → 已有，跳过`); continue; }
    if (dry) { console.log(`${day}  材料 ${total} 条（桌面 ${desktop.length} / DSH ${dsh.length} / 记忆 ${memory.length}）→ 会写`); continue; }
    const r = await writer.write({ day, sections: { desktop, qq: [], dsh, memory }, force });
    console.log(`${day}  材料 ${total} 条 → ${r.ok ? `写好（${r.chars} 字）` : `跳过：${r.skipped ?? r.error}`}`);
  }
}

main().catch((err) => { console.error(String(err?.stack ?? err)); process.exit(1); });
