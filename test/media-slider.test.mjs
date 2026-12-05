// 播放面板滑块契约（2026-12-01）：
//   ① 音量不进 DOM 结构键 —— 否则中枢一回推就整行重建，正在拖的滑块被销毁 = 卡顿
//   ② 三个滑块（系统音量 / 进度 / 应用音量）都绑了 wheel
//   ③ 纯函数步进：clamp / stepped 的边界与方向
// 用 vm 把 media.js 顶部的纯函数区抽出来跑，避免为了测试给渲染进程塞 export。
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
function eq(a, b, w) { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); }
function ok(c, w) { if (!c) throw new Error(w); }

const SRC_PATH = 'shell/ui/media.js';
const src = readFileSync(new URL(`../${SRC_PATH}`, import.meta.url), 'utf8');

// 把「纯函数区」整段抽出来，在隔离上下文里求值并取回函数
const block = src.match(/\/\/ ===== 纯函数区[^\n]*\n([\s\S]*?)\/\/ ===== 纯函数区结束/);
if (!block) { console.error('❌ 找不到 media.js 的纯函数区'); process.exit(1); }
const sandbox = {};
vm.runInNewContext(`${block[1]}\nthis.__api = { clamp, stepped, held };`, sandbox);
const { clamp, stepped, held } = sandbox.__api;

try {
  await check('clamp：越界钳到端点、NaN 归零', async () => {
    eq(clamp(120, 0, 100), 100);
    eq(clamp(-5, 0, 100), 0);
    eq(clamp(48, 0, 100), 48);
    eq(clamp(NaN, 0, 100), 0);
  });

  await check('stepped：滚轮上/下按 step 步进并钳在量程内', async () => {
    eq(stepped(50, 1, 5, 0, 100), 55);
    eq(stepped(50, -1, 5, 0, 100), 45);
    eq(stepped(98, 1, 5, 0, 100), 100);
    eq(stepped(2, -1, 5, 0, 100), 0);
  });

  await check('结构键不含 vol（音量回推不再重建整行）', async () => {
    const fn = src.match(/function structKey\(items\) \{[\s\S]*?\n\}/);
    ok(fn, '找不到 structKey');
    ok(!/\$\{s\.vol\}/.test(fn[0]), 'structKey 不能再包含 s.vol');
    ok(/syncVolumes\(items\)/.test(src), '应有音量原地同步');
  });

  await check('三个滑块都绑定了滚轮', async () => {
    const wheelCount = (src.match(/bindWheel\(/g) || []).length;
    // 1 个定义 + 3 个调用（masterVol / seek / vol）
    ok(wheelCount >= 4, `bindWheel 出现 ${wheelCount} 次，期望 ≥4（定义 + 三处调用）`);
    ok(/bindWheel\(masterEl,/.test(src), '系统音量缺滚轮');
    ok(/bindWheel\(seek,/.test(src), '进度缺滚轮');
    ok(/bindWheel\(vol,/.test(src), '应用音量缺滚轮');
    ok(/passive: false/.test(src), '滚轮要 preventDefault， passive 必须为 false');
  });

  await check('拖动中中枢回推不抢滑块', async () => {
    ok(/draggingVol\.add\(app\)/.test(src), '音量拖动应标记 draggingVol');
    ok(/draggingVol\.delete\(app\)/.test(src), '松手应清除 draggingVol');
    ok(/if \(draggingVol\.has\(app\) \|\| isHeld\('vol:' \+ app\)\) continue;/.test(src), '同步音量时应跳过拖动/保护中的 app');
  });

  await check('音量拖动是节流而非长防抖', async () => {
    ok(!/setTimeout\(pushVol, 120\)/.test(src), '不应残留 120ms 防抖');
    ok(/ts - volSentAt > 80/.test(src), '应有 80ms 节流');
  });

  await check('纯函数 held：保护期判定', async () => {
    eq(held(1000, 900), true, '到期前有效');
    eq(held(1000, 1000), false, '到点即失效');
    eq(held(1000, 1200), false, '过期失效');
    eq(held(undefined, 500), false, '没设保护 = 不保护');
  });

  await check('滚轮/拖动后有本地保护期挡中枢回推（回弹修复）', async () => {
    // 三处下发点都要先 holdLocal
    ok(/bindWheel\(masterEl,[\s\S]*?holdLocal\('master'\)/.test(src), '系统音量滚轮缺保护');
    ok(/bindWheel\(seek,[\s\S]*?holdLocal\('seek:' \+ app\)/.test(src), '进度滚轮缺保护');
    ok(/bindWheel\(vol,[\s\S]*?holdLocal\('vol:' \+ app\)/.test(src), '应用音量滚轮缺保护');
    // 三个消费点都要检查 isHeld
    ok(/setMasterUI[\s\S]*?isHeld\('master'\)/.test(src), '系统音量回推没挡');
    ok(/if \(draggingVol\.has\(app\) \|\| isHeld\('vol:' \+ app\)\) continue;/.test(src), '应用音量回推没挡');
    ok(/if \(dragging\.has\(app\) \|\| isHeld\('seek:' \+ app\)\) continue;/.test(src), '进度锚点回推没挡');
    // 保护期要长于中枢 1.5s 推送周期
    const d = src.match(/function holdLocal\(key, ms = (\d+)\)/);
    ok(d && Number(d[1]) >= 1600, `保护期 ${d?.[1]}ms 应 ≥1600ms（覆盖中枢推送周期）`);
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
