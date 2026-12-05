# 复核材料：观察治理（V2 Phase 3）—— 请外部模型独立复核

> 把本文件整份粘给 Qwen。材料已内联、带行号（形如 `L0042`）。
> 要求它：只列真实缺陷、给函数名与行号、没有就明说「没有」、不要改文件、不评风格。

---

## 一、背景

这是 Windows 上一个「桌面伴侣」项目（Node 24，Electron 壳 + Node 中枢 hub，模块化单体）。
她（AI）能对话、调本机工具、发 QQ 消息。刚做完 V2 Phase 3：**Permission + Observation**，目标是
「让她能理解环境，但不会因为拥有观察能力就自动获得观察权限」，并且「看见的东西不能直接变成记忆」。

## 二、设计意图（判定时以此为准）

1. **能力先登记**：只有名单里的能力可被观察（`capabilities.js`），没登记的一律拒。
2. **授权由用户给**：`grant()` 要求 `by:'user'`、必须写明 scope、必须有有效期；撤销后要连数据一起清。
3. **观察是短期的**：每条观察带 `permissionRef`，有效期不得超过授权；撤销授权时按 ref 清掉。
4. **推断不能自动变事实**：Observation → Interpretation → MemoryCandidate，候选必须由用户确认才写进长期记忆；
   唯一的自动升级判据是 `canAutoPromote()`，只有 `userStated:true` 才返回真。
5. **适配器拿到的不是仓库钥匙**：`ctx.observations` / `ctx.candidates` 是门面（gateway），
   `observe()` 自己查授权、不接受调用方自报 `permissionRef`；`list()/get()` 只返回**当前有效授权**名下的数据。
6. **中枢动作**：授权（危险动作，要确认）、撤销、接受候选、拒绝候选都走 ActionManager（有审计）。

## 三、已知的架构事实（不用替我辩解，但判定时要知道）

- 所有适配器跑在**同一个 Node 进程**里；`isolated`（子进程隔离）是架构文档明确延后的项。
- 观察与候选只在内存（重启即清）；只有授权记录落盘 `data/permissions.json`。
- 任何能拿到 `HUB_TOKEN` 的本地进程都能向中枢提交动作（包括授权），这是既有边界。
- 写长期记忆只有一条路：`hub/observationAccept` 的动作处理里调 `memoryAdd`。

## 四、材料（与源码逐字一致）

### 1. 能力登记（白名单）

文件：`hub/core/permission/capabilities.js`（第 1–32 行）

```js
L0001  // 能力登记 —— V2 T3.1
L0002  //
L0003  // 「能观察到什么」这件事要先有名单。没有名单的能力，一律拒（fail-closed）。
L0004  // 这里只有 id/标签/默认范围；**能不能用**是 PermissionPolicy 的事（T3.2），别混。
L0005  
L0006  export const CAPABILITIES = Object.freeze([
L0007    { id: 'browser.read_active_tab', label: '读当前标签页', scope: 'active_tab', sensitive: 'low' },
L0008    { id: 'browser.read_page_content', label: '读页面正文', scope: 'page_content', sensitive: 'high' },
L0009    { id: 'system.read_window', label: '读前台窗口', scope: 'window', sensitive: 'medium' },
L0010    // 群聊/私聊的「谁在说」不属于环境观察，先不登记；登记了就会有人想拿它做画像。
L0011  ]);
L0012  
L0013  const BY_ID = new Map(CAPABILITIES.map((c) => [c.id, c]));
L0014  
L0015  export function listCapabilities() {
L0016    return CAPABILITIES.map((c) => ({ ...c }));
L0017  }
L0018  
L0019  export function getCapability(id) {
L0020    return BY_ID.get(String(id ?? '')) ?? null;
L0021  }
L0022  
L0023  export function assertCapability(id) {
L0024    const c = getCapability(id);
L0025    if (!c) {
L0026      const err = new Error(`没有这个能力：${id}`);
L0027      err.code = 'UNKNOWN_CAPABILITY';
L0028      throw err;
L0029    }
L0030    return c;
L0031  }
L0032  
```

### 2. 授权策略（谁能授、范围、有效期、撤销）

文件：`hub/core/permission/policy.js`（第 1–134 行）

