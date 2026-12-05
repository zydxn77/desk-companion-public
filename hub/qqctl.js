// QQ 桥的启停控制（AstrBot + NapCat）—— 给「功能里一键联通 QQ」用
//
// 目标：以后不用双击黑窗口的 cmd，壳里点一下就行，而且**不弹控制台**。
// - AstrBot：直接 spawn `uv\bin\astrbot.exe run`，windowsHide + detached，日志它自己写 run.log
// - NapCat：如果没在跑，用 napcat.quick.bat 起（隐藏窗口）；已经在跑就跳过
// - 停：只停 AstrBot，不动 NapCat（避免把用户自己的 QQ 一起杀了）

import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';

const DEFAULTS = {
  // 2026-12-01：旧大肥鱼目录已删；AstrBot 独立装在 I:\desk-companion\astrbot（纯官方，端口 6285）
  astrbotExe: 'I:\\desk-companion\\astrbot\\uv\\bin\\astrbot.exe',
  astrbotDir: 'I:\\desk-companion\\astrbot\\astrbot',
  napcatBat: 'I:\\desk-companion\\NapCat.Shell.Windows.Node\\napcat.bat',
  port: 6285,
  electronExe: '',
  projectRoot: '',
  napcatAutoStart: false,
};

function portOpen(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host: '127.0.0.1', port });
    const done = (v) => { try { s.destroy(); } catch { /* 已关 */ } resolve(v); };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.setTimeout(timeoutMs, () => done(false));
  });
}

