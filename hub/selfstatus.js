// 自带状态：从我们自己的 chat.jsonl / 记忆库算，不依赖大肥鱼工作台
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const DAY_MS = 24 * 3600 * 1000;

export function makeSelfStatus({ dataDir, log, emit, intervalMs = 60_000 }) {
  const chatFile = path.join(dataDir, 'brain', 'chat.jsonl');
  let timer = null;

  const todayPrefix = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };

  async function counts() {
    let lines = [];
    try {
      const raw = await readFile(chatFile, 'utf8');
      lines = raw.split('\n').filter(Boolean).slice(-4000);
    } catch { return { msgs: 0, replies: 0 }; }
    const day = todayPrefix();
    let msgs = 0;
    let replies = 0;
    for (const line of lines) {
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      const ts = String(o.ts ?? '');
      if (!ts.startsWith(day) && !(Date.now() - Date.parse(ts) < DAY_MS && ts.slice(0, 10) === new Date().toISOString().slice(0, 10))) {
        // ts 可能是本地时间串；两种格式都认
        if (ts.slice(0, 10) !== day) continue;
      }
      if (o.role === 'user') msgs += 1;
      else if (o.role === 'assistant') replies += 1;
    }
    return { msgs, replies };
  }

  async function tick() {
    try {
      const { msgs, replies } = await counts();
      emit({ type: 'metric', payload: { id: 'msgs', label: '今天收到', value: String(msgs), unit: '条', level: 'ok' } });
      emit({ type: 'metric', payload: { id: 'replies', label: '今天她回了', value: String(replies), unit: '次', level: 'ok' } });
      emit({ type: 'metric', payload: { id: 'summary', label: '状态', value: `今天 ${msgs} 条 · 回了 ${replies} 次`, level: 'ok' } });
    } catch (err) {
      log?.write?.('warn', 'hub', `自带状态统计失败：${String(err?.message ?? err)}`);
    }
  }

  return {
    start() {
      tick();
      timer = setInterval(tick, intervalMs);
      timer.unref?.();
    },
    stop() { clearInterval(timer); },
    tick,
  };
}
