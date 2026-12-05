// Goal 仓库 —— V2 T4.3
//
// 落盘 `goals.jsonl`：一行一条**快照**（同一 id 多行 = 它的历史版本），读的时候每个 id 取最后一行。
// 追加式写：改一次追加一行，不做读-改-写整份 —— 和记忆迁移那边学到的教训一致。
//
// 三条从复核（2026-11-14 Phase4-3）里补上的：
//   1. `drop()` 不再重写整份文件（那会把别的目标的历史一起抹掉），改成**追加一条墓碑行**；
//   2. `load()` 区分「文件不存在」与「读失败」：后者抛出去，别静默当成空库；
//   3. `load()` 会**修复**坏行/半行：只保留能解析的行并补齐结尾换行，
//      否则下一次 append 会接在半行后面，一条坏写吃掉两条快照。

import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { store as defaultStore } from '../../store/index.js';

const TERMINAL = ['COMPLETED', 'ABANDONED', 'EXPIRED'];

export class GoalRepository {
  #file;
  #dir;
  #store;
  #rows = new Map();          // id -> 最新快照
  #dropped = new Set();       // 被 drop 掉的 id（墓碑）
  #seq = 0;

  // B1：落盘走统一存储（原子写/排队）。格式不变：一行一个快照。
  constructor(dir, { store = defaultStore } = {}) {
    this.#dir = dir;
    this.#file = path.join(dir, 'goals.jsonl');
    this.#store = store;
  }

  async load() {
    await mkdir(this.#dir, { recursive: true });
    this.#rows.clear();
    this.#dropped.clear();

    // 读失败要吵：ENOENT 是「第一次跑」，别的错误（EACCES/EISDIR/EBUSY）不许当成空库
    let raw = null;
    try {
      raw = await this.#store.readText(this.#file);
    } catch (err) {
      const e = new Error(`目标文件读不了：${String(err?.message ?? err)}`);
      e.code = 'GOAL_READ_FAILED';
      throw e;
    }
    if (raw == null) return 0;

    const good = [];
    let broken = 0;
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let row = null;
      try { row = JSON.parse(line); } catch { broken += 1; continue; }
      if (!row?.id) { broken += 1; continue; }
      good.push(row);
    }
    for (const row of good) {
      const id = String(row.id);
      if (row.__dropped) { this.#dropped.add(id); this.#rows.delete(id); continue; }
      // 墓碑之后又出现的同 id（理论上不会）按后者为准
      this.#dropped.delete(id);
      this.#rows.set(id, row);
    }

    // 有坏行（或文件结尾不是换行）就修一次：只写回能解析的行。
    // 不做的话，下一次 append 会粘在半行后面，把新快照也一起毁掉（复核 #4）。
    const needsRepair = broken > 0 || (raw.length > 0 && !raw.endsWith('\n'));
    if (needsRepair) await this.#store.writeLines(this.#file, good);
    return this.#rows.size;
  }

  async save(goal) {
    await this.#store.appendJsonl(this.#file, goal);
    this.#rows.set(String(goal.id), goal);
    return goal;
  }

  get(id) {
    const key = String(id ?? '');
    if (this.#dropped.has(key)) return null;
    const row = this.#rows.get(key);
    return row ? structuredClone(row) : null;
  }

  list({ includeTerminal = true } = {}) {
    return [...this.#rows.values()]
      .filter((g) => includeTerminal || !TERMINAL.includes(g.status))
      .map((g) => structuredClone(g));
  }

  // 显式清理：追加一条墓碑（不重写历史）。
  // 正常流程靠终态，不删；这里给测试与将来的清理留一个**可审计**的删除。
  async drop(id) {
    const key = String(id ?? '');
    if (!this.#rows.has(key)) return false;
    const tomb = { id: key, __dropped: true, droppedAt: Date.now() };
    await this.#store.appendJsonl(this.#file, tomb);
    this.#rows.delete(key);
    this.#dropped.add(key);
    return true;
  }
}
