// 2026-11-28：点「说一句」崩中枢的根因回归。
// Node 22 内置 undici：fetch 拿到响应但不消费 body，连接关闭时 Parser.finish 里
// assert(!this.paused) 抛未捕获异常 → 中枢按 §3.1 退出 → 壳重启 → 动作变 unknown → UI 报错。
// 两个 TTS 引擎的 health() 探测都必须把响应体读到结束，不能只读 status/ok。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

const root = process.cwd();
const seg = (src, from, to) => src.slice(src.indexOf(from), src.indexOf(to));

test('GSVI health 探测消费响应体，不留 suspended parser 崩中枢', async () => {
  const src = await readFile(path.join(root, 'hub/tts-gsvi.js'), 'utf8');
  const fn = seg(src, 'async function health()', 'async function ensure()');
  assert.match(fn, /await fetch\(/, 'health 没发 fetch');
  assert.match(fn, /await res\.arrayBuffer\(\)/, 'health 只读 status 没消费响应体 → undici 断言崩中枢');
  const iFetch = fn.indexOf('await fetch(');
  const iDrain = fn.indexOf('await res.arrayBuffer()');
  assert.ok(iDrain > iFetch, '响应体消费必须发生在 fetch 之后');
  assert.match(fn, /AbortSignal\.timeout\(1500\)/, 'health 探测的超时保护丢了');
});

test('Genie health 探测同样消费响应体', async () => {
  const src = await readFile(path.join(root, 'hub/tts-genie.js'), 'utf8');
  const fn = seg(src, 'async function health()', 'async function stop(');
  assert.match(fn, /await fetch\(/, 'health 没发 fetch');
  assert.match(fn, /await res\.arrayBuffer\(\)/, 'Genie health 只读 ok 没消费响应体 → undici 断言崩中枢');
  const iFetch = fn.indexOf('await fetch(');
  const iDrain = fn.indexOf('await res.arrayBuffer()');
  assert.ok(iDrain > iFetch, '响应体消费必须发生在 fetch 之后');
});
