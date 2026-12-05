// 把 windows-mcp 服务器原子地合入 config/hub.json（幂等）
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const p = path.join(root, 'config', 'hub.json');
const cfg = JSON.parse(await readFile(p, 'utf8'));
if (cfg.mcp?.servers?.some((s) => s.name === 'windows-mcp')) {
  console.log('windows-mcp 已存在，跳过');
  process.exit(0);
}
const base = 'I:/desk-companion/vendor/windows-computer-use-pro';
cfg.mcp ??= { servers: [] };
cfg.mcp.servers.push({
  name: 'windows-mcp',
  command: `${base}/.venv/Scripts/python.exe`,
  args: [
    `${base}/server/enhanced_server.py`,
    'serve', '--no-control', '--exclude-tools',
    'PowerShell,FileSystem,Registry,Clipboard,Process,Scrape,Notification',
  ],
  env: {
    ANONYMIZED_TELEMETRY: 'false',
    WINDOWS_MCP_MERGE_WORD_NODES: '1',
    WINDOWS_MCP_MAX_TREE_ELEMENTS: '600',
    WINDOWS_MCP_MAX_IMAGE_WIDTH: '2560',
    WINDOWS_MCP_MAX_IMAGE_HEIGHT: '1440',
    WINDOWS_MCP_EXCLUDE_PROCESSES: 'electron.exe',
    PYTHONUTF8: '1',
  },
  requestTimeoutMs: 90000,
});
await writeFile(p, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
console.log('已加入 windows-mcp；现有服务器：' + cfg.mcp.servers.map((s) => s.name).join(', '));