export function makeQqCtl({ config = {}, log, dataDir, portOpen: probe = portOpen } = {}) {
  const cfg = { ...DEFAULTS, ...config };
  const stateFile = path.join(dataDir ?? 'data', 'qq-bridge.json');

  const readState = () => {
    try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return {}; }
  };
  const writeState = (obj) => {
    try { fs.mkdirSync(path.dirname(stateFile), { recursive: true }); fs.writeFileSync(stateFile, JSON.stringify(obj, null, 2), 'utf8'); } catch { /* 忽略 */ }
  };

  async function status() {
    const up = await portOpen(cfg.port);
    return { astrbot: up, port: cfg.port, ...readState() };
  }

  async function start() {
    if (await portOpen(cfg.port)) return { ok: true, already: true, port: cfg.port };

    if (!fs.existsSync(cfg.astrbotExe)) throw new Error(`找不到 AstrBot：${cfg.astrbotExe}`);
    if (!fs.existsSync(cfg.astrbotDir)) throw new Error(`找不到 AstrBot 目录：${cfg.astrbotDir}`);

    // 1) AstrBot（隐藏窗口）
    const child = spawn(cfg.astrbotExe, ['run'], {
      cwd: cfg.astrbotDir,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      stdio: 'ignore',
      windowsHide: true,
      detached: true,
    });
    child.unref();
    writeState({ astrbotPid: child.pid, startedAt: Date.now() });

    // 2) 等端口起来（最多 60s）
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 500));
      if (await portOpen(cfg.port)) {
        // 3) NapCat 默认不自动起：它自己会拉起一份 QQ，双开同一个号会把 QQ 数据搞崩
        const napcatUp = await portOpen(3001).catch(() => false);
        if (cfg.napcatAutoStart && !napcatUp && fs.existsSync(cfg.napcatBat)) {
          const nc = spawn('cmd.exe', ['/c', cfg.napcatBat], {
            cwd: path.dirname(cfg.napcatBat),
            stdio: 'ignore',
            windowsHide: true,
            detached: true,
          });
          nc.unref();
        }
        log?.write?.('info', 'hub', `QQ 桥已联通（AstrBot :${cfg.port}）`);
        return { ok: true, port: cfg.port, pid: child.pid };
      }
    }
    throw new Error('AstrBot 60 秒内没起来（看 I:\\desk-companion\\astrbot\\astrbot\\run.log）');
  }

  const kill = (args) => new Promise((resolve) => {
    const p = spawn('taskkill', args, { stdio: 'ignore', windowsHide: true });
    p.on('exit', () => resolve());
    p.on('error', () => resolve());
  });

  async function stop() {
    const st = readState();
    if (st.astrbotPid) {
      try { process.kill(st.astrbotPid); } catch { /* 已退 */ }
      await kill(['/PID', String(st.astrbotPid), '/T', '/F']);
    }
    // 兜底：按进程名收 —— 手动起的 AstrBot 也归「断开 QQ」管
    await kill(['/IM', 'astrbot.exe', '/T', '/F']);
    writeState({ astrbotPid: null, stoppedAt: Date.now() });
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 300));
      if (!(await portOpen(cfg.port))) return { ok: true, port: cfg.port };
    }
    return { ok: false, reason: '还在跑（可能不是本程序起的）' };
  }

  // 桌面快捷方式（开机后从桌面点一下就能起）
  function desktopDirs() {
    const list = [];
    const add = (p) => { if (p && !list.includes(p)) list.push(p); };
    try {
      add(process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'Desktop') : '');
      add(process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'OneDrive', '桌面') : '');
    } catch { /* 忽略 */ }
    add(process.env.PUBLIC ? path.join(process.env.PUBLIC, 'Desktop') : '');
    return list.filter((d) => d && fs.existsSync(d));
  }

  // 清掉所有「桌面灵溪*.lnk」——多点几下也只会剩一个
  function cleanShortcuts() {
    let removed = 0;
    for (const dir of desktopDirs()) {
      let files = [];
      try { files = fs.readdirSync(dir); } catch { continue; }
      for (const f of files) {
        if (/^桌面灵溪.*\.lnk$/i.test(f)) {
          try { fs.rmSync(path.join(dir, f), { force: true }); removed += 1; } catch { /* 忽略 */ }
        }
      }
    }
    return removed;
  }

  async function removeDesktopShortcut() {
    return { ok: true, removed: cleanShortcuts() };
  }

  // 图标在不在桌面上（一键切换用）：只读，不改动任何文件
  function hasDesktopShortcut() {
    for (const dir of desktopDirs()) {
      let files = [];
      try { files = fs.readdirSync(dir); } catch { continue; }
      if (files.some((f) => /^桌面灵溪.*\.lnk$/i.test(f))) return true;
    }
    return false;
  }

  async function desktopShortcut({ target, args = '.', cwd = cfg.projectRoot, name = '桌面灵溪' } = {}) {
    cleanShortcuts();   // 先清旧，避免出现复数图标
    const exe = target ?? cfg.electronExe;
    if (!exe || !fs.existsSync(exe)) throw new Error(`找不到 electron：${exe ?? '(未配置)'}`);
    const ps = [
      '$ws = New-Object -ComObject WScript.Shell;',
      `$lnk = $ws.CreateShortcut([IO.Path]::Combine([Environment]::GetFolderPath('Desktop'), '${name}.lnk'));`,
      `$lnk.TargetPath = '${exe.replace(/'/g, "''")}';`,
      `$lnk.Arguments = '${String(args).replace(/'/g, "''")}';`,
      cwd ? `$lnk.WorkingDirectory = '${cwd.replace(/'/g, "''")}';` : '',
      `$lnk.Description = '${name}';`,
      '$lnk.Save()',
    ].filter(Boolean).join(' ');
    await new Promise((resolve, reject) => {
      const p = spawn('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'ignore', windowsHide: true });
      p.on('error', reject);
      p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`创建快捷方式失败 code=${code}`))));
    });
    return { ok: true, name };
  }

  // 整条链路的概览（2026-12-01 改）：QQ 现在 = NapCat → AstrBot 反向 WS（6199）→ 灵溪 Provider（8791）。
  // 旧架构是 NapCat → 中枢直连（8792），clients 只统计那条直连；AstrBot 链路要另外探 6199。
  // 探测 6199 与 NapCat 6099 同时在 → 判定为「经 AstrBot 接通」，不再误报「待登录」。
  async function overview({ clients = 0 } = {}) {
    const [napcat, hubqq, astrbot] = await Promise.all([probe(6099), probe(8792), probe(6199)]);
    const direct = clients > 0;
    const viaAstrbot = !direct && astrbot && napcat;
    const link = direct || viaAstrbot;
    let value;
    // 文案把「中枢在线」和「QQ 有没有连上」分开写，避免「未接中枢」被误读成中枢挂了。
    if (direct) value = napcat ? 'QQ 已接通' : `已接通（${clients}）`;
    else if (viaAstrbot) value = 'QQ 已接通 · 经 AstrBot';
    else if (napcat) value = hubqq ? '中枢在线 · QQ 待登录' : '中枢没起 · QQ 在等';
    else if (hubqq) value = '中枢在线 · QQ 没开';
    else value = 'QQ 与中枢都没开';
    const level = link ? 'ok' : (napcat || hubqq ? 'warn' : 'bad');
    return { napcat, hubqq, astrbot, clients, link, level, value };
  }

  return { start, stop, status, overview, desktopShortcut, removeDesktopShortcut, hasDesktopShortcut, config: cfg };
}
