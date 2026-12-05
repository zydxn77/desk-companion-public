// 测试用：把按 VIEW 拆开的渲染脚本拼回一份源码字符串。
// 2026-12-04 app.js 拆分后，静态契约断言不该依赖「所有代码都在 app.js 一个文件里」。
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI = path.join(ROOT, 'shell', 'ui');
const FILES = [
  'app.js',
  'app-view-loader.js',
  'app-main.js',
  'app-memory.js',
  'app-ledger.js',
  'app-history.js',
  'app-editor.js',
];

export function readAppSource() {
  return FILES.filter((f) => existsSync(path.join(UI, f)))
    .map((f) => `// ===== ${f} =====\n${readFileSync(path.join(UI, f), 'utf8')}`)
    .join('\n');
}

export default readAppSource;
