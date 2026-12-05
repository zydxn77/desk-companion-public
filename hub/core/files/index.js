// 文件读写 —— 给她的「手」里最基础的一双（2026-11-20）
//
// 定位：不是适配器。适配器连的是外部世界（QQ/音频/工作台），文件在本机、属于中枢自己的域，
// 所以放 core，和 goal / memory 同级。对外仍是一条条工具（capabilities 里注册，走 execTool 审计）。
//
// 2026-11-20 二改：允许多个根。路径写成 `ws:xxx` / `project:xxx`；不写前缀就走主根。
// 加根是**显式配置**，不是「哪儿都能翻」——每个根各自判前缀、各自判 realpath、各自判禁区。
//
// 四条硬边界：
//   1. **锁根**：路径先按前缀判，再按 realpath 判 —— junction / 符号链接也跑不出去；
//   2. **禁区**：.git / private / node_modules / .aoci 默认不读不写；Windows 不区分大小写，比对一律转小写；
//   3. **先读后写**：edit 是「按片段替换」，find 必须唯一（或显式 all），替换串不当正则用；
//   4. **不动人家的编码**：BOM 有就留着，CRLF 的文件的改完还是 CRLF。
//
// 返回一律是对象，不抛栈：模型看得懂 { ok:false, error }，看不懂 TypeError。