```js
L0001  // 授权策略 —— V2 T3.2
L0002  //
L0003  // 一条授权（grant）长这样：
L0004  //   { id, capability, scope, purpose, grantedAt, expiresAt, enabled }
L0005  //
L0006  // 三条硬规矩：
L0007  //   1. **只有用户能授**：`by` 必须是 'user'（壳/菜单也算用户），模型或适配器自己申请一律拒；
L0008  //   2. **范围与有效期必须写**：没有 scope 的授权 = 全范围，不允许；ttl 必须为正；
L0009  //   3. **撤销要连数据一起清**：这里只管授权记录；清观察数据由调用方用 `revoke()` 的返回值里的
L0010  //      grant.id 去 ObservationStore.dropByPermission()（见 hub/index.js 的动作）。
L0011  //
L0012  // 它不碰文件：`persist` 是注入的 { load(), save(grants) }，方便单测和将来换存储。
L0013  
L0014  import { randomUUID } from 'node:crypto';
L0015  import { assertCapability } from './capabilities.js';
L0016  
L0017  const DEFAULT_TTL_MS = 30 * 60 * 1000;   // 半小时
L0018  const MAX_TTL_MS = 24 * 3600 * 1000;     // 一天
L0019  
L0020  function policyError(message, code) {
L0021    const err = new Error(message);
L0022    err.code = code;
L0023    return err;
L0024  }
L0025  
L0026  export class PermissionPolicy {
L0027    #grants = new Map();   // id -> grant
L0028    #now;
L0029    #persist;
L0030  
L0031    constructor({ now = () => Date.now(), persist = null } = {}) {
L0032      this.#now = now;
L0033      this.#persist = persist;
L0034    }
L0035  
L0036    async load() {
L0037      if (!this.#persist?.load) return 0;
L0038      const rows = await this.#persist.load();
L0039      this.#grants.clear();
L0040      for (const g of Array.isArray(rows) ? rows : []) {
L0041        if (g && g.id && g.capability) this.#grants.set(g.id, g);
L0042      }
L0043      return this.#grants.size;
L0044    }
L0045  
L0046    async #save() {
L0047      if (this.#persist?.save) await this.#persist.save([...this.#grants.values()]);
L0048    }
L0049  
L0050    // 授权。by 必传且只认 'user' —— 模型不能给自己开权限。
L0051    async grant({ capability, scope, purpose = 'context_awareness', ttlMs = DEFAULT_TTL_MS, by } = {}) {
L0052      const cap = assertCapability(capability);
L0053      if (by !== 'user') throw policyError('只有用户能授予观察权限', 'GRANT_NOT_BY_USER');
L0054      const sc = String(scope ?? '').trim();
L0055      if (!sc || sc === '*') throw policyError('授权必须写明范围（不许全范围）', 'BAD_SCOPE');
L0056      const ttl = Number(ttlMs);
L0057      if (!Number.isFinite(ttl) || ttl <= 0) throw policyError('ttlMs 必须是正数', 'BAD_TTL');
L0058      const at = this.#now();
L0059      const grant = {
L0060        id: randomUUID(),
L0061        capability: cap.id,
L0062        scope: sc,
L0063        purpose: String(purpose),
L0064        grantedAt: at,
L0065        expiresAt: at + Math.min(ttl, MAX_TTL_MS),
L0066        enabled: true,
L0067      };
L0068      this.#grants.set(grant.id, grant);
L0069      await this.#save();
L0070      return { ...grant };
L0071    }
L0072  
L0073    async revoke(id) {
L0074      const g = this.#grants.get(String(id ?? ''));
L0075      if (!g) throw policyError('没有这条授权', 'NO_GRANT');
L0076      this.#grants.delete(g.id);
L0077      try {
L0078        await this.#save();
L0079      } catch (err) {
L0080        // 落盘失败就把内存里的也放回去：否则磁盘留旧授权、内存说没事，重启后授权自己复活
L0081        this.#grants.set(g.id, g);
L0082        throw err;
L0083      }
L0084      return { ...g };
L0085    }
L0086  
L0087    // 到期的不删记录（审计要能看见它到期了），但 check 不认。
L0088    // ⚠️ 不接受调用方传 at —— 传进来的时间能把过期授权「复活」（2026-11-14 复核 #4）。
L0089    list({ includeExpired = false } = {}) {
L0090      const at = this.#now();
L0091      const rows = [...this.#grants.values()];
L0092      return rows
L0093        .filter((g) => includeExpired || (g.enabled && Number(g.expiresAt) > at))
L0094        .map((g) => ({ ...g }));
L0095    }
L0096  
L0097    // 按 id 找一条**此刻仍然有效**的授权（撤销/过期都算无效）。
L0098    // 时间同样只认内部时钟 —— check/list 已经堵了这条路，findValid 不堵等于留后门（复核 Phase3-1）。
L0099    findValid(id) {
L0100      const at = this.#now();
L0101      const g = this.#grants.get(String(id ?? ''));
L0102      if (!g || !g.enabled || !(Number(g.expiresAt) > at)) return null;
L0103      return { ...g };
L0104    }
L0105  
L0106    // 核心判定：能力 + 范围 + 有效期，缺一不可。
L0107    // scope 必填 —— 省略 scope 就等于「任意范围」，那是在给低敏授权开高敏的口（复核 #6）。
L0108    // 时间只认内部时钟，不接受调用方传（复核 #4）。
L0109    check({ capability, scope } = {}) {
L0110      const cap = String(capability ?? '');
L0111      if (!cap) return { allowed: false, reason: '没给能力' };
L0112      const wanted = String(scope ?? '').trim();
L0113      if (!wanted) return { allowed: false, reason: '必须指明范围' };
L0114      const at = this.#now();
L0115      const hit = [...this.#grants.values()].find((g) => g.enabled
L0116        && g.capability === cap
L0117        && Number(g.expiresAt) > at
L0118        && g.scope === wanted);
L0119      if (!hit) return { allowed: false, reason: '没有有效授权' };
L0120      return { allowed: true, grant: { ...hit } };
L0121    }
L0122  
L0123    // 过期清理（只清记录本身；观察数据的过期由 ObservationStore 自己管）
L0124    async purgeExpired() {
L0125      const at = this.#now();
L0126      let n = 0;
L0127      for (const [id, g] of this.#grants) {
L0128        if (!(Number(g.expiresAt) > at)) { this.#grants.delete(id); n += 1; }
L0129      }
L0130      if (n) await this.#save();
L0131      return n;
L0132    }
L0133  }
L0134  
```

