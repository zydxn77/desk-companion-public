// 中枢侧状态缓存 —— 架构文档 §2.5.8，「唯一事实来源」。
//
// 为什么必须有这一层：§2.5.2 要求「快照与推送在同一 tick 内切换、中间不能 await」，
// 而适配器报状态天然是异步的。所以状态归中枢、同步写入，适配器永远不参与快照生成。
//
// 三个出口都从这里出，不许另建投影（否则「她此刻知道什么」会和 UI 慢慢分叉）：
//   ① snapshot()  给壳（§2.5.2）
//   ② health()    落 data/health.json（§2.12）
//   ③ brain 摘要  §2.10.1 c) —— 等第 6 步 brain 适配器时再加，同样读这份缓存

const STREAM_RING = 200;      // §2.5.4 环形缓冲上限
const STREAM_SNAPSHOT_K = 50; // §2.5.4 快照只给最后 K 条
const STREAM_MIN_INTERVAL_MS = 100; // §2.5.4 单源 ≤ 10Hz
const STALE_TTL_MS = 30 * 60 * 1000; // §11 反馈 24：TTL 只管 stale 过期，30 分钟量级

function emptySource() {
  return {
    session: new Map(),
    metric: new Map(),
    streams: new Map(),
    actions: new Map(),
    evicted: new Map(), // `${source}/${id}` -> 被环形缓冲淘汰的累计条数
    staleSince: null,
  };
}

export class StateCache {
  #sources = new Map();
  #streamClock = new Map(); // `${source}/${id}` -> { lastTs, dropped }

  constructor(startedAt) {
    this.startedAt = startedAt;
  }

  #src(source) {
    let s = this.#sources.get(source);
    if (!s) { s = emptySource(); this.#sources.set(source, s); }
    return s;
  }

  // 同步写入。由 Bus 在派发前调用，全同步、不 await。
  apply(envelope) {
    const s = this.#src(envelope.source);
    const rec = { value: envelope.payload, ts: envelope.ts, seq: envelope.seq };

    switch (envelope.type) {
      case 'session':
      case 'metric':
        s[envelope.type].set(envelope.payload.id, rec);
        break;
      case 'action':
        s.actions.set(envelope.payload.id, rec);
        break;
      case 'stream': {
        const key = `${envelope.source}/${envelope.payload.id}`;
        let ring = s.streams.get(key);
        if (!ring) { ring = []; s.streams.set(key, ring); }
        ring.push({ sample: envelope.payload.sample, ts: envelope.payload.ts ?? envelope.ts, seq: envelope.seq });
        if (ring.length > STREAM_RING) {
          const cut = ring.length - STREAM_RING;
          ring.splice(0, cut);
          // §2.5.4：stream 是 best-effort。淘汰掉的条数记下来，
          // 壳重连时据此报「有部分事件跳过」，不许假装连续。
          s.evicted.set(key, (s.evicted.get(key) ?? 0) + cut);
        }
        break;
      }
      case 'notice':
        break; // §2.5.8：notice 不进这张表 —— 它是必达队列，按 connectionId 组织
    }
    // 该源又来了活数据，就不再是 stale
    if (envelope.source !== 'hub') s.staleSince = null;
  }

  // §2.5.4 硬限频：中枢强制，适配器不能突破。
  // 返回 true = 放行，false = 丢弃（调用方负责累加丢弃数并发 throttled metric）。
  allowStream(source, id, ts) {
    const key = `${source}/${id}`;
    const clock = this.#streamClock.get(key) ?? { lastTs: 0, dropped: 0 };
    if (ts - clock.lastTs < STREAM_MIN_INTERVAL_MS) {
      clock.dropped += 1;
      this.#streamClock.set(key, clock);
      return false;
    }
    clock.lastTs = ts;
    this.#streamClock.set(key, clock);
    return true;
  }

