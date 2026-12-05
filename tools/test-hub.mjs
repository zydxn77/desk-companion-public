// 测试用中枢启动器：node tools/test-hub.mjs <config.json>
// 打印 "PORT <端口>"，保持运行，stdin 关闭即退。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHub } from '../hub/index.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'));

const hub = await createHub({
  dataDir: cfg.dataDir,
  adaptersDir: cfg.adaptersDir ?? path.join(root, 'hub', 'adapters'),
  port: 0,
  token: 't',
  skipLock: true,
  exitOnShutdown: false,
  config: cfg.config ?? { adapters: {} },
});

console.log('PORT ' + hub.port);
console.log('OPENAI ' + (hub.openaiPort ?? ''));
console.log('READY ' + hub.port + ' ' + (hub.openaiPort ?? 0));
process.stdin.resume();
process.stdin.on('end', async () => { try { await hub.shutdown(0, 'stdin-end'); } catch { /* 忽略 */ } process.exit(0); });
