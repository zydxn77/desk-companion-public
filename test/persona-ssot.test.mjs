// 人格规则 SSOT：版本戳 + 风格沿革留档（2026-11-24）
// 把 persona.mjs 与一份最小数据复制到临时目录跑，绝不碰真实人格文件。
import { mkdtemp, mkdir, cp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const eq = (a, b, w) => { if (a !== b) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };
const ok = (c, w) => { if (!c) throw new Error(w ?? '应成立'); };

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = await mkdtemp(path.join(tmpdir(), 'persona-ssot-'));

try {
  // 搭一个隔离的迷你仓库：tools/persona.mjs + data/personality/{current.md} + 一份假 AGENTS
  await mkdir(path.join(tmp, 'tools'), { recursive: true });
  await cp(path.join(REPO, 'tools', 'persona.mjs'), path.join(tmp, 'tools', 'persona.mjs'));
  await cp(path.join(REPO, 'data', 'personality', 'current.md'), path.join(tmp, 'cur-origin.md'));
  const cur = (await readFile(path.join(tmp, 'cur-origin.md'), 'utf8')).replace(/^\uFEFF/, '');

  const PERSONA = `## 身份\n\n- 旧的身份句（沿革测试用）。\n\n## 性格\n\n- 旧的性格句。`;
  const FACTS = `# 必记（不许丢）\n\n- **称呼**：阿锦。`;
  const fakeAgents = [
    '# 宿主规则', '',
    '<!-- persona:begin -->', PERSONA, '<!-- persona:end -->', '',
    '<!-- facts:begin -->', FACTS, '<!-- facts:end -->', '',
  ].join('\n');
  const agentsFile = path.join(tmp, 'AGENTS.md');
  await writeFile(agentsFile, fakeAgents, 'utf8');

  // 造一份「带沿革块 + 版本戳」的正本，模拟真实 current.md 的形状
  const history = '<!-- 风格沿革（不进人格，只留档） -->\n\n- 2026-09：早期语气。\n- 2026-11-05：蒸馏语气。';
  const stampedCur = [
    '# 人格正本（灵溪）', '',
    '> 版本：2026-11-20（日期戳，见 docs/0-规则索引.md）', '',
    '<!-- persona:begin -->', PERSONA, '<!-- persona:end -->', '',
    history, '',
    '<!-- facts:begin -->', FACTS, '<!-- facts:end -->', '',
  ].join('\n');
  const dataDir = path.join(tmp, 'data', 'personality');
  await mkdir(dataDir, { recursive: true });
  const curFile = path.join(dataDir, 'current.md');
  await writeFile(curFile, stampedCur, 'utf8');

  const persona = (...args) => run(process.execPath, [path.join(tmp, 'tools', 'persona.mjs'), ...args], {
    env: { ...process.env, LINGXI_AGENTS_FILE: agentsFile },
    cwd: tmp,
  });

  await check('version：读出正本的版本日期戳', async () => {
    const { stdout } = await persona('version');
    eq(stdout.trim(), '2026-11-20');
  });

  await check('check：正本与导出一致时通过，并显示版本戳', async () => {
    const { stdout } = await persona('check');
    ok(stdout.includes('版本：2026-11-20'), 'check 要带版本戳');
    ok(stdout.includes('persona: 一致'), 'persona 段应一致');
  });

  await check('propose + promote：只写 persona 段也不冲掉风格沿革留档', async () => {
    const newPersona = '## 身份\n\n- 新的身份句（promote 后生效）。';
    const candFile = path.join(tmp, 'cand.md');
    await writeFile(candFile, newPersona, 'utf8');
    await persona('propose', '--text', candFile, '--why', 'SSOT 测试');
    const { stdout } = await persona('log');
    ok(stdout.includes('propose'), '提案要进日志');
    // 取候选 id（时间戳文件名）
    const { readdir } = await import('node:fs/promises');
    const cands = (await readdir(path.join(dataDir, 'candidates'))).filter((f) => f.endsWith('.md'));
    eq(cands.length, 1, '应有 1 个候选');
    const id = cands[0].replace(/\.md$/, '');
    await persona('promote', id, '--why', 'SSOT 测试提升');

    const after = await readFile(curFile, 'utf8');
    ok(after.includes('风格沿革（不进人格，只留档）'), 'promote 后沿革块必须还在');
    ok(after.includes('2026-11-05：蒸馏语气。'), '沿革正文没被冲掉');
    ok(after.includes('新的身份句（promote 后生效）'), '新人格进了正本');
    ok(/>\s*版本：\d{4}-\d{2}-\d{2}/.test(after), 'promote 后仍有版本戳');

    // 导出也同步了新人格，且沿革块没被塞进导出（它不进人格）
    const exported = await readFile(agentsFile, 'utf8');
    ok(exported.includes('新的身份句（promote 后生效）'), '导出要同步新人格');
    ok(!exported.includes('风格沿革'), '沿革块不该进宿主导出');
  });

  await check('promote 后 check 仍通过（正本与导出没漂）', async () => {
    const { stdout } = await persona('check');
    ok(stdout.includes('persona: 一致'), 'promote 后要一致');
    ok(stdout.includes('facts: 一致'));
  });

  await check('check 在导出被手改后报漂移并返回非零', async () => {
    const tampered = (await readFile(agentsFile, 'utf8')).replace('新的身份句', '被人手改过');
    await writeFile(agentsFile, tampered, 'utf8');
    let failed = false;
    try { await persona('check'); } catch { failed = true; }
    ok(failed, '手改导出应导致 check 失败');
  });
} finally {
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n${pass}/${results.length} 通过`);
if (pass !== results.length) process.exitCode = 1;