### 3. 观察存储（TTL、按授权清理）

文件：`hub/core/observation/store.js`（第 1–102 行）

```js
L0001  // 观察存储 —— V2 T3.3
L0002  //
L0003  // 观察（Observation）是**短期**的：它默认会过期，而且默认不进记忆。
L0004  //
L0005  // 硬规矩：
L0006  //   1. 每条观察必须带 `permissionRef`（哪条授权让它被看见的），否则拒收；
L0007  //   2. 有效期 = min(自己的 ttl, 授权的 expiresAt) —— **观察不能活得比授权久**
L0008  //      （2026-11-14 复核点名要求的不等式，这里落在 add() 里，不靠调用方自觉）；
L0009  //   3. 撤销授权时，`dropByPermission()` 要把这条授权名下还没过期的观察一起清掉。
L0010  //
L0011  // 纯内存 + 注入时钟；落不落盘由调用方决定（V1 阶段不落盘，重启即清，这反而安全）。
L0012  
L0013  import { randomUUID } from 'node:crypto';
L0014  
L0015  const DEFAULT_TTL_MS = 10 * 60 * 1000;
L0016  
L0017  function obsError(message, code) {
L0018    const err = new Error(message);
L0019    err.code = code;
L0020    return err;
L0021  }
L0022  
L0023  export class ObservationStore {
L0024    #rows = new Map();
L0025    #now;
L0026    #limit;
L0027  
L0028    constructor({ now = () => Date.now(), limit = 200 } = {}) {
L0029      this.#now = now;
L0030      this.#limit = Number(limit) > 0 ? Number(limit) : 200;
L0031    }
L0032  
L0033    add({ source, type, data = {}, permissionRef, ttlMs = DEFAULT_TTL_MS, hardExpiresAt } = {}) {
L0034      if (!permissionRef) throw obsError('观察必须带 permissionRef', 'NO_PERMISSION_REF');
L0035      if (!source || !type) throw obsError('观察要有 source 与 type', 'BAD_OBSERVATION');
L0036      const at = this.#now();
L0037      const ttl = Number(ttlMs);
L0038      if (!Number.isFinite(ttl) || ttl <= 0) throw obsError('ttlMs 必须是正数', 'BAD_TTL');
L0039      let expiresAt = at + ttl;
L0040      // 不许活得比授权久
L0041      if (Number(hardExpiresAt) > 0) expiresAt = Math.min(expiresAt, Number(hardExpiresAt));
L0042      if (!(expiresAt > at)) throw obsError('授权已过期，不能再观察', 'PERMISSION_EXPIRED');
L0043      const obs = {
L0044        id: randomUUID(),
L0045        source: String(source),
L0046        type: String(type),
L0047        capturedAt: at,
L0048        data,
L0049        permissionRef: String(permissionRef),
L0050        expiresAt,
L0051      };
L0052      this.#rows.set(obs.id, obs);
L0053      this.#trim();
L0054      return { ...obs };
L0055    }
L0056  
L0057    // 读：时间只认自己的时钟。调用方传 at 就能读到「已经过期」的观察（复核 Phase3-1）
L0058    list({ source, type } = {}) {
L0059      const at = this.#now();
L0060      return [...this.#rows.values()]
L0061        .filter((o) => Number(o.expiresAt) > at)
L0062        .filter((o) => (source ? o.source === source : true))
L0063        .filter((o) => (type ? o.type === type : true))
L0064        .map((o) => ({ ...o }));
L0065    }
L0066  
L0067    get(id) {
L0068      const at = this.#now();
L0069      const o = this.#rows.get(String(id ?? ''));
L0070      if (!o) return null;
L0071      if (!(Number(o.expiresAt) > at)) return null;
L0072      return { ...o };
L0073    }
L0074  
L0075    purgeExpired() {
L0076      const at = this.#now();
L0077      let n = 0;
L0078      for (const [id, o] of this.#rows) {
L0079        if (!(Number(o.expiresAt) > at)) { this.#rows.delete(id); n += 1; }
L0080      }
L0081      return n;
L0082    }
L0083  
L0084    // 撤销授权时调用：这条授权名下（含已过期）的观察全部清掉
L0085    dropByPermission(permissionRef) {
L0086      const ref = String(permissionRef ?? '');
L0087      let n = 0;
L0088      for (const [id, o] of this.#rows) {
L0089        if (o.permissionRef === ref) { this.#rows.delete(id); n += 1; }
L0090      }
L0091      return n;
L0092    }
L0093  
L0094    get size() { return this.#rows.size; }
L0095  
L0096    #trim() {
L0097      if (this.#rows.size <= this.#limit) return;
L0098      const olds = [...this.#rows.values()].sort((a, b) => a.capturedAt - b.capturedAt);
L0099      for (const o of olds.slice(0, this.#rows.size - this.#limit)) this.#rows.delete(o.id);
L0100    }
L0101  }
L0102  
```

