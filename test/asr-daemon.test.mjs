// 常驻 ASR（字幕专用）契约 + 队列行为测试 —— 2026-11-29
//
// 真模型太慢，这里注入假 Python 进程验证「模型只加载一次 / 串行不并发 / 失败不吞」；
// 真模型链路另由 tools 的实跑验证（见 docs 工作日志）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeAsrDaemon } from '../shell/asr-daemon.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const main = read('shell/main.js');
const daemonPy = read('hub/asr/daemon.py');
const daemonJs = read('shell/asr-daemon.js');
const capPreload = read('shell/captions-preload.cjs');
const html = read('shell/ui/captions.html');
const js = read('shell/ui/captions.js');

// 假进程：stdin 收到一行请求就记下来，由 behavior 决定何时回结果。
function fakeSpawn(behavior) {
  const created = [];
  const fn = (_py, _args, _opts) => {
    const c = new EventEmitter();
    c.stdin = new PassThrough();
    c.stdout = new PassThrough();
    c.stderr = new PassThrough();
    c.kill = () => { c.emit('close', 0); };
    const rec = { child: c, writes: [] };
    c.stdin.on('data', (d) => {
      for (const l of String(d).trim().split('\n')) {
        if (!l) continue;
        const req = JSON.parse(l);
        rec.writes.push(req);
        behavior?.(c, req, rec);
      }
    });
    created.push(rec);
    queueMicrotask(() => c.stdout.write('{"t":"ready","model":"small","compute":"int8"}\n'));
    return c;
  };
  fn.created = created;
  return fn;
}
const make = (spawnFn, extra = {}) => makeAsrDaemon({
  config: { python: 'fake-python', ...extra }, spawnFn,
});

