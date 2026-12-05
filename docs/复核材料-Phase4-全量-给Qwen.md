# 复核材料：Phase 4 全量（记忆 V2 / 迁移 / Goal 域 / 上下文 / 反思 / 主动行为）

> 把本文件整份粘给 Qwen。材料已内联、带行号（形如 `L0042`）。
> 要求它：只列真实缺陷、给函数名与行号、没有就明说「没有」、不要改文件、不评风格。

---

## 一、背景

Windows 上的「桌面伴侣」（Node 24，Electron 壳 + Node 中枢 hub，模块化单体）。
Phase 1（Core 边界）、Phase 2（Action Protocol）、Phase 3（Permission + Observation）已收口。
**Phase 4 这次一次做完**，六刀：

| 刀 | 做了什么 |
|---|---|
| T4.1 | 记忆三型（fact/event/preference）+ 出处（source/evidence/confidence/importance）+ 生命周期（active/superseded/retracted/expired/deleted + validUntil）+ 纠错留痕 |
| T4.2 | 迁移：`facts.jsonl` → `memory.jsonl`，双读、墓碑、备份、幂等、追加式、回滚说明 |
| T4.3 | Goal 域：状态机 `PROPOSED→CONFIRMED→ACTIVE→{PAUSED,COMPLETED,ABANDONED,EXPIRED}`，模型只能提 |
| T4.4 | 目标进上下文（只读，只念已确认的；不复制进记忆） |
| T4.5 | 反思产出「事实（带证据）+ 目标候选（只能 PROPOSED）」 |
| T4.6 | 主动行为有「该看一眼」的目标时按目标说；额度/间隔/时段不动 |

## 二、设计意图（判定时以此为准）

1. 模型只能提：Goal 只能造 PROPOSED；确认/完成/放弃只有用户能做；`by` 不许缺省。
2. 看见 ≠ 记住：观察推断不能自动进记忆；目标也不许被复制进记忆（包括借主动行为的提示词绕进去）。
3. 来源绑定请求源：`origin='brain'` 时 payload 写 user 也不算。
4. 硬限制优先：主动行为的每日额度/最小间隔/活跃时段不许被「有目标」绕过。
5. 数据要能回头：记忆硬删要有墓碑且连老文件一起删；迁移要能回滚且回滚指令必须与实际影响一致。
6. 状态机不许被键名击穿：`op` 取 `constructor/toString/__proto__` 之类必须拒。

## 三、材料（与源码逐字一致）

### 1. 记忆 V2（三型 / 出处 / 生命周期 / 纠错 / 双读 / 墓碑）

文件：`hub/core/memory/index.js`（第 1–313 行）

