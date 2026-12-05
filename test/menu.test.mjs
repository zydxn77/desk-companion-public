import { readAppSource } from './_app-source.mjs';
// 菜单回归：线上配置的瓣名/上限/关键项，防止再漂
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const cfg = JSON.parse(readFileSync('config/hub.json', 'utf8'));
cfg.port = 0;                                     // 不抢 8790
cfg.openai = { ...cfg.openai, enabled: false };   // 不抢 8791
cfg.adapters.qq = { ...cfg.adapters.qq, enabled: false }; // 不抢 8792
const tmp = await mkdtemp(path.join(tmpdir(), 'menu-'));
let hub = null;
try {
  hub = await createHub({
    dataDir: path.join(tmp, 'data'),
    adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    config: cfg,
  });
  await new Promise((r) => setTimeout(r, 2000));
  const items = hub.gateway.menuItems();
  const meta = hub.gateway.menuMeta();

  await check('六个瓣名与配置一致（2026-11-24 撤掉「跟她聊」瓣）', async () => {
    const labels = meta.petals.map((p) => p.label);
    const want = ['QQ', '声音', '她的能力', '记忆与账', '桌面', '设置与修复'];
    for (const w of want) ok(labels.includes(w), `缺「${w}」`);
    ok(labels.length === 6, `应 6 瓣，实际 ${labels.length}`);
    for (const gone of ['跟她聊', '她在干嘛', '声音与游戏', '桌面与媒体', '设置与工具', '表情与看图']) {
      ok(!labels.includes(gone), `旧瓣「${gone}」应已移除`);
    }
  });

  await check('每瓣上限 14，容纳最满的瓣（声音 7 项）', async () => {
    ok(meta.itemsPerPetal === 14, `应 14，实际 ${meta.itemsPerPetal}`);
  });

  await check('每瓣项数不超上限（不再有被截掉、点不到的项）', async () => {
    const cap = meta.itemsPerPetal;
    const grouped = new Map();
    for (const it of items) {
      const c = (meta.containers ?? []).find((x) => x.accepts.includes(it.petal))
        ?? meta.petals.find((p) => p.id === it.petal);
      if (!c) continue;
      grouped.set(c.id, (grouped.get(c.id) ?? 0) + 1);
    }
    for (const [id, n] of grouped) ok(n <= cap, `瓣 ${id} 有 ${n} 项，超过上限 ${cap}`);
  });

  await check('关键项都在：音乐播放、换模型、改代码开关', async () => {
    for (const id of ['audio.prev', 'hub.switchBrain', 'hub.codeGrantToggle', 'hub.groupChatToggle']) {
      ok(items.some((i) => i.actionId === id || i.id === id), `缺 ${id}`);
    }
  });

  await check('删掉的项确实不在盘上', async () => {
    const gone = ['weather-refresh', 'weather-temp', 'hub.tokens', 'brain.tokens',
      'hub.modelState', 'hub.routeState', 'hub.groupChatState', 'hub.proactiveNow',
      'hub.reloadAdapters', 'local.soundtest', 'hub.codeGrantEnd',
      'brain.summary', 'hub.capabilities', 'local.editor',              // 2026-11-24 第二轮删减
      'hub.desktopShortcut', 'hub.removeDesktopShortcut',               // 放/收图标已合成为一个
      'hub.chatNew', 'local.chat'];                                     // 第三轮：撤掉整个「跟她聊」瓣
    for (const id of gone) ok(!items.some((i) => i.id === id), `${id} 应已从盘上撤掉`);
  });

  await check('放/收桌面图标合成一个开关（toggle 在，单项不在）', async () => {
    const t = items.find((i) => i.id === 'hub.toggleDesktopShortcut');
    ok(t && t.actionId === 'hub/toggleDesktopShortcut', '应有桌面图标一键切换');
    ok(t?.metricId === 'desktop.shortcut', '桌面图标开关应贴 desktop.shortcut 状态');
    ok(!items.some((i) => i.id === 'hub.desktopShortcut' || i.id === 'hub.removeDesktopShortcut'),
      '放/收图标不该再单列两格');
  });

  await check('QQ 相关项归到 qq 瓣，不再散落', async () => {
    const qq = items.filter((i) => i.petal === 'qq');
    ok(qq.length >= 4, `qq 瓣应有多项，实际 ${qq.length}`);
    // 2026-11-28：online 是「设置与修复」容器 accepts 里的合法 petal（微信状态 wechat.status 挂这里），
    // 旧断言把 online 和真正废弃的 more 一起禁了 —— 微信适配器启用后就误报。只禁 more。
    ok(!items.some((i) => i.petal === 'more'), '不该再有废弃的 more 类别');
    ok(cfg.menu.containers.some((c) => c.id === 'fix' && c.accepts.includes('online')),
      'online 必须由某个容器接纳，不能真散落');
    const toggle = qq.find((i) => i.id === 'hub.groupChatToggle');
    ok(toggle?.metricId === 'qq.groupChat', '群对话开关应贴 qq.groupChat 状态');
  });

  await check('改代码合成一键切换（toggle 在，开始/结束单项不在）', async () => {
    const t = items.find((i) => i.id === 'hub.codeGrantToggle');
    ok(t && t.metricId === 'code.grant', '改代码开关应贴 code.grant 状态');
    ok(!items.some((i) => i.id === 'hub.codeGrant' || i.id === 'hub.codeGrantEnd'), '开始/结束改代码不该再单列');
  });

  await check('壳本地项归属新瓣：退出/重启在 fix，撤掉的项不在 LOCAL_MENU', async () => {
    const src = readAppSource();
    ok(/id: 'local\.quit', petal: 'fix'/.test(src), 'local.quit 应挂在 fix');
    ok(!src.includes('local.moveDisplay'), 'app.js 里还有 local.moveDisplay');
    ok(!/id: 'local\.soundtest'/.test(src), '试听提示音的菜单项应已从壳 LOCAL_MENU 删掉');
    ok(!/id: 'local\.chat'/.test(src), '「跟她说话」的菜单项应已从壳 LOCAL_MENU 撤掉');
    ok(!/id: 'local\.editor'/.test(src), '「摆菜单」的菜单项应已从壳 LOCAL_MENU 撤掉');
  });

  await check('声音瓣合并了 voice + game 两类', async () => {
    const voice = (meta.containers ?? []).find((c) => c.id === 'voice');
    ok(voice?.accepts?.includes('voice') && voice?.accepts?.includes('game'), '声音瓣应收 voice 和 game');
  });

  await check('无孤儿项：每项都能被某个容器接纳', async () => {
    const legal = new Set((meta.containers ?? []).flatMap((c) => c.accepts));
    const orphans = items.filter((i) => !legal.has(i.petal));
    ok(orphans.length === 0, `孤儿项：${orphans.map((i) => `${i.label}(${i.petal})`).join(', ')}`);
  });
} finally {
  try { await hub?.shutdown(0, 'test'); } catch { /* 已退 */ }
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