### 4. 解释与候选（推断→候选，唯一的自动升级判据）

文件：`hub/core/observation/interpretation.js`（第 1–107 行）

```js
L0001  // 解释与记忆候选 —— V2 T3.4
L0002  //
L0003  // 链路：Observation（看见什么）→ Interpretation（可能意味着什么）→ MemoryCandidate（要不要记住）。
L0004  // 三段分开的理由：**看见 ≠ 记住，推断更 ≠ 事实**。
L0005  //
L0006  // 一条硬底线（2026-11-14 GPT 评审 + 计划 §3 都点名）：
L0007  //   来自观察的推断，**无论置信度多高，都不能自动升级为长期记忆**，必须由用户确认。
L0008  //   只有用户自己说出来的（userStated）才允许自动落。
L0009  //   `canAutoPromote()` 就是这条底线的唯一实现，别在别处另写判断。
L0010  
L0011  import { randomUUID } from 'node:crypto';
L0012  
L0013  export class InterpretError extends Error {
L0014    constructor(message, code) {
L0015      super(message);
L0016      this.name = 'InterpretError';
L0017      this.code = code;
L0018    }
L0019  }
L0020  
L0021  export function interpret({ observation, hypothesis, confidence = 0.5, evidence = [] } = {}) {
L0022    if (!observation?.id) throw new InterpretError('解释必须指向一条观察', 'NO_OBSERVATION');
L0023    const h = String(hypothesis ?? '').trim();
L0024    if (!h) throw new InterpretError('解释要有内容', 'EMPTY_HYPOTHESIS');
L0025    const c = Number(confidence);
L0026    if (!Number.isFinite(c) || c < 0 || c > 1) throw new InterpretError('置信度必须在 0–1', 'BAD_CONFIDENCE');
L0027    return {
L0028      id: randomUUID(),
L0029      observationId: observation.id,
L0030      // 记住这条推断是从哪条授权看来的 —— 撤销时靠它把候选一起清掉（复核 #3）
L0031      permissionRef: observation.permissionRef ?? null,
L0032      hypothesis: h,
L0033      confidence: c,
L0034      // 证据要能回到原始观察：留 id 和当时的原文摘要，不留整段数据（数据会过期）
L0035      evidence: [
L0036        { kind: 'observation', ref: observation.id, source: observation.source, type: observation.type, capturedAt: observation.capturedAt },
L0037        ...evidence,
L0038      ],
L0039      createdAt: Date.now(),
L0040    };
L0041  }
L0042  
L0043  // 变成「候选记忆」：进入候选队列，**不直接写 facts**
L0044  export function toCandidate({ interpretation, text, userStated = false } = {}) {
L0045    const t = String(text ?? interpretation?.hypothesis ?? '').trim();
L0046    if (!t) throw new InterpretError('候选记忆要有内容', 'EMPTY_CANDIDATE');
L0047    return {
L0048      id: randomUUID(),
L0049      text: t,
L0050      source: userStated ? 'user' : 'observation',
L0051      userStated: Boolean(userStated),
L0052      permissionRef: interpretation?.permissionRef ?? null,
L0053      confidence: Number(interpretation?.confidence ?? 0),
L0054      evidence: interpretation?.evidence ?? [],
L0055      requiresConfirmation: !userStated,
L0056      createdAt: Date.now(),
L0057    };
L0058  }
L0059  
L0060  // 唯一的升级判据：**只有用户明说的**才能自动进长期记忆。
L0061  // 观察推断一律要人确认，哪怕 confidence=0.99。
L0062  export function canAutoPromote(candidate) {
L0063    return Boolean(candidate?.userStated === true);
L0064  }
L0065  
L0066  // 候选队列（内存）。确认后由调用方写进记忆；拒绝就丢掉。
L0067  export class CandidateStore {
L0068    #rows = new Map();
L0069    #limit;
L0070  
L0071    constructor({ limit = 100 } = {}) { this.#limit = Number(limit) > 0 ? Number(limit) : 100; }
L0072  
L0073    add(candidate) {
L0074      if (!candidate?.id) throw new InterpretError('候选记忆要有 id', 'BAD_CANDIDATE');
L0075      this.#rows.set(candidate.id, candidate);
L0076      if (this.#rows.size > this.#limit) {
L0077        const olds = [...this.#rows.values()].sort((a, b) => a.createdAt - b.createdAt);
L0078        for (const c of olds.slice(0, this.#rows.size - this.#limit)) this.#rows.delete(c.id);
L0079      }
L0080      return candidate;
L0081    }
L0082  
L0083    list() { return [...this.#rows.values()]; }
L0084    get(id) { return this.#rows.get(String(id ?? '')) ?? null; }
L0085  
L0086    take(id) {
L0087      const c = this.get(id);
L0088      if (!c) return null;
L0089      this.#rows.delete(c.id);
L0090      return c;
L0091    }
L0092  
L0093    reject(id) { return Boolean(this.take(id)); }
L0094  
L0095    // 撤销授权时调用：这条授权名下（还没被确认的）候选一起清掉
L0096    dropByPermission(permissionRef) {
L0097      const ref = String(permissionRef ?? '');
L0098      let n = 0;
L0099      for (const [id, c] of this.#rows) {
L0100        if (c.permissionRef === ref) { this.#rows.delete(id); n += 1; }
L0101      }
L0102      return n;
L0103    }
L0104  
L0105    get size() { return this.#rows.size; }
L0106  }
L0107  
```

