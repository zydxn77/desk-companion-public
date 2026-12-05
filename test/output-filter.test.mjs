// 输出敏感词过滤测试（2026-11-29）
// 验四件事：
//   ① 空目录 / 关闭 = 直通，不改文本
//   ② 命中打码成等长 *，保留标点与空白，长词优先
//   ③ 幂等：打码后再过一遍不变
//   ④ 多文件加载 + 超长词跳过 + reload 热更 + stats 统计
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createOutputFilter, loadDict } from '../hub/core/output-filter.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const tmp = await mkdtemp(path.join(tmpdir(), 'output-filter-test-'));
try {
  // ① 空目录直通
  await check('空词库直通', () => {
    const f = createOutputFilter({ dir: path.join(tmp, 'nope'), enabled: true });
    eq(f.apply('这是一句正常的话').text, '这是一句正常的话', '文本不该变');
    eq(f.apply('正常').hits, 0, '不该有命中');
  });

  // 造词库
  const dict = path.join(tmp, 'dict');
  await mkdir(dict, { recursive: true });
  await writeFile(path.join(dict, 'a.txt'), '坏蛋\n很好\n', 'utf8');
  await writeFile(path.join(dict, 'b.txt'), '坏蛋\n特别好\n', 'utf8');   // 重复词 + 长词优先
  await writeFile(path.join(dict, 'x.md'), '不加载\n', 'utf8');          // 非 txt 忽略
  await writeFile(path.join(dict, 'c.txt'), `${'长'.repeat(70)}\n`, 'utf8'); // 超长词跳过

  await check('loadDict 去重/过滤/多文件', () => {
    const r = loadDict(dict);
    ok(r.words.has('坏蛋'), '该加载坏蛋');
    ok(r.words.has('特别好'), '该加载特别好');
    ok(!r.words.has('不加载'), 'md 不该加载');
    ok(!r.words.has('长'.repeat(70)), '超长词不该加载');
    eq(r.files.length, 3, '只算 3 个 txt');
  });

  await check('关闭时直通', () => {
    const f = createOutputFilter({ dir: dict, enabled: false });
    eq(f.apply('坏蛋很好').text, '坏蛋很好');
    eq(f.isEnabled(), false);
    f.setEnabled(true);
    eq(f.isEnabled(), true);
  });

  await check('打码成等长星号 + 长词优先', () => {
    const f = createOutputFilter({ dir: dict, enabled: true });
    const r = f.apply('这个坏蛋特别好，真的很好！');
    eq(r.text, '这个*****，真的**！', '打码结果');
    eq(r.hits, 3, '命中 3 处');
    ok(r.hitWords.includes('特别好'), '记录长词命中');
  });

  await check('幂等：打码后再过不变', () => {
    const f = createOutputFilter({ dir: dict, enabled: true });
    const once = f.apply('坏蛋很好').text;
    const twice = f.apply(once).text;
    eq(twice, once, '二次过滤不该变');
  });

  await check('reload 热更 + stats', async () => {
    const f = createOutputFilter({ dir: dict, enabled: true });
    const before = f.stats().size;
    ok(before >= 3, '初始词数');
    eq(f.stats().totalHits, 0, '初始命中 0');
    f.apply('坏蛋');
    eq(f.stats().totalHits, 1, '命中计数');
    f.apply('很好');
    eq(f.stats().totalTexts, 2, '文本计数');
    await writeFile(path.join(dict, 'new.txt'), '新词\n', 'utf8');
    f.reload();
    ok(f.stats().size > before, 'reload 后词数增加');
    eq(f.apply('新词').text, '**', '新词生效');
  });

  await check('命中日志走 log 回调、不抛', () => {
    const lines = [];
    const f = createOutputFilter({ dir: dict, enabled: true, log: (l, s, m) => lines.push(`${l}/${s}/${m}`) });
    f.apply('坏蛋');
    ok(lines.length === 1 && lines[0].includes('outputFilter'), '记了一条命中日志');
  });

  await check('白名单 files：只加载点名的词库', () => {
    const r = loadDict(dict, ['a.txt']);
    ok(r.words.has('坏蛋') && r.words.has('很好'), 'a.txt 该加载');
    ok(!r.words.has('特别好'), 'b.txt 没进白名单，不该加载');
    eq(r.files.length, 1, '只算 1 个文件');
    const f = createOutputFilter({ dir: dict, enabled: true, files: ['a.txt'] });
    eq(f.apply('特别好').hits, 0, 'b.txt 的词不该命中');
  });

  await check('AI 套话词库：用户点名的六类词全部打码', async () => {
    const real = path.resolve('data/dict');
    const f = createOutputFilter({ dir: real, enabled: true, files: ['AI套话.txt'] });
    const st = f.stats();
    ok(st.size >= 25, `词库应有 25+ 词，实际 ${st.size}`);
    eq(st.files.length, 1, '白名单只加载 1 个文件');
    eq(st.files[0].name, 'AI套话.txt');
    // 六类各挑代表词，外加繁体兼容与整句套路
    const cases = [
      ['认了', '认了'], ['这一局我认', '这一局我认'], ['好吧我认', '好吧我认'],
      ['說到底', '說到底'], ['说到底', '说到底'], ['归根结底', '归根结底'],
      ['或许', '或许'], ['也许', '也许'], ['某种意义上', '某种意义上'],
      ['然而', '然而'], ['不过话说回来', '不过话说回来'],
      ['值得一提的是', '值得一提的是'], ['不得不说', '不得不说'],
      ['总之', '总之'], ['综上', '综上'], ['希望对你有帮助', '希望对你有帮助'],
      ['一抹', '一抹'], ['缓缓', '缓缓'], ['仿佛', '仿佛'], ['竟然', '竟然'],
      ['嘴角勾起一抹弧度', '嘴角勾起一抹弧度'],
      ['简直不要太', '简直不要太'], ['狠狠地', '狠狠地'], ['拿捏', '拿捏'], ['直接封神', '直接封神'],
    ];
    for (const [src, word] of cases) {
      const r = f.apply(src);
      ok(r.hits >= 1, `「${src}」应命中，实际 ${JSON.stringify(r)}`);
      ok(r.hitWords.includes(word), `应命中整词「${word}」，实际 ${r.hitWords.join('/')}`);
      eq(Array.from(r.text).length, Array.from(src).length, `${src} 打码等长`);
    }
  });

  // 真实词库（如果已拉取）：只验「能打码且等长」，不打印任何词
  await check('真实词库 data/dict 打码等长', async () => {
    const real = path.resolve('data/dict');
    const r = loadDict(real);
    if (!r.words.size) { console.log('   （data/dict 无词库，跳过实词校验）'); return; }
    const f = createOutputFilter({ dir: real, enabled: true });
    const w = r.words.values().next().value;
    const src = `前${w}后`;
    const out = f.apply(src);
    ok(out.hits >= 1, '真实词库应命中');
    eq(Array.from(out.text).length, Array.from(src).length, '打码后等长');
  });
} finally {
  await rm(tmp, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n输出过滤：${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