import { readFile, writeFile, readdir, stat, mkdir, rename, unlink, realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const DEFAULT_DENY = ['.git', 'private', 'node_modules', '.aoci'];

// 对外一律用正斜杠：模型看惯了 src/a.js，不该因为平台拿到 src\a.js
const toPosix = (p) => String(p).split(path.sep).join('/');

function fail(error, code = 'FILES_ERROR') {
  const e = new Error(error);
  e.code = code;
  return { ok: false, error, code };
}

export function createFiles({
  root = '.',
  roots = null,
  deny = DEFAULT_DENY,
  maxReadBytes = 200_000,
  maxWriteBytes = 400_000,
  mode = () => 'workspace',
} = {}) {
  const map = new Map();
  const addRoot = (name, dir) => map.set(name, { name, abs: path.resolve(String(dir)), real: null });
  if (roots && typeof roots === 'object') for (const [n, d] of Object.entries(roots)) if (d) addRoot(n, d);
  if (!map.size) addRoot('project', root);
  const primary = map.has('project') ? map.get('project') : map.values().next().value;
  const denyLower = deny.map((d) => String(d).toLowerCase());

  // 路径前缀：`ws:xxx` 走 ws 根；没有前缀或前缀不认识，都算主根。
  // 完全权限模式下，盘符/UNC 绝对路径原样认（不再往主根里塞）。
  function pick(p) {
    const raw = String(p ?? '').trim();
    const m = /^([a-z][\w-]*):(.*)$/i.exec(raw);
    if (m && map.has(m[1])) return { r: map.get(m[1]), rel: m[2].trim() };
    const isAbs = /^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('\\\\');
    if (isAbs && String(mode()) === 'machine') return { r: null, rel: raw };
    return { r: primary, rel: raw };
  }

  function checkDenySegments(segs, what) {
    const hit = segs.find((s) => denyLower.includes(String(s).toLowerCase()));
    if (hit) throw Object.assign(new Error(`这个目录不让碰：${hit}（${what}）`), { code: 'DENIED' });
  }

  // 解析后的绝对路径；保证没跑出这个根
  function resolveIn(p, { forWrite = false } = {}) {
    const raw = String(p ?? '').trim();
    if (!raw) throw Object.assign(new Error('缺少路径'), { code: 'BAD_PATH' });
    const { r, rel } = pick(raw);
    // 完全权限：绝对路径直接用，不套根；禁区还是照判
    if (!r) {
      const abs = path.resolve(raw);
      checkDenySegments(abs.split(path.sep).filter(Boolean), '按路径');
      if (forWrite && abs === path.parse(abs).root) throw Object.assign(new Error('不能把盘根当文件写'), { code: 'BAD_PATH' });
      return { abs, rel: toPosix(abs), root: { name: 'machine', abs: path.parse(abs).root, real: null } };
    }
    const relPath = rel || '.';
    const abs = path.resolve(r.abs, relPath);
    if (!(abs === r.abs || abs.startsWith(r.abs + path.sep))) {
      throw Object.assign(new Error(`路径跑出工作区（${r.name}）：${relPath}`), { code: 'ESCAPE' });
    }
    const segs = path.relative(r.abs, abs).split(path.sep).filter(Boolean);
    checkDenySegments(segs, '按路径');
    if (forWrite && abs === r.abs) throw Object.assign(new Error('不能把根目录当文件写'), { code: 'BAD_PATH' });
    return { abs, rel: toPosix(path.relative(r.abs, abs)) || '.', root: r };
  }

  async function realRootOf(r) {
    if (r.real == null) {
      try { r.real = await realpath(r.abs); } catch { r.real = r.abs; }
    }
    return r.real;
  }

  // 顺着最近的已存在父目录 realpath，拼回目标路径
  async function realOfNearest(abs) {
    let dir = abs;
    const tail = [];
    for (;;) {
      try {
        const real = await realpath(dir);
        return path.join(real, ...tail.reverse());
      } catch {
        const up = path.dirname(dir);
        if (up === dir) throw Object.assign(new Error('路径解析失败'), { code: 'ESCAPE' });
        tail.push(path.basename(dir));
        dir = up;
      }
    }
  }

  async function assertInsideReal(abs, r) {
    // 完全权限：不判根，只判禁区（按真实路径，链接也看穿）
    if (r?.name === 'machine') {
      const real = await realOfNearest(abs);
      checkDenySegments(real.split(path.sep).filter(Boolean), '按真实路径');
      return real;
    }
    const rr = await realRootOf(r);
    const real = await realOfNearest(abs);
    if (!(real === rr || real.startsWith(rr + path.sep))) {
      throw Object.assign(new Error(`这个路径经链接跑到工作区外了：${path.basename(abs)}`), { code: 'ESCAPE' });
    }
    checkDenySegments(path.relative(rr, real).split(path.sep).filter(Boolean), '按真实路径');
    return real;
  }

  const hasBOM = (s) => s.charCodeAt(0) === 0xfeff;

  // 2026-11-22：路径不存在时把「按哪个根解析、还有哪些根」讲清楚。
  // 只回一句系统 ENOENT，模型既不知道该怎么改，还会把报错原样念给他。
  function noSuch(kind, rel, r, abs) {
    const roots = [...map.values()].map((x) => `${x.name}（${toPosix(x.abs)}）`).join('、');
    const where = r && r.name !== 'machine'
      ? `「${rel || '.'}」按根 ${r.name} 解析成 ${toPosix(abs)}`
      : toPosix(abs);
    return fail(`没有这个${kind}：${where}。现有根：${roots}。不写前缀就走主根 ${primary.name}，别的根要加前缀（如 ws:某目录）`, 'NOT_FOUND');
  }

  async function read(p, { maxBytes = maxReadBytes } = {}) {
    try {
      const { abs, rel, root: r } = resolveIn(p);
      await assertInsideReal(abs, r);
      const st = await stat(abs).catch(() => null);
      if (!st) return noSuch('文件', rel, r, abs);
      if (st.isDirectory()) return fail(`这是目录，不是文件：${rel}`, 'IS_DIR');
      if (st.size > maxBytes) return fail(`文件太大（${st.size} 字节，上限 ${maxBytes}）：${rel}`, 'TOO_BIG');
      const raw = await readFile(abs, 'utf8');
      const bom = hasBOM(raw);
      const text = bom ? raw.slice(1) : raw;
      return {
        ok: true, root: r.name, path: r.name === 'machine' ? rel : `${r.name}:${rel}`.replace(/^project:/, ''), bytes: Buffer.byteLength(raw, 'utf8'),
        lines: text.split('\n').length, text, bom, crlf: text.includes('\r\n'),
      };
    } catch (err) {
      return fail(err.message, err.code ?? 'READ_FAILED');
    }
  }

  // 2026-11-21（异源复核 #9）：同一路径**串行**落盘。
  // 只加随机后缀不够 —— Windows 上两个并发 rename 打到同一个目标会 EPERM（假失败），
  // 而且 read-modify-write 并发还会丢更新。串行既消掉假失败，也让「后写的赢」有确定语义。
  const chains = new Map();
  function serialize(key, fn) {
    const prev = chains.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(() => {}, () => {});
    chains.set(key, tail);
    tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
    return run;
  }
  // 临时名带随机后缀：同毫秒、同进程、同路径也不会共用一个 tmp
  function tmpName(abs) {
    return `${abs}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  }

  async function write(p, text, { createDirs = true } = {}) {
    try {
      const { abs, rel, root: r } = resolveIn(p, { forWrite: true });
      await assertInsideReal(abs, r);
      const body = String(text ?? '');
      if (Buffer.byteLength(body, 'utf8') > maxWriteBytes) return fail(`内容太大（上限 ${maxWriteBytes} 字节）`, 'TOO_BIG');
      return await serialize(abs, async () => {
        let tmp = null;
        try {
          if (createDirs) await mkdir(path.dirname(abs), { recursive: true });
          tmp = tmpName(abs);
          await writeFile(tmp, body, 'utf8');
          await rename(tmp, abs);
          return { ok: true, root: r.name, path: r.name === 'machine' ? rel : `${r.name}:${rel}`.replace(/^project:/, ''), bytes: Buffer.byteLength(body, 'utf8') };
        } catch (err) {
          if (tmp) { try { await unlink(tmp); } catch { /* 没建出来就算了 */ } }
          return fail(err.message, err.code ?? 'WRITE_FAILED');
        }
      });
    } catch (err) {
      return fail(err.message, err.code ?? 'WRITE_FAILED');
    }
  }

  async function edit(p, find, replace, { all = false } = {}) {
    try {
      const { abs, rel, root: r } = resolveIn(p);
      await assertInsideReal(abs, r);
      // 读-改-写整段串行：两个并发 edit 各读一份旧内容，后写的会把前一次改动抹掉
      return await serialize(abs, () => editOnce(abs, rel, r, find, replace, all));
    } catch (err) {
      return fail(err.message, err.code ?? 'EDIT_FAILED');
    }
  }

  async function editOnce(abs, rel, r, find, replace, all) {
    try {
      const st = await stat(abs);
      if (st.size > maxReadBytes) return fail(`文件太大（${st.size} 字节，上限 ${maxReadBytes}）：${rel}`, 'TOO_BIG');
      const raw = await readFile(abs, 'utf8');
      const bom = hasBOM(raw);
      const before = bom ? raw.slice(1) : raw;
      const needle = String(find ?? '');
      const patch = String(replace ?? '');
      if (!needle) return fail('缺少要查找的片段', 'BAD_ARGS');
      if (Buffer.byteLength(patch, 'utf8') > maxWriteBytes) return fail(`替换内容太大（上限 ${maxWriteBytes} 字节）`, 'TOO_BIG');

      // CRLF 容错：统一到 \n 上比对/替换，改完再还原成 CRLF —— 不会把 b\r\n 里的 \n 单独换掉
      const crlf = before.includes('\r\n');
      const work = crlf ? before.replace(/\r\n/g, '\n') : before;
      const nd = crlf ? needle.replace(/\r\n/g, '\n') : needle;
      const patchNorm = crlf ? patch.replace(/\r\n/g, '\n') : patch;
      if (!nd) return fail('缺少要查找的片段', 'BAD_ARGS');
      const count = work.split(nd).length - 1;
      if (count === 0) return fail(`没找到这段：${needle.slice(0, 40)}`, 'NOT_FOUND');
      if (count > 1 && !all) return fail(`这段出现 ${count} 次，要么写清楚一点，要么 all=true`, 'AMBIGUOUS');

      let after = all ? work.split(nd).join(patchNorm) : work.replace(nd, () => patchNorm);
      if (crlf) after = after.replace(/\n/g, '\r\n');
      const out = (bom ? '\ufeff' : '') + after;
      if (Buffer.byteLength(out, 'utf8') > maxWriteBytes) return fail(`改完太大（上限 ${maxWriteBytes} 字节）`, 'TOO_BIG');
      const tmp = tmpName(abs);
      try {
        await writeFile(tmp, out, 'utf8');
        await rename(tmp, abs);
      } catch (err) {
        try { await unlink(tmp); } catch { /* 忽略 */ }
        throw err;
      }
      return { ok: true, root: r.name, path: r.name === 'machine' ? rel : `${r.name}:${rel}`.replace(/^project:/, ''), replaced: all ? count : 1, crlf: after.includes('\r\n') };
    } catch (err) {
      return fail(err.message, err.code ?? 'EDIT_FAILED');
    }
  }

  async function list(p = '.', { depth = 1, limit = 200 } = {}) {
    try {
      const { abs, rel, root: r } = resolveIn(p);
      await assertInsideReal(abs, r);
      const st = await stat(abs).catch(() => null);
      if (!st) return noSuch('目录', rel, r, abs);
      if (!st.isDirectory()) return fail(`这是文件，不是目录：${rel}`, 'NOT_DIR');
      const out = [];
      async function walk(dir, level) {
        if (out.length >= limit || level > depth) return;
        const entries = await readdir(dir, { withFileTypes: true });
        for (const e of entries) {
          if (out.length >= limit) break;
          if (denyLower.includes(e.name.toLowerCase())) continue;
          const child = path.join(dir, e.name);
          const childRel = toPosix(path.relative(r.abs, child));
          if (e.isSymbolicLink()) { out.push({ path: childRel, dir: false, link: true }); continue; }
          if (e.isDirectory()) {
            out.push({ path: childRel + '/', dir: true });
            await walk(child, level + 1);
          } else {
            out.push({ path: childRel, dir: false });
          }
        }
      }
      await walk(abs, 1);
      return { ok: true, root: r.name, path: rel, count: out.length, entries: out };
    } catch (err) {
      return fail(err.message, err.code ?? 'LIST_FAILED');
    }
  }

  async function grep(pattern, p = '.', { max = 50, ignoreCase = false } = {}) {
    try {
      if (!String(pattern ?? '')) return fail('缺少关键字', 'BAD_ARGS');
      if (String(pattern).length > 200) return fail('关键字太长（上限 200 字）', 'BAD_ARGS');
      const { abs, rel, root: r } = resolveIn(p);
      await assertInsideReal(abs, r);
      const st = await stat(abs).catch(() => null);
      if (!st) return noSuch('目录', rel, r, abs);
      if (!st.isDirectory()) return fail(`这是文件，不是目录：${rel}`, 'NOT_DIR');
      let re;
      try { re = new RegExp(String(pattern), ignoreCase ? 'i' : ''); } catch (err) { return fail(`正则写错了：${err.message}`, 'BAD_ARGS'); }
      const hits = [];
      async function walk(dir) {
        if (hits.length >= max) return;
        const entries = await readdir(dir, { withFileTypes: true });
        for (const e of entries) {
          if (hits.length >= max) break;
          if (denyLower.includes(e.name.toLowerCase())) continue;
          if (e.isSymbolicLink()) continue;
          const child = path.join(dir, e.name);
          if (e.isDirectory()) { await walk(child); continue; }
          const st = await stat(child).catch(() => null);
          if (!st || st.size > maxReadBytes) continue;
          const text = await readFile(child, 'utf8').catch(() => '');
          if (!text) continue;
          const lines = text.split('\n');
          for (let i = 0; i < lines.length && hits.length < max; i++) {
            if (re.test(lines[i])) hits.push({ path: toPosix(path.relative(r.abs, child)), line: i + 1, text: lines[i].slice(0, 200) });
          }
        }
      }
      await walk(abs);
      return { ok: true, root: r.name, path: rel, pattern: String(pattern), count: hits.length, hits };
    } catch (err) {
      return fail(err.message, err.code ?? 'GREP_FAILED');
    }
  }

  return {
    roots: [...map.values()].map((r) => ({ name: r.name, path: toPosix(r.abs) })),
    primary: primary.name,
    resolveIn, assertInsideReal,
    read, write, edit, list, grep,
  };
}

export default createFiles;
