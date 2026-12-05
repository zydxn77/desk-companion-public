// 功能开关统一清单（2026-11-24）
import {
  FEATURES, listFeatures, getFeature, settingsDefaults,
  resolveValue, checkRequires, featureView, validateManifest, checkRuntimeGate,
} from '../hub/feature-manifest.js';
import { CAPABILITIES, capabilityIds } from '../hub/capabilities.js';
import { SETTINGS_DEFAULTS } from '../hub/settings.js';
import { createHub } from '../hub/index.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
}
const eq = (a, b, w) => { if (a !== b) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };
const ok = (c, w) => { if (!c) throw new Error(w ?? '应成立'); };

try {
  await check('清单自检：requires 指向的 id 都存在', async () => {
    const problems = validateManifest();
    eq(problems.length, 0, problems.join('；'));
  });

  await check('每个工具能力都在清单里有一条 cap: 记录', async () => {
    for (const id of capabilityIds()) {
      ok(getFeature(`cap:${id}`), `清单缺 cap:${id}`);
    }
  });

  await check('settings 默认值从清单派生，和 settings.js 完全一致', async () => {
    const d = settingsDefaults();
    eq(d.qqGroupChat, SETTINGS_DEFAULTS.qqGroupChat);
    eq(d.brainPreset, SETTINGS_DEFAULTS.brainPreset);
    eq(d.qqRoute, SETTINGS_DEFAULTS.qqRoute);
  });

  await check('config 默认值优先用实际配置，缺失才用清单默认', async () => {
    const f = getFeature('cfg.search');
    eq(resolveValue(f, { config: {} }), true, '没配就用清单默认 true');
    eq(resolveValue(f, { config: { search: { enabled: false } } }), false, '配了就用实际值');
  });

  await check('settings 值优先于清单默认', async () => {
    const f = getFeature('qqGroupChat');
    eq(resolveValue(f, { settings: { get: (k) => k === 'qqGroupChat' ? true : undefined } }), true);
    eq(resolveValue(f, { settings: { get: () => undefined } }), false, '读不到用清单默认');
  });

  await check('依赖判定：QQ 适配器关时群对话 locked，开时解锁', async () => {
    const closed = checkRequires('qqGroupChat', { settings: { get: () => true }, config: { adapters: { qq: { enabled: false } } } });
    eq(closed.locked, true);
    ok(closed.missing.some((m) => m.id === 'cfg.adapters.qq'));
    const open = checkRequires('qqGroupChat', { settings: { get: () => true }, config: { adapters: { qq: { enabled: true } } } });
    eq(open.locked, false);
    eq(open.ok, true);
  });

  await check('能力依赖：GSVI 关时 tts_synth locked', async () => {
    const locked = checkRequires('cap:tts_synth', { config: { gsvi: { enabled: false } } });
    eq(locked.locked, true);
    ok(locked.missing.some((m) => m.id === 'cfg.gsvi'));
    const ready = checkRequires('cap:tts_synth', { config: { gsvi: { enabled: true } } });
    eq(ready.locked, false);
  });

  await check('运行闸口：依赖显式关掉才拦，缺失/默认不拦', async () => {
    eq(checkRuntimeGate('tts_synth', { config: {} }).blocked, false, '没配不拦');
    eq(checkRuntimeGate('tts_synth', { config: { gsvi: { enabled: true } } }).blocked, false, '开了不拦');
    const off = checkRuntimeGate('tts_synth', { config: { gsvi: { enabled: false } } });
    eq(off.blocked, true, '显式关掉要拦');
    ok(off.reason.includes('本地语音合成'));
    eq(checkRuntimeGate('web_search', { config: { search: { enabled: false } } }).blocked, true);
    eq(checkRuntimeGate('file_read', { config: {} }).blocked, false, '无依赖的工具不受影响');
  });

  await check('视图只呈现 userTunable，死开关/内部项不出现', async () => {
    const view = featureView({ settings: { get: () => false }, config: {} });
    const all = Object.values(view).flat();
    ok(!all.some((x) => x.id === 'cfg.astrbotSend'), '死开关不该呈现');
    ok(all.some((x) => x.id === 'qqGroupChat'), '群对话该呈现');
    ok(all.every((x) => 'locked' in x && 'value' in x), '每项都要有 locked/value');
  });

  await check('中枢 hub/features 动作返回分组视图 + 自检结果', async () => {
    const data = await mkdtemp(path.join(tmpdir(), 'fmanifest-hub-'));
    const cfg = { adapters: {}, gsvi: { enabled: true } };
    const hub = await createHub({ dataDir: data, adaptersDir: path.resolve('hub/adapters'), port: 0, token: 't', skipLock: true, exitOnShutdown: false, config: cfg });
    try {
      const r = await hub.actions.request({ id: 'hub/features', target: 'hub', payload: {}, correlationId: 'feat1', origin: 'shell' });
      eq(r.state, 'done', r.error);
      ok(r.result.groups && Object.keys(r.result.groups).length > 0, '应返回分组');
      eq(r.result.problems.length, 0, '清单自检应通过');
    } finally {
      await hub.shutdown?.().catch(() => {});
      await rm(data, { recursive: true, force: true }).catch(() => {});
    }
  });

  await check('hub/capabilities 的 items 带 locked/lockReason，且 id/group 仍在', async () => {
    const data = await mkdtemp(path.join(tmpdir(), 'fmanifest-cap-'));
    const cfg = { adapters: {}, gsvi: { enabled: false } };
    const hub = await createHub({ dataDir: data, adaptersDir: path.resolve('hub/adapters'), port: 0, token: 't', skipLock: true, exitOnShutdown: false, config: cfg });
    try {
      const r = await hub.actions.request({ id: 'hub/capabilities', target: 'hub', payload: {}, correlationId: 'cap1', origin: 'shell' });
      eq(r.state, 'done', r.error);
      ok(r.result.items.every((x) => x.id && x.group && 'locked' in x), '每项要有 id/group/locked');
      const tts = r.result.items.find((x) => x.id === 'tts_synth');
      eq(tts.locked, true, 'GSVI 关时 tts_synth 该 locked');
      ok(tts.lockReason.includes('本地语音合成'));
    } finally {
      await hub.shutdown?.().catch(() => {});
      await rm(data, { recursive: true, force: true }).catch(() => {});
    }
  });

} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.error ? '  ' + r.error : ''}`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exitCode = 1;
}
