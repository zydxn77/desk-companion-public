// 本机环境预提交（2026-11-21）：白名单、目录合并、指纹、输出格式
import { mergeDirs, findTool, fingerprint, formatEnv } from '../hub/core/env/local.js';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w ?? '应成立'); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const dir = await mkdtemp(path.join(tmpdir(), 'env-'));
try {
  await check('目录合并去重（大小写、尾斜杠）', async () => {
    const out = mergeDirs(['C:/A', 'c:/a/', 'C:/B'], ['C:/B', 'C:/C']);
    eq(out, ['C:/A', 'C:/B', 'C:/C']);
  });

  await check('找可执行文件：试 PATHEXT', async () => {
    const a = path.join(dir, 'binA');
    const b = path.join(dir, 'binB');
    await mkdir(a, { recursive: true });
    await mkdir(b, { recursive: true });
    await writeFile(path.join(b, 'git.exe'), 'x');
    const hit = findTool('git', [a, b]);
    ok(hit && hit.file.endsWith('git.exe'), '第二个目录里应找到');
    eq(findTool('nope', [a, b]), null);
  });

  await check('指纹：目录或文件变了就变', async () => {
    const f1 = fingerprint(['C:/A'], [{ name: 'git', file: 'C:/A/git.exe', size: 1, mtimeMs: 100 }]);
    const f2 = fingerprint(['C:/A'], [{ name: 'git', file: 'C:/A/git.exe', size: 1, mtimeMs: 100 }]);
    const f3 = fingerprint(['C:/A'], [{ name: 'git', file: 'C:/A/git.exe', size: 2, mtimeMs: 100 }]);
    const f4 = fingerprint(['C:/B'], [{ name: 'git', file: 'C:/A/git.exe', size: 1, mtimeMs: 100 }]);
    eq(f1, f2);
    ok(f1 !== f3, '文件大小变了指纹要变');
    ok(f1 !== f4, '目录变了指纹要变');
  });

  await check('输出：系统/shell/有/无 四行内', async () => {
    const text = formatEnv({
      os: 'Windows 11 (build 26200)',
      cpu: 'AMD Ryzen 5',
      shell: { pwsh: '7.4.0', ps5: '5.1.26100', bash: true, wsl: ['Ubuntu'] },
      tools: [
        { name: 'git', file: 'g.exe', version: '2.56.0' },
        { name: 'node', file: 'n.exe', version: '24.20.0' },
        { name: 'docker', file: '' },
      ],
    });
    const lines = text.split('\n');
    ok(lines[0].includes('Windows 11') && lines[0].includes('Ryzen'), '第一行是系统与 CPU');
    ok(lines[1].includes('pwsh 7.4.0') && lines[1].includes('WSL: Ubuntu'), '第二行是 shell');
    ok(lines[2].startsWith('有：') && lines[2].includes('git 2.56.0'), '第三行有工具和版本');
    ok(lines[3].startsWith('无：') && lines[3].includes('docker'), '第四行列出没有的');
    ok(text.length < 400, `别太长，实际 ${text.length}`);
  });

  await check('只有系统也能出文本', async () => {
    const text = formatEnv({ os: 'Windows 11', cpu: '', shell: {}, tools: [] });
    ok(text.includes('Windows 11'), '应包含系统');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.error ? '  ' + r.error : ''}`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  await rm(dir, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}
