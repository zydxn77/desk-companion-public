// 候选与审计的落盘 —— V2 T8.1 / T8.9
//
// 候选是一行一条的**快照**（同 id 多行 = 它的历史），读时每个 id 取最后一行 —— 和 goals 同一套追加式写法。
// 审计单独一本账（`evolution/audit.jsonl`）：谁、因为什么、拿哪些证据、哪个 traceId、批准来源是谁。
// 两本都走 B1 的统一存储（原子写 + 按文件排队）。

import path from 'node:path';
import { EvolutionError } from './candidate.js';

export function makeCandidateStore({ dir, store, now = () => Date.now() } = {}) {
  if (!dir) throw new EvolutionError('makeCandidateStore 需要 dir', 'BAD_STORE');
  const file = path.join(dir, 'evolution', 'candidates.jsonl');
  const auditFile = path.join(dir, 'evolution', 'audit.jsonl');
  const rows = new Map();   // id -> 最新快照
  let loaded = false;

  async function load() {
    if (loaded) return rows.size;
    for (const r of await store.readJsonl(file)) {
      if (r?.id) rows.set(String(r.id), r);
    }
    // 读成功之后才置位：失败一次后 session 内不该假装「已经加载过，只是空的」
    loaded = true;
    return rows.size;
  }

  async function save(candidate) {
    await store.appendJsonl(file, candidate);
    rows.set(candidate.id, structuredClone(candidate));
    return structuredClone(candidate);
  }

  async function audit(entry) {
    const row = { ts: new Date(now()).toISOString(), ...entry };
    await store.appendJsonl(auditFile, row);
    return row;
  }

  return {
    file,
    auditFile,
    load,
    save,
    audit,
    get: (id) => {
      const row = rows.get(String(id ?? ''));
      return row ? structuredClone(row) : null;
    },
    // 返回副本：调用方拿到的对象改了也不会偷偷改到库里（改动必须走 save + 审计）
    list: ({ status = null } = {}) => [...rows.values()]
      .filter((c) => !status || c.status === status)
      .map((c) => structuredClone(c)),
    latestAudit: async (limit = 20) => (await store.readJsonl(auditFile)).slice(-limit),
  };
}
