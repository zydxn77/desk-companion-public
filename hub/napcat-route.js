// NapCat 的「走哪条通路」开关：AstrBot 中转 ↔ 直连中枢。
//
// 为什么只能硬切：2026-11-13 实测 NapCat **不热加载** onebot 配置
// （改完 20 秒都没连新地址），所以切一条必须重启 NapCat 进程。
//
// 做法：两条客户端一直写在 onebot11_<uin>.json 里，只翻 enable 标志，
// 然后重启 NapCat。token 留在 NapCat 自己的配置里，中枢不碰。
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';

const DEFAULTS = {
  napcatDir: 'I:\\desk-companion\\NapCat.Shell.Windows.Node',
  onebotConfig: 'I:\\desk-companion\\NapCat.Shell.Windows.Node\\napcat\\config\\onebot11_12345678902.json',
  // 用这个脚本拉起（踩过坑：自己拼 `cmd /c call "bat" -q uin` 拉不起来）
  napcatStartCmd: 'I:\\desk-companion\\start-napcat.cmd',
  napcatPort: 6099,
  routes: {
    astrbot: { label: 'AstrBot 中转', client: 'AstrBot' },
    direct: { label: '直连中枢', client: 'LingxiDirect' },
  },
};

function portOpen(port, timeoutMs = 700) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host: '127.0.0.1', port });
    const done = (v) => { try { s.destroy(); } catch { /* 已关 */ } resolve(v); };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.setTimeout(timeoutMs, () => done(false));
  });
}

export function makeNapcatRoute({ config = {}, log } = {}) {
  const cfg = { ...DEFAULTS, ...config };
  const routes = cfg.routes ?? DEFAULTS.routes;

  async function readOnebot() {
    const raw = await fs.readFile(cfg.onebotConfig, 'utf8');
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  }

  // 当前走的是哪条：看哪个客户端 enable=true
  async function current() {
    try {
      const j = await readOnebot();
      const list = j?.network?.websocketClients ?? [];
      for (const [name, r] of Object.entries(routes)) {
        if (list.some((c) => c.name === r.client && c.enable !== false)) return name;
      }
      return '';
    } catch { return ''; }
  }

  // 哪几条是开着的（正常应该只有一条；两条都开会重复回话）
  async function enabledRoutes() {
    try {
      const j = await readOnebot();
      const list = j?.network?.websocketClients ?? [];
      return Object.entries(routes)
        .filter(([, r]) => list.some((c) => c.name === r.client && c.enable !== false))
        .map(([name]) => name);
    } catch { return []; }
  }

  // 只翻标志，不重建客户端（token/url 保持原样）
  async function setRoute(name) {
    const r = routes[name];
    if (!r) throw new Error(`没有这条通路：${name}`);
    const j = await readOnebot();
    const list = j?.network?.websocketClients ?? [];
    if (!list.some((c) => c.name === r.client)) {
      throw new Error(`NapCat 配置里没有客户端「${r.client}」，先手动加一条再切`);
    }
    for (const c of list) {
      if (Object.values(routes).some((x) => x.client === c.name)) c.enable = c.name === r.client;
    }
    await fs.writeFile(`${cfg.onebotConfig}.bak`, JSON.stringify(j, null, 2), 'utf8');
    await fs.writeFile(cfg.onebotConfig, JSON.stringify(j, null, 2), 'utf8');
    return name;
  }

  const run = (cmd, args) => new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: 20000 }, () => resolve());
  });

  // 重启 NapCat：只杀它目录下的 node.exe，绝不误伤别的 node（中枢自己也是 node），
  // 然后用 start-napcat.cmd 拉起，并等 6099 回来再返回。
  async function restart() {
    const ps = [
      `$d = '${cfg.napcatDir.replace(/'/g, "''")}'`,
      `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.ExecutablePath -like ($d + '*') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
    ].join('; ');
    await run('powershell.exe', ['-NoProfile', '-Command', ps]);
    await new Promise((r) => setTimeout(r, 1500));

    // 用 WMI 起（Invoke-CimMethod → 父亲是 wmiprvse.exe，不挂在我们的进程树里）。
    // 之前用 spawn/start 试过：脚本一退出，NapCat 就被一起带走（它挂在我们这棵树下面）。
    const startCmd = cfg.napcatStartCmd;
    const esc = startCmd.replace(/'/g, "''");
    const startPs = `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'cmd.exe /c "${esc}"' } | Out-Null`;
    await run('powershell.exe', ['-NoProfile', '-Command', startPs]);

    const t0 = Date.now();
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      if (await portOpen(cfg.napcatPort)) return { ok: true, ms: Date.now() - t0 };
    }
    return { ok: false, error: `NapCat 40 秒内没起来（等 ${cfg.napcatPort} 端口）` };
  }

  async function switchTo(name) {
    const prev = await current();
    if (prev === name) return { ok: true, already: true, route: name, label: routes[name].label };
    await setRoute(name);
    const boot = await restart();
    log?.write?.('info', 'qq', `QQ 通路切到 ${routes[name].label}（原 ${prev ? routes[prev].label : '无'}）${boot.ok ? `，NapCat 重启 ${Math.round(boot.ms / 1000)}s` : `，但 ${boot.error}`}`);
    if (!boot.ok) return { ok: false, route: name, label: routes[name].label, error: boot.error };
    return { ok: true, route: name, label: routes[name].label, previous: prev, ms: boot.ms };
  }

  return { current, enabledRoutes, setRoute, restart, switchTo, routes, config: cfg };
}
