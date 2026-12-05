// 故障注入证据一键跑：依次跑各套注入测试，汇总 JSON + 每套原始输出
import { spawn } from 'node:child_process';
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const root = process.cwd();
const date = new Date().toISOString().slice(0, 10);
const evidenceDir = path.join('docs', 'evidence', date);
await mkdir(evidenceDir, { recursive: true });

const cases = [
  ['test:contract', 'test/contract.mjs'],
  ['test:gate1', 'test/gate1.test.mjs'],
  ['test:tools', 'test/tools.test.mjs'],
  ['test:audit', 'test/audit.test.mjs'],
  ['test:v2', 'test/v2.test.mjs'],
  ['test:crash', 'test/crash.test.mjs'],
  ['test:qq', 'test/qq.test.mjs'],
  ['test:ack', 'test/ack.test.mjs'],
  ['test:lifecycle', 'test/lifecycle.test.mjs'],
  ['test:diag', 'test/diag.test.mjs'],
  ['test:history', 'test/history.test.mjs'],
  ['test:openai', 'test/openai.test.mjs'],
  ['test:resend', 'test/resend.test.mjs'],
  ['test:fuse', 'test/fuse.test.mjs'],
  ['test:dual', 'test/dual.test.mjs'],
  ['test:toolpolicy', 'test/toolpolicy.test.mjs'],
];

const run = (file) => new Promise((resolve) => {
  const p = spawn(process.execPath, [path.join(root, file)], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', (c) => { out += c.toString('utf8'); });
  p.stderr.on('data', (c) => { out += c.toString('utf8'); });
  const timer = setTimeout(() => { try { p.kill(); } catch { /* 已退 */ } resolve({ code: 'timeout', out }); }, 180000);
  p.on('exit', (code) => { clearTimeout(timer); resolve({ code, out }); });
});

const results = [];
for (const [name, file] of cases) {
  const r = await run(file);
  const m = /(\d+)\/(\d+) 通过/.exec(r.out);
  const passed = m ? Number(m[1]) : null;
  const total = m ? Number(m[2]) : null;
  const ok = r.code === 0 && passed === total;
  results.push({ case: name, ok, passed, total, exit: r.code, log: path.join(evidenceDir, `${name.replace(':', '-')}.log`) });
  await writeFile(path.join(evidenceDir, `${name.replace(':', '-')}.log`), r.out, 'utf8');
  console.log(`${ok ? '✅' : '❌'} ${name} ${passed ?? '?'}/${total ?? '?'}`);
}

const summary = { ts: new Date().toISOString(), cases: results, ok: results.every((x) => x.ok) };
await writeFile(path.join(evidenceDir, 'summary.json'), JSON.stringify(summary, null, 2), 'utf8');
console.log(`\n${results.filter((x) => x.ok).length}/${results.length} 套通过 → ${evidenceDir}`);
process.exit(summary.ok ? 0 : 1);
