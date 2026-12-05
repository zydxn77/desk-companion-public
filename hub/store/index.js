// 统一存储层 —— V2 B1
//
// 为什么要有它：记忆 / 目标 / 动作账各写各的文件，各自发明了一套 tmp+rename、各自的坏行修复。
// 结果是「哪份数据安全、哪份不安全」要看运气。这里收成一个入口：
//
//   · **原子重写**：写同目录 tmp → fsync → rename。中途被杀，磁盘上要么是旧的那份，要么是新的那份。
//   · **追加一行**：同一个文件出来的写入**串行**（进程内），一次 write 写完一整行 + 换行。
//     崩在半行上时，下一次 `recover()` 会把没写完的尾巴切掉 —— 不许下一次 append 接在半行后面。
//   · **崩溃恢复**：清掉残留 `*.tmp-*`；修掉 jsonl 结尾的半行。
//   · **按文件排队**：两个异步写同一个文件不会互相盖（B1 验收里的「多写入者并发」）。
//   · **traceId 只透传不生成**：B4 才生成；这里给了就原样写进那一行，不给就不写字段（数据格式不变）。
//
// 红线（B1 验收）：**数据格式不变**。所以这里的读写都按「一行一个 JSON / 一个 JSON 文件」原样进出，
// 不加密、不加包装层、不改字段名。
//
// 另一个给 B2 用的口：`withQuiesce()` —— 备份复制期间把写入排队，复制出来的就是同一个时点。

import { open, readFile, writeFile, mkdir, rename, readdir, stat, unlink } from 'node:fs/promises';
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const TMP_MARK = '.tmp-';

export class Store {
  #log;
  #chains = new Map();     // file -> 串行尾巴（按文件排队）
  #quiesce = null;         // { promise, release } —— 备份期间挡住写入

  constructor({ log = null } = {}) { this.#log = log; }

  // —— 读 ——

  async readText(file) {
    try { return await readFile(file, 'utf8'); } catch (err) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }
  }

