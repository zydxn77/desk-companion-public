// 预设 → 主备轮换接线：fallbacks 必须跟着预设走，挂了自动切备用，恢复后切回主。
// 不碰真 key、不碰真中枢：只用 provider 级 mock + 真的 presetPatch/nextReachablePreset 逻辑复刻。
import assert from 'node:assert/strict';

// —— 被测：presetPatch 的字段透传规则（与 hub/index.js:1015 保持一致）——
function presetPatch(presets, name) {
  const p = presets[name];
  if (!p) throw new Error(`没有这个模型预设：${name}`);
  const patch = { baseUrl: p.baseUrl, model: p.model, apiKeyFile: p.apiKeyFile ?? '', noKey: p.noKey === true };
  if (p.maxTokens !== undefined) patch.maxTokens = Number(p.maxTokens) || 0;
  if (p.timeoutMs !== undefined) patch.timeoutMs = Number(p.timeoutMs) || 120000;
  if (Array.isArray(p.fallbacks)) patch.fallbacks = p.fallbacks.map((f) => ({ ...(f ?? {}) }));
  return patch;
}

// —— 被测：failover（与 hub/model/failover.js 同语义）——
import { createFailoverProvider } from '../hub/model/failover.js';

const cfg = JSON.parse((await import('node:fs')).readFileSync(new URL('../config/hub.json', import.meta.url), 'utf8'));
const presets = cfg.adapters.brain.config.presets;
let passed = 0;
const check = (name, fn) => { try { fn(); console.log('✅', name); passed++; } catch (e) { console.error('❌', name, e.message); process.exitCode = 1; } };

check('presetPatch：ark 带出 4 条方舟备用', () => {
  const patch = presetPatch(presets, 'ark');
  assert.equal(patch.model, 'doubao-seed-2-1-lite-260915');
  assert.equal(Array.isArray(patch.fallbacks), true);
  assert.deepEqual(patch.fallbacks.map((f) => f.model), [
    'doubao-seed-2-1-turbo-260628',
    'glm-5-3-flash-260828',
    'kimi-k3-1-pro-261024',
    'deepseek-v4-1-flash-economy-261017',
  ]);
});

check('presetPatch：deepseek/本地预设不带备用（不拿错密钥）', () => {
  for (const n of ['deepseek', 'ollama', 'lmstudio']) {
    assert.equal(patchHasFallback(presets, n), false, `${n} 不该带 fallbacks`);
  }
});
function patchHasFallback(p, n) { return Object.hasOwn(presetPatch(p, n), 'fallbacks'); }

// 主挂备活的轮换：429(rate_limit) 属可重试，应切到备用
{
  const main = { name: 'lite', complete: async () => { const e = new Error('429'); e.kind = 'rate_limit'; throw e; } };
  const backup = { name: 'turbo', complete: async () => ({ text: 'ok', model: 'turbo' }) };
  const fo = createFailoverProvider({ providers: [main, backup] });
  const out = await fo.complete({ messages: [] });
  check('主线路 429 → 自动切备用成功', () => {
    assert.equal(out.text, 'ok');
    assert.equal(out.model, 'turbo');
  });
}

// 主恢复 → 下次请求优先用主（不做永久降级）
{
  let mainUp = false;
  let mainHits = 0;
  const main = { name: 'lite', complete: async () => {
    mainHits++;
    if (!mainUp) { const e = new Error('429'); e.kind = 'rate_limit'; throw e; }
    return { text: 'main', model: 'lite' };
  } };
  const backup = { name: 'turbo', complete: async () => ({ text: 'backup', model: 'turbo' }) };
  const fo = createFailoverProvider({ providers: [main, backup] });
  const a = await fo.complete({ messages: [] });
  assert.equal(a.model, 'turbo');
  mainUp = true;
  const b = await fo.complete({ messages: [] });
  check('主恢复后切回主线路', () => {
    assert.equal(b.model, 'lite');
    assert.equal(mainHits, 2);
  });
}

// 全部失败 → 抛最后一个错误
{
  const bad1 = { name: 'a', complete: async () => { const e = new Error('429'); e.kind = 'rate_limit'; throw e; } };
  const bad2 = { name: 'b', complete: async () => { const e = new Error('503'); e.kind = 'network'; throw e; } };
  const fo = createFailoverProvider({ providers: [bad1, bad2] });
  let err = null;
  try { await fo.complete({ messages: [] }); } catch (e) { err = e; }
  check('全部失败抛最后一个错误（保留 kind）', () => {
    assert.ok(err);
    assert.equal(err.message, '503');
    assert.equal(err.kind, 'network');
  });
}

// auth 错误不换线（密钥坏了要吵，不能悄悄盖住）
{
  const main = { name: 'lite', complete: async () => { const e = new Error('401'); e.kind = 'auth'; throw e; } };
  const backup = { name: 'turbo', complete: async () => ({ text: 'should-not-happen' }) };
  const fo = createFailoverProvider({ providers: [main, backup] });
  let err = null;
  try { await fo.complete({ messages: [] }); } catch (e) { err = e; }
  check('auth 错误不换线（不掩盖密钥问题）', () => {
    assert.ok(err);
    assert.equal(err.message, '401');
  });
}

// 2026-11-25 实测 bug：simple 池轮换里，glm-flash「正常返回但内容为空」，
// 原来直接 return 空结果 → 轮换断在它身上，后面的 kimi/deepseek 没机会，整轮报「模型没回内容」。
// 这里锁住「空内容要当失败继续换下一个」。
check('simple 池：模型返回空内容时继续换下一个，不直接 return', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../hub/adapters/brain/index.js', import.meta.url), 'utf8');
  const m = /const empty = !out \|\| \(!String\(out\.text \?\? ''\)\.trim\(\) && !\(out\.toolCalls\?\.length\)\);[\s\S]{0,260}?continue;/.exec(src);
  assert.ok(m, '空内容判定 + continue 逻辑不在了（回归：GLM 空结果会掐断轮换）');
  const block = m[0];
  assert.match(block, /_cooldowns\.set/, '空内容也要冷却该模型，别每句都撞');
});

console.log(`brain-preset-fallback: ${passed} 通过`);
