// 副本陪玩开关单测：前台游戏识别 + 档案匹配 + 动作接线。
// 不启中枢、不碰真机窗口 —— PowerShell 读窗口用注入的 runImpl 打桩。
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { normalizeGame, parseForeground, pickGameBoss, detectForegroundGame } from '../hub/core/raid/detect.js';
import { makeRaider } from '../hub/core/raid/index.js';
import { ActionManager } from '../hub/actions.js';

let passed = 0;
function check(name, fn) { try { fn(); console.log('✅', name); passed++; } catch (e) { console.error('❌', name, e.message); process.exitCode = 1; } }
async function checkAsync(name, fn) { try { await fn(); console.log('✅', name); passed++; } catch (e) { console.error('❌', name, e.message); process.exitCode = 1; } }

check('normalizeGame：大小写/下划线/空格抹平，保留汉字', () => {
  assert.equal(normalizeGame('Maplestory_Classic'), 'maplestoryclassic');
  assert.equal(normalizeGame('  冒险岛 - 动物园  '), '冒险岛动物园');
  assert.equal(normalizeGame(null), '');
});

check('parseForeground：正常 JSON 解析；坏输出/空进程返回 null', () => {
  assert.deepEqual(parseForeground('{"process":"Maplestory","title":"冒险岛"}'), { process: 'Maplestory', title: '冒险岛' });
  assert.equal(parseForeground('not json'), null);
  assert.equal(parseForeground('{"process":"","title":""}'), null);
  assert.equal(parseForeground(undefined), null);
});

check('pickGameBoss：命中已录档案（进程名/标题都能匹配）', () => {
  const archives = [{ id: 'maplestory', name: '冒险岛', count: 3 }];
  assert.deepEqual(pickGameBoss({ process: 'Maplestory_Classic', title: '冒险岛' }, archives),
    { boss: 'maplestory', name: '冒险岛', matched: true });
  assert.deepEqual(pickGameBoss({ process: 'other', title: '冒险岛 - 天空之城' }, archives),
    { boss: 'maplestory', name: '冒险岛', matched: true });
});

check('pickGameBoss：没录过 → 用进程名建档，matched=false', () => {
  const r = pickGameBoss({ process: 'Wow_Classic', title: '魔兽世界' }, []);
  assert.equal(r.boss, 'wowclassic');
  assert.equal(r.matched, false);
  assert.equal(r.name, '魔兽世界');
});

check('pickGameBoss：认不出返回 null，不瞎开', () => {
  assert.equal(pickGameBoss(null, []), null);
  assert.equal(pickGameBoss({ process: '', title: '' }, []), null);
});

await checkAsync('detectForegroundGame：runImpl 失败/坏输出都返回 null，不抛', async () => {
  assert.equal(await detectForegroundGame({ runImpl: async () => ({ code: -1, out: '', err: 'x' }) }), null);
  assert.equal(await detectForegroundGame({ runImpl: async () => ({ code: 0, out: 'garbage' }) }), null);
  assert.equal(await detectForegroundGame({ runImpl: async () => { throw new Error('boom'); } }), null);
  const ok = await detectForegroundGame({ runImpl: async () => ({ code: 0, out: '{"process":"Maplestory","title":"冒险岛"}' }) });
  assert.deepEqual(ok, { process: 'Maplestory', title: '冒险岛' });
});

await checkAsync('hub/raidCompanion 动作：已挂载、非危险（不进 confirming）、没接控制器时明确报错', async () => {
  const bus = { emitFromHub() {}, subscribe() {} };
  const log = { info() {}, warn() {}, error() {} };
  const seen = [];
  const ctl = { toggle: async (p) => { seen.push(p); return { ok: true, watching: true }; } };
  const a = new ActionManager({ bus, log, actionsFile: null, raidCompanion: ctl });
  const r = await a.request({ id: 'hub/raidCompanion', payload: {}, correlationId: 'mount-1' });
  assert.equal(r.state, 'done', '非危险动作应直接执行，不该停在 confirming');
  assert.equal(seen.length, 1, '控制器应被调用一次');
  const bare = new ActionManager({ bus, log, actionsFile: null });
  let badErr = '';
  try { await bare.request({ id: 'hub/raidCompanion', payload: {}, correlationId: 'mount-2' }); }
  catch (e) { badErr = String(e?.message ?? e); }
  assert.ok(badErr.includes('没接上'), badErr || '应明确报「没接上」');
});

await checkAsync('陪玩开关全流程：开→读游戏→开看图；关→停看图（隔离实例）', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'raid-companion-'));
  try {
    const notices = [];
    const metrics = [];
    const bus = { emitFromHub: (e) => { if (e.type === 'notice') notices.push(e); if (e.type === 'metric' && e.payload?.id === 'raid.companion') metrics.push(e); }, subscribe() {} };
    const log = { info() {}, warn() {}, error() {} };
    const raider = makeRaider({ dir: tmp, now: () => Date.now(), log });

    // 复制 hub/index.js 里的控制器逻辑（同一份语义，隔离验证）
    const emit = (state) => bus.emitFromHub({ type: 'metric', payload: { id: 'raid.companion', label: '副本陪玩', value: state.watching ? (state.bossName || state.bossId || '开') : '关', level: state.watching ? 'ok' : 'off' } });
    let fg = { process: 'Maplestory_Classic', title: '冒险岛' };
    const ctl = {
      toggle: async (payload = {}) => {
        const rt = raider.runtime;
        const want = /^(off|0|false|关|stop)$/i.test(String(payload.mode ?? '')) ? false : !rt.watching;
        if (!want) {
          const state = await raider.setActive({ watching: false });
          emit({ ...state, bossName: rt.bossId });
          bus.emitFromHub({ type: 'notice', payload: { title: '副本陪玩', text: '关了', level: 'info' } });
          return { ok: true, watching: false, state };
        }
        const pick = pickGameBoss(fg, await raider.list());
        if (!pick) return { ok: false, error: '认不出当前游戏' };
        const state = await raider.setActive({ boss: pick.boss, watching: true });
        emit({ ...state, bossName: pick.name });
        bus.emitFromHub({ type: 'notice', payload: { title: '副本陪玩', text: pick.matched ? '开了' : '开了但没录机制', level: 'info' } });
        return { ok: true, watching: true, boss: pick.boss, matched: pick.matched, state };
      },
    };
    const actions = new ActionManager({ bus, log, actionsFile: null, raidCompanion: ctl });

    // 第一次开：没档案 → matched=false，但确实开了看图
    const r1 = await actions.request({ id: 'hub/raidCompanion', payload: {}, correlationId: 'c1', origin: 'shell' });
    assert.equal(r1.state, 'done', JSON.stringify(r1));
    assert.equal(r1.result.matched, false);
    assert.equal(raider.runtime.watching, true);
    assert.equal(raider.runtime.bossId, 'maplestoryclassic');
    assert.notEqual(metrics.at(-1).payload.value, '关', '指标应是开着的');

    // 再点一次：关
    const r2 = await actions.request({ id: 'hub/raidCompanion', payload: {}, correlationId: 'c2', origin: 'shell' });
    assert.equal(r2.state, 'done', JSON.stringify(r2));
    assert.equal(raider.runtime.watching, false);
    assert.equal(metrics.at(-1).payload.value, '关');

    // 读不到前台：明确失败，不改状态
    fg = null;
    const r3 = await ctl.toggle({});
    assert.equal(r3.ok, false);
    assert.equal(raider.runtime.watching, false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

console.log(`raid-companion: ${passed}/8 通过`);
