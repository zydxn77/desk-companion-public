// 求助信息（脱敏诊断）—— 借工作台 diag 的思路：出问题时一键复制，不用手抄。
//
// 只收「排错真需要」的：版本、适配器状态、最近事件序号、最近错误。
// **key / token / 个人路径一律打码**，因为这段会被贴到聊天里。

import { spawn } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';

function version() {
  try { return JSON.parse(readFileSync('package.json', 'utf8')).version ?? '0.0.0'; } catch { return '?'; }
}

export function redact(text) {
  return String(text)
    .replace(/sk-[A-Za-z0-9_-]{10,}/g, 'sk-***')
    .replace(/("token"\s*:\s*")[^"]+(")/gi, '$1***$2')
    .replace(/[A-Za-z]:\\\\Users\\\\[^\\\s]+/gi, '<user>')
    .replace(/[A-Za-z]:\\\\Users\\\\[^\\\s]+/g, '<user>')
    .replace(/[A-Za-z]:\\Users\\[^\\\s]+/g, '<user>');
}

export async function buildDiag({ registry, bus, log, memos, dataDir = 'data' }) {
  const lines = [];
  lines.push(`desk-companion 诊断 ${new Date().toISOString()}`);
  lines.push(`版本 ${version()} · node ${process.version} · pid ${process.pid} · ${process.platform}`);

  lines.push('');
  lines.push('== 适配器 ==');
  const list = registry.capabilities?.() ?? [];
  for (const a of Array.isArray(list) ? list : []) {
    lines.push(`- ${a.id}: ${a.status}${a.error ? ` (${a.error})` : ''} · ${(a.actions ?? []).length} 个动作`);
  }

  lines.push('');
  lines.push('== 最近事件序号 ==');
  lines.push(JSON.stringify(bus.seqMap?.() ?? {}));

  lines.push('');
  lines.push('== 便笺 ==');
  lines.push(`${memos?.list?.().length ?? 0} 条`);

  // Gate 6：最近 5 条动作（只看状态，不喂命令细节）
  try {
    const f = path.join(dataDir, 'actions.jsonl');
    if (existsSync(f)) {
      const rows = readFileSync(f, 'utf8').split('\n').filter(Boolean).slice(-200)
        .map((x) => { try { return JSON.parse(x); } catch { return null; } }).filter(Boolean).slice(-5);
      lines.push('', '== 最近动作 ==');
      for (const r of rows) lines.push(`- ${String(r.ts ?? '').slice(11, 19)} ${r.id} state=${r.state} origin=${r.origin ?? '-'} cid=${String(r.correlationId).slice(0, 8)} params=${String(r.params ?? '-').slice(0, 60)} decision=${r.decision ?? '-'}${r.error ? ' error=' + String(r.error).slice(0, 80) : ''}`);

      // §7.3：六问自查（拿最后一条动作回答，别让他自己拼）
      const last = rows.at(-1);
      if (last) {
        lines.push('', '== 六问 ==');
        lines.push(`1) 谁触发：origin=${last.origin ?? '-'}（shell / brain / hub）`);
        lines.push(`2) 执行了什么：${String(last.params ?? '-').slice(0, 160)}`);
        lines.push(`3) 为什么允许/拒绝：decision=${last.decision ?? '-'}${last.error ? '（' + String(last.error).slice(0, 80) + '）' : ''}`);
        lines.push(`4) 是否真执行：state=${last.state}`);
        lines.push('5) 是否重试/重放：不自动重试；同 cid 相同内容不重跑、不同内容拒绝（见审计）');
        lines.push(`6) 终态与失败原因：${last.state}${last.error ? ' / ' + String(last.error).slice(0, 120) : '（无错误）'}`);
      }
    }
  } catch { /* 没记录就算了 */ }

  const errs = log?.recentErrors?.(3) ?? [];
  if (errs.length) {
    lines.push('', '== 最近错误 ==');
    for (const e of errs) lines.push(`- ${String(e.ts ?? '').slice(11, 19)} ${e.level} ${e.source}: ${String(e.msg ?? '').slice(0, 120)}`);
  }

  const text = redact(lines.join('\n'));
  return text;
}

export async function copyToClipboard(text) {
  const dir = await mkdtemp(path.join(tmpdir(), 'desk-diag-'));
  const file = path.join(dir, 'diag.txt');
  try {
    await writeFile(file, text, 'utf8');
    await new Promise((resolve, reject) => {
      const ps = spawn('powershell.exe', ['-NoProfile', '-Command', `Get-Content -Raw -Encoding UTF8 '${file.replace(/'/g, "''")}' | Set-Clipboard`], { windowsHide: true });
      ps.on('error', reject);
      ps.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`Set-Clipboard 退出 ${code}`))));
    });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