### 5. 观察门面（适配器能用的只有这些）

文件：`hub/core/observation/gateway.js`（第 1–90 行）

```js
L0001  // 观察与候选的**门面** —— V2 T3（2026-11-14 复核 #1/#2 之后加的）
L0002  //
L0003  // 为什么要有这一层：原来 `ctx.observations` 直接给的是 store 原对象，
L0004  // 等于「谁拿到 ctx，谁就能 list 全量观察」——授权只挡在 mock 适配器自己的 onAction 里，
L0005  // store 层等于没有闸。复核第一条就点在这儿。
L0006  //
L0007  // 现在适配器只能通过门面用：
L0008  //   observe({ source, type, data, ttlMs })  —— 自己去 check 授权，**不接受调用方传 permissionRef**
L0009  //   list({ capability, scope })             —— 只返回「当前有效授权」名下的观察，不是全量
L0010  //   get(id, { capability, scope })          —— 同上
L0011  //   candidates.add(candidate)               —— 候选必须带 permissionRef，且那条授权此刻仍有效
L0012  //   candidates.list()                       —— 只给有效授权名下的候选
L0013  //
L0014  // 门面不拥有数据，也不落盘；数据仍在 store / candidateStore 里，撤销清理仍由中枢的动作做。
L0015  
L0016  function deny(message, code = 'PERMISSION_DENIED') {
L0017    const err = new Error(message);
L0018    err.code = code;
L0019    return err;
L0020  }
L0021  
L0022  export function createObservationGateway({ policy, store, candidates, capabilities }) {
L0023    if (!policy || !store) throw new Error('observation gateway 需要 policy 与 store');
L0024  
L0025    function capOf(id) {
L0026      const cap = capabilities?.get?.(id);
L0027      return cap ?? null;
L0028    }
L0029  
L0030    return {
L0031      // 观察：能力与范围自己查，permissionRef 由门面填 —— 调用方伪造不了
L0032      observe({ source, type, data = {}, ttlMs } = {}) {
L0033        const capId = String(source === 'browser' ? `browser.read_${type}` : `${source}.read_${type}`);
L0034        const cap = capOf(capId);
L0035        if (!cap) throw deny(`没有这个观察能力：${capId}`, 'UNKNOWN_CAPABILITY');
L0036        const chk = policy.check({ capability: cap.id, scope: type });
L0037        if (!chk.allowed) throw deny(`没有观察授权（${cap.id} / ${type}）：${chk.reason}`);
L0038        const obs = store.add({
L0039          source: cap.id.split('.')[0],
L0040          type,
L0041          data,
L0042          permissionRef: chk.grant.id,
L0043          ttlMs: ttlMs ?? (chk.grant.expiresAt - Date.now()),
L0044          hardExpiresAt: chk.grant.expiresAt,
L0045        });
L0046        return obs;
L0047      },
L0048  
L0049      // 读：只给这次授权名下的，不给全量
L0050      list({ capability, scope, source } = {}) {
L0051        const cap = capOf(capability);
L0052        if (!cap) throw deny(`没有这个观察能力：${capability}`, 'UNKNOWN_CAPABILITY');
L0053        const chk = policy.check({ capability: cap.id, scope });
L0054        if (!chk.allowed) throw deny(`没有观察授权（${cap.id} / ${scope}）：${chk.reason}`);
L0055        return store.list({ source })
L0056          .filter((o) => o.permissionRef === chk.grant.id)
L0057          .map((o) => ({ ...o }));
L0058      },
L0059  
L0060      get(id, { capability, scope } = {}) {
L0061        const cap = capOf(capability);
L0062        if (!cap) throw deny(`没有这个观察能力：${capability}`, 'UNKNOWN_CAPABILITY');
L0063        const chk = policy.check({ capability: cap.id, scope });
L0064        if (!chk.allowed) throw deny(`没有观察授权（${cap.id} / ${scope}）：${chk.reason}`);
L0065        const o = store.get(id);
L0066        if (!o || o.permissionRef !== chk.grant.id) return null;
L0067        return { ...o };
L0068      },
L0069  
L0070      // 候选：必须带 permissionRef，且那条授权此刻仍有效（撤销后不许再塞）
L0071      candidates: {
L0072        add(candidate) {
L0073          if (!candidate?.permissionRef) throw deny('候选必须带 permissionRef（来自观察）', 'NO_PERMISSION_REF');
L0074          const g = policy.findValid(candidate.permissionRef);
L0075          if (!g) throw deny('这条候选对应的授权已失效', 'PERMISSION_GONE');
L0076          return candidates.add(candidate);
L0077        },
L0078        list() {
L0079          const valid = new Set(policy.list().map((g) => g.id));
L0080          return candidates.list().filter((c) => valid.has(c.permissionRef));
L0081        },
L0082        get(id) {
L0083          const c = candidates.get(id);
L0084          if (!c) return null;
L0085          return policy.findValid(c.permissionRef) ? c : null;
L0086        },
L0087      },
L0088    };
L0089  }
L0090  
```

