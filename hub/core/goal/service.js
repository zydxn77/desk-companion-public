// Goal 服务 —— V2 T4.3
//
// 把「聚合的规则」和「仓库的存取」接起来，给中枢动作一个干净的入口。
// 所有写操作都从这里过；调用方拿到的永远是快照（改副本不会污染内存里那条）。
//
// 2026-11-14 复核（Phase4-3）补的两条：
//   1. 同一个 id 的 apply **按 id 串行**：读快照 → 改 → 追加 这三步不加锁的话，
//      两个并发 handler 会交错，后写的那行基于旧状态，重载后状态倒退；
//   2. `by` 必须显式传（聚合层已经强制），这里不提供默认值。

import { createGoal, applyTransition, isCheckDue, isOverdue, STATUS, TERMINAL, GoalError } from './aggregate.js';

export class GoalService {
  #repo;
  #locks = new Map();   // id -> Promise（队列尾）
  #unavailable = null;  // 读失败时置一个原因：本会话拒绝服务，而不是假装空库

  constructor({ repo }) {
    if (!repo) throw new GoalError('GoalService 需要 repository', 'NO_REPO');
    this.#repo = repo;
  }

  async load() {
    const n = await this.#repo.load();
    this.#unavailable = null;
    return n;
  }

  // 读失败就降级成「明确拒绝」：所有写读都报 GOAL_UNAVAILABLE。
  // 绝不许装作空库 —— 那会让旧目标集体 NO_GOAL，且没有任何人会知道（复核 Phase4-3-2 #1）。
  markUnavailable(reason) {
    this.#unavailable = String(reason ?? '目标库读失败');
  }

  get available() { return !this.#unavailable; }

  #assertAvailable() {
    if (this.#unavailable) {
      throw new GoalError(`目标库读失败，本会话不处理目标：${this.#unavailable}`, 'GOAL_UNAVAILABLE');
    }
  }

  // 同一个 id 串行执行；不同 id 可以并行
  async #withLock(id, fn) {
    const key = String(id);
    const prev = this.#locks.get(key) ?? Promise.resolve();
    let release;
    const tail = new Promise((r) => { release = r; });
    this.#locks.set(key, prev.then(() => tail));
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.#locks.get(key) === tail) this.#locks.delete(key);
    }
  }

  // 模型也可以用这个（by:'brain'）—— 但它造出来的只能是 PROPOSED
  async create(input = {}) {
    this.#assertAvailable();
    const goal = createGoal(input);   // by 缺省会抛 BAD_SOURCE
    await this.#withLock(goal.id, () => this.#repo.save(goal));
    return this.#repo.get(goal.id);
  }

  // op: confirm / activate / pause / resume / complete / abandon / expire / progress
  async apply(id, op, opts = {}) {
    this.#assertAvailable();
    return this.#withLock(id, async () => {
      const goal = this.#repo.get(id);
      if (!goal) throw new GoalError('没有这个目标', 'NO_GOAL');
      applyTransition(goal, op, opts);
      await this.#repo.save(goal);
      return this.#repo.get(goal.id);
    });
  }

  get(id) {
    this.#assertAvailable();
    return this.#repo.get(id);
  }

  list({ includeTerminal = true } = {}) {
    this.#assertAvailable();
    return this.#repo.list({ includeTerminal });
  }

  // 只给「已经确认过 / 在进行中」的目标：PROPOSED 不该驱动主动行为
  active() {
    this.#assertAvailable();
    return this.#repo.list().filter((g) => [STATUS.CONFIRMED, STATUS.ACTIVE, STATUS.PAUSED].includes(g.status));
  }

  dueForCheck(now = Date.now()) {
    this.#assertAvailable();
    return this.#repo.list().filter((g) => isCheckDue(g, now));
  }

  overdue(now = Date.now()) {
    this.#assertAvailable();
    return this.#repo.list().filter((g) => isOverdue(g, now));
  }

  async drop(id) {
    this.#assertAvailable();
    return this.#repo.drop(id);
  }

  stats() {
    this.#assertAvailable();
    const all = this.#repo.list();
    const by = {};
    for (const g of all) by[g.status] = (by[g.status] ?? 0) + 1;
    return { total: all.length, by, terminal: all.filter((g) => TERMINAL.includes(g.status)).length };
  }
}
