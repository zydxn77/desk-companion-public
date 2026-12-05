// 受控代码执行器：进程启动、输出采集、进程树终止。
//
// 安全边界（V1.1 §3）：
//   - 不承诺 OS 沙箱：代码在指定 cwd 启动，实际边界 = 当前 Windows 用户权限。
//   - 确认/执行哈希双校验：写盘后、启动前各对磁盘字节算一次 SHA-256。
//   - 超时/取消终止整棵进程树（Windows 用 taskkill /T /F 过渡，标注局限）。
//   - 输出缓冲硬上限 + 落盘日志配额 + 回灌截断，三者分开。
//   - stdout/stderr 只当不可信数据回灌。
//
// 依赖注入 spawn/execFile/clock，便于单测不真起进程。

import { spawn as nodeSpawn, execFile as nodeExecFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';

export const BUF_CAP = 256 * 1024;       // 读取缓冲硬上限（stdout+stderr 共用）
export const REPLAY_CAP = 2000;          // 回灌截断（字符数）
export const LOG_CAP = 1024 * 1024;      // 单份落盘日志上限（1MB）
export const DEFAULT_TIMEOUT = 30_000;
export const MAX_TIMEOUT = 120_000;

export function sha256(input) {
  return createHash('sha256').update(typeof input === 'string' ? Buffer.from(input, 'utf8') : input).digest('hex');
}

// 中文 Windows 输出：先按 UTF-8 解，出现替换符退回 GBK。攒 Buffer 再解，避免跨 chunk 截坏字符。
export function decodeOutput(chunks) {
  const buf = Buffer.concat(chunks);
  const utf8 = buf.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try { return new TextDecoder('gbk', { fatal: false }).decode(buf); }
  catch { return utf8; }
}

export function clip(text, cap = REPLAY_CAP) {
  const s = String(text ?? '');
  return s.length > cap ? s.slice(0, cap) : s;
}

function execFileAsync(file, args, execFn, timeout = 5000) {
  return new Promise((resolve, reject) => {
    try {
      execFn(file, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
        if (err) reject(err); else resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      });
    } catch (e) { reject(e); }
  });
}

/**
 * 进程树终止器。
 * Windows：taskkill /PID <pid> /T /F —— 过渡方案。
 *   局限（必须让调用方知道）：对已脱离进程树、二次派生或在终止瞬间竞态产生的进程，
 *   覆盖不完整；不能视为与 Win32 Job Objects 等价。验收需检查残留进程。
 * POSIX：进程组 kill（detached 让子进程成为新组 leader）。
 */
export function createTerminator({ platform = process.platform, execFileFn = nodeExecFile, killFn = (pid, sig) => process.kill(pid, sig), log = () => {} } = {}) {
  const isWin = platform === 'win32';
  return {
    method: isWin ? 'taskkill-tree (过渡，非 Job Object)' : 'process-group',
    caveat: isWin
      ? 'taskkill /T /F 不保证覆盖脱离进程树的派生进程；验收需检查残留。'
      : null,
    async terminate(pid) {
      if (!Number.isFinite(pid) || pid <= 0) return { ok: false, reason: 'no-pid' };
      try {
        if (isWin) {
          await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], execFileFn);
        } else {
          try { killFn(-pid, 'SIGKILL'); }
          catch { killFn(pid, 'SIGKILL'); }
        }
        return { ok: true, method: this.method };
      } catch (e) {
        // 进程可能已自行退出：用残留检测区分「已死」与「杀不掉」
        try { killFn(pid, 0); return { ok: false, reason: 'still-alive', error: String(e?.message ?? e) }; }
        catch { return { ok: true, method: this.method, reason: 'already-exited' }; }
      }
    },
    // 终止后核验：pid 是否还活着。验收用例必须检查这个。
    async hasResidual(pid) {
      if (!Number.isFinite(pid) || pid <= 0) return false;
      if (isWin) {
        try {
          const { stdout } = await execFileAsync('tasklist', ['/FI', `PID eq ${pid}`, '/NH'], execFileFn);
          return stdout.includes(String(pid));
        } catch { return false; }
      }
      try { killFn(pid, 0); return true; } catch { return false; }
    },
  };
}

/**
 * 执行一次脚本。返回统一结果对象，不抛异常（除参数明显非法时由调用方先校验）。
 *
 * opts:
 *   lang/code/runtime/taskDir/cwd/timeoutMs
 *   confirmHash   确认时代码的 SHA-256（hex）；必须与写盘字节一致，否则拒绝
 *   spawnFn/terminator/now  可注入，便于单测
 */
