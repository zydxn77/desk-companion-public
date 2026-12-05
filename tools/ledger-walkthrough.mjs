#!/usr/bin/env node
// V2 #5 真机走查：在真实的 Electron 壳里「点」一遍新入口，然后截图留证。
//
// 为什么这么做：#5 的验收是「真机走查：能真实授权、真实纠错、真实用目标」。
// 纯 Node 测试只能测到中枢那一半；界面能不能点通，只有真起壳才知道。
// 这个脚本做三件事：
//   ① 让壳在**临时数据目录**里跑（HUB_DATA_DIR）—— 走查碰不到他真正的记忆/目标/授权；
//   ② 用 DESK_TEST_LEDGER_WALK / DESK_TEST_MEMORY_WALK 让渲染层**点真实的按钮**
//      （提目标→确认→开始→记进度→授权→确认条→撤销；改一条→改回→撤一条）；
//   ③ 截图 + 把走查结果（每步 true/false + 面板文字）写进 docs/evidence/<date>/。
//
// 注意：Electron 是单实例的，跑之前必须把正在开的桌面灵溪关掉；脚本会自己关、跑完再开回来。
// 用法：node tools/ledger-walkthrough.mjs [--keep-shell-stopped]
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = process.cwd();
const electron = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
const date = new Date().toISOString().slice(0, 10);
const outDir = path.join(root, 'docs', 'evidence', date);
const keepStopped = process.argv.includes('--keep-shell-stopped');
const keepTemp = process.argv.includes('--keep-temp');
const HUB_PORT = '8799';   // 别抢 8790：万一有残留的中枢在跑，走查也不该被它带偏

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ps(script) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8', windowsHide: true });
  return String(r.stdout ?? '');
}

function procs() {
  const raw = ps("Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'electron.exe' -or $_.Name -eq 'node.exe' } | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress");
  try {
    const j = JSON.parse(raw.trim() || '[]');
    return Array.isArray(j) ? j : [j];
  } catch { return []; }
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function stopPid(pid) {
  spawnSync('taskkill', ['/PID', String(pid), '/T'], { windowsHide: true });
  return pid;
}

async function stopShellsAndHubs() {
  const all = procs();
  const shells = all.filter((p) => p.Name === 'electron.exe' && /desk-companion/i.test(p.CommandLine ?? '') && !/--type=/.test(p.CommandLine ?? ''));
  const hubs = all.filter((p) => p.Name === 'node.exe' && /hub[\\/]index\.js/i.test(p.CommandLine ?? ''));
  for (const p of [...shells, ...hubs]) stopPid(p.ProcessId);
  if (shells.length || hubs.length) {
    console.log(`[walk] 先收起正在跑的实例：壳 ${shells.length} 个、中枢 ${hubs.length} 个`);
    for (let i = 0; i < 20; i++) {
      if (![...shells, ...hubs].some((p) => pidAlive(p.ProcessId))) break;
      await sleep(300);
    }
    for (const p of [...shells, ...hubs]) if (pidAlive(p.ProcessId)) spawnSync('taskkill', ['/PID', String(p.ProcessId), '/T', '/F'], { windowsHide: true });
    await sleep(800);
  }
  return { shells: shells.length, hubs: hubs.length };
}

// Windows 上 Electron 的控制台输出不走管道，只能走 cmd 重定向（和 tools/shell-checks.mjs 同一招）
function runCase(name, env, { timeoutMs = 90000 } = {}) {
  return new Promise(async (resolve) => {
    const bat = path.join(os.tmpdir(), `desk-walk-${name}-${Date.now()}.cmd`);
    const log = `${bat}.log`;
    const lines = ['@echo off', 'set ELECTRON_RUN_AS_NODE='];
    for (const [k, v] of Object.entries(env)) lines.push(`set ${k}=${v}`);
    lines.push(`cd /d ${root}`);
    lines.push(`"${electron}" "${root}" > "${log}" 2>&1`);
    await writeFile(bat, `${lines.join('\r\n')}\r\n`, 'ascii');
    const child = spawn('cmd.exe', ['/c', bat], { windowsHide: true, stdio: 'ignore' });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* 已退 */ } }, timeoutMs);
    child.on('exit', async () => {
      clearTimeout(timer);
      let out = '';
      try { out = await readFile(log, 'utf8'); } catch { /* 没产出 */ }
      try { await rm(bat, { force: true }); } catch { /* 忽略 */ }
      try { await rm(log, { force: true }); } catch { /* 忽略 */ }
      resolve(out);
    });
  });
}

