// 后台演化队列 —— V2 B5 完整版
//
// 为什么单独一条队列：反思/演化是「模型密集、可以等」的活，对话是「不能等」的活。
// 两条路彻底分开：**对话永不进队列**（它走 brain._ask 直连），队列只接后台任务。
//
// 四条约束（§14.1 B5 完整版）：
//   · 并发 1：同一时刻只跑一个演化任务（模型调用是单点，并发只会互相拖慢）；
//   · 限速：两次任务之间至少间隔 minIntervalMs；
//   · 熔断：连续失败 maxFailures 次 → 打开，cooldownMs 内一律丢弃（不排队、不阻塞）；
//   · 有界：队列长度上限，超了丢最旧的（演化可以丢，对话不能等）。
//
// 它不 throw 给调用方：`enqueue` 只回 { queued } / { dropped, reason } —— 后台活失败不该把人拖下水。

export function createEvolutionQueue({
  minIntervalMs = 60_000,
  maxFailures = 3,
  cooldownMs = 5 * 60_000,
  maxQueue = 20,
  now = () => Date.now(),
  log = null,
} = {}) {
  const queue = [];
  let running = null;      // { label, startedAt }
  let lastFinished = 0;
  let failures = 0;
  let openUntil = 0;
  let done = 0;
  let dropped = 0;
  let timer = null;

  const stopped = () => openUntil > Number(now());
  const cooling = () => {
    if (!stopped()) { openUntil = 0; return false; }
    return true;
  };

  function status() {
    return {
      running: running ? { label: running.label, startedAt: running.startedAt, ms: Number(now()) - running.startedAt } : null,
      queued: queue.length,
      failures,
      breakerOpen: stopped(),
      openUntil: stopped() ? openUntil : null,
      done,
      dropped,
      minIntervalMs,
    };
  }

  // 熔断打开时直接丢；队列满时丢最旧的（返回被丢的那个 label）
  function enqueue(fn, { label = 'evolution' } = {}) {
    if (typeof fn !== 'function') return { dropped: true, reason: 'not_a_function' };
    if (cooling()) { dropped += 1; return { dropped: true, reason: 'breaker_open' }; }
    if (queue.length >= maxQueue) {
      const old = queue.shift();
      dropped += 1;
      log?.write?.('warn', 'evolution', `队列满，丢掉最旧的任务：${old.label}`);
    }
    queue.push({ fn, label, at: Number(now()) });
    tick();
    return { queued: true, queuedCount: queue.length };
  }

  function schedule(delay) {
    clearTimeout(timer);
    if (!queue.length) return;
    timer = setTimeout(tick, Math.max(0, delay));
    timer.unref?.();
  }

  function tick() {
    if (running) return;
    if (cooling()) return;
    const wait = Number(now()) - lastFinished;
    if (wait < minIntervalMs) { schedule(minIntervalMs - wait); return; }
    const job = queue.shift();
    if (!job) return;
    running = { label: job.label, startedAt: Number(now()) };
    Promise.resolve()
      .then(() => job.fn())
      .then(() => { failures = 0; })
      .catch((err) => {
        failures += 1;
        log?.write?.('warn', 'evolution', `演化任务失败（${failures}/${maxFailures}）：${job.label} —— ${String(err?.message ?? err)}`);
        if (failures >= maxFailures) {
          openUntil = Number(now()) + cooldownMs;
          log?.write?.('warn', 'evolution', `熔断打开 ${Math.round(cooldownMs / 1000)}s，演化任务暂停`);
        }
      })
      .finally(() => {
        running = null;
        lastFinished = Number(now());
        done += 1;
        if (queue.length) schedule(minIntervalMs);
      });
  }

  // 测试/维护用：清空队列（不断熔断状态）
  function clear() {
    const n = queue.length;
    queue.length = 0;
    clearTimeout(timer);
    return n;
  }

  return { enqueue, status, clear, _tick: tick };
}
