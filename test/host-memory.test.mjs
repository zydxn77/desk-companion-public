// 宿主长期记忆摘要（2026-11-20）：只摘几节 + 最近带日期的几条，读不到就空
import { extractSections, extractRecentDated, composeBlock, hostMemoryBlock } from '../hub/core/memory/host.js';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const results = [];
function check(name, ok, detail = '') { results.push({ name, ok, detail }); }

const SAMPLE = `# 长期记忆

## 称呼与关系

- 默认称呼：**阿锦**。

## 信用卡还款（他明确要我记着的事）

> 这是给宿主看的说明行，应当被丢掉
- 每月 **4 日还交通**、**17 日还浦发**。

## 备忘（他说「记一下」就往这里加）

> 一条一行的格式说明
- [2026-11-01] 旧的一条备忘。

## 长期项目（索引）

- 这里不该被摘进去。

**2026-11-19：随手记**。这条没挂在任何节里，但它是最近的，应当出现。
`;

check('只摘指定几节', (() => {
  const s = extractSections(SAMPLE);
  return s.length === 3 && s.every((x) => !x.title.startsWith('长期项目'));
})());

check('格式说明行被丢掉', !composeBlock(extractSections(SAMPLE)).includes('这是给宿主看的说明行'));

check('最近带日期的能被捞到', extractRecentDated(SAMPLE).some((l) => l.includes('2026-11-19')));

check('超长会截断并说明', (() => {
  const t = composeBlock(extractSections(SAMPLE), 80, extractRecentDated(SAMPLE));
  return t.length <= 120 && t.includes('按预算省了');
})());

check('空文件不炸', composeBlock(extractSections(''), 100) === '');

// 真文件读不到 → 空串，不抛
check('路径不存在返回空串', hostMemoryBlock({ file: path.join(tmpdir(), 'no-such-file-xyz.md') }) === '');

// 真读一个临时文件，且按 mtime 缓存
{
  const dir = await mkdtemp(path.join(tmpdir(), 'hostmem-'));
  const f = path.join(dir, 'mem.md');
  await writeFile(f, SAMPLE, 'utf8');
  const a = hostMemoryBlock({ file: f, maxChars: 900 });
  const b = hostMemoryBlock({ file: f, maxChars: 900 });
  check('能读出内容', a.includes('阿锦') && a.includes('2026-11-19'), `len=${a.length}`);
  check('同一文件命中缓存（内容一致）', a === b);
  await rm(dir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? '  ' + r.detail : ''}`);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