// 给记忆面板的「改 / 撤」走查准备两条种子行。
// **直接写临时数据目录里的 memory.jsonl**，不走 WS：网关是单壳连接（§2.5.6），
// 壳连上之后第二个连接会被当成「第二个壳」拒掉 —— 2026-11-15 实测过。
async function writeSeedMemory(dataDir) {
  const dir = path.join(dataDir, 'brain');
  await mkdir(dir, { recursive: true });
  const at = Date.now();
  const rows = ['走查种子甲（自检）', '走查种子乙（自检）'].map((text) => ({
    id: `seed-${Math.random().toString(16).slice(2, 10)}-${at}`,
    type: 'fact',
    text,
    source: 'interaction',
    evidence: [{ kind: 'source', ref: 'interaction' }],
    confidence: 0.9,
    importance: 0.5,
    status: 'active',
    createdAt: at,
    lastConfirmedAt: at,
    validUntil: null,
    revisions: [{ at, action: 'created', by: 'user' }],
  }));
  await writeFile(path.join(dir, 'memory.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  return rows.length;
}

function assertWalk(walk, steps, label) {
  const missing = steps.filter((s) => walk?.steps?.[s] !== true);
  return { label, ok: !missing.length && !walk?.error, missing, walk };
}

/** 主流程 */
async function main() {
  await mkdir(outDir, { recursive: true });
  // 先记下现在的中枢 pid：收尾时「新 pid 起来了」才算真的把桌面灵溪拉回来了
  let oldHubPid = null;
  try { oldHubPid = JSON.parse(await readFile(path.join(root, 'data', 'runtime.json'), 'utf8'))?.pid ?? null; } catch { /* 没在跑 */ }
  const before = await stopShellsAndHubs();
  const tempA = await mkdtemp(path.join(os.tmpdir(), 'desk-walk-ledger-'));
  const tempB = await mkdtemp(path.join(os.tmpdir(), 'desk-walk-memory-'));
  const walkJsons = [];
  const shots = [];

  try {
    // —— ① 账本：目标 + 授权 ——
    console.log('[walk] 第①趟：账本面板（目标 / 授权 / 确认条 / 撤销）');
    const aShot = path.join(outDir, 'ledger-panel.png');
    const aOut = path.join(outDir, 'ledger-walk.json');
    await runCase('ledger', {
      HUB_DATA_DIR: path.join(tempA, 'data'),
      HUB_PORT,
      DESK_DEBUG_LEDGER: '1',
      DESK_TEST_LEDGER_WALK: '1',
      DESK_SHOT: aShot,
      DESK_WALK_OUT: aOut,
      DESK_SHOT_DELAY: '9000',
      DESK_TEST_QUIT_AFTER: '26000',
    }, { timeoutMs: 60000 });
    const walkA = JSON.parse(await readFile(aOut, 'utf8').catch(() => 'null'));
    walkJsons.push(assertWalk(walkA, ['ready', 'proposed', 'confirmed', 'active', 'progress', 'confirmBar', 'granted', 'revoked', 'grantedAgain'], '账本'));
    shots.push(aShot);

    // —— ② 记忆：改 / 撤 ——
    console.log('[walk] 第②趟：记忆面板（改一条、改回、撤一条）');
    const bShot = path.join(outDir, 'memory-panel.png');
    const bOut = path.join(outDir, 'memory-walk.json');
    const bData = path.join(tempB, 'data');
    const seeded = await writeSeedMemory(bData).catch((err) => { console.error('[walk] 种子记忆失败：', err?.message ?? err); return 0; });
    console.log(`[walk] 种子记忆 ${seeded} 条（写在临时目录里）`);
    await runCase('memory', {
      HUB_DATA_DIR: bData,
      HUB_PORT,
      DESK_DEBUG_MEMORY_PANEL: '1',
      DESK_TEST_MEMORY_WALK: '1',
      DESK_SHOT: bShot,
      DESK_WALK_OUT: bOut,
      DESK_SHOT_DELAY: '9000',
      DESK_TEST_QUIT_AFTER: '26000',
    }, { timeoutMs: 65000 });
    if (seeded < 2) {
      // 没有两条种子就别点「改 / 撤」：宁可这一趟不通过，也不能碰真记忆（2026-11-15 的教训）
      walkJsons.push({ label: '记忆', ok: false, missing: ['种子不足，走查未执行'], walk: null });
    } else {
      const walkB = JSON.parse(await readFile(bOut, 'utf8').catch(() => 'null'));
      const a = assertWalk(walkB, ['ready', 'editOpened', 'edited', 'restored', 'retracted'], '记忆');
      if (walkB?.retractedText && !walkB.retractedText.includes('（自检）')) {
        a.ok = false;
        a.missing.push(`撤掉的是非种子行：${walkB.retractedText.slice(0, 20)}`);
      }
      walkJsons.push(a);
    }
    shots.push(bShot);
  } finally {
    await stopShellsAndHubs();
    if (keepTemp) console.log(`[walk] 临时目录留着备查：${tempA} / ${tempB}`);
    else {
      await rm(tempA, { recursive: true, force: true }).catch(() => {});
      await rm(tempB, { recursive: true, force: true }).catch(() => {});
    }
    if (!keepStopped) {
      // 把他的桌面灵溪开回来：不继承自检开关，数据目录也回到真的 data/
      const env = { ...process.env };
      for (const k of Object.keys(env)) if (k.startsWith('DESK_') || k === 'HUB_DATA_DIR' || k === 'HUB_PORT' || k === 'HUB_TOKEN') delete env[k];
      // ⚠️ ELECTRON_RUN_AS_NODE 必须是空的：这个环境里它是 1，带进去 electron 会当普通 node 跑，
      // 起来就报「electron 没有导出 BrowserWindow」（2026-11-15 第一次收尾就栽在这，桌面灵溪当时没回来）
      delete env.ELECTRON_RUN_AS_NODE;
      const launch = () => spawn(electron, ['.'], { cwd: root, detached: true, stdio: 'ignore', windowsHide: true, env });
      launch().unref();
      // 起来要看得到新 runtime.json（pid 变了才算真的起来），失败再试一次
      let up = false;
      for (let i = 0; i < 30 && !up; i++) {
        await sleep(500);
        try {
          const rt = JSON.parse(await readFile(path.join(root, 'data', 'runtime.json'), 'utf8'));
          up = Boolean(rt?.pid) && rt.pid !== oldHubPid && pidAlive(rt.pid);
        } catch { /* 还没写 */ }
      }
      if (!up) { console.log('[walk] 第一次没拉起来，再试一次'); launch().unref(); }
      console.log(up ? '[walk] 桌面灵溪已重新拉起' : '[walk] 桌面灵溪没拉起，请手动启动');
    }
  }

  const summary = {
    ts: new Date().toISOString(),
    replacedRunning: before,
    passes: walkJsons,
    shots,
    ok: walkJsons.every((w) => w.ok),
  };
  await writeFile(path.join(outDir, 'ledger-walkthrough.json'), JSON.stringify(summary, null, 2), 'utf8');
  const failed = walkJsons.filter((w) => !w.ok);
  for (const w of walkJsons) console.log(`${w.ok ? '✅' : '❌'} ${w.label}走查 ${w.missing.length ? `缺步骤 ${w.missing.join(',')}` : ''}`);
  console.log(`\n${walkJsons.length - failed.length}/${walkJsons.length} 趟通过 → ${path.relative(root, outDir)}`);
  process.exit(failed.length ? 1 : 0);
}

await main();