  takeDropped(source, id) {
    const key = `${source}/${id}`;
    const n = this.#streamClock.get(key)?.dropped ?? 0;
    if (n && this.#streamClock.has(key)) this.#streamClock.get(key).dropped = 0;
    return n;
  }

  // §2.5.3：适配器断了，快照里保留最后已知值 + stale 标记，不许消失。
  markStale(source, since = Date.now()) {
    const s = this.#sources.get(source);
    if (s && s.staleSince === null) s.staleSince = since;
  }

  clearStale(source) {
    const s = this.#sources.get(source);
    if (s) s.staleSince = null;
  }

  // 壳重连时对账：哪些 stream 已经追不上了（§2.5.2 步骤 4 / §2.5.4）。
  // 返回 [{ source, id, missed }]，调用方负责发 metric{ id:'stream.<id>.gap' }。
  // 只对 session/metric 谈「回补」；stream 是历史不是状态，直接截断。
  scanStreamGaps(seqMap) {
    const out = [];
    for (const [source, s] of this.#sources) {
      const baseline = seqMap?.[source] ?? 0;
      for (const [key, ring] of s.streams) {
        const id = key.slice(source.length + 1);
        const evicted = s.evicted.get(key) ?? 0;
        const oldestSeq = ring.length ? ring[0].seq : null;
        // 壳的基线比缓冲里最老的一条还旧 → 中间那段永久丢了，补不回来
        if (oldestSeq !== null && baseline < oldestSeq && evicted > 0) {
          out.push({ source, id, missed: evicted });
          s.evicted.set(key, 0); // 报过归零：下次重连报的是「这期间又丢了多少」
        }
      }
    }
    return out;
  }

  sources() {
    return [...this.#sources.keys()];
  }

  // 出口①：给壳的全量快照。同步生成，不调任何适配器。
  snapshot() {
    const now = Date.now();
    const out = {};
    for (const [source, s] of this.#sources) {
      const stale = s.staleSince !== null;
      // stale 太久（适配器已从配置里删掉）才真的从快照消失（§2.5.3）
      if (stale && now - s.staleSince > STALE_TTL_MS) {
        const empty = !s.session.size && !s.metric.size && !s.streams.size && !s.actions.size;
        if (empty) { this.#sources.delete(source); continue; }
      }
      const mark = (rec) => (stale ? { ...rec, stale: true, staleSince: s.staleSince } : rec);
      out[source] = {
        session: [...s.session.values()].map(mark),
        metric: [...s.metric.values()].map(mark),
        actions: [...s.actions.values()].map(mark),
        streams: Object.fromEntries(
          [...s.streams.entries()].map(([key, ring]) => [
            key.slice(source.length + 1),
            ring.slice(-STREAM_SNAPSHOT_K),
          ]),
        ),
        staleSince: s.staleSince,
      };
    }
    return { startedAt: this.startedAt, state: out, lastSeq: this.lastSeqMap() };
  }

  lastSeqMap() {
    const out = {};
    for (const [source, s] of this.#sources) {
      let max = 0;
      for (const map of [s.session, s.metric, s.actions]) {
        for (const rec of map.values()) max = Math.max(max, rec.seq);
      }
      for (const ring of s.streams.values()) {
        if (ring.length) max = Math.max(max, ring[ring.length - 1].seq);
      }
      if (max) out[source] = max;
    }
    return out;
  }

  // 出口②：data/health.json（§2.12）。外部工具读文件即可，不开健康 HTTP 端口（§6）。
  health(adapters) {
    const counts = {};
    for (const [source, s] of this.#sources) {
      counts[source] = {
        session: s.session.size,
        metric: s.metric.size,
        actions: s.actions.size,
        streams: s.streams.size,
        stale: s.staleSince !== null,
      };
    }
    return {
      ts: Date.now(),
      pid: process.pid,
      startedAt: this.startedAt,
      adapters,
      state: counts,
    };
  }
}

export { STREAM_RING, STREAM_SNAPSHOT_K, STREAM_MIN_INTERVAL_MS };
