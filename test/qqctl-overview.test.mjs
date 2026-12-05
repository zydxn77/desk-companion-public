// QQ 链路概览文案：把「中枢在线」和「QQ 有没有连上」分开写，别让人误读成中枢挂了。
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeQqCtl } from '../hub/qqctl.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const tmpRoot = await mkdtemp(path.join(tmpdir(), 'qqctl-overview-'));
const ctl = (ports) => makeQqCtl({
  dataDir: tmpRoot,
  log: { write() {} },
  portOpen: async (p) => !!ports[p],
});

await check('NapCat 在 + 中枢在 + 没连上 → 明确写中枢在线、QQ 待登录', async () => {
  const o = await ctl({ 6099: true, 8792: true }).overview({ clients: 0 });
  ok(o.value.includes('中枢在线'), `应含「中枢在线」，实际: ${o.value}`);
  ok(o.value.includes('QQ'), `应提到 QQ，实际: ${o.value}`);
  ok(!o.value.includes('未接中枢'), `不该再说「未接中枢」，实际: ${o.value}`);
  ok(o.level === 'warn', `QQ 没连上仍是预警色，实际: ${o.level}`);
});

await check('连上了 → 说 QQ 已接通、绿灯', async () => {
  const o = await ctl({ 6099: true, 8792: true }).overview({ clients: 1 });
  ok(o.link === true, 'clients>0 应判定为已接通');
  ok(o.value.includes('已接通'), `实际: ${o.value}`);
  ok(o.level === 'ok', `实际: ${o.level}`);
});

await check('经 AstrBot 接通（NapCat 6099 + AstrBot 6199，无直连）→ 说已接通、绿灯', async () => {
  const o = await ctl({ 6099: true, 8792: false, 6199: true }).overview({ clients: 0 });
  ok(o.astrbot === true, '应识别 AstrBot 6199 在跑');
  ok(o.link === true, '经 AstrBot 应判定为已接通');
  ok(o.value.includes('AstrBot'), `实际: ${o.value}`);
  ok(!o.value.includes('待登录'), `不该报待登录，实际: ${o.value}`);
  ok(o.level === 'ok', `实际: ${o.level}`);
});

await check('只有 AstrBot、没 NapCat → 不算接通（避免空跑误报）', async () => {
  const o = await ctl({ 6099: false, 6199: true }).overview({ clients: 0 });
  ok(o.link === false, '没 NapCat 不该判定接通');
});

await check('NapCat 在但中枢没起 → 说中枢没起', async () => {
  const o = await ctl({ 6099: true }).overview({ clients: 0 });
  ok(o.value.includes('中枢没起'), `实际: ${o.value}`);
});

await check('中枢在但 QQ 没开 → 说中枢在线', async () => {
  const o = await ctl({ 8792: true }).overview({ clients: 0 });
  ok(o.value.includes('中枢在线'), `实际: ${o.value}`);
  ok(o.value.includes('QQ 没开'), `实际: ${o.value}`);
});

await check('两个都没开 → 如实说都没开，红灯', async () => {
  const o = await ctl({}).overview({ clients: 0 });
  ok(o.level === 'bad', `实际: ${o.level}`);
  ok(!o.value.includes('中枢在线'), `不该说中枢在线，实际: ${o.value}`);
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
process.exit(failed.length ? 1 : 0);