### 6. Mock 观察适配器（走完整闭环）

文件：`hub/adapters/observation-mock/index.js`（第 1–79 行）

```js
L0001  // Mock Observation 适配器 —— V2 T3.5
L0002  //
L0003  // 不接浏览器。它的唯一用途是把「授权 → 观察 → 解释 → 候选记忆 → 人确认/拒绝」
L0004  // 这条治理闭环先跑通 —— 计划里写死的门槛：**Mock 没通过，不许开 CDP**。
L0005  //
L0006  // 它一条数据都不编得像真的：来源标 'browser'，内容是假的示例页；
L0007  // 目的是验边界，不是装作看见了什么。
L0008  
L0009  import { interpret, toCandidate } from '../../core/observation/interpretation.js';
L0010  import { assertCapability } from '../../core/permission/capabilities.js';
L0011  
L0012  export default {
L0013    apiVersion: 1,
L0014    id: 'observation-mock',
L0015  
L0016    configSchema: {
L0017      type: 'object',
L0018      properties: {
L0019        capability: { type: 'string', default: 'browser.read_active_tab' },
L0020        scope: { type: 'string', default: 'active_tab' },
L0021        ttlMs: { type: 'integer', minimum: 1000, default: 120000 },
L0022        confidence: { type: 'number', minimum: 0, maximum: 1, default: 0.6 },
L0023        hypothesis: { type: 'string', default: '他可能正在看这一页' },
L0024      },
L0025      additionalProperties: false,
L0026    },
L0027  
L0028    actions: [
L0029      {
L0030        id: 'observation-mock.sample',
L0031        label: '采一次假观察',
L0032        danger: false,
L0033        payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
L0034      },
L0035    ],
L0036  
L0037    menu: [
L0038      { petal: 'online', id: 'observation.last', label: '上次观察', icon: 'eye', kind: 'S', metricId: 'observation.last', order: 60 },
L0039    ],
L0040  
L0041    _ctx: null,
L0042  
L0043    async start(ctx) {
L0044      this._ctx = ctx;
L0045      if (!ctx.permissions || !ctx.observations || !ctx.candidates) {
L0046        ctx.log('warn', '观察治理没接上（permissions/observations/candidates 缺），本适配器只做摆设');
L0047      }
L0048      ctx.log('info', `观察 Mock 就绪：能力=${ctx.config.capability} 范围=${ctx.config.scope}`);
L0049    },
L0050  
L0051    async stop() { this._ctx = null; },
L0052  
L0053    async onAction(action) {
L0054      if (action.id !== 'observation-mock.sample') throw new Error(`observation-mock 只处理 observation-mock.sample，收到 ${action?.id}`);
L0055      const ctx = this._ctx;
L0056      if (!ctx) throw new Error('观察 Mock 没启动');
L0057  
L0058      // 1) + 2) 权限与观察都过门面：没授权会在门面里直接拒（连数据都不造），
L0059      //    也不会让调用方自己填 permissionRef（2026-11-14 复核 #1/#2 的洞在这儿堵）。
L0060      const cap = assertCapability(ctx.config.capability);
L0061      const obs = ctx.observations.observe({
L0062        source: 'browser',
L0063        type: ctx.config.scope,
L0064        data: { title: '示例页 · 不是真浏览器', url: 'https://example.com/mock', domain: 'example.com' },
L0065        ttlMs: ctx.config.ttlMs,
L0066      });
L0067  
L0068      // 3) 解释 → 候选记忆（不写 facts，等人确认）
L0069      const inf = interpret({ observation: obs, hypothesis: ctx.config.hypothesis, confidence: ctx.config.confidence });
L0070      const cand = toCandidate({ interpretation: inf, text: `（推断）${ctx.config.hypothesis}` });
L0071      ctx.candidates.add(cand);
L0072  
L0073      ctx.emit({ type: 'metric', payload: { id: 'observation.last', label: '上次观察', value: `${cap.label} · ${ctx.config.scope}`, level: 'ok' } });
L0074      ctx.log('info', `采到一条观察 ${obs.id.slice(0, 8)}（授权 ${obs.permissionRef.slice(0, 8)}），生成候选 ${cand.id.slice(0, 8)}`);
L0075  
L0076      return { observationId: obs.id, candidateId: cand.id, permissionRef: obs.permissionRef };
L0077    },
L0078  };
L0079  
```

### 7. 中枢动作：授权 / 撤销 / 接受 / 拒绝

文件：`hub/actions.js`（第 414–504 行）

