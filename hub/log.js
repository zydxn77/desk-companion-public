import { createWriteStream, mkdirSync, statSync, renameSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';

const MAX_BYTES = 50 * 1024 * 1024;

function dayStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 架构文档 §2.12：JSON Lines、按天一份 + 50MB 上限、落 data/logs/。
// 中枢只保证「不把事件原样落盘」——脱敏责任在适配器（§2.6 ctx.log）。
import { readFileSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

export class Log {
  constructor(dir, startedAt) {
    this.dir = dir;
    this.startedAt = startedAt;
    this.day = null;
    this.stream = null;
    this.closed = false;   // 2026-11-26 复核修：关过之后不再重开（shutdown 后还有晚到的日志）
    mkdirSync(dir, { recursive: true });
    this.#retain(30);
  }

  // 只留最近 N 天（日志文件按天一份，直接删旧的）
  #retain(days) {
    try {
      // readdirSync/rmSync 在文件顶部导入
      const cutoff = Date.now() - days * 24 * 3600 * 1000;
      for (const f of readdirSync(this.dir)) {
        if (!/^hub-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)) continue;
        const full = path.join(this.dir, f);
        let mtime = 0;
        try { mtime = statSync(full).mtimeMs; } catch { continue; }
        if (mtime && mtime < cutoff) {
          try { rmSync(full, { force: true }); } catch { /* 忽略 */ }
        }
      }
    } catch { /* 目录还没建好 */ }
  }

  #rotate() {
    const day = dayStamp();
    if (day === this.day && this.stream) {
      let size = 0;
      try { size = statSync(this.file).size; } catch { /* 文件还没落盘 */ }
      if (size < MAX_BYTES) return;
      try { renameSync(this.file, `${this.file}.1`); } catch { /* 并发滚动，忽略 */ }
    }
    this.stream?.end();
    this.day = day;
    this.file = path.join(this.dir, `hub-${day}.jsonl`);
    // 2026-11-26 复核修：日志写不进去**不许弄死中枢**。
    // 老写法只在构造函数里 mkdir 一次，流也没接 'error'：目录被删、盘满、文件被占用时，
    // createWriteStream 的 ENOENT 变成未处理的 'error' 事件 —— 整个中枢进程直接退出。
    try { mkdirSync(this.dir, { recursive: true }); } catch { /* 建不出来这次就不写 */ }
    let s = null;
    try { s = createWriteStream(this.file, { flags: 'a' }); } catch { s = null; }
    if (s) s.on('error', () => { if (this.stream === s) this.stream = null; });
    this.stream = s;
  }

  write(level, source, msg, extra) {
    // 已经关了（shutdown 之后）就别再开新流：这时目录可能已经被删了
    if (this.closed) return;
    this.#rotate();
    const line = JSON.stringify({
      ts: Date.now(),
      level,
      source,
      msg,
      pid: process.pid,
      startedAt: this.startedAt,
      ...extra,
    });
    try { this.stream?.write(line + '\n'); } catch { /* 写失败不影响业务 */ }
  }

  // Gate 6：诊断要用「最近几条错误」，直接读今天的日志文件尾
  recentErrors(n = 3) {
    try {
      const d = new Date();
      const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const file = path.join(this.dir, `hub-${day}.jsonl`);
      if (!existsSync(file)) return [];
      const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-400);
      return lines
        .map((x) => { try { return JSON.parse(x); } catch { return null; } })
        .filter((x) => x && (x.level === 'error' || x.level === 'warn'))
        .slice(-n);
    } catch { return []; }
  }

  info(source, msg, extra) { this.write('info', source, msg, extra); }
  warn(source, msg, extra) { this.write('warn', source, msg, extra); }
  error(source, msg, extra) { this.write('error', source, msg, extra); }

  close() {
    try { this.stream?.end(); } catch { /* 已经在关 */ }
    this.stream = null;
    this.closed = true;
  }
}
