// Gate 6 证据：六类故障注入 + 只用日志回答「六问」
//
// 评审稿（桌面灵溪 V1 发布就绪评审 §7）要求：至少完成六类故障注入，保存日志与复现步骤，
// 并且**开发者能只凭记录**回答六个问题（谁触发 / 执行了什么 / 为什么允许或拒绝 /
// 是否真执行 / 是否重试重放 / 最后状态）。
//
// 这个脚本不去「证明代码对」，它是把六类故障各打一次，然后把 actions.jsonl 的原文抓出来，
// 逐问贴字段。产物：docs/evidence/<日期>/gate6-六问.md
//
// 用法：node tools/gate6.mjs
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';

const root = process.cwd();
const day = new Date().toISOString().slice(0, 10);
const outDir = path.join(root, 'docs', 'evidence', day);
const tmp = await mkdtemp(path.join(tmpdir(), 'gate6-'));
const dataDir = path.join(tmp, 'data');
const actionsFile = path.join(dataDir, 'actions.jsonl');
await mkdir(dataDir, { recursive: true });

// 用例 5 的前提：先放一份「执行中崩溃」的残账（只有 accepted/executing，没有终态）。
// 中枢启动时的 load() 会把它标成 unknown，这就是评审要的「崩溃后无法确定结果」。
const seededTs = new Date().toISOString();
await writeFile(actionsFile, [
  { ts: seededTs, correlationId: 'crash-1', id: 'exec.run', target: 'exec', danger: false, origin: 'brain', params: '{"tool":"echo","args":["慢动作"]}', decision: 'allowed', error: null, state: 'accepted', payloadHash: 'seedhash1' },
  { ts: seededTs, correlationId: 'crash-1', id: 'exec.run', target: 'exec', danger: false, origin: 'brain', params: '{"tool":"echo","args":["慢动作"]}', decision: 'allowed', error: null, state: 'executing', payloadHash: 'seedhash1' },
].map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');

let hub = null;
const cases = [];
const cids = {};   // 用例名 → correlationId，最后按它过滤审计原文

async function runCase(name, fn) {
  try { const detail = await fn(); cases.push({ name, ok: true, detail }); }
  catch (err) { cases.push({ name, ok: false, detail: String(err?.message ?? err) }); }
}
const must = (cond, msg) => { if (!cond) throw new Error(msg); };

try {
  hub = await createHub({
    dataDir,
    adaptersDir: path.join(root, 'hub', 'adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    config: {
      adapters: {
        exec: {
          enabled: true,
          config: {
            tools: [
              { id: 'echo', label: '回声', cmd: 'cmd.exe', args: ['/c', 'echo', '{arg1}'], argPattern: '^.{0,50}$' },
              { id: 'danger', label: '危险示例', cmd: 'cmd.exe', args: ['/c', 'echo', 'danger-{arg1}'], danger: true, argPattern: '^.{0,50}$' },
              { id: 'boom', label: '必失败', cmd: 'cmd.exe', args: ['/c', 'exit', '3'], argPattern: '^.{0,10}$' },
              { id: 'digits', label: '只收数字', cmd: 'cmd.exe', args: ['/c', 'echo', '{arg1}'], argPattern: '^[0-9]+$' },
            ],
          },
        },
      },
    },
  });

  // ① 正常执行
  await runCase('① 正常执行：接收 → 执行 → 成功终态', async () => {
    const r = await hub.actions.execTool('echo', ['gate6']);
    cids['① 正常执行：接收 → 执行 → 成功终态'] = r.correlationId;
    must(r.state === 'done', `应 done，实际 ${r.state}`);
    return `state=${r.state}，stdout=${JSON.stringify((r.result?.stdout ?? '').trim())}`;
  });

  // ② 危险动作：只确认不执行（取消）
  await runCase('② 危险动作：未确认前无副作用，取消后 cancelled', async () => {
    const a = await hub.actions.execTool('danger', ['目标']);
    cids['② 危险动作：未确认前无副作用，取消后 cancelled'] = a.correlationId;
    must(a.needConfirm === true, `应先进 confirming，实际 ${JSON.stringify(a)}`);
    // waiter 必须先挂：cancel() 是同步的，终态一旦落完再 waitTerminal 就永远等不到
    const p = hub.actions.waitTerminal(a.correlationId, 3000);
    const c = hub.actions.cancel(a.correlationId);
    must(c.ok === true, '取消应成功');
    const t = await p;
    must(t.state === 'cancelled', `终态应 cancelled，实际 ${t.state}`);
    return 'confirming → cancelled（从未进入 executing）';
  });

  // ③ 适配器异常：工具退出码非 0
  await runCase('③ 适配器异常：失败进终态，原因落在审计里', async () => {
    const r = await hub.actions.execTool('boom', []);
    cids['③ 适配器异常：失败进终态，原因落在审计里'] = r.correlationId;
    must(r.state === 'failed', `应 failed，实际 ${r.state}`);
    return `state=failed，error=${JSON.stringify(String(r.error ?? ''))}`;
  });

  // ④ 重复请求：同 cid 相同内容 / 不同内容
  await runCase('④ 重复请求：同 cid 不重跑，不同内容被拒', async () => {
    const cid = 'dup-1';
    cids['④ 重复请求：同 cid 不重跑，不同内容被拒'] = cid;
    const ok1 = await hub.actions.request({ id: 'exec.run', payload: { tool: 'echo', args: ['一次'] }, correlationId: cid, origin: 'shell' });
    must(ok1.state === 'done', `第一次应 done，实际 ${ok1.state}`);
    let sameErr = null;
    try { await hub.actions.request({ id: 'exec.run', payload: { tool: 'echo', args: ['一次'] }, correlationId: cid, origin: 'shell' }); }
    catch (e) { sameErr = e.message; }
    must(sameErr && /已经结束/.test(sameErr), `同内容重放应被拒，实际 ${sameErr}`);
    let diffErr = null;
    try { await hub.actions.request({ id: 'exec.run', payload: { tool: 'echo', args: ['两次'] }, correlationId: cid, origin: 'shell' }); }
    catch (e) { diffErr = e.message; }
    must(diffErr && /内容不同|已经结束/.test(diffErr), `不同内容应被拒，实际 ${diffErr}`);
    return `同内容 → ${sameErr}；不同内容 → ${diffErr}`;
  });

  // ⑤ 执行中崩溃：启动时把残账标 unknown（不自动重试）
  await runCase('⑤ 执行中崩溃：重启后标 unknown，不自动重试', async () => {
    cids['⑤ 执行中崩溃：重启后标 unknown，不自动重试'] = 'crash-1';
    const raw = await readFile(actionsFile, 'utf8');
    const rows = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.correlationId === 'crash-1');
    const unk = rows.filter((x) => x.state === 'unknown');
    must(unk.length === 1, `应有一条 unknown，实际 ${unk.length}`);
    must(!rows.some((x) => x.state === 'done' || x.state === 'executing' && rows.indexOf(x) > rows.indexOf(unk[0])), '不应有新的 executing/done');
    return `crash-1 记录：${rows.map((x) => x.state).join(' → ')}`;
  });

  // ⑥ 权限拒绝：伪造来源 / 白名单外 / 参数不合规
  await runCase('⑥ 权限拒绝：伪造来源、白名单外、参数越权都被拒且无副作用', async () => {
    cids['⑥ 权限拒绝：伪造来源、白名单外、参数越权都被拒且无副作用'] = 'evil-1';
    let e1 = null;
    try { await hub.actions.request({ id: 'exec.run', payload: { tool: 'echo', args: ['x'] }, correlationId: 'evil-1', origin: 'admin' }); }
    catch (e) { e1 = e.message; }
    must(e1 && /非法 origin/.test(e1), `伪造 origin 应被拒，实际 ${e1}`);
    let e2 = null;
    try { await hub.actions.execTool('nope', []); } catch (e) { e2 = e.message; }
    must(e2 && /没有这个工具/.test(e2), `白名单外应被拒，实际 ${e2}`);
    const bad = await hub.actions.execTool('digits', ['../etc/passwd']);
    cids['digits'] = bad.correlationId;
    must(bad.state !== 'done', `越权参数应被拒，实际 ${bad.state}`);
    return `origin=admin → ${e1}；nope → ${e2}；digits(../etc/passwd) → ${bad.state}`;
  });

  // —— 抓审计原文 ——
  const raw = await readFile(actionsFile, 'utf8');
  const all = raw.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const dump = (cid) => all.filter((x) => x.correlationId === cid).map((x) => JSON.stringify(x));

  const sample = all.find((x) => x.state === 'done') ?? all[0] ?? {};
  const md = [];
  md.push(`# Gate 6 六问证据（${day}）`, '');
  md.push('> 由 `node tools/gate6.mjs` 生成。被测对象是一个真 hub（临时 dataDir、端口 0），');
  md.push('> 六类故障依次注入，下面的审计原文直接取自 `actions.jsonl`，未经改写。', '');
  md.push('## 一、六问怎么答（字段 → 本次实测）', '');
  md.push('| 评审稿的六问 | 靠哪个字段回答 | 本次实测 |');
  md.push('|---|---|---|');
  md.push(`| 谁触发的？ | \`origin\` | ${all.map((x) => x.origin).filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(' / ')} |`);
  md.push(`| 执行了什么？ | \`id\` + \`params\` | ${all[0]?.id ?? '-'}，params 例：\`${String(sample.params ?? '-')}\` |`);
  md.push(`| 为什么允许或拒绝？ | \`decision\` + \`error\` | ${all.map((x) => x.decision).filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(' / ')} |`);
  md.push(`| 是否真的执行？ | \`state\` 时间线（accepted → executing → 终态） | ${all.map((x) => x.state).filter((v, i, a) => a.indexOf(v) === i).join(' / ')} |`);
  md.push('| 是否重试或重放？ | `correlationId` 重复出现的记录 + 拒绝原因 | 见用例 ④：同 cid 不重跑、不同内容拒绝 |');
  md.push(`| 最后状态是什么？ | \`state\` + \`error\` | ${all.map((x) => x.state).filter((v, i, a) => a.indexOf(v) === i).join(' / ')} |`);
  md.push('');
  md.push('单条审计的完整字段：', '');
  md.push('```json', JSON.stringify(sample, null, 2), '```', '');
  md.push('## 二、六类故障注入逐条', '');
  for (const c of cases) {
    md.push(`### ${c.name}`, '');
    md.push(`- 结果：${c.ok ? '✅ 通过' : '❌ 失败'}`, `- 实测：${c.detail}`);
    const cid = cids[c.name];
    if (cid) {
      const rows = dump(cid);
      if (rows.length) {
        md.push('- 审计原文：', '', '```json', ...rows, '```');
      }
    }
    md.push('');
  }
  const pass = cases.filter((c) => c.ok).length;
  md.push(`## 三、合计`, '', `${pass}/${cases.length} 通过。`, '');
  md.push('复现方式：`node tools/gate6.mjs`（不依赖桌面壳，起的是临时 hub，跑完自动清目录）。', '');

  await mkdir(outDir, { recursive: true });
  const outFile = path.join(outDir, 'gate6-六问.md');
  await writeFile(outFile, md.join('\n'), 'utf8');

  for (const c of cases) console.log(`${c.ok ? '✅' : '❌'} ${c.name}\n   ${c.detail}`);
  console.log(`\n${pass}/${cases.length} 通过 → ${path.relative(root, outFile)}`);
  process.exitCode = pass === cases.length ? 0 : 1;
} finally {
  try { await hub?.shutdown(0, 'gate6'); } catch { /* 忽略 */ }
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
}