```js
L0414      if (id === 'hub/permissionGrant') {
L0415        // V2 T3：观察授权。只能由用户给（by:'user'），危险动作走确认 —— 这是"看得见的门"。
L0416        const g = this.#governance;
L0417        if (!g?.permissions) throw new Error('观察治理没接上（没有 permissions）');
L0418        return {
L0419          target: 'hub',
L0420          label: '授予观察权限',
L0421          danger: true,
L0422          handler: async (payload) => {
L0423            const grant = await g.permissions.grant({
L0424              capability: payload?.capability,
L0425              scope: payload?.scope,
L0426              purpose: payload?.purpose ?? 'context_awareness',
L0427              ttlMs: Number(payload?.ttlMinutes ?? 30) * 60_000,
L0428              by: 'user',
L0429            });
L0430            this.#emitObservationMetrics();
L0431            this.#bus.emitFromHub({
L0432              type: 'notice',
L0433              payload: {
L0434                title: '观察权限',
L0435                text: `已授权：${grant.capability}（${grant.scope}），${Math.round((grant.expiresAt - grant.grantedAt) / 60000)} 分钟后失效`,
L0436                level: 'info',
L0437              },
L0438            });
L0439            return grant;
L0440          },
L0441        };
L0442      }
L0443      if (id === 'hub/permissionRevoke') {
L0444        const g = this.#governance;
L0445        if (!g?.permissions) throw new Error('观察治理没接上（没有 permissions）');
L0446        return {
L0447          target: 'hub',
L0448          label: '撤销观察权限',
L0449          danger: false,
L0450          handler: async (payload) => {
L0451            const grant = await g.permissions.revoke(payload?.id);
L0452            // 撤销不只拒下一次：这条授权名下的观察**与还没确认的候选**一起清掉
L0453            // （复核 #3：只清观察的话，推断比授权活得更久，确认按钮还能把它的文本写进记忆）
L0454            const dropped = g.observations?.dropByPermission(grant.id) ?? 0;
L0455            const droppedCandidates = g.candidates?.dropByPermission?.(grant.id) ?? 0;
L0456            this.#emitObservationMetrics();
L0457            this.#bus.emitFromHub({
L0458              type: 'notice',
L0459              payload: {
L0460                title: '观察权限',
L0461                text: `已撤销 ${grant.capability}，清掉 ${dropped} 条观察、${droppedCandidates} 条待确认推断`,
L0462                level: 'warn',
L0463              },
L0464            });
L0465            return { grant, dropped, droppedCandidates };
L0466          },
L0467        };
L0468      }
L0469      if (id === 'hub/observationAccept') {
L0470        const g = this.#governance;
L0471        if (!g?.candidates) throw new Error('观察治理没接上（没有 candidates）');
L0472        return {
L0473          target: 'hub',
L0474          label: '把这条推断记下来',
L0475          danger: false,
L0476          handler: async (payload) => {
L0477            const c = g.candidates.take(payload?.candidateId);
L0478            if (!c) throw new Error('没有这条候选（可能已经处理过）');
L0479            // 观察来的推断：授权必须还在。撤销后残留的候选不许再被确认（复核 #3）
L0480            if (c.permissionRef && !g.permissions?.findValid?.(c.permissionRef)) {
L0481              throw new Error('这条推断对应的观察授权已失效，不能记');
L0482            }
L0483            if (!g.memoryAdd) throw new Error('没有写记忆的通道');
L0484            // 动作本身就是用户的确认 —— 这一步之前，推断一律不进 facts
L0485            const fact = await g.memoryAdd(c.text);
L0486            this.#emitObservationMetrics();
L0487            return { candidate: c, fact };
L0488          },
L0489        };
L0490      }
L0491      if (id === 'hub/observationReject') {
L0492        const g = this.#governance;
L0493        if (!g?.candidates) throw new Error('观察治理没接上（没有 candidates）');
L0494        return {
L0495          target: 'hub',
L0496          label: '这条别记',
L0497          danger: false,
L0498          handler: async (payload) => {
L0499            const ok = g.candidates.reject(payload?.candidateId);
L0500            this.#emitObservationMetrics();
L0501            return { ok };
L0502          },
L0503        };
L0504      }
```

### 8. 中枢接线（三件套怎么建、怎么给适配器）

文件：`hub/index.js`（第 70–86 行）

```js
L0070    // V2 T3：观察治理三件套。授权落盘（重启还在），观察与候选只在内存（重启即清，反而安全）。
L0071    const permissionsFile = path.join(dataDir, 'permissions.json');
L0072    const permissions = new PermissionPolicy({
L0073      persist: {
L0074        async load() {
L0075          try { return JSON.parse(await readFile(permissionsFile, 'utf8')); } catch { return []; }
L0076        },
L0077        async save(rows) { await writeFile(permissionsFile, JSON.stringify(rows, null, 2), 'utf8'); },
L0078      },
L0079    });
L0080    await permissions.load();
L0081    const observations = new ObservationStore({});
L0082    const candidates = new CandidateStore({});
L0083    // 适配器只能拿门面：读按授权过滤，写不接受自报的 permissionRef（复核 #1/#2）
L0084    const observationGateway = createObservationGateway({
L0085      policy: permissions, store: observations, candidates, capabilities: { get: getCapability },
L0086    });
```

### 9. 中枢接线（setGovernance 与 ActionManager）

文件：`hub/index.js`（第 308–313 行）

```js
L0308    registry.setGovernance({
L0309      permissions: { check: (q) => permissions.check(q), list: () => permissions.list() },
L0310      // 给适配器的是门面，不是原对象 —— 「有仓库钥匙就能绕过授权」是复核第一条
L0311      observations: observationGateway,
L0312      candidates: observationGateway.candidates,
L0313    });
```

