// 应用使用观察器（2026-11-24）——「我手动开了个软件，她记住并写进白名单」
//
// 边界（很重要，别越）：
//   · 只扫**有主窗口**的进程，读 ProcessName / Path / 窗口标题只用于**过滤**，标题本身不落盘、不进记忆
//     —— 标题里可能有文档名、聊天对象，那是隐私；
//   · 不记「什么时候开了什么」的股票式历史，只记「这个 exe 见过几次、什么时候见过」，
//     落 data/app-usage.json，用户随时能看能删；
//   · 新软件写进 config.desktop.apps = standing scope（默认授权）。这是用户明确要的能力，
//     但不是无闸：危险命令/系统组件/安装包/已存在的一律不写，且要能一键关掉（config.desktop.learnApps=false）。
//
// 这个模块是纯逻辑：PowerShell 扫描、持久化、日志全由中枢注入，方便单测，不碰任何文件路径。

const DEFAULT_TICK_MS = 60_000;

// 和 tools/scan-apps.mjs 同一套判定口径（危险命令/安装包/卸载器）。别在这里放松。
const DANGEROUS = new Set([
  'cmd', 'powershell', 'pwsh', 'regedit', 'reg', 'regsvr32', 'rundll32', 'mshta',
  'cscript', 'wscript', 'taskkill', 'taskmgr', 'format', 'diskpart', 'bcdedit',
  'netsh', 'net', 'sc', 'schtasks', 'takeown', 'icacls', 'cipher', 'subst',
  'mklink', 'fsutil', 'vssadmin', 'bcdboot', 'bootrec', 'sfc', 'dism',
  'setup', 'install', 'uninstall', 'unins000', 'ace-setup64', 'anticheatexpert',
]);
const NOISE = /redistributable|runtime|installer|setup|package cache|windows.*assistant|安装助手/i;

// Windows 系统组件：有窗口也不学（explorer 例外，本来就在白名单里）
const SYSTEM_PROCESS = /^(svchost|dwm|lsass|smss|csrss|wininit|services|winlogon|system|registry|audiodg|conhost|fontdrvhost|sihost|shellexperiencehost|searchindexer|searchhost|startmenuexperiencehost|runtimebroker|applicationframehost|textinputhost|ctfmon|taskhostw|spoolsv|securityhealthsystray|userinit|logonui|lsm|sgrmbroker|compattelemetry|nvidia.*(container|overlay)|intel.*(service|hub)|amd.*service|electron|node)$/i;

export function normalizeExe(raw) {
  // 顺序要紧：注册表值是 "C:\x\a.exe",0 —— 先按逗号切，再去引号，
  // 反过来做会留下尾巴上的引号，导致 .exe$ 匹配不上（2026-11-24 踩过）。
  let p = String(raw ?? '').trim().split(',')[0].trim().replace(/^"|"$/g, '');
  if (!p) return '';
  if (!p.startsWith('\\\\')) p = p.replace(/\\+/g, '\\');
  return /\.exe$/i.test(p) ? p : '';
}

export function toKey(exe) {
  const base = (String(exe).match(/([^\\/]+)\.exe$/i)?.[1] ?? '').replace(/\.exe$/i, '');
  const key = String(base).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-').replace(/^-|-$/g, '');
  return key || '';
}

// 判定一个进程能不能学。返回 null = 跳过；否则 { key, cmd, label }
export function classify(row, known = new Set(), { appRoot = '' } = {}) {
  const name = String(row?.process ?? '').trim();
  const exe = normalizeExe(row?.path);
  if (!name || !exe) return null;                       // 系统进程常没 Path，拿不到就不学
  if (SYSTEM_PROCESS.test(name)) return null;
  const key = toKey(exe);
  if (!key || DANGEROUS.has(key) || DANGEROUS.has(name.toLowerCase())) return null;
  if (NOISE.test(name) || NOISE.test(exe)) return null;
  if (/\\windows\\/i.test(exe)) return null;             // C:\Windows 下的系统组件
  // 她自己（壳/中枢/workbuddy）的进程不学：否则每次启动都把 node_modules\electron 写进白名单
  if (appRoot && exe.toLowerCase().startsWith(String(appRoot).toLowerCase())) return null;
  if (known.has(key)) return null;                       // 已在白名单，不重复写
  return { key, cmd: exe, label: name };
}

export function createAppWatcher({
  config = {},
  appRoot = '',
  scan = async () => [],
  knownKeys = () => [],
  loadUsage = async () => ({}),
  saveUsage = async () => {},
  onLearn = async () => {},
  log = () => {},
  tickMs = DEFAULT_TICK_MS,
  now = () => Date.now(),
} = {}) {
  const cfg = {
    enabled: config.enabled !== false,
    writeWhitelist: config.writeWhitelist !== false,
    maxPerTick: Math.max(1, Math.min(20, Number(config.maxPerTick) || 3)),
  };
  let usage = {};          // key -> { cmd, label, count, firstSeen, lastSeen }
  let known = new Set();
  let timer = null;
  let running = false;

  async function load() {
    try {
      const raw = await loadUsage();
      usage = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch { usage = {}; }
    known = new Set((knownKeys() ?? []).map((k) => String(k)));
  }

  // 一次扫描：更新 usage，产出「这一轮新学的」候选
  async function tick() {
    if (running) return [];
    running = true;
    const learned = [];
    try {
      let rows = [];
      try { rows = await scan(); } catch (err) { log('warn', `应用观察扫描失败：${String(err?.message ?? err)}`); return []; }
      if (!Array.isArray(rows)) return [];
      const at = now();
      for (const row of rows) {
        // 计数用空 known：已经在白名单的软件也要接着记「开过几次」。
        // 写白名单那一步才用 known 去重，两件事别混在一起。
        const item = classify(row, new Set(), { appRoot });
        if (!item) continue;
        const prev = usage[item.key];
        usage[item.key] = {
          cmd: item.cmd, label: item.label,
          count: Number(prev?.count ?? 0) + 1,
          firstSeen: Number(prev?.firstSeen ?? at),
          lastSeen: at,
        };
      }
      // 先存观察，再写白名单：就算写白名单失败，也不丢「见过」这件事
      try { await saveUsage(usage); } catch (err) { log('warn', `应用观察落盘失败：${String(err?.message ?? err)}`); }
      if (cfg.writeWhitelist) {
        for (const [key, rec] of Object.entries(usage)) {
          if (learned.length >= cfg.maxPerTick) break;
          if (known.has(key)) continue;
          // 只学最近这一轮见到的（老的 usage 可能是上一版配置没写进去的；别一次性灌一堆）
          if (at - Number(rec.lastSeen ?? 0) > tickMs * 2) continue;
          try {
            await onLearn({ key, cmd: rec.cmd, label: rec.label });
            known.add(key);
            learned.push({ key, cmd: rec.cmd, label: rec.label });
            log('info', `学会新软件：${key}（${rec.label}）`);
          } catch (err) {
            log('warn', `写白名单失败（${key}）：${String(err?.message ?? err)}`);
          }
        }
      }
      return learned;
    } finally { running = false; }
  }

  function start() {
    if (timer || !cfg.enabled) return;
    timer = setInterval(() => { tick().catch(() => {}); }, tickMs);
    timer.unref?.();
  }
  function stop() { if (timer) { clearInterval(timer); timer = null; } }

  return {
    load, tick, start, stop,
    usage: () => structuredClone(usage),
    known: () => [...known],
    enabled: () => cfg.enabled,
  };
}

export default createAppWatcher;