  // 能解析的行拿走，坏行计数留给调用方决定（目标仓库要修，记忆直接跳过）
  async readJsonlDetailed(file) {
    const raw = await this.readText(file);
    if (raw == null) return { rows: [], broken: 0, endsWithNewline: true, missing: true };
    const rows = [];
    let broken = 0;
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch { broken += 1; }
    }
    return { rows, broken, endsWithNewline: raw.length === 0 || raw.endsWith('\n'), missing: false };
  }

  async readJsonl(file) {
    return (await this.readJsonlDetailed(file)).rows;
  }

  async readJson(file, fallback = null) {
    const raw = await this.readText(file);
    if (raw == null) return fallback;
    try { return JSON.parse(raw); } catch { return fallback; }
  }

  // —— 写 ——

  // 追加一行。traceId 只在给了的时候才写（B4 之前没人给，格式和以前一模一样）。
  async appendJsonl(file, row, { traceId } = {}) {
    const obj = row && typeof row === 'object' ? { ...row } : row;
    if (traceId && obj && typeof obj === 'object' && obj.traceId == null) obj.traceId = String(traceId);
    const line = `${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n`;
    return this.#enqueue(file, async () => {
      await mkdir(path.dirname(file), { recursive: true });
      const fh = await open(file, 'a');
      let start = 0;
      try {
        start = (await fh.stat()).size;
        // 一次 write 可能短写（ENOSPC/EINTR）：必须校验字节数，别把半行留在盘上
        let written = 0;
        const buf = Buffer.from(line, 'utf8');
        while (written < buf.length) {
          const { bytesWritten } = await fh.write(buf, written, buf.length - written);
          if (!bytesWritten) throw new Error(`追加写不进：${file}（已写 ${written}/${buf.length}）`);
          written += bytesWritten;
        }
        await fh.sync().catch((err) => {
          // fsync 失败别静默吞掉：能记就记（盘不支持的临时目录会一直失败，记一次就够）
          this.#log?.write?.('warn', 'store', `fsync 失败（${file}）：${String(err?.message ?? err)}`);
        });
      } catch (err) {
        // 追加失败要把刚写的半截切回去：否则同一会话里下一条 append 会粘在残行上，
        // 新记录也跟着废（readJsonl 只看行能不能解析，2026-11-15 审核抓到）。
        try { await fh.truncate(start); } catch { /* 尽力而为 */ }
        throw err;
      } finally {
        await fh.close();
      }
    });
  }

  // 同步追加：只给**审计账**用 —— 动作进终态之前那一行必须已经在盘上，
  // 走异步队列会出现「状态事件已经推给壳、审计还没落」的窗口。除此之外都用 appendJsonl。
  appendJsonlSync(file, row, { traceId } = {}) {
    const obj = row && typeof row === 'object' ? { ...row } : row;
    if (traceId && obj && typeof obj === 'object' && obj.traceId == null) obj.traceId = String(traceId);
    const line = `${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n`;
    // 同步路径不排队：顺序由调用方（ActionManager 的状态机）保证，一次 appendFileSync 写完一行
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, line, 'utf8');
  }

  // 整份重写（jsonl 会按行拼，自动补结尾换行）
  async writeLines(file, rows) {
    const text = rows.length ? `${rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n')}\n` : '';
    return this.#atomicWrite(file, text);
  }

  async writeJson(file, obj) {
    return this.#atomicWrite(file, JSON.stringify(obj));
  }

  // —— 墓碑：B1 只提供「写一条墓碑行」这一个动作，语义由调用方定（记忆是 status:'deleted'，目标是 __dropped）
  async tombstone(file, id, fields = {}) {
    return this.appendJsonl(file, { id: String(id), ...fields });
  }

  // —— 崩溃恢复 ——

  // 清残留 tmp；修 jsonl 结尾半行。files 传具体文件；dirs 传目录（递归找 *.tmp-*）。
  async recover({ files = [], dirs = [] } = {}) {
    const report = { tmpRemoved: [], truncated: [] };
    for (const dir of dirs) {
      for (const f of await this.#findTmp(dir)) {
        try { await unlink(f); report.tmpRemoved.push(f); } catch { /* 已经没了 */ }
      }
    }
    for (const file of files) {
      for (const f of await this.#findTmp(path.dirname(file))) {
        // 只清「这个文件」的 tmp，别把同目录别的文件的 tmp 一起清（那可能正在写）
        if (path.basename(f).startsWith(`${path.basename(file)}${TMP_MARK}`)) {
          try { await unlink(f); report.tmpRemoved.push(f); } catch { /* 忽略 */ }
        }
      }
      const raw = await this.readText(file);
      if (raw == null || raw.length === 0) continue;
      if (raw.endsWith('\n')) continue;
      const lastNl = raw.lastIndexOf('\n');
      const tail = raw.slice(lastNl + 1);
      // 结尾这半行能不能解析？能就留着（下次 append 前补换行），不能就切掉
      let okTail = false;
      try { JSON.parse(tail); okTail = true; } catch { okTail = false; }
      const next = okTail ? `${raw}\n` : (lastNl >= 0 ? raw.slice(0, lastNl + 1) : '');
      await this.writeRaw(file, next);
      report.truncated.push({ file, keptTail: okTail });
      this.#log?.write?.('warn', 'store', `修掉半行：${file}（${okTail ? '补换行' : '切掉残行'}）`);
    }
    return report;
  }

  // 恢复时用：**同样是原子的**（tmp → fsync → rename）。
  // 以前这里是裸 writeFile：最需要保护数据的时刻，反而可能把整份 memory.jsonl 写空（2026-11-15 审核抓到）。
  async writeRaw(file, text) {
    await this.#atomicWrite(file, text);
  }

  // 扫一组目录里所有 *.jsonl 再逐个修 —— 别硬编码文件名（cognition/evolution 这些盘上的 jsonl
  // 原来不在修复名单里，残行会永久留着，2026-11-15 审核抓到）。
  async recoverJsonlDirs(dirs = []) {
    const files = [];
    for (const dir of dirs) {
      let names = [];
      try { names = await readdir(dir, { withFileTypes: true }); } catch { continue; }
      for (const ent of names) {
        if (ent.isFile() && ent.name.endsWith('.jsonl')) files.push(path.join(dir, ent.name));
      }
    }
    return this.recover({ files });
  }

  // —— 备份用：复制期间把写入挡住 ——
  // 注意：只挡**经过本 Store** 的写（memory/goals/actions 都走这里）。直接 appendFile 的旁路挡不住。
  // 已经在飞的写（冻结前就排上队的）会先让它写完 —— 所以复制出来的是「冻结那一刻」的完整状态。
  async withQuiesce(fn) {
    if (this.#quiesce) return fn();          // 嵌套调用：不再加一层锁
    let release;
    const gate = new Promise((r) => { release = r; });
    this.#quiesce = { gate, release };
    try {
      await this.#drain();
      return await fn();
    } finally {
      this.#quiesce = null;
      release();
    }
  }

  // 等当前排队的写都落完，再让 quiesce 的 gate 生效
  async #drain() {
    for (const tail of [...this.#chains.values()]) {
      try { await tail; } catch { /* 前面写失败了也继续 */ }
    }
  }

  async #findTmp(dir) {
    let names = [];
    try { names = await readdir(dir); } catch { return []; }
    const out = [];
    for (const n of names) {
      if (!n.includes(TMP_MARK)) continue;
      const full = path.join(dir, n);
      try { const s = await stat(full); if (s.isFile()) out.push(full); } catch { /* 忽略 */ }
    }
    return out;
  }

  async #atomicWrite(file, text) {
    // ⚠️ 排队必须发生在**任何 await 之前**：以前这里先 `await mkdir(...)` 再入队，
    // 并发写同一个文件时，入队顺序会跟着 mkdir 的完成顺序走 —— 一份旧快照可能最后落盘，
    // 把新内容盖回去（2026-11-15 审核回归用例就是这么抓到 file=17/20 的）。
    // 现在把 mkdir 挪进排队段，调用即入队，顺序由调用顺序定。
    return this.#enqueue(file, async () => {
      const dir = path.dirname(file);
      await mkdir(dir, { recursive: true });
      const tmp = path.join(dir, `${path.basename(file)}${TMP_MARK}${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
      const fh = await open(tmp, 'w');
      try {
        await fh.write(text, null, 'utf8');
        await fh.sync().catch(() => {});
      } finally {
        await fh.close();
      }
      try {
        await rename(tmp, file);
      } catch (err) {
        try { await unlink(tmp); } catch { /* 忽略 */ }
        throw err;
      }
    });
  }

  // 同一个文件的写排队；不同文件互不影响
  async #enqueue(file, fn) {
    // ⚠️ 只在这里等一次 gate：等完就去排队。排队期间如果又冻结，也已经算「在飞」，必须让它写完，
    // 否则 withQuiesce 的 #drain 会等它、它又等 gate —— 死锁。
    const q = this.#quiesce;
    if (q) await q.gate;
    const key = path.resolve(file);
    const prev = this.#chains.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise((r) => { release = r; });
    const tail = prev.then(() => gate);
    this.#chains.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.#chains.get(key) === tail) this.#chains.delete(key);
    }
  }
}

// 全进程共用一个（数据目录只属于这个中枢）
export const store = new Store();
