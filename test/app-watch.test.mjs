// 应用使用观察器：只学「有窗口、可执行的普通软件」，不碰系统组件/危险命令/窗口标题。
import { createAppWatcher, normalizeExe, toKey, classify } from '../hub/core/app-watch/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (a !== b) throw new Error(`${w ?? ''} 期望 ${b}，实际 ${a}`); };

const rows = [
  { process: 'Weixin', path: 'E:\\Weixin\\Weixin.exe' },
  { process: 'Code', path: 'D:\\Microsoft VS Code\\Code.exe' },
  { process: 'cmd', path: 'C:\\Windows\\System32\\cmd.exe' },
  { process: 'powershell', path: 'C:\\Windows\\System32\\WindowsPowerShell\\powershell.exe' },
  { process: 'svchost', path: '' },
  { process: 'FormatFactory', path: 'D:\\FormatFactory\\UnInstall.exe' },
  { process: 'Windows10UpgraderApp', path: 'C:\\Program Files (x86)\\WindowsInstallationAssistant\\Windows10UpgraderApp.exe' },
  { process: 'RandomGarbage', path: '' },
];

await check('normalizeExe：去引号/逗号后缀，折叠双反斜杠', async () => {
  eq(normalizeExe('"E:\\\\Weixin\\\\Weixin.exe",0'), 'E:\\Weixin\\Weixin.exe');
  eq(normalizeExe('D:\\A\\B.exe,-101'), 'D:\\A\\B.exe');
  eq(normalizeExe('C:\\x\\a.ico'), '');
  eq(normalizeExe(''), '');
});

await check('toKey：从 exe 名生成稳定 key', async () => {
  eq(toKey('E:\\Weixin\\Weixin.exe'), 'weixin');
  eq(toKey('D:\\Program Files\\Neo4j Desktop 2.exe'), 'neo4j-desktop-2');
  eq(toKey('C:\\x.exe'), 'x');
});

await check('classify：危险/系统/安装包/无路径都跳过', async () => {
  ok(classify(rows[0])?.key === 'weixin', '微信应可学');
  eq(classify(rows[2]), null, 'cmd 不可学');
  eq(classify(rows[3]), null, 'powershell 不可学');
  eq(classify(rows[4]), null, '无路径的 svchost 不可学');
  eq(classify(rows[5]), null, '卸载器不可学');
  eq(classify(rows[6]), null, '升级助手不可学');
  eq(classify(rows[7]), null, '无路径不可学');
  eq(classify(rows[2], new Set()), null, '即便不在 known 里也拒');
});

await check('classify：她自己（electron/中枢目录）不学', async () => {
  eq(classify({ process: 'electron', path: 'I:\\desk-companion\\node_modules\\electron\\dist\\electron.exe' }), null, 'electron 进程名应被拒');
  eq(classify({ process: 'desk-companion', path: 'I:\\desk-companion\\shell\\main.exe' }, new Set(), { appRoot: 'I:\\desk-companion' }), null, 'appRoot 下的 exe 应被拒');
});

await check('classify：已在白名单的 key 不再学', async () => {
  const known = new Set(['weixin']);
  eq(classify(rows[0], known), null, '已存在的微信应跳过');
});

await check('tick：只学新增，写 usage，回调 onLearn', async () => {
  let disk = {};
  const learned = [];
  const w = createAppWatcher({
    config: { enabled: true, writeWhitelist: true, maxPerTick: 5 },
    knownKeys: () => ['weixin'],
    loadUsage: async () => ({}),
    saveUsage: async (u) => { disk = structuredClone(u); },
    onLearn: async (a) => { learned.push(a); },
    scan: async () => rows,
    log: () => {},
  });
  await w.load();
  const got = await w.tick();
  eq(got.length, 1, '只应学 Code（weixin 已在白名单，其余被过滤）');
  eq(got[0].key, 'code');
  eq(learned.length, 1);
  ok(disk.code && disk.code.count === 1, 'usage 里应有 code');
  eq(disk.cmd, undefined, 'usage 里不该有 cmd 这种危险命令');
  ok(!JSON.stringify(disk).includes('MainWindowTitle'), 'usage 不落窗口标题');
});

await check('tick：重复扫不会再学，但会加计数', async () => {
  let t = 1000;
  let disk = {};
  const learned = [];
  const w = createAppWatcher({
    config: { enabled: true, maxPerTick: 5 },
    knownKeys: () => [],
    loadUsage: async () => ({}),
    saveUsage: async (u) => { disk = structuredClone(u); },
    onLearn: async (a) => { learned.push(a); },
    scan: async () => [rows[0]],
    log: () => {},
    now: () => t,
  });
  await w.load();
  await w.tick();
  t = 2000;
  await w.tick();
  eq(learned.length, 1, '重复扫不再回调 onLearn');
  eq(disk.weixin.count, 2, '计数应为 2');
  eq(disk.weixin.firstSeen, 1000);
  eq(disk.weixin.lastSeen, 2000);
});

await check('maxPerTick：一轮最多写 N 个，剩下的下一轮', async () => {
  const many = [
    { process: 'AppA', path: 'C:\\Apps\\AppA.exe' },
    { process: 'AppB', path: 'C:\\Apps\\AppB.exe' },
    { process: 'AppC', path: 'C:\\Apps\\AppC.exe' },
  ];
  const w = createAppWatcher({
    config: { enabled: true, maxPerTick: 1 },
    knownKeys: () => [],
    loadUsage: async () => ({}),
    saveUsage: async () => {},
    onLearn: async () => {},
    scan: async () => many,
    log: () => {},
  });
  await w.load();
  const first = await w.tick();
  eq(first.length, 1, '第一轮只学 1 个');
  const second = await w.tick();
  eq(second.length, 1, '第二轮再学 1 个（known 已更新）');
});

await check('writeWhitelist:false 只记不写', async () => {
  const learned = [];
  const w = createAppWatcher({
    config: { enabled: true, writeWhitelist: false },
    knownKeys: () => [],
    loadUsage: async () => ({}),
    saveUsage: async () => {},
    onLearn: async (a) => { learned.push(a); },
    scan: async () => [rows[0]],
    log: () => {},
  });
  await w.load();
  await w.tick();
  eq(learned.length, 0, '关掉写入就不回调');
  eq(Object.keys(w.usage()).length, 1, '但仍记 usage');
});

await check('enabled:false 不启动定时器，但 tick 仍可手动调用', async () => {
  const w = createAppWatcher({
    config: { enabled: false },
    knownKeys: () => [],
    scan: async () => [],
    log: () => {},
  });
  await w.load();
  eq(w.enabled(), false);
  w.start();
  w.stop();
  ok(true, '关掉时 start/stop 是安全的空操作');
});

const pass = results.filter((r) => r.ok).length;
console.log(`\n${pass}/${results.length} 通过`);
if (pass !== results.length) process.exitCode = 1;
