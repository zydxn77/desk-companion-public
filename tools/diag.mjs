// 拉一份诊断文本（不起正式中枢，用临时实例读同一份 data/）：
//   node tools/diag.mjs          打印
//   node tools/diag.mjs --clip   复制到剪贴板
import { readFileSync } from 'node:fs';
import { createHub } from '../hub/index.js';
import { buildDiag } from '../hub/diag.js';

const cfg = JSON.parse(readFileSync('config/hub.json', 'utf8'));
cfg.port = 0;                       // 临时实例不抢 8790
cfg.openai = { ...cfg.openai, enabled: false };
const hub = await createHub({ skipLock: true, exitOnShutdown: false, config: cfg });

let text = '';
try {
  text = await buildDiag({ registry: hub.registry, bus: hub.bus, log: hub.log, memos: hub.memos, dataDir: 'data' });
} finally {
  try { await hub.shutdown(0, 'diag'); } catch { /* 已退 */ }
}

console.log(text);
if (process.argv.includes('--clip')) {
  const { execFileSync } = await import('node:child_process');
  execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Set-Clipboard -Value $input'], { input: text });
  console.error('（已复制到剪贴板）');
}
process.exit(0);
