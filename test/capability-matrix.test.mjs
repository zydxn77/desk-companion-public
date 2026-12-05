// 能力级 allow/ask/deny 策略矩阵（2026-11-24）
// 验的是叠加在三档之上的第 4 层：per-tool 覆盖 + 锁定项 + 用户/托管分离 + fail-closed。
import { createCapabilityMatrix, EFFECTS, LOCKED_TO_ASK, DISALLOW_ALLOW } from '../hub/core/permission/capability-matrix.js';
import { createHub } from '../hub/index.js';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const eq = (a, b, w) => { if (a !== b) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };
const ok = (c, w) => { if (!c) throw new Error(w ?? '应成立'); };

let overrides = {};
const matrix = createCapabilityMatrix({
  getOverrides: () => overrides,
  getTrustedRoots: () => ['ws:', 'project:'],
});

try {
  await check('托管默认：danger/锁定项 ask，普通工具 allow', () => {
    overrides = {};
    eq(matrix.decide('web_search').decision, 'allow');
    eq(matrix.decide('web_search').source, 'managed');
    eq(matrix.effectiveDanger('web_search'), false);
    eq(matrix.decide('memory_correct').decision, 'ask', '改记忆默认要确认');
    eq(matrix.decide('memory_retract').decision, 'ask');
  });

  await check('用户 ask：把普通工具提升为要确认（复用 danger 判定）', () => {
    overrides = { look: 'ask' };
    eq(matrix.decide('look').decision, 'ask');
    eq(matrix.decide('look').source, 'user');
    eq(matrix.effectiveDanger('look'), true, '应喂给 listTools 的 danger');
    eq(matrix.decide('web_search').decision, 'allow', '没写的项不受影响');
  });

  await check('用户 deny：任何工具硬拒，isDenied 生效', () => {
    overrides = { web_search: 'deny' };
    eq(matrix.decide('web_search').decision, 'deny');
    eq(matrix.isDenied('web_search'), true);
    eq(matrix.isDenied('look'), false);
  });

  await check('lockedToAsk：记忆改写/撤回不能设成 allow，回落 ask 且告警', () => {
    overrides = { memory_retract: 'allow', memory_correct: 'allow' };
    for (const id of LOCKED_TO_ASK) eq(matrix.decide(id).decision, 'ask', `${id} 不许免确认`);
    ok(matrix.warnings().length === 2, '两项都要告警');
    ok(matrix.warnings()[0].includes('不允许设为免确认'));
  });

  await check('disallowAllow：桌面动作/文件写不能整体免确认', () => {
    overrides = {};
    for (const id of DISALLOW_ALLOW) overrides[id] = 'allow';
    for (const id of DISALLOW_ALLOW) eq(matrix.decide(id).decision, 'ask', `${id} 不许整体 allow`);
  });

  await check('fail-closed：非法策略值升为 ask，不静默放行', () => {
    overrides = { web_search: 'yesplease' };
    const d = matrix.decide('web_search');
    eq(d.decision, 'ask');
    eq(d.source, 'user');
    ok(d.warning && d.warning.includes('不认识'));
  });

  await check('覆盖表里不存在的工具：忽略并告警，不影响运行', () => {
    overrides = { no_such_tool: 'deny' };
    eq(matrix.decide('no_such_tool').decision, 'allow');
    ok(matrix.warnings().some((w) => w.includes('不存在')));
  });

  await check('setOverride：只改一项、可收回、预检锁定项', () => {
    let cur = { look: 'ask' };
    let r = matrix.setOverride(cur, 'web_search', 'deny');
    ok(r.ok);
    eq(r.overrides.look, 'ask', '别的项要保留（用户/托管分离）');
    eq(r.overrides.web_search, 'deny');
    r = matrix.setOverride(r.overrides, 'look', 'default');
    ok(r.ok && !('look' in r.overrides), 'default 应收回覆盖');
    r = matrix.setOverride(cur, 'memory_retract', 'allow');
    ok(r.ok && r.warning, '预检要给出告警');
    r = matrix.setOverride(cur, 'x', 'allow');
    ok(!r.ok, '不存在的工具写入要失败');
  });

  await check('view：按组给总览，带来源/锁定/可信根', () => {
    overrides = { look: 'deny' };
    const v = matrix.view();
    const look = v.groups['看'].find((x) => x.id === 'look');
    eq(look.decision, 'deny');
    eq(look.source, 'user');
    ok(!look.external, 'file_* 才 external，look 不是');
    const fw = v.groups['做'].find((x) => x.id === 'file_write');
    ok(fw.external, 'file_write 应标 external（判定仍归 resolveIn）');
    eq(v.trustedRoots.length, 2);
  });

  await check('EFFECTS 值域固定，不被人手改', () => {
    eq(EFFECTS.length, 3);
    ok(EFFECTS.includes('allow') && EFFECTS.includes('ask') && EFFECTS.includes('deny'));
  });

  // —— 端到端：策略真正在中枢 runTool 层拦得住，且能落盘重启 ——
  const root = await mkdtemp(path.join(tmpdir(), 'capmatrix-root-'));
  const data = path.join(root, 'data');
  const cfg = { adapters: {}, files: { root } };
  let hub = null;
  try {
    hub = await createHub({ dataDir: data, adaptersDir: path.resolve('hub/adapters'), port: 0, token: 't', skipLock: true, exitOnShutdown: false, config: cfg });
    await check('端到端：禁用 web_search 后 runTool 拒绝（deny 闸在执行器之前），未禁的仍可用', async () => {
      const set = await hub.capabilityPolicy.set('web_search', 'deny');
      ok(set.ok, set.warning);
      const after = await hub.registry.runTool('web_search', ['天气']);
      eq(after.ok, false, '禁用后要被拒');
      eq(after.code, 'CAPABILITY_DENIED');
      // 禁用项不该列给模型，也不该过存在性校验
      const listed = hub.registry.listTools().map((t) => t.id);
      ok(!listed.includes('web_search'), '禁用的工具不该出现在清单里');
      let lookResult = null;
      try { lookResult = await hub.registry.runTool('look', []); }
      catch (err) { lookResult = { error: String(err?.message ?? err) }; }
      ok(!lookResult || !String(lookResult.error ?? '').includes('策略关掉'), '没禁的工具不该被 deny 闸拦');
    });

    await check('端到端：ask 覆盖写进 listTools 的 danger，走确认链', async () => {
      await hub.capabilityPolicy.set('look', 'ask');
      const tool = hub.registry.listTools().find((t) => t.id === 'look');
      ok(tool && tool.danger === true, 'look 提升为要确认');
    });

    await check('端到端：策略落盘，重启后仍生效', async () => {
      const raw = JSON.parse(await readFile(path.join(data, 'capability-policy.json'), 'utf8'));
      eq(raw.overrides.web_search, 'deny');
      eq(raw.overrides.look, 'ask');
      await hub.shutdown?.().catch(() => {});
      hub = await createHub({ dataDir: data, adaptersDir: path.resolve('hub/adapters'), port: 0, token: 't', skipLock: true, exitOnShutdown: false, config: cfg });
      eq(hub.capabilityPolicy.view().groups['看'].find((x) => x.id === 'web_search').decision, 'deny');
    });
  } finally {
    await hub?.shutdown?.().catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
} finally { /* 无外部资源 */ }

const pass = results.filter((r) => r.ok).length;
console.log(`\n${pass}/${results.length} 通过`);
if (pass !== results.length) process.exitCode = 1;