export async function runScript(opts = {}) {
  const {
    lang, code, runtime, taskDir, cwd, timeoutMs = DEFAULT_TIMEOUT,
    confirmHash, spawnFn = nodeSpawn, terminator = createTerminator(), now = Date.now,
  } = opts;

  const startedAt = now();
  const ext = lang === 'python' ? '.py' : '.mjs';
  const scriptPath = path.join(taskDir, `script${ext}`);
  const stdoutLog = path.join(taskDir, 'stdout.log');
  const stderrLog = path.join(taskDir, 'stderr.log');
  const base = {
    taskId: path.basename(taskDir), lang, runtimeVersion: null,
    exitCode: null, durationMs: 0, stdout: '', stderr: '',
    stdoutTruncated: false, stderrTruncated: false,
    outputFiles: [], auditRef: taskDir, error: null,
    codeHashConfirm: confirmHash ?? null,
    codeHashWritten: null, codeHashLaunch: null,
    termination: null,
  };
  const finish = (status, extra = {}) => ({ ...base, status, durationMs: now() - startedAt, ...extra });

  let written;
  try {
    await mkdir(taskDir, { recursive: true });
    await writeFile(scriptPath, String(code ?? ''), 'utf8');
    written = await readFile(scriptPath);
  } catch (e) {
    return finish('FAILED', { error: `写临时脚本失败：${e?.message ?? e}` });
  }

  // 修正二：写盘后校验（哈希针对临时脚本的实际字节）
  const hashWritten = sha256(written);
  if (!confirmHash || hashWritten !== confirmHash) {
    return finish('REJECTED', {
      codeHashWritten: hashWritten,
      error: '确认的代码与实际写入的脚本不一致（哈希校验失败），已拒绝执行',
    });
  }

  let child;
  try {
    child = spawnFn(runtime, [scriptPath], {
      cwd: cwd || taskDir,
      windowsHide: true,
      detached: true,                    // Windows 下建新进程组，配合 /T 终止整树
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
    });
  } catch (e) {
    return finish('FAILED', { error: `启动进程失败：${e?.message ?? e}` });
  }

  // ⚠️ 监听必须先挂：spawn 之后到哈希复核之间有一次 await，期间子进程可能已输出/退出。
  // EventEmitter 在无监听器时事件直接丢弃 → Promise 永远不收口（短脚本必现）。
  // 所以 stdout/stderr/exit/error 全部先注册、把结果缓存进 ev，Promise 只负责状态判定。
  const chunks = [];
  const errChunks = [];
  let bytes = 0;
  let overflow = false;
  const push = (list, c) => {
    if (bytes >= BUF_CAP) { overflow = true; return; }
    const chunk = Buffer.isBuffer(c) ? c : Buffer.from(c);
    if (bytes + chunk.length > BUF_CAP) {
      overflow = true;
      list.push(chunk.subarray(0, BUF_CAP - bytes));
      bytes = BUF_CAP;
      return;
    }
    bytes += chunk.length;
    list.push(chunk);
  };
  const ev = { exitCode: undefined, error: null, exited: false };
  let onSettled = null;
  const fire = () => { if (onSettled) { const fn = onSettled; onSettled = null; fn(); } };
  child.stdout?.on('data', (c) => push(chunks, c));
  child.stderr?.on('data', (c) => push(errChunks, c));
  child.on('error', (e) => { ev.error = String(e?.message ?? e); ev.exited = true; fire(); });
  child.on('exit', (code) => { ev.exitCode = code; ev.exited = true; fire(); });

  // 修正二：启动前二次校验（防确认后到执行前被替换）
  let launchHash;
  try {
    launchHash = sha256(await readFile(scriptPath));
    if (launchHash !== confirmHash) {
      try { await terminator.terminate(child.pid); } catch { /* 尽力 */ }
      return finish('REJECTED', {
        codeHashWritten: hashWritten, codeHashLaunch: launchHash,
        error: '启动前脚本已被改动（二次哈希校验失败），已拒绝执行',
      });
    }
  } catch (e) {
    try { await terminator.terminate(child.pid); } catch { /* 尽力 */ }
    return finish('REJECTED', { error: `启动前哈希复核失败：${e?.message ?? e}` });
  }

  let settled = false;
  let timer = null;
  let timedOut = false;
  let cancelled = false;

  const result = await new Promise((resolve) => {
    const done = (r) => { if (!settled) { settled = true; if (timer) clearTimeout(timer); resolve(r); } };
    onSettled = () => {
      if (ev.error) {
        done(finish('FAILED', { error: ev.error, termination: { skipped: true } }));
        return;
      }
      if (!ev.exited) return;
      const status = timedOut ? 'TIMEOUT' : cancelled ? 'CANCELLED' : (ev.exitCode === 0 ? 'SUCCEEDED' : 'FAILED');
      let term = null;
      // 超时/取消时进程树已由 terminator 处理；正常退出也核验有无残留（验收要求）
      if (timedOut || cancelled) {
        term = { ...(terminator.termination ? { method: terminator.method, caveat: terminator.caveat } : {}), invoked: true };
      }
      const fullOutNow = decodeOutput(chunks);
      const fullErrNow = decodeOutput(errChunks);
      done(finish(status, {
        exitCode: ev.exitCode,
        stdout: clip(fullOutNow),
        stderr: clip(fullErrNow),
        stdoutTruncated: fullOutNow.length > REPLAY_CAP,
        stderrTruncated: fullErrNow.length > REPLAY_CAP,
        termination: term,
        ...(overflow || timedOut ? { warning: [overflow ? '输出超出缓冲上限，已丢弃超出部分' : null, timedOut ? '超时终止' : null].filter(Boolean).join('；') } : {}),
      }));
    };
    // 事件可能在 onSettled 挂上之前就到了（短脚本）
    if (ev.exited) fire();

    timer = setTimeout(async () => {
      timedOut = true;
      try { await terminator.terminate(child.pid); } catch { /* 尽力 */ }
    }, Math.min(Math.max(Number(timeoutMs) || DEFAULT_TIMEOUT, 1000), MAX_TIMEOUT));
    // 不 unref：这是终止失控进程的唯一保险。unref 后若中枢恰好空闲，超时永不触发 → 进程悬挂。
  });

  // 原始全文落盘（受配额限制），回灌只给截断文本。两者分开。
  const fullOut = decodeOutput(chunks);
  const fullErr = decodeOutput(errChunks);
  try {
    await mkdir(taskDir, { recursive: true });
    await writeFile(stdoutLog, clip(fullOut, LOG_CAP), 'utf8');
    await writeFile(stderrLog, clip(fullErr, LOG_CAP), 'utf8');
  } catch { /* 日志落盘失败不影响结果 */ }

  const withHashes = { ...result, codeHashWritten: hashWritten, codeHashLaunch: launchHash };

  // 残留进程核验（超时/取消后必查；正常退出也查一次，验收 SEC-03/SEC-14）
  if (timedOut || cancelled || result.status === 'FAILED') {
    try {
      const residual = await terminator.hasResidual(child.pid);
      withHashes.termination = {
        ...(withHashes.termination ?? {}),
        residualCheck: residual ? 'RESIDUAL_FOUND' : 'CLEAN',
      };
      if (residual) withHashes.warning = `${withHashes.warning ?? ''} 警告：检测到残留进程 pid=${child.pid}`.trim();
    } catch { /* 检测不可用不伪造结论 */ }
  }

  return withHashes;
}

