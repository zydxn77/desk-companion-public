// 记忆层 V2（Phase 4 / T4.1）—— 三型记忆 + 出处 + 可纠错
//
// V1 的语义全部保留（`add(text, source)`、`forget`、`recall`、`promptBlock` 都在、都兼容），
// 在它上面加了三样东西：
//
//   1. **分型**：fact（稳定事实）/ event（发生过的事）/ preference（偏好倾向）；
//   2. **出处**：source + evidence + confidence + importance，能回答「凭什么是真的」；
//   3. **可纠错**：status（active / superseded / retracted / expired）+ revisions，
//      改过的、撤掉的、过期的都留痕，不靠删文件了事。
//
// 存储：<dir>/memory.jsonl（一行一条，追加为主；改/撤时整份重写）+ <dir>/recall.json（命中次数）。
// **向后兼容**：老文件 `<dir>/facts.jsonl` 仍然会被读（按 id 去重，memory.jsonl 优先），
// 所以不迁移也能跑；迁移只是把老行搬进新文件、顺带留份备份（见 tools/migrate-memory.mjs）。

import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { store as defaultStore } from '../../store/index.js';
import { localRank, relevance } from '../semantic/index.js';

const DAY = 86_400_000;
const DECAY = 0.85;       // 每天乘一次
const HIT_BOOST = 0.15;   // 每被召回一次加 15%

export const SOURCE_TALK = 'interaction';
export const SOURCE_WEB = 'web';
export const SOURCE_DAILY = 'daily';
export const SOURCE_MONTHLY = 'monthly';
export const SOURCE_OBSERVATION = 'observation';
// M1（2026-11-15，方案 A）：模型自己概括/推断经 memory_add 写入的出处。
// 不是用户原话，置信降档 0.6，召回时标注「她自己记的」——别让他以为是自己说过的。
export const SOURCE_MODEL = 'model';

export const TYPES = Object.freeze(['fact', 'event', 'preference']);
export const STATUS = Object.freeze(['active', 'superseded', 'retracted', 'expired', 'deleted']);

function clamp01(n, dflt = 0.5) {
  const x = Number(n);
  if (!Number.isFinite(x)) return dflt;
  return Math.min(1, Math.max(0, x));
}

// 没有 ts/createdAt 或值坏掉时给一个确定的时间，别让 NaN 流进 Math.pow / new Date（复核 #3）
function num(v, dflt) {
  const n = Number(v);
  if (Number.isFinite(n)) return n;
  // 老数据可能存的是 ISO 串（chat.jsonl 就用 nowIso），认一下
  const p = Date.parse(String(v ?? ''));
  return Number.isFinite(p) ? p : dflt;
}

// 老记录缺 id 时**不能**每次给新 uuid（不然墓碑对不上、迁移不幂等，复核 #4/#5）。
// 用内容指纹派生一个稳定 id：同一行数据每次算出来都一样。
function stableLegacyId(row = {}) {
  const seed = `${row.source ?? ''}|${row.ts ?? row.createdAt ?? ''}|${row.text ?? ''}`;
  let h = 0;
  for (let i = 0; i < seed.length; i++) {
    h = (h * 31 + seed.charCodeAt(i)) | 0;
  }
  return `leg_${(h >>> 0).toString(16)}_${seed.length.toString(16)}`;
}

// 老记录（V1：{id, ts, source, text}）→ 新形状。不写盘，只在读的时候补齐默认值。
export function normalizeLegacy(row = {}) {
  const source = String(row.source ?? SOURCE_TALK);
  const createdAt = num(row.createdAt ?? row.ts, Date.now());
  return {
    id: String(row.id ?? stableLegacyId(row)),
    type: row.type && TYPES.includes(row.type) ? row.type : (source === SOURCE_DAILY || source === SOURCE_MONTHLY ? 'event' : 'fact'),
    text: String(row.text ?? '').slice(0, 500),
    source,
    evidence: Array.isArray(row.evidence) && row.evidence.length ? row.evidence : [{ kind: 'legacy', ref: 'facts.jsonl' }],
    confidence: clamp01(row.confidence, source === SOURCE_WEB ? 0.5 : (source === SOURCE_MODEL ? 0.6 : 0.9)),
    importance: clamp01(row.importance, 0.5),
    // 不认识的状态**原样保留**，不要抬成 active —— 否则 'archived' 或带空格的 'retracted ' 会被召回（复核 #9）
    status: row.status == null ? 'active' : String(row.status),
    createdAt,
    lastConfirmedAt: num(row.lastConfirmedAt, createdAt),
    validUntil: row.validUntil == null ? null : num(row.validUntil, null),
    revisions: Array.isArray(row.revisions) ? row.revisions : [{ at: createdAt, action: 'created', by: 'legacy' }],
  };
}