```js
L0001  // 记忆层 V2（Phase 4 / T4.1）—— 三型记忆 + 出处 + 可纠错
L0002  //
L0003  // V1 的语义全部保留（`add(text, source)`、`forget`、`recall`、`promptBlock` 都在、都兼容），
L0004  // 在它上面加了三样东西：
L0005  //
L0006  //   1. **分型**：fact（稳定事实）/ event（发生过的事）/ preference（偏好倾向）；
L0007  //   2. **出处**：source + evidence + confidence + importance，能回答「凭什么是真的」；
L0008  //   3. **可纠错**：status（active / superseded / retracted / expired）+ revisions，
L0009  //      改过的、撤掉的、过期的都留痕，不靠删文件了事。
L0010  //
L0011  // 存储：<dir>/memory.jsonl（一行一条，追加为主；改/撤时整份重写）+ <dir>/recall.json（命中次数）。
L0012  // **向后兼容**：老文件 `<dir>/facts.jsonl` 仍然会被读（按 id 去重，memory.jsonl 优先），
L0013  // 所以不迁移也能跑；迁移只是把老行搬进新文件、顺带留份备份（见 tools/migrate-memory.mjs）。
L0014  
L0015  import { readFile, appendFile, writeFile, mkdir, rename } from 'node:fs/promises';
L0016  import path from 'node:path';
L0017  import { randomUUID } from 'node:crypto';
L0018  
L0019  const DAY = 86_400_000;
L0020  const DECAY = 0.85;       // 每天乘一次
L0021  const HIT_BOOST = 0.15;   // 每被召回一次加 15%
L0022  
L0023  export const SOURCE_TALK = 'interaction';
L0024  export const SOURCE_WEB = 'web';
L0025  export const SOURCE_DAILY = 'daily';
L0026  export const SOURCE_MONTHLY = 'monthly';
L0027  export const SOURCE_OBSERVATION = 'observation';
L0028  
L0029  export const TYPES = Object.freeze(['fact', 'event', 'preference']);
L0030  export const STATUS = Object.freeze(['active', 'superseded', 'retracted', 'expired', 'deleted']);
L0031  
L0032  function clamp01(n, dflt = 0.5) {
L0033    const x = Number(n);
L0034    if (!Number.isFinite(x)) return dflt;
L0035    return Math.min(1, Math.max(0, x));
L0036  }
L0037  
L0038  // 没有 ts/createdAt 或值坏掉时给一个确定的时间，别让 NaN 流进 Math.pow / new Date（复核 #3）
L0039  function num(v, dflt) {
L0040    const n = Number(v);
L0041    if (Number.isFinite(n)) return n;
L0042    // 老数据可能存的是 ISO 串（chat.jsonl 就用 nowIso），认一下
L0043    const p = Date.parse(String(v ?? ''));
L0044    return Number.isFinite(p) ? p : dflt;
L0045  }
L0046  
L0047  // 老记录缺 id 时**不能**每次给新 uuid（不然墓碑对不上、迁移不幂等，复核 #4/#5）。
L0048  // 用内容指纹派生一个稳定 id：同一行数据每次算出来都一样。
L0049  function stableLegacyId(row = {}) {
L0050    const seed = `${row.source ?? ''}|${row.ts ?? row.createdAt ?? ''}|${row.text ?? ''}`;
L0051    let h = 0;
L0052    for (let i = 0; i < seed.length; i++) {
L0053      h = (h * 31 + seed.charCodeAt(i)) | 0;
L0054    }
L0055    return `leg_${(h >>> 0).toString(16)}_${seed.length.toString(16)}`;
L0056  }
L0057  
L0058  // 老记录（V1：{id, ts, source, text}）→ 新形状。不写盘，只在读的时候补齐默认值。
L0059  export function normalizeLegacy(row = {}) {
L0060    const source = String(row.source ?? SOURCE_TALK);
L0061    const createdAt = num(row.createdAt ?? row.ts, Date.now());
L0062    return {
L0063      id: String(row.id ?? stableLegacyId(row)),
L0064      type: row.type && TYPES.includes(row.type) ? row.type : (source === SOURCE_DAILY || source === SOURCE_MONTHLY ? 'event' : 'fact'),
L0065      text: String(row.text ?? '').slice(0, 500),
L0066      source,
L0067      evidence: Array.isArray(row.evidence) && row.evidence.length ? row.evidence : [{ kind: 'legacy', ref: 'facts.jsonl' }],
L0068      confidence: clamp01(row.confidence, source === SOURCE_WEB ? 0.5 : 0.9),
L0069      importance: clamp01(row.importance, 0.5),
L0070      // 不认识的状态**原样保留**，不要抬成 active —— 否则 'archived' 或带空格的 'retracted ' 会被召回（复核 #9）
L0071      status: row.status == null ? 'active' : String(row.status),
L0072      createdAt,
L0073      lastConfirmedAt: num(row.lastConfirmedAt, createdAt),
L0074      validUntil: row.validUntil == null ? null : num(row.validUntil, null),
L0075      revisions: Array.isArray(row.revisions) ? row.revisions : [{ at: createdAt, action: 'created', by: 'legacy' }],
L0076    };
L0077  }
L0078  
L0079  export class Memory {
L0080    #dir;
L0081    #rows = [];       // 新形状
L0082    #tombstones = new Set();   // 被硬删掉的 id：压住老 facts.jsonl，防止删了又读回来
L0083    #recall = {};     // id -> { hits, lastAccess }
L0084    #dirty = false;
L0085  
L0086    constructor(dir) { this.#dir = dir; }
L0087  
L0088    async load() {
L0089      await mkdir(this.#dir, { recursive: true });
L0090      const byId = new Map();
L0091      this.#tombstones = new Set();
L0092  
L0093      // 先读新文件（优先）；带 status:'deleted' 的是墓碑，不进列表，只用来压住老文件里的同 id
L0094      for (const row of await this.#readJsonl(this.#newFile())) {
L0095        if (row?.status === 'deleted') { this.#tombstones.add(String(row.id)); continue; }
L0096        const r = normalizeLegacy(row);
L0097        if (r.status === 'deleted') { this.#tombstones.add(r.id); continue; }
L0098        byId.set(r.id, r);
L0099      }
L0100      // 再读老的 facts.jsonl：同 id 以新文件为准（迁移过的不会重复）；
L0101      // 被 forget 过（有墓碑）的同样不再复活
L0102      for (const row of await this.#readJsonl(this.#legacyFile())) {
L0103        const r = normalizeLegacy(row);
L0104        if (byId.has(r.id) || this.#tombstones.has(r.id)) continue;
L0105        byId.set(r.id, r);
L0106      }
L0107      // 不再按 MAX 截断：截断 + 整份重写会把早期记录从 memory.jsonl 里挤掉，
L0108      // 下次就从 facts.jsonl 以老状态读回来（撤回过期全复活，复核 #1）。
L0109      // 量级只有几百条，全留。
L0110      this.#rows = [...byId.values()];
L0111      try {
L0112        this.#recall = JSON.parse(await readFile(this.#recallFile(), 'utf8')) ?? {};
L0113      } catch { this.#recall = {}; }
L0114      return this.count();
L0115    }
L0116  
L0117    count() { return this.#active().length; }
L0118  
L0119    // 默认只给「还在生效」的；要看全部（含被撤/被换掉的）传 includeInactive
L0120    list({ includeInactive = false } = {}) {
L0121      const rows = includeInactive ? this.#rows : this.#active();
L0122      return rows.map((f) => ({ ...f }));
L0123    }
L0124  
L0125    listByType(type, { includeInactive = false } = {}) {
L0126      return this.list({ includeInactive }).filter((f) => f.type === type);
L0127    }
L0128  
L0129    // V1 兼容：add(text, source)
L0130    async add(text, source = SOURCE_TALK) {
L0131      return this.addRecord({ text, source });
L0132    }
L0133  
L0134    async addRecord({
L0135      type, text, source = SOURCE_TALK, evidence = [], confidence, importance = 0.5, validUntil = null, by = 'unknown',
L0136    } = {}) {
L0137      const t = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
L0138      if (!t) throw new Error('没有可记的内容');
L0139      const src = [SOURCE_WEB, SOURCE_DAILY, SOURCE_MONTHLY, SOURCE_OBSERVATION].includes(source) ? source : SOURCE_TALK;
L0140      const typ = TYPES.includes(type)
L0141        ? type
L0142        : (src === SOURCE_DAILY || src === SOURCE_MONTHLY ? 'event' : 'fact');
L0143      const at = Date.now();
L0144      const row = {
L0145        id: randomUUID(),
L0146        type: typ,
L0147        text: t,
L0148        source: src,
L0149        evidence: Array.isArray(evidence) && evidence.length ? evidence : [{ kind: 'source', ref: src }],
L0150        confidence: clamp01(confidence, src === SOURCE_WEB || src === SOURCE_OBSERVATION ? 0.5 : 0.9),
L0151        importance: clamp01(importance, 0.5),
L0152        status: 'active',
L0153        createdAt: at,
L0154        lastConfirmedAt: at,
L0155        validUntil: validUntil == null ? null : num(validUntil, null),
L0156        revisions: [{ at, action: 'created', by }],
L0157      };
L0158      this.#rows.push(row);
L0159      // 也不在内存里截断：截断只让内存少，文件还在，重启就「复活」了（复核 #1）
L0160      await appendFile(this.#newFile(), JSON.stringify(row) + '\n', 'utf8');
L0161      return { ...row };
L0162    }
L0163  
L0164    // 纠错：改正文并留痕（旧正文进 revisions，不丢）
L0165    async correct(id, newText, { note = '', by = 'user' } = {}) {
L0166      const row = this.#find(id);
L0167      const t = String(newText ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
L0168      if (!t) throw new Error('改成空的不行；要删就用 forget/retract');
L0169      const at = Date.now();
L0170      row.revisions.push({ at, action: 'edited', by, note: String(note), prevText: row.text });
L0171      row.text = t;
L0172      row.lastConfirmedAt = at;
L0173      row.status = 'active';
L0174      await this.#rewrite();
L0175      return { ...row };
L0176    }
L0177  
L0178    // 撤回：记录留着（审计要能看见它曾经存在），但不再被召回
L0179    async retract(id, { note = '', by = 'user' } = {}) {
L0180      const row = this.#find(id);
L0181      const at = Date.now();
L0182      row.revisions.push({ at, action: 'retracted', by, note: String(note) });
L0183      row.status = 'retracted';
L0184      await this.#rewrite();
L0185      return { ...row };
L0186    }
L0187  
L0188    // 硬删（V1 语义）：真不要了就删，recall 里的命中数一起清
L0189    async forget(id) {
L0190      const key = String(id ?? '');
L0191      const before = this.#rows.length;
L0192      this.#rows = this.#rows.filter((f) => f.id !== key);
L0193      if (this.#rows.length === before) throw new Error('没有这条记忆');
L0194      // 立个墓碑：否则老 facts.jsonl 里那条会在下次 load 时被双读捞回来（删了又复活）
L0195      this.#tombstones.add(key);
L0196      // jsonl 是追加式的，删一条就整份重写（500 条的量级，重写很便宜）
L0197      await this.#rewrite();
L0198      // 墓碑只活在 memory.jsonl 里：万一那个文件被删/回滚掉，老 facts.jsonl 里的同一条就会复活。
L0199      // 所以顺手把老文件里的这一行也去掉（只改这一个文件时很便宜，且让删除不依赖墓碑存活）。
L0200      await this.#dropFromLegacy(key);
L0201      delete this.#recall[key];
L0202      this.#dirty = true;
L0203      await this.saveRecall();
L0204    }
L0205  
L0206    // 从老 facts.jsonl 里删掉指定 id（文件不存在就跳过）
L0207    // ⚠️ 必须按**规范化后**的 id 比：缺 id 的老行拿到的是 stableLegacyId 派生的 `leg_…`，
L0208    // 拿原始行的 r.id（undefined）去比永远不相等，那一行就删不掉（复核 Phase4-2 #1）。
L0209    async #dropFromLegacy(id) {
L0210      const rows = await this.#readJsonl(this.#legacyFile());
L0211      if (!rows.length) return;
L0212      const key = String(id);
L0213      const kept = rows.filter((r) => normalizeLegacy(r).id !== key);
L0214      if (kept.length === rows.length) return;   // 老文件里没有它
L0215      const tmp = this.#tmpName(this.#legacyFile());
L0216      await writeFile(tmp, kept.map((r) => JSON.stringify(r)).join('\n') + (kept.length ? '\n' : ''), 'utf8');
L0217      await rename(tmp, this.#legacyFile());
L0218    }
L0219  
L0220    // 临时文件名要带 pid+时间+自增：同进程里两个异步写并发时，共用一个 .tmp 会互相覆盖
L0221    #tmpSeq = 0;
L0222    #tmpName(file) {
L0223      this.#tmpSeq += 1;
L0224      return `${file}.tmp-${process.pid}-${Date.now()}-${this.#tmpSeq}`;
L0225    }
L0226  
L0227    // 用户再确认一次（把 lastConfirmedAt 推到现在，召回更靠前）
L0228    async confirm(id, { by = 'user' } = {}) {
L0229      const row = this.#find(id);
L0230      const at = Date.now();
L0231      row.lastConfirmedAt = at;
L0232      row.revisions.push({ at, action: 'confirmed', by });
L0233      await this.#rewrite();
L0234      return { ...row };
L0235    }
L0236  
L0237    // 按天衰减 + 命中加成，取前 N 条；只算 active 且没过 validUntil 的
L0238    recall(now = Date.now(), limit = 5) {
L0239      const scored = this.#active(now).map((f) => {
L0240        const days = Math.max(0, (now - (f.createdAt ?? 0)) / DAY);
L0241        const hits = this.#recall[f.id]?.hits ?? 0;
L0242        // 衰减 × 命中加成 × 重要度权重（0.6–1.4），重要的事不至于被一条闲聊挤掉
L0243        const score = Math.pow(DECAY, days) * (1 + HIT_BOOST * hits) * (0.6 + 0.8 * (f.importance ?? 0.5));
L0244        return { fact: f, score, hits };
L0245      }).sort((a, b) => b.score - a.score).slice(0, limit);
L0246  
L0247      for (const s of scored) {
L0248        const rec = this.#recall[s.fact.id] ?? { hits: 0, lastAccess: 0 };
L0249        rec.hits += 1;
L0250        rec.lastAccess = now;
L0251        this.#recall[s.fact.id] = rec;
L0252        this.#dirty = true;
L0253      }
L0254      return scored.map((s) => s.fact);
L0255    }
L0256  
L0257    // 拼成提示词里的一段（没有就返回空串）
L0258    promptBlock(now = Date.now(), limit = 5) {
L0259      const facts = this.recall(now, limit);
L0260      if (!facts.length) return '';
L0261      const lines = facts.map((f) => {
L0262        const day = new Date(f.createdAt).toISOString().slice(0, 10);
L0263        const mark = f.source === SOURCE_WEB ? '（自己看来的，别当他说过）'
L0264          : (f.source === SOURCE_OBSERVATION ? '（推断，不一定准）'
L0265            : (f.type === 'event' ? '（发生过的事）'
L0266              : (f.type === 'preference' ? '（他的偏好）' : '')));
L0267        return `- ${day}${mark}：${f.text}`;
L0268      });
L0269      return `【你记得的事】\n${lines.join('\n')}`;
L0270    }
L0271  
L0272    async saveRecall() {
L0273      if (!this.#dirty) return;
L0274      this.#dirty = false;
L0275      const tmp = this.#tmpName(this.#recallFile());
L0276      await writeFile(tmp, JSON.stringify(this.#recall, null, 0), 'utf8');
L0277      await rename(tmp, this.#recallFile());
L0278    }
L0279  
L0280    #find(id) {
L0281      const row = this.#rows.find((f) => f.id === String(id ?? ''));
L0282      if (!row) throw new Error('没有这条记忆');
L0283      return row;
L0284    }
L0285  
L0286    #active(now = Date.now()) {
L0287      return this.#rows.filter((f) => f.status === 'active' && (f.validUntil == null || Number(f.validUntil) > now));
L0288    }
L0289  
L0290    async #readJsonl(file) {
L0291      let raw = '';
L0292      try { raw = await readFile(file, 'utf8'); } catch { return []; }
L0293      return raw.split('\n').filter(Boolean).map((l) => {
L0294        try { return JSON.parse(l); } catch { return null; }
L0295      }).filter(Boolean);
L0296    }
L0297  
L0298    #newFile() { return path.join(this.#dir, 'memory.jsonl'); }
L0299    #legacyFile() { return path.join(this.#dir, 'facts.jsonl'); }
L0300    #recallFile() { return path.join(this.#dir, 'recall.json'); }
L0301  
L0302    // 改/撤/删之后整份重写（含从 facts.jsonl 读进来的老行 + 墓碑），之后就不必再读老文件
L0303    async #rewrite() {
L0304      const tmp = this.#tmpName(this.#newFile());
L0305      const rows = [
L0306        ...this.#rows.map((f) => JSON.stringify(f)),
L0307        ...[...this.#tombstones].map((id) => JSON.stringify({ id, status: 'deleted', deletedAt: Date.now() })),
L0308      ];
L0309      await writeFile(tmp, rows.join('\n') + (rows.length ? '\n' : ''), 'utf8');
L0310      await rename(tmp, this.#newFile());
L0311    }
L0312  }
L0313  
```

### 2. 记忆迁移（备份 / 幂等 / 追加式 / 回滚说明）

文件：`tools/migrate-memory.mjs`（第 1–162 行）

```js
L0001  // 记忆迁移：facts.jsonl（V1）→ memory.jsonl（V2）
L0002  //
L0003  // 三条要求（计划 T4.2 的验收）：**备份**、**幂等**、**可回滚**。
L0004  //
L0005  //   node tools/migrate-memory.mjs                # 迁移 data/brain
L0006  //   node tools/migrate-memory.mjs --dir <目录>    # 指定 brain 存储目录
L0007  //   node tools/migrate-memory.mjs --dry          # 只报数，不写盘
L0008  //
L0009  // 做法：
L0010  //   1. 先把 facts.jsonl 复制成 facts.jsonl.bak-<时间戳>（按内容哈希判重，同一个文件只留一份）；
L0011  //   2. 读老行 → 补成新形状（缺 id 的老行用内容指纹派生稳定 id，所以重复跑不会翻倍）；
L0012  //   3. 读已有 memory.jsonl，按 id 去重，只**追加**缺的那几行；
L0013  //   4. 追加式写，不做「读-改-写整份」 —— 这样中枢同时在 append 也不会被我们盖掉。
L0014  // 前置条件：中枢必须停着（脚本会检查 hub.lock 里的 pid 是否还活着；`--force` 可绕过，但不安全）。
L0015  //
L0016  // 回滚：**不要直接删 memory.jsonl**。迁移后新记的东西与「硬删墓碑」都在它里面；
L0017  // 真要撤销这次迁移，见脚本输出里 rollback 那一段（它会告诉你哪份快照对应哪个时间点、会丢什么）。
L0018  
L0019  import { readFile, copyFile, mkdir, readdir, appendFile } from 'node:fs/promises';
L0020  import path from 'node:path';
L0021  import { normalizeLegacy } from '../hub/core/memory/index.js';
L0022  
L0023  const argv = process.argv.slice(2);
L0024  const arg = (name, def = '') => {
L0025    const i = argv.indexOf(`--${name}`);
L0026    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
L0027  };
L0028  const DRY = argv.includes('--dry');
L0029  const DIR = path.resolve(arg('dir', path.join(process.cwd(), 'data', 'brain')));
L0030  
L0031  const legacyFile = path.join(DIR, 'facts.jsonl');
L0032  const newFile = path.join(DIR, 'memory.jsonl');
L0033  
L0034  async function readJsonl(file) {
L0035    try {
L0036      const raw = await readFile(file, 'utf8');
L0037      return raw.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
L0038    } catch { return null; }   // null = 文件不存在
L0039  }
L0040  
L0041  const legacy = await readJsonl(legacyFile);
L0042  if (legacy === null) {
L0043    console.log(JSON.stringify({ ok: true, skipped: true, reason: `${legacyFile} 不存在，没什么可迁的` }, null, 2));
L0044    process.exit(0);
L0045  }
L0046  const existing = (await readJsonl(newFile)) ?? [];
L0047  const have = new Set(existing.map((r) => String(r.id)));
L0048  const toAdd = [];
L0049  for (const row of legacy) {
L0050    const r = normalizeLegacy(row);
L0051    if (!have.has(r.id)) { toAdd.push(r); have.add(r.id); }
L0052  }
L0053  
L0054  // 中枢在跑的时候不能迁：这份脚本是「读—改—写」，而中枢同时在 append/rewrite，
L0055  // 中间的写入会被我们的整份 rename 抹掉。所以：
L0056  //   - 锁路径不写死 DIR/..（storageDir 可配）：同时看 --lock、DIR/..、DIR 三处；
L0057  //   - 锁里 pid 已死 = 崩溃残留，不算「在跑」（否则死锁会一直挡住迁移）；
L0058  //   - 写盘前再查一次（检查到 rename 之间中枢可能起来），有活锁就放弃。
L0059  function pidAlive(pid) {
L0060    const n = Number(pid);
L0061    if (!Number.isFinite(n) || n <= 0) return false;
L0062    try { process.kill(n, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
L0063  }
L0064  
L0065  async function liveLock() {
L0066    const explicit = arg('lock', '');
L0067    const candidates = [
L0068      explicit ? path.resolve(explicit) : null,
L0069      path.join(DIR, '..', 'hub.lock'),
L0070      path.join(DIR, 'hub.lock'),
L0071    ].filter(Boolean);
L0072    for (const file of candidates) {
L0073      let lock = null;
L0074      try { lock = JSON.parse(await readFile(file, 'utf8')); } catch { continue; }
L0075      if (lock && pidAlive(lock.pid)) return { file, lock };
L0076    }
L0077    return null;
L0078  }
L0079  
L0080  const running = await liveLock();
L0081  const FORCED = argv.includes('--force');
L0082  if (running && !DRY && !FORCED) {
L0083    console.log(JSON.stringify({
L0084      ok: false,
L0085      reason: `中枢正在跑（${path.basename(running.file)} pid=${running.lock.pid}），迁移会和它的写入打架：请先关掉桌面/中枢再迁；确实要冒险就加 --force`,
L0086      lock: running.lock,
L0087    }, null, 2));
L0088    process.exit(2);
L0089  }
L0090  
L0091  // 备份文件按内容判重：只有「内容一样」才复用旧备份，否则新做一份。
L0092  // 以前是「只要目录里有任意 .bak 就复用」——回滚点可能是上一次迁移前的旧快照（复核 #6）。
L0093  async function fileHash(file) {
L0094    try {
L0095      const { createHash } = await import('node:crypto');
L0096      return createHash('sha1').update(await readFile(file)).digest('hex');
L0097    } catch { return null; }
L0098  }
L0099  
L0100  const legacyHash = await fileHash(legacyFile);
L0101  let backup = null;
L0102  let memBackup = null;
L0103  if (!DRY) {
L0104    await mkdir(DIR, { recursive: true });
L0105    const files = await readdir(DIR).catch(() => []);
L0106    const candidates = files.filter((f) => f.startsWith('facts.jsonl.bak-')).sort().reverse();
L0107    for (const f of candidates) {
L0108      const full = path.join(DIR, f);
L0109      if ((await fileHash(full)) === legacyHash) { backup = full; break; }
L0110    }
L0111    if (!backup) {
L0112      const ts = new Date().toISOString().replace(/[:.]/g, '-');
L0113      backup = path.join(DIR, `facts.jsonl.bak-${ts}`);
L0114      await copyFile(legacyFile, backup);
L0115    }
L0116    // memory.jsonl 也要有备份：它承载迁移后新增的全部记录与墓碑，删了就是全丢（复核 #6）。
L0117    // 只在「这次真的要写」时备份，免得每跑一次 dry 就多一份。
L0118    if (toAdd.length) {
L0119      try {
L0120        const ts = new Date().toISOString().replace(/[:.]/g, '-');
L0121        memBackup = path.join(DIR, `memory.jsonl.bak-${ts}`);
L0122        await copyFile(newFile, memBackup);
L0123      } catch { memBackup = null; }   // 还没有 memory.jsonl
L0124    }
L0125  }
L0126  
L0127  if (!DRY && toAdd.length) {
L0128    // 检查到这一步之间中枢可能刚起来：写盘前再查一次活锁（TOCTOU）
L0129    const appeared = await liveLock();
L0130    if (appeared && !FORCED) {
L0131      console.log(JSON.stringify({
L0132        ok: false, reason: `迁移中途发现中枢起来了（pid=${appeared.lock.pid}），这次不写，避免覆盖它的写入`, lock: appeared.lock,
L0133      }, null, 2));
L0134      process.exit(3);
L0135    }
L0136    // 追加式写：只把缺的行补到文件尾，不做「读-改-写整份」。
L0137    // 这样即使中枢在别的时刻 append，我们也不会把它的行盖掉（复核 Phase4-2 #2）。
L0138    // 万一崩溃留下半行，loader 会跳过坏行，下次再跑按 id 补上。
L0139    await appendFile(newFile, toAdd.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
L0140  }
L0141  
L0142  const report = {
L0143    ok: true,
L0144    dry: DRY,
L0145    forced: FORCED && !!running,
L0146    dir: DIR,
L0147    legacy: legacy.length,
L0148    existing: existing.length,
L0149    added: toAdd.length,
L0150    backup: backup ? path.basename(backup) : null,
L0151    // ⚠️ 这份是**迁移前**的 memory.jsonl 快照：它不含本次搬进来的行，也不含迁移之后中枢新记的任何东西。
L0152    memorySnapshot: memBackup ? path.basename(memBackup) : null,
L0153    rollback: [
L0154      '回滚前先停中枢。',
L0155      backup ? `1) 把 ${path.basename(backup)} 还原成 facts.jsonl（只动老文件，不影响新数据）` : '1) 本次没有新建 facts 备份',
L0156      memBackup
L0157        ? `2) 若确实要撤销本次迁移，可把 ${path.basename(memBackup)}（迁移前快照）还原成 memory.jsonl —— 但这会丢掉迁移之后中枢新记的记录与墓碑，硬删过的老记忆也会因此复活；能不回滚就别回滚`
L0158        : '2) 迁移前没有 memory.jsonl；**不要直接删它**（墓碑与迁移后新记的东西都在里面）',
L0159    ].join(' '),
L0160  };
L0161  console.log(JSON.stringify(report, null, 2));
L0162  
```

### 3. Goal 聚合（状态机 + 原型链修复 + checked）

文件：`hub/core/goal/aggregate.js`（第 1–183 行）

```js
L0001  // Goal 聚合 —— V2 T4.3（Phase 4）
L0002  //
L0003  // 目标不是记忆的一个分类字段，是独立领域对象（计划 §Phase 4 / P4）。
L0004  // 它有自己的状态机：
L0005  //
L0006  //   PROPOSED → CONFIRMED → ACTIVE → { PAUSED, COMPLETED, ABANDONED, EXPIRED }
L0007  //
L0008  // 一条硬规矩：**模型只能提（PROPOSED / 进度建议），不能确认、不能完成、不能放弃。**
L0009  // 「她认为他在准备考试」永远停在 PROPOSED，得他点头才进 CONFIRMED。
L0010  //
L0011  // 这个文件只放「形状 + 转移规则」，不碰文件、不碰中枢。
L0012  
L0013  import { randomUUID } from 'node:crypto';
L0014  
L0015  export const STATUS = Object.freeze({
L0016    PROPOSED: 'PROPOSED',
L0017    CONFIRMED: 'CONFIRMED',
L0018    ACTIVE: 'ACTIVE',
L0019    PAUSED: 'PAUSED',
L0020    COMPLETED: 'COMPLETED',
L0021    ABANDONED: 'ABANDONED',
L0022    EXPIRED: 'EXPIRED',
L0023  });
L0024  
L0025  export const TERMINAL = Object.freeze([STATUS.COMPLETED, STATUS.ABANDONED, STATUS.EXPIRED]);
L0026  
L0027  // 谁能触发哪些转移。'user' 是他本人（壳/菜单/他说一句都算）；'hub' 只用于系统到期；
L0028  // 'brain' / 'model' 只能提目标与进度，不能改状态。
L0029  // 转移表用**无原型**对象：普通对象字面量的原型是 Object.prototype，
L0030  // `op:'toString'/'constructor'` 这类继承属性会穿过 `!map[key]` 守卫，
L0031  // 把 status 写成一个函数（复核 Phase4-3-3 #1，可达）。
L0032  const TRANSITIONS = Object.assign(Object.create(null), {
L0033    [STATUS.PROPOSED]: { confirm: STATUS.CONFIRMED, abandon: STATUS.ABANDONED },
L0034    [STATUS.CONFIRMED]: { activate: STATUS.ACTIVE, abandon: STATUS.ABANDONED, expire: STATUS.EXPIRED },
L0035    [STATUS.ACTIVE]: { pause: STATUS.PAUSED, complete: STATUS.COMPLETED, abandon: STATUS.ABANDONED, expire: STATUS.EXPIRED },
L0036    [STATUS.PAUSED]: { resume: STATUS.ACTIVE, complete: STATUS.COMPLETED, abandon: STATUS.ABANDONED, expire: STATUS.EXPIRED },
L0037  });
L0038  
L0039  // 哪些 op 只有用户能做（模型一条都不行）
L0040  const USER_ONLY = new Set(['confirm', 'activate', 'pause', 'resume', 'complete', 'abandon']);
L0041  
L0042  export class GoalError extends Error {
L0043    constructor(message, code) {
L0044      super(message);
L0045      this.name = 'GoalError';
L0046      this.code = code;
L0047    }
L0048  }
L0049  
L0050  function clamp01(n, dflt = 0.5) {
L0051    const x = Number(n);
L0052    if (!Number.isFinite(x)) return dflt;
L0053    return Math.min(1, Math.max(0, x));
L0054  }
L0055  
L0056  export function isModelSource(by) {
L0057    const s = String(by ?? '').toLowerCase();
L0058    return s === 'brain' || s === 'model' || s === 'llm';
L0059  }
L0060  
L0061  // 合法的来源声明。**没有默认值**：调用方必须说清是谁在操作，
L0062  // 漏传一律拒 —— 否则「模型只能提」这条规矩就靠每个调用方记得声明（复核 #6）。
L0063  export const SOURCES = Object.freeze(['user', 'hub', 'system', 'brain', 'model', 'llm']);
L0064  
L0065  export function normalizeSource(by) {
L0066    const s = String(by ?? '').trim().toLowerCase();
L0067    if (!s) throw new GoalError('必须声明来源（by）——不许默认成用户', 'BAD_SOURCE');
L0068    if (!SOURCES.includes(s)) throw new GoalError(`不认识的来源：${by}`, 'BAD_SOURCE');
L0069    return s;
L0070  }
L0071  
L0072  function numOrNull(v) {
L0073    if (v == null || v === '') return null;
L0074    const n = Number(v);
L0075    if (Number.isFinite(n)) return n;
L0076    const p = Date.parse(String(v));
L0077    return Number.isFinite(p) ? p : null;
L0078  }
L0079  
L0080  export function createGoal({
L0081    title, detail = '', source = 'user', priority = 0.5, dueAt = null, checkAt = null, by = null, now = Date.now(),
L0082  } = {}) {
L0083    const t = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
L0084    if (!t) throw new GoalError('目标要有内容', 'EMPTY_TITLE');
L0085    const src = normalizeSource(by);
L0086    return {
L0087      id: randomUUID(),
L0088      title: t,
L0089      detail: String(detail ?? '').slice(0, 500),
L0090      source: String(source ?? 'user').slice(0, 40),   // 落盘是整条快照，来源不许无限长（复核 #8）
L0091      status: STATUS.PROPOSED,
L0092      priority: clamp01(priority, 0.5),
L0093      progress: 0,
L0094      dueAt: numOrNull(dueAt),
L0095      checkAt: numOrNull(checkAt),
L0096      createdAt: now,
L0097      updatedAt: now,
L0098      confirmedAt: null,
L0099      closedAt: null,
L0100      revisions: [{ at: now, action: 'created', by: src, note: '' }],
L0101    };
L0102  }
L0103  
L0104  // 唯一的转移入口：不合法就抛，别让调用方自己改 status
L0105  export function applyTransition(goal, op, { by, note = '', now = Date.now(), progress, nextCheckAt = null } = {}) {
L0106    if (!goal) throw new GoalError('没有这个目标', 'NO_GOAL');
L0107    const src = normalizeSource(by);
L0108    const key = String(op ?? '');
L0109    // 终态不许再动（进度也不行：复核 #7）
L0110    if (TERMINAL.includes(goal.status)) {
L0111      throw new GoalError(`目标已经是终态（${goal.status}），不能再动`, 'TERMINAL');
L0112    }
L0113    // 进度建议：模型也能提（这是「提」，不是「确认」），但只动 progress，
L0114    // 而且要排在终态检查之后 —— 已关闭的目标不许被改回去。
L0115    if (key === 'progress') {
L0116      const p = clamp01(progress, goal.progress);
L0117      goal.progress = p;
L0118      goal.updatedAt = now;
L0119      goal.revisions.push({ at: now, action: 'progress', by: src, note: String(note).slice(0, 200), progress: p });
L0120      return goal;
L0121    }
L0122    // 「看一眼」：把 checkAt 推到下次（或清掉），并记 nudgedAt —— 不改状态。
L0123    // nudgedAt 是给「过期目标」用的：过期的判据是 dueAt，那个字段创建后不改，
L0124    // 光推 checkAt 压不住它，会永远占住主动行为的「按目标说」分支（复核 Phase4-全量 #1）。
L0125    if (key === 'checked') {
L0126      if (isModelSource(src)) throw new GoalError('模型不能改目标的检查时间', 'MODEL_CANNOT_TRANSITION');
L0127      const next = numOrNull(nextCheckAt);
L0128      goal.checkAt = next;
L0129      goal.nudgedAt = now;
L0130      goal.updatedAt = now;
L0131      goal.revisions.push({ at: now, action: 'checked', by: src, note: String(note).slice(0, 200), nextCheckAt: next });
L0132      return goal;
L0133    }
L0134    if (isModelSource(src)) {
L0135      throw new GoalError('模型不能确认、暂停或完成用户的目标（只能提）', 'MODEL_CANNOT_TRANSITION');
L0136    }
L0137    const from = goal.status;
L0138    // 不认识的 status（坏数据、旧版本枚举、半行修复残留）不能当成「终态」含糊过去：
L0139    // 那样所有 op 都抛 TERMINAL，目标永久卡死且理由错（复核 Phase4-4 #6）。
L0140    if (!Object.prototype.hasOwnProperty.call(TRANSITIONS, from)) {
L0141      throw new GoalError(`目标状态不认识：${from}（只能确认过一次再动）`, 'BAD_STATUS');
L0142    }
L0143    const map = TRANSITIONS[from];
L0144    if (!map) throw new GoalError(`目标已经是终态（${from}），不能再动`, 'TERMINAL');
L0145    if (!map[key]) throw new GoalError(`${from} 不能 ${key}`, 'BAD_TRANSITION');
L0146    // 双保险：只认转移表**自己的**键（防 Object.prototype 上的同名属性）
L0147    if (!Object.prototype.hasOwnProperty.call(map, key)) {
L0148      throw new GoalError(`${from} 不能 ${key}`, 'BAD_TRANSITION');
L0149    }
L0150    if (USER_ONLY.has(key) && src !== 'user') {
L0151      throw new GoalError('这个操作只有用户能做', 'USER_ONLY');
L0152    }
L0153    if (key === 'expire' && !['user', 'hub', 'system'].includes(src)) {
L0154      throw new GoalError('到期只能由系统或用户触发', 'USER_ONLY');
L0155    }
L0156    goal.status = map[key];
L0157    goal.updatedAt = now;
L0158    if (key === 'confirm') goal.confirmedAt = now;
L0159    if (TERMINAL.includes(goal.status)) goal.closedAt = now;
L0160    goal.revisions.push({ at: now, action: key, by: src, note: String(note).slice(0, 200) });
L0161    return goal;
L0162  }
L0163  
L0164  // 该检查的目标（T4.6 主动行为会用它；这里先只提供判据）
L0165  export function isCheckDue(goal, now = Date.now()) {
L0166    if (!goal || TERMINAL.includes(goal.status)) return false;
L0167    if (goal.status === STATUS.PROPOSED) return false;   // 没被确认的，不去打扰他
L0168    return Number(goal.checkAt ?? 0) > 0 && Number(goal.checkAt) <= now;
L0169  }
L0170  
L0171  // 已经过了期限还开着的（PROPOSED 不算：没被确认的目标不提醒他）
L0172  // excludeNudgedSince：最近提过的就跳过 —— dueAt 不可变，不这样过滤会永远占位
L0173  export function isOverdue(goal, now = Date.now()) {
L0174    if (!goal || TERMINAL.includes(goal.status)) return false;
L0175    if (goal.status === STATUS.PROPOSED) return false;
L0176    return Number(goal.dueAt ?? 0) > 0 && Number(goal.dueAt) < now;
L0177  }
L0178  
L0179  export function wasNudgedRecently(goal, now = Date.now(), withinMs = 0) {
L0180    const at = Number(goal?.nudgedAt ?? 0);
L0181    return at > 0 && now - at < withinMs;
L0182  }
L0183  
```

### 4. Goal 仓库（追加式 / 坏行修复 / 墓碑 drop）

文件：`hub/core/goal/repository.js`（第 1–109 行）

```js
L0001  // Goal 仓库 —— V2 T4.3
L0002  //
L0003  // 落盘 `goals.jsonl`：一行一条**快照**（同一 id 多行 = 它的历史版本），读的时候每个 id 取最后一行。
L0004  // 追加式写：改一次追加一行，不做读-改-写整份 —— 和记忆迁移那边学到的教训一致。
L0005  //
L0006  // 三条从复核（2026-11-14 Phase4-3）里补上的：
L0007  //   1. `drop()` 不再重写整份文件（那会把别的目标的历史一起抹掉），改成**追加一条墓碑行**；
L0008  //   2. `load()` 区分「文件不存在」与「读失败」：后者抛出去，别静默当成空库；
L0009  //   3. `load()` 会**修复**坏行/半行：只保留能解析的行并补齐结尾换行，
L0010  //      否则下一次 append 会接在半行后面，一条坏写吃掉两条快照。
L0011  
L0012  import { readFile, appendFile, writeFile, rename, mkdir } from 'node:fs/promises';
L0013  import path from 'node:path';
L0014  
L0015  const TERMINAL = ['COMPLETED', 'ABANDONED', 'EXPIRED'];
L0016  
L0017  export class GoalRepository {
L0018    #file;
L0019    #dir;
L0020    #rows = new Map();          // id -> 最新快照
L0021    #dropped = new Set();       // 被 drop 掉的 id（墓碑）
L0022    #seq = 0;
L0023  
L0024    constructor(dir) {
L0025      this.#dir = dir;
L0026      this.#file = path.join(dir, 'goals.jsonl');
L0027    }
L0028  
L0029    async load() {
L0030      await mkdir(this.#dir, { recursive: true });
L0031      this.#rows.clear();
L0032      this.#dropped.clear();
L0033  
L0034      let raw = '';
L0035      try {
L0036        raw = await readFile(this.#file, 'utf8');
L0037      } catch (err) {
L0038        if (err?.code === 'ENOENT') return 0;     // 第一次跑，正常
L0039        // 别的读错误（EACCES/EISDIR/EBUSY）不许当成「空库」——那会让旧目标集体 NO_GOAL（复核 #5）
L0040        const e = new Error(`目标文件读不了：${String(err?.message ?? err)}`);
L0041        e.code = 'GOAL_READ_FAILED';
L0042        throw e;
L0043      }
L0044  
L0045      const good = [];
L0046      let broken = 0;
L0047      for (const line of raw.split('\n')) {
L0048        if (!line.trim()) continue;
L0049        let row = null;
L0050        try { row = JSON.parse(line); } catch { broken += 1; continue; }
L0051        if (!row?.id) { broken += 1; continue; }
L0052        good.push(row);
L0053      }
L0054      for (const row of good) {
L0055        const id = String(row.id);
L0056        if (row.__dropped) { this.#dropped.add(id); this.#rows.delete(id); continue; }
L0057        // 墓碑之后又出现的同 id（理论上不会）按后者为准
L0058        this.#dropped.delete(id);
L0059        this.#rows.set(id, row);
L0060      }
L0061  
L0062      // 有坏行（或文件结尾不是换行）就修一次：只写回能解析的行。
L0063      // 不做的话，下一次 append 会粘在半行后面，把新快照也一起毁掉（复核 #4）。
L0064      const needsRepair = broken > 0 || (raw.length > 0 && !raw.endsWith('\n'));
L0065      if (needsRepair) {
L0066        const tmp = this.#tmpName();
L0067        await writeFile(tmp, good.map((r) => JSON.stringify(r)).join('\n') + (good.length ? '\n' : ''), 'utf8');
L0068        await rename(tmp, this.#file);
L0069      }
L0070      return this.#rows.size;
L0071    }
L0072  
L0073    async save(goal) {
L0074      await appendFile(this.#file, JSON.stringify(goal) + '\n', 'utf8');
L0075      this.#rows.set(String(goal.id), goal);
L0076      return goal;
L0077    }
L0078  
L0079    get(id) {
L0080      const key = String(id ?? '');
L0081      if (this.#dropped.has(key)) return null;
L0082      const row = this.#rows.get(key);
L0083      return row ? structuredClone(row) : null;
L0084    }
L0085  
L0086    list({ includeTerminal = true } = {}) {
L0087      return [...this.#rows.values()]
L0088        .filter((g) => includeTerminal || !TERMINAL.includes(g.status))
L0089        .map((g) => structuredClone(g));
L0090    }
L0091  
L0092    // 显式清理：追加一条墓碑（不重写历史）。
L0093    // 正常流程靠终态，不删；这里给测试与将来的清理留一个**可审计**的删除。
L0094    async drop(id) {
L0095      const key = String(id ?? '');
L0096      if (!this.#rows.has(key)) return false;
L0097      const tomb = { id: key, __dropped: true, droppedAt: Date.now() };
L0098      await appendFile(this.#file, JSON.stringify(tomb) + '\n', 'utf8');
L0099      this.#rows.delete(key);
L0100      this.#dropped.add(key);
L0101      return true;
L0102    }
L0103  
L0104    #tmpName() {
L0105      this.#seq += 1;
L0106      return `${this.#file}.tmp-${process.pid}-${Date.now()}-${this.#seq}`;
L0107    }
L0108  }
L0109  
```

### 5. Goal 服务（唯一写入口 / 按 id 串行 / 不可用降级）

文件：`hub/core/goal/service.js`（第 1–118 行）

```js
L0001  // Goal 服务 —— V2 T4.3
L0002  //
L0003  // 把「聚合的规则」和「仓库的存取」接起来，给中枢动作一个干净的入口。
L0004  // 所有写操作都从这里过；调用方拿到的永远是快照（改副本不会污染内存里那条）。
L0005  //
L0006  // 2026-11-14 复核（Phase4-3）补的两条：
L0007  //   1. 同一个 id 的 apply **按 id 串行**：读快照 → 改 → 追加 这三步不加锁的话，
L0008  //      两个并发 handler 会交错，后写的那行基于旧状态，重载后状态倒退；
L0009  //   2. `by` 必须显式传（聚合层已经强制），这里不提供默认值。
L0010  
L0011  import { createGoal, applyTransition, isCheckDue, isOverdue, STATUS, TERMINAL, GoalError } from './aggregate.js';
L0012  
L0013  export class GoalService {
L0014    #repo;
L0015    #locks = new Map();   // id -> Promise（队列尾）
L0016    #unavailable = null;  // 读失败时置一个原因：本会话拒绝服务，而不是假装空库
L0017  
L0018    constructor({ repo }) {
L0019      if (!repo) throw new GoalError('GoalService 需要 repository', 'NO_REPO');
L0020      this.#repo = repo;
L0021    }
L0022  
L0023    async load() {
L0024      const n = await this.#repo.load();
L0025      this.#unavailable = null;
L0026      return n;
L0027    }
L0028  
L0029    // 读失败就降级成「明确拒绝」：所有写读都报 GOAL_UNAVAILABLE。
L0030    // 绝不许装作空库 —— 那会让旧目标集体 NO_GOAL，且没有任何人会知道（复核 Phase4-3-2 #1）。
L0031    markUnavailable(reason) {
L0032      this.#unavailable = String(reason ?? '目标库读失败');
L0033    }
L0034  
L0035    get available() { return !this.#unavailable; }
L0036  
L0037    #assertAvailable() {
L0038      if (this.#unavailable) {
L0039        throw new GoalError(`目标库读失败，本会话不处理目标：${this.#unavailable}`, 'GOAL_UNAVAILABLE');
L0040      }
L0041    }
L0042  
L0043    // 同一个 id 串行执行；不同 id 可以并行
L0044    async #withLock(id, fn) {
L0045      const key = String(id);
L0046      const prev = this.#locks.get(key) ?? Promise.resolve();
L0047      let release;
L0048      const tail = new Promise((r) => { release = r; });
L0049      this.#locks.set(key, prev.then(() => tail));
L0050      await prev;
L0051      try {
L0052        return await fn();
L0053      } finally {
L0054        release();
L0055        if (this.#locks.get(key) === tail) this.#locks.delete(key);
L0056      }
L0057    }
L0058  
L0059    // 模型也可以用这个（by:'brain'）—— 但它造出来的只能是 PROPOSED
L0060    async create(input = {}) {
L0061      this.#assertAvailable();
L0062      const goal = createGoal(input);   // by 缺省会抛 BAD_SOURCE
L0063      await this.#withLock(goal.id, () => this.#repo.save(goal));
L0064      return this.#repo.get(goal.id);
L0065    }
L0066  
L0067    // op: confirm / activate / pause / resume / complete / abandon / expire / progress
L0068    async apply(id, op, opts = {}) {
L0069      this.#assertAvailable();
L0070      return this.#withLock(id, async () => {
L0071        const goal = this.#repo.get(id);
L0072        if (!goal) throw new GoalError('没有这个目标', 'NO_GOAL');
L0073        applyTransition(goal, op, opts);
L0074        await this.#repo.save(goal);
L0075        return this.#repo.get(goal.id);
L0076      });
L0077    }
L0078  
L0079    get(id) {
L0080      this.#assertAvailable();
L0081      return this.#repo.get(id);
L0082    }
L0083  
L0084    list({ includeTerminal = true } = {}) {
L0085      this.#assertAvailable();
L0086      return this.#repo.list({ includeTerminal });
L0087    }
L0088  
L0089    // 只给「已经确认过 / 在进行中」的目标：PROPOSED 不该驱动主动行为
L0090    active() {
L0091      this.#assertAvailable();
L0092      return this.#repo.list().filter((g) => [STATUS.CONFIRMED, STATUS.ACTIVE, STATUS.PAUSED].includes(g.status));
L0093    }
L0094  
L0095    dueForCheck(now = Date.now()) {
L0096      this.#assertAvailable();
L0097      return this.#repo.list().filter((g) => isCheckDue(g, now));
L0098    }
L0099  
L0100    overdue(now = Date.now()) {
L0101      this.#assertAvailable();
L0102      return this.#repo.list().filter((g) => isOverdue(g, now));
L0103    }
L0104  
L0105    async drop(id) {
L0106      this.#assertAvailable();
L0107      return this.#repo.drop(id);
L0108    }
L0109  
L0110    stats() {
L0111      this.#assertAvailable();
L0112      const all = this.#repo.list();
L0113      const by = {};
L0114      for (const g of all) by[g.status] = (by[g.status] ?? 0) + 1;
L0115      return { total: all.length, by, terminal: all.filter((g) => TERMINAL.includes(g.status)).length };
L0116    }
L0117  }
L0118  
```

### 6. 目标上下文块（只念已确认的）

文件：`hub/core/goal/context.js`（第 1–29 行）

```js
L0001  // Goal 的「上下文块」—— V2 T4.4
L0002  //
L0003  // 目的：让她知道「他正在做什么」，但**不把 Goal 复制进记忆**。
L0004  // 这里只读 Goal 域（active/confirmed/paused），拼一小段给人看的话；不写任何存储。
L0005  //
L0006  // 为什么单独一个文件：T4.4 的验收就一句「上下文里能看到当前目标，但 Goal 不被复制成记忆」——
L0007  // 把「怎么念」固定在一处，才好用用例守住「只读」。
L0008  
L0009  function fmtDate(ts) {
L0010    try { return new Date(Number(ts)).toISOString().slice(0, 10); } catch { return ''; }
L0011  }
L0012  
L0013  // 只念「已经确认过」的目标：PROPOSED 是她自己猜的，不该进上下文冒充他的计划
L0014  export function buildGoalBlock(goals = []) {
L0015    const list = (Array.isArray(goals) ? goals : [])
L0016      .filter((g) => g && ['CONFIRMED', 'ACTIVE', 'PAUSED'].includes(String(g.status)));
L0017    if (!list.length) return '';
L0018    const lines = list.slice(0, 5).map((g) => {
L0019      const tags = [];
L0020      tags.push(g.status === 'PAUSED' ? '已暂停' : '进行中');
L0021      const p = Math.round((Number(g.progress) || 0) * 100);
L0022      if (p > 0) tags.push(`进度 ${p}%`);
L0023      if (g.dueAt) tags.push(`${fmtDate(g.dueAt)} 前`);
L0024      const head = String(g.title ?? '').slice(0, 80);
L0025      return `- ${head}（${tags.join('，')}）`;
L0026    });
L0027    return ['【他现在在做的事】', ...lines].join('\n');
L0028  }
L0029  
```

### 7. Context Assembly（目标块的位置）

文件：`hub/core/context/index.js`（第 1–57 行）

```js
L0001  // Context Assembly —— V2 T1.4
L0002  //
L0003  // 一次对话要带哪几样东西进模型？人格、工具清单、记忆块、历史、这一句。
L0004  // 以前这四样的「取法」散在 `hub/adapters/brain/index.js` 的 `_ask` 里：
L0005  // 历史怎么选、记忆从哪来、人格按哪个渠道——都跟适配器绑着。
L0006  //
L0007  // 现在「取法」收在这里，适配器只提供 getter。换掉记忆、换掉历史存储、加观察摘要（T3.x）
L0008  // 都改这一个文件，Orchestrator 不用动。
L0009  //
L0010  // ⚠️ 历史选择有一条**用血换来的**规则（2026-11-12 QQ 群串话）：
L0011  //   调用方只要**给了**外部上下文（哪怕是空数组），就一律以它为准，**不许回落**共享历史。
L0012  //   当时群里单独 @ 她，AstrBot 只递了一条消息，旧逻辑回落 `_sessions['qq']`，
L0013  //   把私聊内容带进了群。`selectHistory()` 把这条规则钉死，并用用例守着。
L0014  
L0015  // 选这一次要带的历史。两处入参形状都容忍：`{role, content}` 或 `{role, text, ...}`。
L0016  export function selectHistory({ externalMessages, sharedHistory = [], limit = 12 } = {}) {
L0017    const n = Number(limit);
L0018    // limit=0 是合法值（配置里 historyLimit 的 minimum 就是 0，意思是「不带历史」），
L0019    // 不能当缺省处理成 12 —— 想关历史的人反被塞 12 条（2026-11-14 交叉验证 #5）。
L0020    const cap = Number.isFinite(n) && n >= 0 ? Math.floor(n) : 12;
L0021    // 「给了」就一律以它为准：只认数组；给了别的东西（字符串/对象）也**不许回落**共享历史。
L0022    // 回落是 fail-open，正是 2026-11-12 串话的形状；这里改成 fail-closed（当作空历史）。
L0023    const provided = externalMessages !== undefined && externalMessages !== null;
L0024    const src = provided ? externalMessages : sharedHistory;
L0025    const rows = Array.isArray(src) ? src : [];
L0026    if (cap === 0) return [];
L0027    return rows.slice(-cap)
L0028      .map((m) => ({ role: m?.role, content: String(m?.content ?? m?.text ?? '') }))
L0029      .filter((m) => m.role && m.content);
L0030  }
L0031  
L0032  export function createContextAssembler({
L0033    getPersona,
L0034    getToolsPrompt,
L0035    getMemoryBlock,
L0036    getGoalBlock,
L0037    getSharedHistory,
L0038    getHistoryLimit,
L0039    defaultLimit = 12,
L0040  } = {}) {
L0041    // getter 允许同步或异步：await 一下都能接
L0042    return {
L0043      async collect({ channel = 'desktop', session = 'desktop', externalMessages } = {}) {
L0044        const shared = (await getSharedHistory?.(session)) ?? [];
L0045        const limit = (await getHistoryLimit?.()) ?? defaultLimit;
L0046        return {
L0047          persona: (await getPersona?.(channel)) ?? '',
L0048          toolsPrompt: (await getToolsPrompt?.()) ?? '',
L0049          memoryBlock: (await getMemoryBlock?.()) ?? '',
L0050          // V2 T4.4：当前目标进上下文（只读，不进记忆）
L0051          goalBlock: (await getGoalBlock?.(channel)) ?? '',
L0052          history: selectHistory({ externalMessages, sharedHistory: shared, limit }),
L0053        };
L0054      },
L0055    };
L0056  }
L0057  
```

### 8. Orchestrator（单条 system 与顺序）

文件：`hub/core/conversation/orchestrator.js`（第 1–87 行）

```js
L0001  // Conversation Orchestrator —— V2 T1.3
L0002  //
L0003  // 它只拥有**流程**，不拥有领域逻辑：
L0004  //
L0005  //   拼上下文（人格 → 工具 → 记忆 → 历史 → 这一句） → 调 ModelProvider → 交回去
L0006  //
L0007  // 「取」还是调用方的（历史在 brain 的会话表里、记忆在 Memory 里、工具清单在 registry 里），
L0008  // 这样换掉任何一块都不用改这个文件。等到 T1.4 的 Context Assembly 成形，再把「取」也搬进来。
L0009  //
L0010  // 两条硬约束（以前散在 brain 的注释里，现在写进代码）：
L0011  //   1) **只能有一条 system 消息**。本地 Qwen 模板见到第二条 system 直接 400（2026-11-13 实测）；
L0012  //      所以人格 / 工具清单 / 记忆 / 外部塞进来的 system 全部拼进同一条，顺序：人格→工具→记忆→其它。
L0013  //   2) 图片读不到就跳过，不许让整轮对话失败。
L0014  
L0015  import { readFile } from 'node:fs/promises';
L0016  import { composeSystem } from '../persona/index.js';
L0017  
L0018  function mimeOf(p) {
L0019    if (/\.(jpe?g)$/i.test(p)) return 'jpeg';
L0020    if (/\.webp$/i.test(p)) return 'webp';
L0021    return 'png';
L0022  }
L0023  
L0024  export function createOrchestrator({ getProvider, collectContext = null, readImage = readFile } = {}) {
L0025    if (typeof getProvider !== 'function') throw new Error('orchestrator 需要 getProvider()');
L0026  
L0027    // 拼这一次请求的消息数组（纯拼装，不联网；给测试与将来的 Context Assembly 复用）
L0028    async function assemble({ text, persona, toolsPrompt = '', memoryBlock = '', goalBlock = '', history = [], images = [] }) {
L0029      const sysParts = [];
L0030      if (persona) sysParts.push(persona);
L0031      if (toolsPrompt) sysParts.push(toolsPrompt);
L0032      if (memoryBlock) sysParts.push(memoryBlock);
L0033      // 顺序：人格 → 工具 → 记忆 → 目标 → 外部塞进来的 system
L0034      // （T4.4：目标只在这里「念」，不是记忆的一部分）
L0035      if (goalBlock) sysParts.push(goalBlock);
L0036  
L0037      const historyRest = [];
L0038      for (const m of Array.isArray(history) ? history : []) {
L0039        if (m?.role === 'system') { if (m.content) sysParts.push(String(m.content)); }
L0040        else historyRest.push(m);
L0041      }
L0042  
L0043      const messages = [
L0044        { role: 'system', content: composeSystem(sysParts) },
L0045        ...historyRest,
L0046      ];
L0047  
L0048      let lastUser = { role: 'user', content: text };
L0049      let hasImages = false;
L0050      if (Array.isArray(images) && images.length) {
L0051        const parts = [{ type: 'text', text }];
L0052        for (const p of images.slice(0, 3)) {
L0053          try {
L0054            const buf = await readImage(p);
L0055            parts.push({ type: 'image_url', image_url: { url: `data:image/${mimeOf(p)};base64,${buf.toString('base64')}` } });
L0056          } catch { /* 这张读不到就跳过 */ }
L0057        }
L0058        if (parts.length > 1) { lastUser = { role: 'user', content: parts }; hasImages = true; }
L0059      }
L0060      messages.push(lastUser);
L0061  
L0062      return { messages, hasImages };
L0063    }
L0064  
L0065    // 一次对话：取上下文（若装了 assembler）→ 拼 → 调 → 回。
L0066    // 只返回模型给的东西，记账/落盘/指标都不归这里。
L0067    async function run({
L0068      text, channel = 'desktop', session = 'desktop', externalMessages, images,
L0069      persona, toolsPrompt, memoryBlock, goalBlock, history,
L0070      model, temperature, maxTokens, timeoutMs, signal,
L0071    } = {}) {
L0072      const provider = getProvider();
L0073      if (!provider || typeof provider.complete !== 'function') throw new Error('模型 provider 没就绪');
L0074  
L0075      // T1.4：装了 ContextAssembler 就自己去取；没装就用调用方递进来的（便于单测与将来别的入口）
L0076      const blocks = collectContext
L0077        ? await collectContext({ channel, session, externalMessages })
L0078        : { persona, toolsPrompt, memoryBlock, goalBlock, history };
L0079  
L0080      const { messages } = await assemble({ text, ...blocks, images });
L0081      const out = await provider.complete({ messages, model, temperature, maxTokens, timeoutMs, signal });
L0082      return { ...out, messages };
L0083    }
L0084  
L0085    return { assemble, run };
L0086  }
L0087  
```

### 9. 反思（提示词 / 解析 / 证据）

文件：`hub/core/reflection/index.js`（第 1–100 行）

```js
L0001  // 反思（V2 T4.5）—— 从对话里提炼「事实」与「目标候选」
L0002  //
L0003  // V1 的反思只压扁平事实（一段对话 → 几条 text），没有出处、也不碰目标。
L0004  // T4.5 之后它产出两类东西：
L0005  //   1. 事实：带 evidence（哪段对话、什么时候），直接进记忆（这是从对话来的，不是观察推断）；
L0006  //   2. 目标候选：**只能造 PROPOSED**，等他点头才进 CONFIRMED —— 模型不能替他决定目标。
L0007  //
L0008  // 模型输出容错：可以是一个字符串数组（老格式），也可以是 {facts:[…], goals:[…]}。
L0009  // 这个文件不碰存储、不碰模型，只管「提示词长什么样」与「模型回的东西怎么读」。
L0010  
L0011  export const REFLECT_SYSTEM = [
L0012    '你负责从对话里提炼关于「他」的长期信息。只输出 JSON，不要别的。',
L0013    '格式：{"facts":["一句话事实", ...], "goals":[{"title":"他可能在做的事","reason":"依据"}]}',
L0014    'facts：最多 3 条，只写值得长期记住的（偏好、约定、重要日期、身份信息）。',
L0015    'goals：最多 2 条，只在对话明确透露他在推进某件事时给；没有就给空数组。',
L0016    '不确定的不要写；不要编造。',
L0017  ].join('\n');
L0018  
L0019  // 目标提示：让模型知道「已经在做的事」，避免重复提。
L0020  // 只列 ≥4 字的标题：短标题（「考研」）列出来容易被回吐成「他说的话」，
L0021  // 而按短词过滤事实又会误杀正常内容 —— 干脆不喂（复核 Phase4-全量 #2）。
L0022  export function reflectPrompt({ goals = [] } = {}) {
L0023    const active = (Array.isArray(goals) ? goals : [])
L0024      .filter((g) => g && ['CONFIRMED', 'ACTIVE', 'PAUSED'].includes(String(g.status)))
L0025      .filter((g) => String(g.title ?? '').trim().length >= 4);
L0026    const tail = active.length
L0027      ? `\n他已经确认在做的：${active.slice(0, 5).map((g) => String(g.title ?? '').slice(0, 40)).join('；')}（别重复提）`
L0028      : '';
L0029    return REFLECT_SYSTEM + tail;
L0030  }
L0031  
L0032  function textOf(v) {
L0033    if (typeof v === 'string') return v.replace(/\s+/g, ' ').trim();
L0034    if (v && typeof v === 'object') return String(v.text ?? v.fact ?? v.content ?? '').replace(/\s+/g, ' ').trim();
L0035    return '';
L0036  }
L0037  
L0038  // 读模型回的 JSON（允许外面裹着别的字，取第一个 {...} 或 [...]）。
L0039  // 两种形状都试：数组（老格式）/ 对象（facts+goals）；以能读出内容的那个为准。
L0040  export function parseReflection(raw) {
L0041    const s = String(raw ?? '').trim();
L0042    const candidates = [];
L0043    const objM = s.match(/\{[\s\S]*\}/);
L0044    const arrM = s.match(/\[[\s\S]*\]/);
L0045    // 先试「看起来像什么」，再试另一种
L0046    if (s.startsWith('[') || s.startsWith('`[')) { if (arrM) candidates.push(arrM[0]); if (objM) candidates.push(objM[0]); }
L0047    else { if (objM) candidates.push(objM[0]); if (arrM) candidates.push(arrM[0]); }
L0048  
L0049    for (const c of candidates) {
L0050      let data = null;
L0051      try { data = JSON.parse(c); } catch { continue; }
L0052      const out = normalizeReflection(data);
L0053      if (out.facts.length || out.goals.length) return out;
L0054    }
L0055    return { facts: [], goals: [] };
L0056  }
L0057  
L0058  function normalizeReflection(data) {
L0059    const facts = [];
L0060    const goals = [];
L0061    if (Array.isArray(data)) {
L0062      for (const item of data.slice(0, 5)) {
L0063        const t = textOf(item);
L0064        if (t) facts.push({ text: t });
L0065      }
L0066      return { facts: facts.slice(0, 3), goals };
L0067    }
L0068    if (Array.isArray(data?.facts)) {
L0069      for (const item of data.facts.slice(0, 5)) {
L0070        const t = textOf(item);
L0071        if (t) facts.push({ text: t });
L0072      }
L0073    }
L0074    if (Array.isArray(data?.goals)) {
L0075      for (const item of data.goals.slice(0, 3)) {
L0076        const title = typeof item === 'string' ? item : String(item?.title ?? '').replace(/\s+/g, ' ').trim();
L0077        if (!title) continue;
L0078        goals.push({ title: title.slice(0, 120), reason: String(item?.reason ?? '').slice(0, 200) });
L0079      }
L0080    }
L0081    return { facts: facts.slice(0, 3), goals: goals.slice(0, 2) };
L0082  }
L0083  
L0084  // 证据：这段对话是哪一段（会话键 + 条数 + 时间范围），不存原文。
L0085  // 复核 Phase4-4 #7：只记「反思时刻」定位不到原话；用这轮消息的 ts 范围才能回查 chat.jsonl。
L0086  export function conversationEvidence({ session, messages = [], now = Date.now() } = {}) {
L0087    const list = Array.isArray(messages) ? messages : [];
L0088    const times = list.map((m) => Number(m?.ts)).filter((n) => Number.isFinite(n) && n > 0);
L0089    const since = times.length ? Math.min(...times) : null;
L0090    const until = times.length ? Math.max(...times) : null;
L0091    return [{
L0092      kind: 'conversation',
L0093      ref: String(session ?? 'desktop'),
L0094      count: list.length,
L0095      since,
L0096      until,
L0097      at: now,
L0098    }];
L0099  }
L0100  
```

### 10. brain：反思升级 + 内部指令 + 目标上下文

文件：`hub/adapters/brain/index.js`（第 738–805 行）

```js
L0738    // 记忆 V2：每 reflectEvery 轮把最近的对话压成 1–3 条事实
L0739    async _maybeReflect(session) {
L0740      const cfg = this._ctx?.config;
L0741      if (!cfg?.reflectEnabled || !cfg.reflectEvery) return;
L0742      if (cfg.driver === 'mock') return;
L0743      // 「判不出会话」与共享桶不做反思：那张表里私聊和群混在一起，压出来的事实会两边串
L0744      // （2026-11-14 交叉验证 #2；复核 Phase4-4 #3 补上 `qq:group` 这个共享桶与内部指令会话）
L0745      const s = String(session ?? '');
L0746      if (s.endsWith(':unjudged')) return;
L0747      if (s === 'qq:group') return;
L0748      if (s === 'proactive') return;
L0749      const n = (this._turns.get(session) ?? 0) + 1;
L0750      if (n < cfg.reflectEvery) { this._turns.set(session, n); return; }
L0751      this._turns.set(session, 0);
L0752  
L0753      const arr = this._sessions.get(session) ?? [];
L0754      const recent = arr.slice(-cfg.reflectEvery * 2);
L0755      if (recent.length < 2 || !this._mem) return;
L0756      const convo = recent.map((m) => `${m.role === 'user' ? '他' : '我'}：${m.text}`).join('\n');
L0757  
L0758      // V2 T4.5：反思产出两类东西 —— 事实（带证据直接入记忆）+ 目标候选（只能 PROPOSED，等他点头）
L0759      const now = Date.now();
L0760      // 目标域不可用不许影响反思（复核 Phase4-4 #1）
L0761      let goalsNow = [];
L0762      try { goalsNow = this._ctx?.goals?.active?.() ?? []; } catch { goalsNow = []; }
L0763      const raw = await this._sideAsk({ system: reflectPrompt({ goals: goalsNow }), user: convo });
L0764      const parsed = parseReflection(raw);
L0765      // 证据要能定位到「哪段对话、什么时间」：用这轮消息的时间范围（复核 Phase4-4 #7）
L0766      const evidence = conversationEvidence({ session, messages: recent, now });
L0767  
L0768      const existing = new Set(this._mem.list({ includeInactive: true }).map((f) => f.text));
L0769      // 目标标题不许被模型「回吐」成事实（复核 Phase4-4 #4）：提示词里给了标题，模型复述一句就成了「他说的话」
L0770      // 过滤只针对「提示词里给过的标题」（≥4 字，见 reflectPrompt）：短标题压根不喂给模型，
L0771      // 也就无从回吐；阈值放太低反而会把「他换了工作」这类正常事实误杀（复核 Phase4-全量 #2）。
L0772      const goalTitles = goalsNow.map((g) => String(g.title ?? '').trim()).filter((t) => t.length >= 4);
L0773      const looksLikeGoal = (t) => goalTitles.some((gt) => t.includes(gt) || gt.includes(t));
L0774      let added = 0;
L0775      for (const item of parsed.facts) {
L0776        const t = factTextOf(item);
L0777        if (!t || t.length < 4 || existing.has(t)) continue;
L0778        if (looksLikeGoal(t)) continue;   // 这是目标，不是他的原话
L0779        await this._mem.addRecord({ text: t, source: SOURCE_TALK, evidence, by: 'brain' });
L0780        existing.add(t);
L0781        added += 1;
L0782      }
L0783  
L0784      // 目标候选：重复标题（含已终态）不再提；只能造 PROPOSED
L0785      let proposed = 0;
L0786      if (parsed.goals.length && typeof this._ctx?.proposeGoal === 'function') {
L0787        const known = new Set((this._ctx?.goals?.list?.() ?? []).map((g) => String(g.title ?? '').trim()));
L0788        for (const g of parsed.goals) {
L0789          const title = String(g.title ?? '').trim();
L0790          if (!title || known.has(title)) continue;
L0791          try {
L0792            await this._ctx.proposeGoal({ title, reason: `反思自 ${session}：${String(g.reason ?? '').slice(0, 120)}` });
L0793            known.add(title);
L0794            proposed += 1;
L0795          } catch { /* 目标域不可用不影响反思 */ }
L0796        }
L0797      }
L0798  
L0799      if (added || proposed) {
L0800        this._emitMemoryMetric();
L0801        this._ctx?.log('info', `记忆反思：从 ${session} 提炼 ${added} 条事实、提了 ${proposed} 个目标候选`);
L0802      }
L0803    },
L0804  };
L0805  
```

### 11. 主动行为（按目标说，硬限制不动）

文件：`hub/life.js`（第 108–229 行）

```js
L0108    async function maybeProactive(force = false) {
L0109      if (!cfg.enabled && !force) return { ok: false, reason: '主动行为关着' };
L0110      if (busy) return { ok: false, reason: '上一句还在想' };
L0111      rollover();
L0112      const now = Date.now();
L0113      if (!force) {
L0114        if (mode(now) !== 'active') return { ok: false, reason: '休息时段' };
L0115        if (state.proactiveCount >= cfg.dailyProactiveCap) return { ok: false, reason: '今天说得够多了' };
L0116        if (now - (state.lastProactiveAt || 0) < cfg.minGapMinutes * 60_000) return { ok: false, reason: '刚说过' };
L0117        if (now - (state.lastChatAt || 0) < cfg.idleBeforeProactiveMinutes * 60_000) return { ok: false, reason: '他刚说过话' };
L0118      }
L0119  
L0120      const brain = registry.get?.('brain');
L0121      if (!brain || brain.status !== 'online') return { ok: false, reason: '大脑没接上' };
L0122  
L0123      busy = true;
L0124      try {
L0125        // V2 T4.6：先看有没有「该看一眼」的目标 —— 有就按目标说，没有才用老的那句泛泛的。
L0126        // 额度/间隔/时段这些硬限制**一条没动**，只是把「说什么」的依据换了。
L0127        let goal = null;
L0128        if (cfg.goalAware !== false && typeof goals?.dueForCheck === 'function') {
L0129          try {
L0130            const recheckMs = (Number(cfg.goalRecheckHours) || 24) * 3600_000;
L0131            const due = goals.dueForCheck(now) ?? [];
L0132            // 过期目标由 dueAt 驱动（不可变），所以按 nudgedAt 过滤：刚提过的先放一放，
L0133            // 不然它会永远占住「按目标说」这一支（复核 Phase4-全量 #1）
L0134            const late = (goals.overdue(now) ?? []).filter((g) => !wasNudgedRecently(g, now, recheckMs));
L0135            goal = due[0] ?? late[0] ?? null;
L0136            // 用 id 比：due 与 late 是两次独立查询（各自 clone），引用比较永远是 false（复核 Phase4-4 #10）
L0137            if (goal) {
L0138              const lateIds = new Set((late ?? []).map((g) => String(g?.id ?? '')));
L0139              if (lateIds.has(String(goal.id ?? ''))) goal = { ...goal, __overdue: true };
L0140            }
L0141          } catch (err) {
L0142            log?.write?.('warn', 'hub', `查目标失败（不影响主动行为）：${String(err?.message ?? err)}`);
L0143          }
L0144        }
L0145        const prompt = goal
L0146          ? `（你想起他有个目标「${String(goal.title ?? '').slice(0, 60)}」${goal.__overdue ? '，已经过了期限' : '，今天该看一眼'}。不要问“在吗”，直接说这件事，一两句；别催他。）`
L0147          : '（你忽然想起他，想主动说一句。不要问“在吗”，直接说你在想的事，一两句，符合你的人设。）';
L0148        // internal:true —— 这句是内部指令，不是他说的话；brain 不会把它当用户消息落盘/反思
L0149        const text = await registry.askBrain(prompt, { channel: 'desktop', session: 'proactive', internal: true });
L0150        // 说过一次就把 checkAt 往后推：不然同一个目标会永远占住「该看一眼」分支（复核 Phase4-4 #5）
L0151        if (goal && typeof goals?.apply === 'function') {
L0152          try {
L0153            await goals.apply(goal.id, 'checked', {
L0154              by: 'hub',
L0155              note: '主动提过一次',
L0156              nextCheckAt: now + (Number(cfg.goalRecheckHours) || 24) * 3600_000,
L0157            });
L0158          } catch (err) {
L0159            log?.write?.('warn', 'hub', `推进目标的检查时间失败：${String(err?.message ?? err)}`);
L0160          }
L0161        }
L0162        state.lastProactiveAt = now;
L0163        state.proactiveCount += 1;
L0164        await save();
L0165        bus.emitFromHub({
L0166          type: 'notice',
L0167          payload: { title: '灵溪', text, level: 'info', chat: true, proactive: true, channel: 'desktop', ...(goal ? { goalId: goal.id } : {}) },
L0168        });
L0169  
L0170        // 可选：推到 QQ。
L0171        // 有了 actions 就走 `hub/proactiveSay` 这条动作（审计、终态、失败原因都落账）；
L0172        // 没注入时退回旧直连（仅测试/单独运行生命子系统时）。
L0173        if (cfg.pushToQQ) {
L0174          if (actions?.request) {
L0175            const target = cfg.qqTarget && cfg.qqTarget !== 'auto' ? String(cfg.qqTarget) : '';
L0176            try {
L0177              const r = await actions.request({
L0178                id: 'hub/proactiveSay',
L0179                target: 'hub',
L0180                payload: { text, target, umo: cfg.astrbotUmo || '' },
L0181                correlationId: randomUUID(),
L0182                origin: 'hub',
L0183              });
L0184              if (r?.state === 'done') {
L0185                const via = r.result?.via ?? 'qq';
L0186                bus.emitFromHub({ type: 'metric', payload: { id: 'proactive.qq', label: '主动到 QQ', value: `已发（${via}）`, level: 'ok' } });
L0187              } else {
L0188                bus.emitFromHub({ type: 'metric', payload: { id: 'proactive.qq', label: '主动到 QQ', value: '没发成', level: 'warn' } });
L0189                log?.write?.('warn', 'hub', `主动消息没发出去：${r?.error ?? r?.state}`);
L0190              }
L0191            } catch (err) {
L0192              bus.emitFromHub({ type: 'metric', payload: { id: 'proactive.qq', label: '主动到 QQ', value: '没发成', level: 'warn' } });
L0193              log?.write?.('warn', 'hub', `主动消息动作失败：${String(err?.message ?? err)}`);
L0194            }
L0195            emit();
L0196            return { ok: true, text };
L0197          }
L0198          const qq = registry.get?.('qq');
L0199          const qqOnline = qq?.status === 'online' && (qq?.instance?._sockets?.size ?? 0) > 0;
L0200          if (!qqOnline && astrbotSend) {
L0201            const umo = cfg.qqTarget && cfg.qqTarget.startsWith('大肥鱼:')
L0202              ? cfg.qqTarget
L0203              : (cfg.astrbotUmo || '大肥鱼:FriendMessage:12345678901');
L0204            astrbotSend.send({ umo, text })
L0205              .then((r) => {
L0206                bus.emitFromHub({ type: 'metric', payload: { id: 'proactive.qq', label: '主动到 QQ', value: r.ok ? '已发' : '没发成', level: r.ok ? 'ok' : 'warn' } });
L0207                if (!r.ok) log?.write?.('warn', 'hub', `主动消息经 AstrBot 没发出去：${r.error}`);
L0208              })
L0209              .catch((err) => log?.write?.('warn', 'hub', `主动消息经 AstrBot 异常：${String(err?.message ?? err)}`));
L0210            return { ok: true, text };
L0211          }
L0212          if (qq?.instance?.sendText) {
L0213            const target = cfg.qqTarget && cfg.qqTarget !== 'auto'
L0214              ? String(cfg.qqTarget)
L0215              : (qq.instance?.config?.allowUsers?.[0] ? `qq:private:${qq.instance.config.allowUsers[0]}` : null);
L0216            if (target) {
L0217              const r = qq.instance.sendText(target, text);
L0218              if (r.ok) bus.emitFromHub({ type: 'metric', payload: { id: 'proactive.qq', label: '主动到 QQ', value: '已发', level: 'ok' } });
L0219              else log?.write?.('warn', 'hub', `qq 直连没发出去（${r.error}），改用 AstrBot`);
L0220            }
L0221          }
L0222        }
L0223        emit();
L0224        return { ok: true, text };
L0225      } finally {
L0226        busy = false;
L0227      }
L0228    }
L0229  
```

### 12. registry：能力门与 goals/proposeGoal 暴露

文件：`hub/registry.js`（第 320–342 行）

```js
L0320      const caps = new Set(Array.isArray(entry.def?.capabilities) ? entry.def.capabilities : []);
L0321      const canExec = caps.has('exec');
L0322      // V2 T4.4：能读目标、能提目标（只能造 PROPOSED），是两件不同的事
L0323      const canReadGoals = caps.has('goal');
L0324      // 读与提是两件事：只读的适配器不该因为要读就拿到写
L0325      const canProposeGoal = caps.has('goal.propose');
L0326      const goalsFacade = this.#governance.goals
L0327        ? {
L0328          list: (q) => this.#governance.goals.list(q),
L0329          active: () => this.#governance.goals.active(),
L0330          dueForCheck: (now) => this.#governance.goals.dueForCheck(now ?? Date.now()),
L0331          overdue: (now) => this.#governance.goals.overdue(now ?? Date.now()),
L0332        }
L0333        : null;
L0334      // 执行来源也由适配器自己声明（不在这里写适配器名字）：
L0335      // 声明了 origin:'brain' 就是 brain，没声明按中枢代执行记 'hub'。
L0336      // 否则以后第二个声明执行能力的适配器，审计里会被记成 brain（2026-11-14 复核 #10）。
L0337      const execOrigin = ORIGINS.includes(entry.def?.origin) ? entry.def.origin : 'hub';
L0338      const notGranted = (what) => () => {
L0339        const err = new Error(`适配器 ${id} 没有 ${what} 授权（缺 capabilities:['exec']）`);
L0340        err.code = 'CAPABILITY_DENIED';
L0341        throw err;
L0342      };
```

### 13. actions：goal 动作与来源绑定

文件：`hub/actions.js`（第 441–498 行）

```js
L0441      if (id === 'hub/goalCreate') {
L0442        // V2 T4.3：来源尽量绑定**请求来源**，别再只看 payload。
L0443        // 今天 goal 动作只有壳能到（gateway 把 origin 写死 shell），但将来给模型开通道时，
L0444        // 只要沿用这个 handler，模型省略 by 就会被当成 user（复核 Phase4-3-2 备查项）。
L0445        const g = this.#governance;
L0446        if (!g?.goals) throw new Error('目标域没接上');
L0447        return {
L0448          target: 'hub',
L0449          label: '记一个目标',
L0450          danger: false,
L0451          handler: async (payload, meta) => {
L0452            const goal = await g.goals.create({
L0453              title: payload?.title,
L0454              detail: payload?.detail,
L0455              source: payload?.source ?? 'user',
L0456              priority: payload?.priority,
L0457              dueAt: payload?.dueAt,
L0458              checkAt: payload?.checkAt,
L0459              by: this.#goalBy(payload?.by, meta?.origin),
L0460              now: Date.now(),
L0461            });
L0462            this.#emitGoalMetrics();
L0463            return goal;
L0464          },
L0465        };
L0466      }
L0467      if (id === 'hub/goalUpdate') {
L0468        // op: confirm / activate / pause / resume / complete / abandon / expire / progress
L0469        const g = this.#governance;
L0470        if (!g?.goals) throw new Error('目标域没接上');
L0471        return {
L0472          target: 'hub',
L0473          label: '推进目标',
L0474          danger: false,
L0475          handler: async (payload, meta) => {
L0476            const goal = await g.goals.apply(payload?.id, payload?.op, {
L0477              by: this.#goalBy(payload?.by, meta?.origin),
L0478              note: payload?.note,
L0479              progress: payload?.progress,
L0480              // checked 要用它推下次检查时间；不转发的话会把 checkAt 清成 null（复核 Phase4-全量 #4）
L0481              nextCheckAt: payload?.nextCheckAt,
L0482              now: Date.now(),
L0483            });
L0484            this.#emitGoalMetrics();
L0485            return goal;
L0486          },
L0487        };
L0488      }
L0489      if (id === 'hub/goalList') {
L0490        const g = this.#governance;
L0491        if (!g?.goals) throw new Error('目标域没接上');
L0492        return {
L0493          target: 'hub',
L0494          label: '看目标',
L0495          danger: false,
L0496          handler: async (payload) => g.goals.list({ includeTerminal: payload?.includeTerminal !== false }),
L0497        };
L0498      }
```

### 14. actions：#goalBy 与指标

文件：`hub/actions.js`（第 63–87 行）

```js
L0063    // 目标的来源：先看**请求来源**，再看 payload。
L0064    //   origin='brain' → 一律按模型处理（payload 写 user 也不许洗白）；
L0065    //   origin='hub'   → 缺省当 'hub'（系统只能 expire，权限比 user 小）；
L0066    //   其余（壳）     → 缺省当 'user'；显式给了就规范化，不认识的值直接抛（fail-closed）。
L0067    #goalBy(raw, origin) {
L0068      const from = String(origin ?? '');
L0069      if (from === 'brain') return 'brain';
L0070      if (raw == null || raw === '') return from === 'hub' ? 'hub' : 'user';
L0071      return normalizeSource(raw);
L0072    }
L0073  
L0074    // 目标域的两个指标：还开着的、该看一眼的
L0075    #emitGoalMetrics() {
L0076      const g = this.#governance;
L0077      if (!g?.goals) return;
L0078      try {
L0079        const open = g.goals.list({ includeTerminal: false });
L0080        this.#bus.emitFromHub({ type: 'metric', payload: { id: 'goal.open', label: '开着的目标', value: open.length, unit: '个', level: open.length ? 'ok' : 'off' } });
L0081        const due = g.goals.dueForCheck(Date.now());
L0082        if (due.length) {
L0083          this.#bus.emitFromHub({ type: 'metric', payload: { id: 'goal.checkDue', label: '该看的目标', value: due.length, unit: '个', level: 'warn' } });
L0084        }
L0085      } catch { /* 指标失败不影响动作 */ }
L0086    }
L0087  
```


## 四、请回答这六个问题

**Q1. 记忆（T4.1/T4.2）**：`forget` 掉的记录有没有路径在重启/回滚后复活？`correct/retract` 会不会被老文件覆盖？
双读与墓碑的组合还有没有漏的 id 形状（缺 id、id 冲撞、墓碑被重写掉）？

**Q2. 迁移（T4.2）**：备份、幂等、追加式写、回滚说明，四者与实际行为是否一致？
迁移与中枢并发时还有没有丢写窗口？`--force` 的实际风险说清没有？

**Q3. Goal 状态机（T4.3）**：除了原型链 op，还有没有键（status 值、`TRANSITIONS` 的 from、op 大小写/空白/Unicode）
能击穿转移守卫或造成永久卡死？`checked` 这个新 op 有没有引入新的越权面？

**Q4. 上下文（T4.4）**：目标进上下文后，有没有路径让它被写进记忆（包括借主动行为提示词、反思提示词的间接路径）？
PROPOSED 会不会冒充他的计划？单条 system 与拼装顺序有没有被破坏？

**Q5. 反思（T4.5）**：反思产出的目标候选能不能被模型变成 CONFIRMED？
事实证据够不够定位到原话？「目标标题被回吐成事实」这类过滤还有没有漏的形状？

**Q6. 主动行为（T4.6）**：额度/间隔/时段有没有被绕过？目标域不可用、返回垃圾、同一目标长期占位时会不会崩或一直打扰？

## 五、输出要求

- 中文；最多 12 条；按严重程度排。
- 每条：一句话结论 + 行号 + 理由。
- 只在材料能证明的范围内下结论；材料没覆盖的，明确说「材料不足」。
- 没有就写「没有」；不要把设计取舍（追加式快照、终态不删、反思事实直接入记忆、主动行为仍按时间触发）凑成缺陷。
- 不要提改进建议，不要重写代码，不要评价命名/风格。
