// 日志写失败不许弄死中枢（2026-11-26 复核修）。
//
// 背景：启动预热的失败回调在中枢 shutdown 之后才写日志；那时测试已经删掉临时目录，
// 老写法 createWriteStream 的 ENOENT 变成未处理的 'error' 事件 —— 整个进程退出。
// 回归里 8 个文件就是这么红的。真实场景等价于「运行中删掉 data/logs / 磁盘满 / 文件被占用」。
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Log } from '../hub/log.js';

let pass = 0;
const check = (name, fn) => {
  try { fn(); pass++; console.log('  ok  ', name); }
  catch (e) { console.error('  FAIL', name, '::', e.message); process.exitCode = 1; }
};
const checkAsync = async (name, fn) => {
  try { await fn(); pass++; console.log('  ok  ', name); }
  catch (e) { console.error('  FAIL', name, '::', e.message); process.exitCode = 1; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const root = await mkdtemp(path.join(tmpdir(), 'log-robust-'));
try {
  await checkAsync('正常写一条：文件建出来、内容读得到', async () => {
    const dir = path.join(root, 'logs');
    const log = new Log(dir, 1);
    log.info('test', 'hello-log');
    await sleep(60);
    const files = await readdir(dir);
    assert.ok(files.some((f) => /^hub-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)), `没有日志文件：${files}`);
    const body = await readFile(path.join(dir, files[0]), 'utf8');
    assert.ok(body.includes('hello-log'), '内容没写进去');
    log.close();
  });

  await checkAsync('写入失败不抛：第一次写之前目录就被删掉，也得自己重建', async () => {
    const dir = path.join(root, 'logs-gone');
    const log = new Log(dir, 1);        // 构造时会建目录
    await rm(dir, { recursive: true, force: true });   // 还没开流，删得掉
    log.info('test', 'recreated');      // 老写法：这里 createWriteStream ENOENT → 进程退出
    await sleep(60);
    const files = await readdir(dir);
    assert.ok(files.length >= 1, '目录应被重建');
    const body = await readFile(path.join(dir, files[0]), 'utf8');
    assert.ok(body.includes('recreated'), '重建后没写进去');
    log.close();
  });

  await checkAsync('close 之后的晚到日志：直接丢弃，不重开文件', async () => {
    const dir = path.join(root, 'logs-closed');
    const log = new Log(dir, 1);
    log.info('test', 'before-close');
    await sleep(60);
    log.close();
    await rm(dir, { recursive: true, force: true });   // 模拟 teardown 删目录
    log.info('test', 'after-close');    // 不该抛、也不该把目录/文件重新建出来
    await sleep(40);
    let files = [];
    try { files = await readdir(dir); } catch { files = []; }
    assert.equal(files.length, 0, `关闭后不该再写盘：${files}`);
  });

  check('close 之后连写多条也不炸', () => {
    const log = new Log(path.join(root, 'logs-double'), 1);
    log.close();
    for (let i = 0; i < 20; i++) log.warn('test', `late-${i}`);
  });
} finally {
  await rm(root, { recursive: true, force: true });
}

console.log(`\nlog-robust: ${pass}/4 通过`);