export class Memory {
  #dir;
  #store;
  #rows = [];       // 新形状
  #tombstones = new Set();   // 被硬删掉的 id：压住老 facts.jsonl，防止删了又读回来
  #recall = {};     // id -> { hits, lastAccess }
  #dirty = false;

  // B1：文件 I/O 交给统一存储（原子写 + 按文件排队 + 坏行修复）。逻辑一行没动。
  #semantic = null; // X7：语义检索（可空；空就按原来的打分）
  constructor(dir, { store = defaultStore, semantic = null } = {}) { this.#dir = dir; this.#store = store; this.#semantic = semantic; }

  async load() {
    await mkdir(this.#dir, { recursive: true });
    const byId = new Map();
    this.#tombstones = new Set();

    // 先读新文件（优先）；带 status:'deleted' 的是墓碑，不进列表，只用来压住老文件里的同 id
    for (const row of await this.#readJsonl(this.#newFile())) {
      if (row?.status === 'deleted') { this.#tombstones.add(String(row.id)); continue; }
      const r = normalizeLegacy(row);
      if (r.status === 'deleted') { this.#tombstones.add(r.id); continue; }
      byId.set(r.id, r);
    }
    // 再读老的 facts.jsonl：同 id 以新文件为准（迁移过的不会重复）；
    // 被 forget 过（有墓碑）的同样不再复活
    for (const row of await this.#readJsonl(this.#legacyFile())) {
      const r = normalizeLegacy(row);
      if (byId.has(r.id) || this.#tombstones.has(r.id)) continue;
      byId.set(r.id, r);
    }
    // 不再按 MAX 截断：截断 + 整份重写会把早期记录从 memory.jsonl 里挤掉，
    // 下次就从 facts.jsonl 以老状态读回来（撤回过期全复活，复核 #1）。
    // 量级只有几百条，全留。
    this.#rows = [...byId.values()];
    try {
      this.#recall = JSON.parse(await readFile(this.#recallFile(), 'utf8')) ?? {};
    } catch { this.#recall = {}; }
    return this.count();
  }

  count() { return this.#active().length; }

  // 默认只给「还在生效」的；要看全部（含被撤/被换掉的）传 includeInactive
  list({ includeInactive = false } = {}) {
    const rows = includeInactive ? this.#rows : this.#active();
    return rows.map((f) => ({ ...f }));
  }

  listByType(type, { includeInactive = false } = {}) {
    return this.list({ includeInactive }).filter((f) => f.type === type);
  }

  // V1 兼容：add(text, source)；extra 透传（by / evidence / confidence）
  async add(text, source = SOURCE_TALK, extra = {}) {
    return this.addRecord({ text, source, ...extra });
  }

  async addRecord({
    type, text, source = SOURCE_TALK, evidence = [], confidence, importance = 0.5, validUntil = null, by = 'unknown',
  } = {}) {
    const t = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!t) throw new Error('没有可记的内容');
    const src = [SOURCE_WEB, SOURCE_DAILY, SOURCE_MONTHLY, SOURCE_OBSERVATION, SOURCE_MODEL].includes(source) ? source : SOURCE_TALK;
    const typ = TYPES.includes(type)
      ? type
      : (src === SOURCE_DAILY || src === SOURCE_MONTHLY ? 'event' : 'fact');
    const at = Date.now();
    const row = {
      id: randomUUID(),
      type: typ,
      text: t,
      source: src,
      evidence: Array.isArray(evidence) && evidence.length ? evidence : [{ kind: 'source', ref: src }],
      confidence: clamp01(confidence, src === SOURCE_WEB || src === SOURCE_OBSERVATION ? 0.5 : (src === SOURCE_MODEL ? 0.6 : 0.9)),
      importance: clamp01(importance, 0.5),
      status: 'active',
      createdAt: at,
      lastConfirmedAt: at,
      validUntil: validUntil == null ? null : num(validUntil, null),
      revisions: [{ at, action: 'created', by }],
    };
    this.#rows.push(row);
    // 也不在内存里截断：截断只让内存少，文件还在，重启就「复活」了（复核 #1）
    await this.#store.appendJsonl(this.#newFile(), row);
    return { ...row };
  }

  // 纠错：改正文并留痕（旧正文进 revisions，不丢）
  async correct(id, newText, { note = '', by = 'user' } = {}) {
    const row = this.#find(id);
    const t = String(newText ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!t) throw new Error('改成空的不行；要删就用 forget/retract');
    const at = Date.now();
    row.revisions.push({ at, action: 'edited', by, note: String(note), prevText: row.text });
    row.text = t;
    row.lastConfirmedAt = at;
    row.status = 'active';
    await this.#rewrite();
    return { ...row };
  }

  // 撤回：记录留着（审计要能看见它曾经存在），但不再被召回
  async retract(id, { note = '', by = 'user' } = {}) {
    const row = this.#find(id);
    const at = Date.now();
    row.revisions.push({ at, action: 'retracted', by, note: String(note) });
    row.status = 'retracted';
    await this.#rewrite();
    return { ...row };
  }

  // 硬删（V1 语义）：真不要了就删，recall 里的命中数一起清
  async forget(id) {
    const key = String(id ?? '');
    const before = this.#rows.length;
    this.#rows = this.#rows.filter((f) => f.id !== key);
    if (this.#rows.length === before) throw new Error('没有这条记忆');
    // 立个墓碑：否则老 facts.jsonl 里那条会在下次 load 时被双读捞回来（删了又复活）
    this.#tombstones.add(key);
    // jsonl 是追加式的，删一条就整份重写（500 条的量级，重写很便宜）
    await this.#rewrite();
    // 墓碑只活在 memory.jsonl 里：万一那个文件被删/回滚掉，老 facts.jsonl 里的同一条就会复活。
    // 所以顺手把老文件里的这一行也去掉（只改这一个文件时很便宜，且让删除不依赖墓碑存活）。
    await this.#dropFromLegacy(key);
    delete this.#recall[key];
    this.#dirty = true;
    await this.saveRecall();
  }

  // 从老 facts.jsonl 里删掉指定 id（文件不存在就跳过）
  // ⚠️ 必须按**规范化后**的 id 比：缺 id 的老行拿到的是 stableLegacyId 派生的 `leg_…`，
  // 拿原始行的 r.id（undefined）去比永远不相等，那一行就删不掉（复核 Phase4-2 #1）。
  async #dropFromLegacy(id) {
    const rows = await this.#readJsonl(this.#legacyFile());
    if (!rows.length) return;
    const key = String(id);
    const kept = rows.filter((r) => normalizeLegacy(r).id !== key);
    if (kept.length === rows.length) return;   // 老文件里没有它
    await this.#store.writeLines(this.#legacyFile(), kept);
  }

  // 用户再确认一次（把 lastConfirmedAt 推到现在，召回更靠前）
  async confirm(id, { by = 'user' } = {}) {
    const row = this.#find(id);
    const at = Date.now();
    row.lastConfirmedAt = at;
    row.revisions.push({ at, action: 'confirmed', by });
    await this.#rewrite();
    return { ...row };
  }

  // 按天衰减 + 命中加成，取前 N 条；只算 active 且没过 validUntil 的
  recall(now = Date.now(), limit = 5) {
    const scored = this.#active(now).map((f) => {
      const days = Math.max(0, (now - (f.createdAt ?? 0)) / DAY);
      const hits = this.#recall[f.id]?.hits ?? 0;
      // 衰减 × 命中加成 × 重要度权重（0.6–1.4），重要的事不至于被一条闲聊挤掉
      const score = Math.pow(DECAY, days) * (1 + HIT_BOOST * hits) * (0.6 + 0.8 * (f.importance ?? 0.5));
      return { fact: f, score, hits };
    }).sort((a, b) => b.score - a.score).slice(0, limit);

    for (const s of scored) {
      const rec = this.#recall[s.fact.id] ?? { hits: 0, lastAccess: 0 };
      rec.hits += 1;
      rec.lastAccess = now;
      this.#recall[s.fact.id] = rec;
      this.#dirty = true;
    }
    return scored.map((s) => s.fact);
  }

  // 拼成提示词里的一段（没有就返回空串）
  promptBlock(now = Date.now(), limit = 5) {
    return this.#formatBlock(this.recall(now, limit));
  }

  // X7：带查询的召回。先用原打分取候选（多取几倍），再重排：
  //   - 语义可用 → 向量重排；报错 → 本地关键词重排；
  //   - 语义没开 → 本地关键词重排（**不能像以前那样忽略 query**，否则问什么都是固定 Top-5）；
  //   - 一条都没命中 → 退回原打分（时间衰减 Top-N），绝不空手。
  // 调用方不用管走哪条路。
  async promptBlockSemantic(query, now = Date.now(), limit = 5) {
    const q = String(query ?? '').trim();
    const textOf = (f) => `${f.text ?? ''} ${f.type ?? ''}`.trim();
    // 没 query：老行为（纯时间衰减）
    if (!q) return this.promptBlock(now, limit);
    const cands = this.recall(now, Math.max(limit * 6, 20));
    if (!cands.length) return '';

    // 语义可用时优先向量
    if (this.#semantic?.enabled?.()) {
      try {
        const ranked = await this.#semantic.rank({
          query: q,
          items: cands,
          getText: textOf,
          topK: limit,
          keyword: (f) => relevance(q, textOf(f)),
        });
        if (ranked.length) return this.#formatBlock(ranked.map((r) => r.item));
      } catch { /* 落到本地重排 */ }
    }

    // 本地关键词重排（零依赖、永远可用）——这是语义没开时的主力路径
    const local = localRank({ query: q, items: cands, getText: textOf, topK: limit });
    if (local.length) return this.#formatBlock(local.map((r) => r.item));

    // 一条都没命中：退回原打分，别让她「记着但什么都说不出来」
    return this.#formatBlock(cands.slice(0, limit));
  }

  #formatBlock(facts) {
    if (!facts.length) return '';
    const lines = facts.map((f) => {
      const day = new Date(f.createdAt).toISOString().slice(0, 10);
      const mark = f.source === SOURCE_MODEL ? '（她自己记的，不一定是他说的）'
        : (f.source === SOURCE_WEB ? '（自己看来的，别当他说过）'
          : (f.source === SOURCE_OBSERVATION ? '（推断，不一定准）'
            : (f.type === 'event' ? '（发生过的事）'
              : (f.type === 'preference' ? '（他的偏好）' : ''))));
      return `- ${day}${mark}：${f.text}`;
    });
    return `【你记得的事】\n${lines.join('\n')}`;
  }

  async saveRecall() {
    if (!this.#dirty) return;
    this.#dirty = false;
    await this.#store.writeJson(this.#recallFile(), this.#recall);
  }

  #find(id) {
    const row = this.#rows.find((f) => f.id === String(id ?? ''));
    if (!row) throw new Error('没有这条记忆');
    return row;
  }

  #active(now = Date.now()) {
    return this.#rows.filter((f) => f.status === 'active' && (f.validUntil == null || Number(f.validUntil) > now));
  }

  async #readJsonl(file) {
    return this.#store.readJsonl(file);
  }

  #newFile() { return path.join(this.#dir, 'memory.jsonl'); }
  #legacyFile() { return path.join(this.#dir, 'facts.jsonl'); }
  #recallFile() { return path.join(this.#dir, 'recall.json'); }

  // 改/撤/删之后整份重写（含从 facts.jsonl 读进来的老行 + 墓碑），之后就不必再读老文件
  async #rewrite() {
    const rows = [
      ...this.#rows.map((f) => ({ ...f })),
      ...[...this.#tombstones].map((id) => ({ id, status: 'deleted', deletedAt: Date.now() })),
    ];
    await this.#store.writeLines(this.#newFile(), rows);
  }
}