### 10. 注册表把什么给适配器

文件：`hub/registry.js`（第 314–373 行）

```js
L0314    #makeCtx(entry) {
L0315      const id = entry.id;
L0316      // §2.6 硬约束 5 之外的一条治理规则（V2 T2.3）：**执行能力不是所有适配器都有**。
L0317      // 适配器在自己模块顶层声明 `capabilities: ['exec']` 才会拿到这把钥匙，
L0318      // 否则拿到的是「会报错说明没授权」的壳 —— 绝不静默可用。
L0319      // 这样注册表里不用出现任何具体适配器名字。
L0320      const caps = new Set(Array.isArray(entry.def?.capabilities) ? entry.def.capabilities : []);
L0321      const canExec = caps.has('exec');
L0322      // 执行来源也由适配器自己声明（不在这里写适配器名字）：
L0323      // 声明了 origin:'brain' 就是 brain，没声明按中枢代执行记 'hub'。
L0324      // 否则以后第二个声明执行能力的适配器，审计里会被记成 brain（2026-11-14 复核 #10）。
L0325      const execOrigin = ORIGINS.includes(entry.def?.origin) ? entry.def.origin : 'hub';
L0326      const notGranted = (what) => () => {
L0327        const err = new Error(`适配器 ${id} 没有 ${what} 授权（缺 capabilities:['exec']）`);
L0328        err.code = 'CAPABILITY_DENIED';
L0329        throw err;
L0330      };
L0331      return {
L0332        // 中枢补 v/ts/seq；source 强制为适配器自己的 id（§2.6 硬约束 5）
L0333        emit: (event) => {
L0334          // §2.5.4：stream 限频由中枢强制，适配器不能突破。
L0335          // 闸口设在 seq 分配之前 —— 否则被丢的样本会在壳侧留下 seq 缺口，误触发缺口对账。
L0336          if (event?.type === 'stream' && event.payload?.id) {
L0337            const sid = event.payload.id;
L0338            const ts = event.payload.ts ?? Date.now();
L0339            if (!this.#state.allowStream(id, sid, ts)) return null;
L0340            const dropped = this.#state.takeDropped(id, sid);
L0341            if (dropped > 0) {
L0342              // 攒到下一条被放行的样本时一起报，避免「为了报限频而制造更多事件」
L0343              this.#bus.emitFromHub({
L0344                type: 'metric',
L0345                payload: { id: `stream.${sid}.throttled`, label: `${sid} 限频丢弃`, value: dropped, level: 'warn' },
L0346              });
L0347            }
L0348          }
L0349          return this.#bus.emitFromAdapter(id, event);
L0350        },
L0351        log: (level, msg, extra) => this.#log.write(level, id, msg, extra),
L0352        config: entry.config,
L0353        signal: entry.abort.signal,
L0354        services: this.#services,   // 共享服务（GSVI 合成等），可能为空对象
L0355        permissions: this.#governance.permissions,   // V2 T3：只给 check/list 用
L0356        observations: this.#governance.observations,
L0357        candidates: this.#governance.candidates,
L0358        ask: (text, meta) => this.askBrain(text, meta),
L0359        // meta：V2 T2.1 的请求身份（审计用）—— 透传，不改执行语义
L0360        execTool: canExec
L0361          ? (toolId, args, meta = null) => this.actions.execTool(toolId, args, execOrigin, meta)
L0362          : notGranted('execTool'),
L0363        confirmTool: canExec
L0364          ? (cid) => this.actions.confirmTool(cid)
L0365          : notGranted('confirmTool'),
L0366        cancelTool: canExec
L0367          ? (cid) => this.actions.cancel(cid)
L0368          : notGranted('cancelTool'),
L0369        tools: () => this.listTools(),
L0370        dataDir: this.#dataDir,
L0371      };
L0372    }
L0373  
```


## 五、请回答这四个问题

**Q1. 未授权的观察**：没有有效授权的情况下，有没有任何路径能拿到观察数据（包括直接调 `ctx.observations`
的 `list/get`、自己 new 一个 store、或者用别的适配器的 ctx）？给调用链与行号。

**Q2. 撤销的彻底性**：撤销一条授权后，有没有残留（观察内存、候选队列、落盘授权、已写记忆）？
给行号。若认为「已写记忆不回滚」是设计取舍而非缺陷，请说明理由。

**Q3. 有效期**：观察的 `expiresAt` 有没有可能超过对应授权的 `expiresAt`？包括续期、同名能力多条授权、
调用方自报参数、缓存 grant 快照这几种情况。

**Q4. 推断升级**：有没有任何路径能让 `source:'observation'` 的候选**不经用户确认**就写进长期记忆？
包括 `canAutoPromote` 被别处调用、`userStated` 被伪造、候选队列被绕过。

## 六、输出要求

- 中文；最多 10 条；按严重程度排。
- 每条：一句话结论 + 行号 + 理由。
- 只在材料能证明的范围内下结论；材料没覆盖的，明确说「材料不足」。
- 没有就写「没有」；不要把设计取舍（同进程、HUB_TOKEN 边界、已确认记忆不回滚）凑成缺陷。
- 不要提改进建议，不要重写代码，不要评价命名/风格。