test('静态契约：常驻脚本一次加载模型、走行协议、stdin EOF 自行退出', () => {
  assert.match(daemonPy, /WhisperModel\(/, '要加载模型');
  assert.match(daemonPy, /for line in sys\.stdin/, '要循环读 stdin（不是一句一进程）');
  assert.match(daemonPy, /emit\(\{"t": "ready"/, '启动要报 ready');
  assert.match(daemonPy, /emit\(\{\s*"t": "result"/, '结果要按行回');
  assert.match(daemonPy, /预热/, '要预热首句');
  assert.match(daemonPy, /shutil\.rmtree\(tmpdir/, '临时音频要用完即删');
  assert.match(daemonJs, /warmup\(/, '客户端要能开窗预热');
});

test('静态契约：字幕窗优先常驻，失败回退一次性引擎', () => {
  assert.ok(main.includes("from './asr-daemon.js'"), '主进程要引入常驻客户端');
  assert.match(main, /getAsrDaemon\(\)\.transcribeBase64\(raw, \{ ext \}\)/, '字幕要走常驻');
  assert.match(main, /if \(fromCaptions\)/, '只有字幕窗走常驻');
  assert.match(main, /回退一次性引擎/, '常驻挂了要回退');
  assert.match(main, /getAsrDaemon\(\)\.warmup\(\)/, '开窗要预热');
  assert.match(main, /caption:asr-ready/, '要给字幕窗就绪回执');
  assert.match(main, /ipcMain\.on\('caption:ready'/, '窗口订阅完要补发就绪');
  assert.match(capPreload, /onAsrReady/, 'preload 要暴露就绪订阅');
});

test('静态契约：字幕窗有电平条、找声音、断句排队，不再丢句', () => {
  assert.match(html, /id="meter"/, '要有电平条');
  assert.match(html, /id="scan"/, '要有找声音按钮');
  assert.match(js, /function updateLevel\(/, '要有电平计算');
  assert.match(js, /function scanDevices\(/, '要有自动选源');
  assert.match(js, /function measureDevice\(/, '要逐设备测电平');
  assert.match(js, /pending\.push\(frames\)/, '断句要进队列');
  assert.match(js, /api\.onAsrReady\?\./, '要订阅引擎就绪');
  assert.doesNotMatch(js, /transcribing >= MAX_CONCURRENT/, '不能再有「并发满就丢整句」');
  assert.match(js, /api\.transcribeAudio\?\.\(audio, 'wav'\)/, '转写链路要保留');
});

test('行为：warmup 起进程，ready 前不发请求，ready 后自动排队发出', async () => {
  const spawnFn = fakeSpawn();
  const d = make(spawnFn);
  d.warmup();
  assert.equal(spawnFn.created.length, 1, '只 spawn 一次');
  await new Promise((r) => setImmediate(r));
  assert.equal(d.stats().ready, true);

  const p = d.transcribeBase64('AAAA', { ext: 'wav' });
  await new Promise((r) => setImmediate(r));
  assert.equal(spawnFn.created[0].writes.length, 1, 'ready 后请求才发出');
  spawnFn.created[0].child.stdout.write('{"t":"result","id":1,"ok":true,"text":"队友说集合","ms":900}\n');
  const r = await p;
  assert.equal(r.text, '队友说集合');
  d.close();
});

test('行为：两句串行，第一句没回来时第二句不进 stdin', async () => {
  const spawnFn = fakeSpawn();
  const d = make(spawnFn);
  const p1 = d.transcribeBase64('AAAA');
  const p2 = d.transcribeBase64('BBBB');
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(spawnFn.created[0].writes.length, 1, '同一时刻只有一个在途请求');
  assert.equal(d.stats().queued, 1);

  const c = spawnFn.created[0].child;
  c.stdout.write('{"t":"result","id":1,"ok":true,"text":"第一句"}\n');
  assert.equal((await p1).text, '第一句');
  await new Promise((r) => setImmediate(r));
  assert.equal(spawnFn.created[0].writes.length, 2, '第一句完了才发第二句');
  c.stdout.write('{"t":"result","id":2,"ok":true,"text":"第二句"}\n');
  assert.equal((await p2).text, '第二句');
  d.close();
});

test('行为：单句失败只 reject 那一句，队列继续', async () => {
  const spawnFn = fakeSpawn();
  const d = make(spawnFn);
  const p1 = d.transcribeBase64('AAAA');
  const p2 = d.transcribeBase64('BBBB');
  await new Promise((r) => setImmediate(r));
  const c = spawnFn.created[0].child;
  c.stdout.write('{"t":"result","id":1,"ok":false,"error":"解码失败"}\n');
  await assert.rejects(p1, /解码失败/);
  await new Promise((r) => setImmediate(r));
  c.stdout.write('{"t":"result","id":2,"ok":true,"text":"下一句"}\n');
  assert.equal((await p2).text, '下一句');
  d.close();
});

test('行为：进程退出时所有在途请求都 reject，不静默吞字', async () => {
  const spawnFn = fakeSpawn();
  const d = make(spawnFn);
  const p1 = d.transcribeBase64('AAAA');
  const p2 = d.transcribeBase64('BBBB');
  await new Promise((r) => setImmediate(r));
  spawnFn.created[0].child.emit('close', 1);
  await assert.rejects(p1, /已退出/);
  await assert.rejects(p2, /已退出/);
  d.close();
});

test('行为：超时会杀进程并 reject（不会永久卡住字幕）', async () => {
  const spawnFn = fakeSpawn();
  const d = make(spawnFn, { timeoutMs: 30 });
  const p = d.transcribeBase64('AAAA');
  await new Promise((r) => setImmediate(r));
  await assert.rejects(p, /超时/);
  assert.equal(d.stats().ready, false, '超时后进程已停');
  d.close();
});

test('行为：解释器 ENOENT 时自动换下一个候选', async () => {
  let n = 0;
  const spawnFn = (_py, _args) => {
    n += 1;
    const c = new EventEmitter();
    c.stdin = new PassThrough();
    c.stdout = new PassThrough();
    c.stderr = new PassThrough();
    c.kill = () => {};
    if (n === 1) queueMicrotask(() => c.emit('error', Object.assign(new Error('not found'), { code: 'ENOENT' })));
    else queueMicrotask(() => c.stdout.write('{"t":"ready"}\n'));
    return c;
  };
  const d = makeAsrDaemon({ config: { python: 'bad-python' }, spawnFn });
  const p = d.transcribeBase64('AAAA');
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.ok(n >= 2, '第一个解释器找不到就试下一个');
  d.close();
  await assert.rejects(p, /已关闭/);
});
