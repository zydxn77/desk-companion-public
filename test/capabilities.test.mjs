// 「她能做什么」契约测试：目标 / 记忆 / 浏览器，以工具形式给她，边界照旧
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';
import { capabilityIds } from '../hub/capabilities.js';

const CAPABILITY_IDS_EXPECTED = [...capabilityIds()];

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const tmp = await mkdtemp(path.join(tmpdir(), 'cap-'));
const hub = await createHub({
  dataDir: path.join(tmp, 'data'),
  adaptersDir: path.resolve('hub/adapters'),
  port: 0, token: 't', skipLock: true, exitOnShutdown: false,
  config: {
    adapters: { brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmp, 'brain') } } },
    desktop: { enabled: true },   // 本用例验白名单/确认，不会真开软件
  },
});
await new Promise((r) => setTimeout(r, 700));

try {
  await check('工具清单：目标/记忆/浏览器都在，危险项标了 danger', async () => {
    const tools = hub.registry.listTools();
    const ids = tools.map((t) => t.id);
    for (const id of ['goal_list', 'goal_add', 'goal_progress', 'memory_search', 'memory_add', 'memory_correct', 'memory_retract', 'browser_tabs']) {
      ok(ids.includes(id), `缺少 ${id}`);
    }
    eq(tools.find((t) => t.id === 'memory_correct').danger, true);
    eq(tools.find((t) => t.id === 'memory_retract').danger, true);
    eq(tools.find((t) => t.id === 'goal_add').danger, false);
  });

  await check('目标：她能提（只能 PROPOSED）、能记进度，不能确认/完成', async () => {
    const added = await hub.registry.runTool('goal_add', ['准备换工作', '他最近在投简历']);
    eq(added.goal.status, 'PROPOSED', '她提的只能是 PROPOSED');
    const gid = added.goal.id;
    const prog = await hub.registry.runTool('goal_progress', [gid, 0.3, '投了两份']);
    eq(prog.goal.progress, 0.3);
    eq(prog.goal.status, 'PROPOSED', '进度不改状态');
    // 没有 goal_confirm / goal_complete 这两个工具
    const ids = hub.registry.listTools().map((t) => t.id);
    ok(!ids.includes('goal_confirm') && !ids.includes('goal_complete'), '不许给她确认/完成的入口');
    // 直接调服务用 brain 身份也会被挡
    let err = null;
    try { await hub.goals.apply(gid, 'confirm', { by: 'brain' }); } catch (e) { err = e; }
    eq(err?.code, 'MODEL_CANNOT_TRANSITION');
  });

  await check('记忆：能记、能翻、能纠错、能软撤；硬删不给她', async () => {
    const added = await hub.registry.runTool('memory_add', ['他喜欢喝美式']);
    ok(added.fact?.id, `应返回刚记的那条，实际 ${JSON.stringify(added)}`);
    // M1：模型经工具记的落 model 出处（0.6），不冒充用户原话
    eq(added.fact.source, 'model', 'memory_add 应落 model 出处');
    eq(added.fact.confidence, 0.6, 'model 出处默认置信 0.6');
    const found = await hub.registry.runTool('memory_search', ['美式']);
    ok(found.items.length >= 1, '应能搜到刚记的');
    const row = found.items.find((x) => x.text.includes('美式'));
    const fixed = await hub.registry.runTool('memory_correct', [row.id, '他喜欢喝燕麦拿铁']);
    eq(fixed.text, '他喜欢喝燕麦拿铁');
    const retracted = await hub.registry.runTool('memory_retract', [row.id, '他说记错了']);
    eq(retracted.status, 'retracted');
    const ids = hub.registry.listTools().map((t) => t.id);
    ok(!ids.includes('memory_forget'), '硬删不给她');
    // 壳侧「记一下」动作仍落用户原话出处（M1 不动这条）
    const viaShell = await hub.actions.request({ id: 'memory.add', payload: { text: '壳侧记的事' }, correlationId: 'm1-shell', origin: 'shell' });
    eq(viaShell.state, 'done', viaShell.error);
    eq(viaShell.result.fact.source, 'interaction', '壳侧写入应保持 interaction 出处');
  });

  await check('浏览器：没授权就报清楚（不是静默空）', async () => {
    let err = null;
    try { await hub.registry.runTool('browser_tabs', []); } catch (e) { err = e; }
    eq(err?.code, 'NOT_CONNECTED', `没连上时先报 NOT_CONNECTED，实际 ${err?.code ?? err}`);
  });

  await check('桌面控制：工具在、走任务授权（不逐次确认）、白名单外拒（不会真开软件）', async () => {
    const tools = hub.registry.listTools();
    for (const id of ['desktop_open', 'desktop_focus', 'desktop_keys']) {
      const t = tools.find((x) => x.id === id);
      ok(t, `缺少 ${id}`);
      // X11 起：桌面动作改由「任务授权」闸门（brain 里 open/tick/close），不再标 danger。
      // 闸门本身在 test/gui-taskgrant.test.mjs 里验。
      eq(t.danger, false, `${id} 走任务授权，不该再走逐次确认`);
    }
    // 白名单外：不会真的起进程，直接报错
    let err = null;
    try { await hub.registry.runTool('desktop_open', ['powershell']); } catch (e) { err = e; }
    eq(err?.code, 'APP_NOT_ALLOWED', `白名单外应拒，实际 ${err?.code ?? err}`);
    // 非法按键
    let err2 = null;
    try { await hub.registry.runTool('desktop_keys', ['alt+f4']); } catch (e) { err2 = e; }
    eq(err2?.code, 'KEY_NOT_ALLOWED');
    // X11：桌面动作不再是 danger，经 exec.run 也不再停在确认（闸门换成任务授权；这里不真开软件）
    const r = await hub.actions.request({
      id: 'exec.run', target: 'exec', payload: { tool: 'desktop_open', args: ['powershell'] }, correlationId: 'dk1', origin: 'brain',
    });
    eq(r.state, 'failed', `白名单外应执行失败，实际 ${r.state}`);
  });

  await check('「她的能力」动作本体仍在（2026-11-24 从盘上撤掉，聊天里直接问即可）', async () => {
    // 盘上不再显示这项，但动作本体保留给模型/外部调用
    const { SYSTEM_MENU, SYSTEM_ACTIONS } = await import('../hub/system.js');
    ok(!SYSTEM_MENU.some((m) => m.actionId === 'hub/capabilities'), '「她会做什么」不该再挂在盘上');
    ok(SYSTEM_ACTIONS.some((a) => a.id === 'hub/capabilities'), 'hub/capabilities 动作本体应保留');
    const r = await hub.actions.request({ id: 'hub/capabilities', target: 'hub', payload: {}, correlationId: 'cap1', origin: 'shell' });
    eq(r.state, 'done', r.error);
    ok(Array.isArray(r.result.items) && r.result.items.length >= 10, `应返回清单，实际 ${r.result?.items?.length}`);
    ok(r.result.items.every((x) => x.id && x.group), '每项要有 id 与分组');
    // 清单与工具清单一致（单一真相源）
    // 清单里的每一项都必须在工具清单里（别的适配器还可以有自己的工具，比如 send_qq）
    const toolIds = hub.registry.listTools().map((t) => t.id);
    for (const id of CAPABILITY_IDS_EXPECTED) ok(toolIds.includes(id), `工具清单缺 ${id}`);
  });

  await check('危险工具走确认：memory_retract 经动作不会直接执行', async () => {
    const r = await hub.actions.request({
      id: 'exec.run', target: 'exec', payload: { tool: 'memory_retract', args: ['whatever', '原因'] }, correlationId: 'mr1', origin: 'brain',
    });
    eq(r.state, 'confirming', `应等确认，实际 ${r.state}`);
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  try { await hub.shutdown(0, 'test'); } catch { }
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
