// 输出文本过滤器 —— 把 AI 要说出去的话里的敏感词打码成等长星号。
//
// 设计边界（很重要，别越线）：
//   - 只碰「输出文本」：brain 回话 / 送 TTS 的话 / 送 QQ 的话。不碰人格正本、记忆、历史落盘。
//   - 词库是纯数据，放在 data/dict/*.txt，一行一个词；由用户自己维护，代码不内置任何词。
//   - 打码 = 命中一个词，按它的字符数替换成等长 '*'，保留标点和空白，读起来还是人话。
//   - 默认关闭（enabled:false），显式打开才生效；词库目录不存在 = 空词表 = 直通，不报错。
//   - 输入已打码的文本再过一遍是幂等的（'*' 不构成词）。
//
// 匹配用 DFA（Trie + 失败回退近似）：8.7 万词、逐字扫描，不做正则拼接，避免 ReDoS。
// 单个词最长截断 64 字，超长行（词库里的 URL）跳过，防止状态图被畸形行撑爆。

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const MAX_WORD_CHARS = 64;
const DEFAULT_REPLACEMENT = '*';

function charsOf(s) {
  return Array.from(String(s ?? ''));
}

// 从目录加载 *.txt → 去重词表。返回 { words:Set, files:[{name,count,mtimeMs}], error }
// onlyFiles 是可选白名单：给了就只加载这些文件（其它词库留在目录里但不生效）。
// 2026-11-30：他明确要禁的是「AI 套话」，之前那批第三方敏感词库暂不启用，
// 所以用白名单把两者隔开；想启用时把文件名加进配置即可。
export function loadDict(dir, onlyFiles = null) {
  const words = new Set();
  const files = [];
  let error = null;
  const allow = Array.isArray(onlyFiles) && onlyFiles.length
    ? new Set(onlyFiles.map((n) => String(n))) : null;
  try {
    if (!existsSync(dir)) return { words, files, error: null };
    for (const name of readdirSync(dir).sort()) {
      if (!name.toLowerCase().endsWith('.txt')) continue;
      if (allow && !allow.has(name)) continue;
      const file = path.join(dir, name);
      let mtimeMs = 0;
      try { mtimeMs = statSync(file).mtimeMs; } catch { /* 读不到就当 0 */ }
      let text = '';
      try { text = readFileSync(file, 'utf8'); } catch (e) { error = `${name}: ${String(e?.message ?? e)}`; continue; }
      let count = 0;
      for (const raw of text.split(/\r?\n/)) {
        const w = raw.trim();
        if (!w) continue;
        if (Array.from(w).length > MAX_WORD_CHARS) continue;
        if (!words.has(w)) count += 1;
        words.add(w);
      }
      files.push({ name, count, mtimeMs });
    }
  } catch (e) {
    error = String(e?.message ?? e);
  }
  return { words, files, error };
}

// Trie 节点：Map<字符, 节点>，节点上用 `__end` 标一个词结束。
function buildTrie(words) {
  const root = new Map();
  for (const w of words) {
    const cs = Array.from(w);
    if (!cs.length) continue;
    let node = root;
    let ok = true;
    for (const ch of cs) {
      if (ch === '__end') { ok = false; break; }   // 词里不该有这个标记，撞上就跳过该词
      let next = node.get(ch);
      if (!next) { next = new Map(); node.set(ch, next); }
      node = next;
    }
    if (ok) node.set('__end', true);
  }
  return root;
}

// 建一个过滤器实例。opts: { dir, enabled, replacement, log }
// 返回 { apply(text) -> {text, hits, hitWords:[词...]}, stats(), reload(), enabled }
export function createOutputFilter(opts = {}) {
  let enabled = opts.enabled === true;
  let replacement = typeof opts.replacement === 'string' && opts.replacement
    ? opts.replacement : DEFAULT_REPLACEMENT;
  const dir = typeof opts.dir === 'string' ? opts.dir : '';
  const onlyFiles = Array.isArray(opts.files) ? opts.files : null;
  const log = opts.log ?? null;

  let words = new Set();
  let trie = buildTrie(words);
  let files = [];
  let loadError = null;
  let totalHits = 0;
  let totalTexts = 0;

  function reload() {
    const loaded = loadDict(dir, onlyFiles);
    words = loaded.words;
    trie = buildTrie(words);
    files = loaded.files;
    loadError = loaded.error;
    return { size: words.size, files: files.length, error: loadError };
  }
  reload();

  // 单遍扫描：在每个位置尽量取最长匹配，命中就用等长星号覆盖，然后从词尾继续。
  // 例："你去死吧" 命中 "去死" → "你**吧"（标点/其它字保留）。
  function apply(text) {
    const src = String(text ?? '');
    totalTexts += 1;
    if (!enabled || !src || words.size === 0) return { text: src, hits: 0, hitWords: [] };

    const cs = charsOf(src);
    const out = new Array(cs.length);
    const hitWords = [];
    let hits = 0;
    let i = 0;
    while (i < cs.length) {
      let node = trie.get(cs[i]);
      if (!node) { out[i] = cs[i]; i += 1; continue; }

      // 从 i 出发找最长命中
      let end = -1;
      let hitLen = 0;
      let j = i;
      while (j < cs.length && node) {
        if (node.has('__end')) { end = j; hitLen = j - i + 1; }
        j += 1;
        if (j >= cs.length) break;
        node = node.get(cs[j]);
      }
      if (end < 0) { out[i] = cs[i]; i += 1; continue; }

      const hit = cs.slice(i, i + hitLen).join('');
      hitWords.push(hit);
      hits += 1;
      for (let k = i; k < i + hitLen; k += 1) out[k] = replacement;
      i += hitLen;
    }

    if (hits) {
      totalHits += hits;
      try { log?.('info', 'outputFilter', `打码 ${hits} 处：${hitWords.slice(0, 5).join('、')}${hitWords.length > 5 ? '…' : ''}`); } catch { /* 日志不致命 */ }
    }
    return { text: out.join(''), hits, hitWords };
  }

  function stats() {
    return {
      enabled,
      dictDir: dir,
      size: words.size,
      files: files.map((f) => ({ ...f })),
      error: loadError,
      totalHits,
      totalTexts,
      replacement,
    };
  }

  return {
    apply,
    stats,
    reload,
    setEnabled: (v) => { enabled = !!v; },
    isEnabled: () => enabled,
  };
}