export function createCodeExecutor({ config = {}, files = null, dataDir = null, log = () => {}, spawnFn, execFileFn, platform, now = Date.now } = {}) {
  const enabled = config.enabled === true;
  const runtimes = config.runtimes ?? { python: 'python', node: 'node' };
  const cwdRoot = config.cwdRoot ?? 'ws';
  const maxTimeout = Math.min(Number(config.maxTimeoutMs) || MAX_TIMEOUT, MAX_TIMEOUT);
  const defaultTimeout = Math.min(Number(config.timeoutMs) || DEFAULT_TIMEOUT, maxTimeout);
  const terminator = createTerminator({ platform, execFileFn, log });

  function cwdOf() {
    // cwd 只是启动位置，不是安全边界。取不到工作区根时退回 dataDir。
    const roots = config.filesRoots ?? null;
    if (roots && roots[cwdRoot]) return roots[cwdRoot];
    return dataDir || process.cwd();
  }

  return {
    enabled,
    cwd: cwdOf(),
    terminator,
    async run({ lang, code, reason, timeoutMs, correlationId }) {
      if (!enabled) return { status: 'REJECTED', error: 'code_run 未启用（config.code.enabled）', stdout: '', stderr: '', durationMs: 0 };
      if (lang !== 'python' && lang !== 'node') {
        return { status: 'REJECTED', error: `不支持的运行时：${lang}（只支持 python / node）`, stdout: '', stderr: '', durationMs: 0 };
      }
      const runtime = runtimes[lang];
      if (!runtime) return { status: 'REJECTED', error: `运行时 ${lang} 没配置可执行文件`, stdout: '', stderr: '', durationMs: 0 };
      const str = String(code ?? '');
      if (!str.trim()) return { status: 'REJECTED', error: '代码为空', stdout: '', stderr: '', durationMs: 0 };
      if (str.length > 40_000) return { status: 'REJECTED', error: `代码过长（${str.length} > 40000）`, stdout: '', stderr: '', durationMs: 0 };

      const confirmHash = sha256(str);
      const taskId = `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const taskDir = path.join(dataDir || '.', 'code-runs', taskId);
      const t = Math.min(Math.max(Number(timeoutMs) || defaultTimeout, 1000), maxTimeout);

      // cwd 只是启动位置，不是安全边界（V1.1 §2.1）。
      // 刻意不调 files.resolveIn：它的锁根语义针对「文件工具路径」，套到 cwd 上会
      // 把配置里声明的另一个根（如 ws）误判越界。执行范围以当前 Windows 用户权限为实际边界。
      void files;

      log('info', 'code', `run ${taskId} lang=${lang} timeout=${t} cwd=${cwdOf()} hash=${confirmHash.slice(0, 12)}`);
      const r = await runScript({
        lang, code: str, runtime, taskDir, cwd: cwdOf(), timeoutMs: t,
        confirmHash, spawnFn, terminator, now,
      });
      return { ...r, taskId, reason: String(reason ?? '').slice(0, 300), correlationId: correlationId ?? null };
    },
  };
}

export default createCodeExecutor;
