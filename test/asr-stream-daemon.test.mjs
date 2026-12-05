// 真流式 ASR（字幕窗）契约 + 行协议测试 —— 2026-11-30
//
// 真模型端到端由手工/实测验证（vendor/asr-stream-model 的 test_wavs），
// 这里用假进程锁住：模型常驻、partial 事件、commit 定稿、reset 屏蔽、失败不吞字。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeAsrStreamDaemon } from '../shell/asr-stream-daemon.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const daemonPy = read('hub/asr/stream_daemon.py');
const daemonJs = read('shell/asr-stream-daemon.js');
const main = read('shell/main.js');
const capPreload = read('shell/captions-preload.cjs');
const js = read('shell/ui/captions.js');
const pcm = read('shell/ui/pcm-wav.js');

function fakeSpawn(behavior, firstLine = '{"t":"ready","model":"streaming-zipformer-zh-14M-int8"}\n') {
  const created = [];
  const fn = () => {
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
    queueMicrotask(() => { if (firstLine) c.stdout.write(firstLine); });
    return c;
  };
  fn.created = created;
  return fn;
}
const make = (spawnFn, extra = {}, onPartial) => makeAsrStreamDaemon({
  config: { python: 'fake-python', modelDir: 'fake-model', ...extra }, spawnFn, onPartial,
});
const tick = () => new Promise((r) => setImmediate(r));

test('静态契约：Python 常驻 recognizer，逐帧 partial、断句 commit、reset 可清半句', () => {
  assert.match(daemonPy, /OnlineRecognizer\.from_transducer/, '要用 sherpa-onnx 流式 transducer');
  assert.match(daemonPy, /for line in sys\.stdin/, '模型只加载一次，常驻读行');
  assert.match(daemonPy, /"t": "partial"/, '喂帧过程要回 partial');
  assert.match(daemonPy, /"t": "final"/, 'commit 要回定稿');
  assert.match(daemonPy, /input_finished\(\)/, 'commit 要收尾解码');
  assert.match(daemonPy, /cmd == "reset"/, '屏蔽/暂停要能清半句');
  assert.match(daemonPy, /cmd == "feed"/, '要支持逐帧喂');
});

test('静态契约：主进程 IPC + preload + 字幕窗流式 UI 齐备，且保留整句回退', () => {
  for (const ch of ['asr:stream-start', 'asr:stream-feed', 'asr:stream-reset', 'asr:stream-commit', 'asr:partial', 'asr:final']) {
    assert.ok(main.includes(`'${ch}'`), `主进程缺 IPC ${ch}`);
  }
  assert.match(main, /ipcMain\.on\('asr:stream-commit'/, 'commit 要和 feed/reset 同频道，保证顺序');
  assert.match(main, /isCaptionsSender\(event\)/, '流式 IPC 只允许字幕窗调用');
  for (const k of ['asrStreamStart', 'asrStreamFeed', 'asrStreamReset', 'asrStreamCommit', 'onAsrPartial']) {
    assert.ok(capPreload.includes(`${k}:`), `preload 应暴露 ${k}`);
  }
  assert.match(capPreload, /asrStreamFeed:[^\n]*return true/, 'send 返回 void，preload 要给明确回执');
  assert.doesNotMatch(js, /if\s*\(!api\.asrStreamFeed/, '不能拿 send 的返回值判断流式可用');
  assert.match(js, /api\.asrStreamFeed\?\.\(PW\.toPcmBase64\(pcm\)\)/, '逐帧 PCM 要喂给流式引擎');
  assert.match(js, /streamEpoch === partialEpoch/, '迟到的 partial 不能落屏');
  assert.match(js, /muted !== wasMuted/, '解除屏蔽也要 reset，不能把灵溪的话并进下一句');
  assert.match(js, /function showPartial\(/, 'partial 要有实时行');
  assert.match(js, /function commitStream\(/, '断句要 commit 定稿');
  assert.match(js, /function resetStream\(/, '屏蔽要能清半句');
  assert.match(js, /resetWhenIdle/, '停止/重开/短噪声要等定稿落地后再清');
  assert.match(js, /resetStream\(\{ immediate: true \}\)/, '灵溪开口要立即作废旧代');
  assert.match(js, /pending\.push\(frames\)/, '流式失败要把整句交回回退队列');
  assert.match(pcm, /function toPcmBase64\(/, '要有裸 PCM base64 编码');
  assert.match(js, /api\.transcribeAudio\?\.\(audio, 'wav'\)/, '整句回退链路不能删');
});

test('行为：start 只 spawn 一次，feed 逐帧送、partial 立刻回、commit 拿定稿', async () => {
  const spawnFn = fakeSpawn((c, req) => {
    if (req.cmd === 'feed') c.stdout.write('{"t":"partial","text":"队友说集合"}\n');
    if (req.cmd === 'commit') c.stdout.write(JSON.stringify({ t: 'final', id: req.id, ok: true, text: '队友说集合了' }) + '\n');
  });
  const partials = [];
  const d = make(spawnFn, {}, (t) => partials.push(t));
  await d.start();
  await d.start();   // 重复 start 不能开第二路
  assert.equal(spawnFn.created.length, 1);
  assert.equal(d.stats().ready, true);

  d.feed('AAAA');
  d.feed('BBBB');
  await tick();
  assert.deepEqual(spawnFn.created[0].writes.map((w) => w.cmd), ['feed', 'feed']);
  assert.ok(partials.includes('队友说集合'), 'partial 要回给 UI');

  d.reset();
  const r = await d.commit();
  assert.equal(r.text, '队友说集合了');
  assert.deepEqual(spawnFn.created[0].writes.map((w) => w.cmd), ['feed', 'feed', 'reset', 'commit']);
  d.close();
});

test('行为：模型加载失败 start 直接 reject，字幕窗据此回退整句', async () => {
  const spawnFn = fakeSpawn(null, '{"t":"fatal","error":"模型缺失"}\n');
  const d = make(spawnFn);
  await assert.rejects(d.start(), /模型缺失/);
  assert.equal(d.stats().ready, false);
  d.close();
});

test('行为：进程退出 / 定稿超时都 reject，不把字幕永久卡在 partial', async () => {
  const spawnFn = fakeSpawn();
  const d = make(spawnFn);
  await d.start();
  const p = d.commit();
  await tick();
  spawnFn.created[0].child.emit('close', 1);
  await assert.rejects(p, /已退出/);

  const spawnFn2 = fakeSpawn();
  const d2 = make(spawnFn2, { timeoutMs: 20 });
  await d2.start();
  const p2 = d2.commit();
  await assert.rejects(p2, /超时/);
  d.close(); d2.close();
});
