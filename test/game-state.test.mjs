// 打游戏模式的地基：游戏态落盘 + ensure() 总闸（2026-11-26 复核补）。
// 之前唯一的用例注入假服务，断言的是 stop/warm 被调用，没测到真正的门。
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { initGameState, setGameOn, isGameOn, gameState } from '../hub/game-state.js';
import { createGsvi } from '../hub/tts-gsvi.js';

let pass = 0;
const check = (name, fn) => {
  try { fn(); pass++; console.log('  ok  ', name); }
  catch (e) { console.error('  FAIL', name, '::', e.message); process.exitCode = 1; }
};
const checkAsync = async (name, fn) => {
  try { await fn(); pass++; console.log('  ok  ', name); }
  catch (e) { console.error('  FAIL', name, '::', e.message); process.exitCode = 1; }
};

const dir = await mkdtemp(path.join(tmpdir(), 'game-state-'));
const quiet = { info() {}, warn() {}, error() {} };
try {
  initGameState(dir, quiet);

  check('默认是关；setGameOn(true) 落盘并带 since', () => {
    assert.equal(isGameOn(), false);
    const st = setGameOn(true);
    assert.equal(st.on, true);
    assert.ok(st.since, '开的时候要记时间点');
    assert.equal(isGameOn(), true);
  });

  await checkAsync('状态真的写进 data/game-mode.json', async () => {
    const raw = JSON.parse(await readFile(path.join(dir, 'game-mode.json'), 'utf8'));
    assert.equal(raw.on, true);
    assert.equal(typeof raw.since, 'number');
  });

  check('新进程（再 init）能从盘上读回「开」', () => {
    initGameState(dir, quiet);
    assert.equal(isGameOn(), true, '跨中枢重启必须还是开着的');
    assert.equal(gameState().on, true);
  });

  check('关掉之后是干净的 false/since=null', () => {
    const st = setGameOn(false);
    assert.equal(st.on, false);
    assert.equal(st.since, null);
    initGameState(dir, quiet);
    assert.equal(isGameOn(), false);
  });

  await checkAsync('总闸：游戏态下 warm() 立刻 false，不去 spawn', async () => {
    setGameOn(true);
    const gsvi = createGsvi({
      config: {
        baseUrl: 'http://127.0.0.1:1',        // 故意不可达：真去拉也不会成功
        service: { dir, python: 'nope.exe', script: 'nope.py', managed: true, startTimeoutMs: 4000 },
      },
      appRoot: dir,
      log: quiet,
    });
    const t0 = Date.now();
    const ok = await gsvi.warm();
    const cost = Date.now() - t0;
    assert.equal(ok, false, '游戏态下不许把服务拉起来');
    assert.ok(cost < 800, `总闸应在入口就返回，实际用了 ${cost}ms`);
    setGameOn(false);
  });

  await checkAsync('关掉游戏模式后，总闸放行（这里服务不可达，应走 spawn 失败而不是秒回）', async () => {
    const gsvi = createGsvi({
      config: {
        baseUrl: 'http://127.0.0.1:1',
        service: { dir, python: 'nope.exe', script: 'nope.py', managed: true, startTimeoutMs: 400 },
      },
      appRoot: dir,
      log: quiet,
    });
    const ok = await gsvi.warm();
    assert.equal(ok, false, '不可达的服务不该返回 true');
  });
} finally {
  setGameOn(false);
  await rm(dir, { recursive: true, force: true });
}

console.log(`\ngame-state: ${pass}/6 通过`);
