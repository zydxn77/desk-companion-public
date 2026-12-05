// 授权策略 —— V2 T3.2
//
// 一条授权（grant）长这样：
//   { id, capability, scope, purpose, grantedAt, expiresAt, enabled }
//
// 三条硬规矩：
//   1. **只有用户能授**：`by` 必须是 'user'（壳/菜单也算用户），模型或适配器自己申请一律拒；
//   2. **范围与有效期必须写**：没有 scope 的授权 = 全范围，不允许；ttl 必须为正；
//   3. **撤销要连数据一起清**：这里只管授权记录；清观察数据由调用方用 `revoke()` 的返回值里的
//      grant.id 去 ObservationStore.dropByPermission()（见 hub/index.js 的动作）。
//
// 它不碰文件：`persist` 是注入的 { load(), save(grants) }，方便单测和将来换存储。

import { randomUUID } from 'node:crypto';
import { assertCapability } from './capabilities.js';

const DEFAULT_TTL_MS = 30 * 60 * 1000;   // 半小时
const MAX_TTL_MS = 24 * 3600 * 1000;     // 一天

// M2（2026-11-15，§14.4 运营初值表）：敏感级的**硬上限**，与用户的 ttlMs 取小。
// high（page_content）= 单次或 ≤30 分钟 —— 这一档不许被「授一天」的请求顶穿。
// 其它档位暂无细分（T8.0 资源级权限时再校准），落 MAX_TTL。
// 注意：这里的夹取**先于**任何写入，所以「授 24h」在 high 上只会写下 30 分钟，
// 不存在「先写长、后改短」的窗口。
const SENSITIVE_MAX_TTL_MS = Object.freeze({
  high: 30 * 60 * 1000,
});

export function maxTtlFor(capability) {
  const cap = assertCapability(capability);
  const bySensitive = SENSITIVE_MAX_TTL_MS[cap.sensitive];
  return Math.min(MAX_TTL_MS, Number.isFinite(bySensitive) ? bySensitive : MAX_TTL_MS);
}

export { MAX_TTL_MS, SENSITIVE_MAX_TTL_MS };

function policyError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// T8.0：资源级范围匹配。scope 一律写成 `类型:值`（domain:、dir:、app:、keys:…），
// 允许 `*` 通配（`domain:*.example.com`、`dir:I:/work/*`）。不做正则注入。
export function scopeMatches(grantScope, wanted) {
  const g = String(grantScope ?? '');
  const w = String(wanted ?? '');
  if (!g || !w) return false;
  if (g === w) return true;
  if (!g.includes('*')) return false;
  const re = new RegExp(`^${g.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return re.test(w);
}

export class PermissionPolicy {
  #grants = new Map();   // id -> grant
  #standing = new Map(); // `cap::scope` -> { capability, scope, note }（T8.0：白名单那种「本来就可以」的范围）
  #uses = new Map();     // grantId -> [时间戳]（速率限制用）
  #now;
  #persist;

  constructor({ now = () => Date.now(), persist = null } = {}) {
    this.#now = now;
    this.#persist = persist;
  }

  // T8.0：把「固有白名单」挂成 standing scope —— 它不是用户授权，进不了 grants，
  // 但**检查走同一个 check()**。这样桌面白名单不再是权限系统之外的第二道闸。
  setStanding(list = []) {
    this.#standing.clear();
    for (const s of Array.isArray(list) ? list : []) {
      if (!s?.capability || !s?.scope) continue;
      this.#standing.set(`${s.capability}::${s.scope}`, {
        capability: String(s.capability),
        scope: String(s.scope),
        note: String(s.note ?? '固有白名单'),
      });
    }
    return this.#standing.size;
  }

  standing() { return [...this.#standing.values()].map((s) => ({ ...s })); }

  async load() {
    if (!this.#persist?.load) return 0;
    const rows = await this.#persist.load();
    this.#grants.clear();
    for (const g of Array.isArray(rows) ? rows : []) {
      if (g && g.id && g.capability) this.#grants.set(g.id, g);
    }
    return this.#grants.size;
  }

  async #save() {
    if (this.#persist?.save) await this.#persist.save([...this.#grants.values()]);
  }

  // 授权。by 必传且只认 'user' —— 模型不能给自己开权限。
  // T8.0 追加：once（用一次就作废）、maxUses/windowMs（速率限制）。
  async grant({ capability, scope, purpose = 'context_awareness', ttlMs = DEFAULT_TTL_MS, by, once = false, maxUses = 0, windowMs = 60_000 } = {}) {
    const cap = assertCapability(capability);
    if (by !== 'user') throw policyError('只有用户能授予观察权限', 'GRANT_NOT_BY_USER');
    const sc = String(scope ?? '').trim();
    if (!sc || sc === '*') throw policyError('授权必须写明范围（不许全范围）', 'BAD_SCOPE');
    const ttl = Number(ttlMs);
    if (!Number.isFinite(ttl) || ttl <= 0) throw policyError('ttlMs 必须是正数', 'BAD_TTL');
    const uses = Number(maxUses);
    if (maxUses && (!Number.isFinite(uses) || uses <= 0)) throw policyError('maxUses 必须是正整数', 'BAD_RATE');
    const at = this.#now();
    // 敏感级夹取：high 敏单次或 ≤30min（M2）。夹取写在落盘之前，授 24h 也只留 30min。
    const ttlCap = maxTtlFor(cap.id);
    const ttlGranted = Math.min(ttl, ttlCap);
    const grant = {
      id: randomUUID(),
      capability: cap.id,
      scope: sc,
      purpose: String(purpose),
      grantedAt: at,
      expiresAt: at + ttlGranted,
      enabled: true,
      // 以下字段只作审计与回话用（壳要能说清「最多给你 30 分钟」），check 不读。
      sensitive: cap.sensitive,
      ttlRequestedMs: ttl,
      ...(once ? { once: true } : {}),
      ...(maxUses ? { maxUses: uses, windowMs: Math.max(1000, Number(windowMs) || 60_000) } : {}),
    };
    this.#grants.set(grant.id, grant);
    await this.#save();
    return { ...grant };
  }

  async revoke(id) {
    const g = this.#grants.get(String(id ?? ''));
    if (!g) throw policyError('没有这条授权', 'NO_GRANT');
    this.#grants.delete(g.id);
    try {
      await this.#save();
    } catch (err) {
      // 落盘失败就把内存里的也放回去：否则磁盘留旧授权、内存说没事，重启后授权自己复活
      this.#grants.set(g.id, g);
      throw err;
    }
    return { ...g };
  }

  // 到期的不删记录（审计要能看见它到期了），但 check 不认。
  // ⚠️ 不接受调用方传 at —— 传进来的时间能把过期授权「复活」（2026-11-14 复核 #4）。
  list({ includeExpired = false } = {}) {
    const at = this.#now();
    const rows = [...this.#grants.values()];
    return rows
      .filter((g) => includeExpired || (g.enabled && Number(g.expiresAt) > at))
      .map((g) => ({ ...g }));
  }

  // 按 id 找一条**此刻仍然有效**的授权（撤销/过期都算无效）。
  // 时间同样只认内部时钟 —— check/list 已经堵了这条路，findValid 不堵等于留后门（复核 Phase3-1）。
  findValid(id) {
    const at = this.#now();
    const g = this.#grants.get(String(id ?? ''));
    if (!g || !g.enabled || !(Number(g.expiresAt) > at)) return null;
    return { ...g };
  }

  // 核心判定：能力 + 范围 + 有效期，缺一不可。
  // scope 必填 —— 省略 scope 就等于「任意范围」，那是在给低敏授权开高敏的口（复核 #6）。
  // 时间只认内部时钟，不接受调用方传（复核 #4）。
  // T8.0：资源级 scope（支持 * 通配）、一次性授权（用掉即作废）、速率限制（窗口内次数上限）。
  check({ capability, scope } = {}) {
    const cap = String(capability ?? '');
    if (!cap) return { allowed: false, reason: '没给能力' };
    const wanted = String(scope ?? '').trim();
    if (!wanted) return { allowed: false, reason: '必须指明范围' };
    const at = this.#now();

    // 用户授权优先（有明确范围的胜过白名单）
    const hit = [...this.#grants.values()].find((g) => g.enabled
      && g.capability === cap
      && Number(g.expiresAt) > at
      && scopeMatches(g.scope, wanted));
    if (hit) {
      if (hit.maxUses) {
        const windowMs = Number(hit.windowMs) || 60_000;
        const recent = (this.#uses.get(hit.id) ?? []).filter((t) => at - t < windowMs);
        if (recent.length >= Number(hit.maxUses)) {
          this.#uses.set(hit.id, recent);
          return { allowed: false, reason: `速率超了：${hit.maxUses} 次 / ${Math.round(windowMs / 1000)} 秒`, code: 'RATE_LIMITED' };
        }
        recent.push(at);
        this.#uses.set(hit.id, recent);
      }
      if (hit.once) {
        // 一次性的：先摘掉再落盘。删在落盘之前，宁可少一次也不许多一次；
        // 但落盘失败要把内存里那条放回去（否则重启后它又「活」过来，变成多一次）。
        this.#grants.delete(hit.id);
        this.#uses.delete(hit.id);
        this.#save().catch(() => { try { this.#grants.set(hit.id, hit); } catch { /* 忽略 */ } });
      }
      return { allowed: true, grant: { ...hit } };
    }

    // 固有白名单（standing）：同一个 check 路口，不再另开闸。支持 * 通配（如 window:*）
    for (const st of this.#standing.values()) {
      if (st.capability === cap && scopeMatches(st.scope, wanted)) return { allowed: true, standing: { ...st } };
    }
    return { allowed: false, reason: '没有有效授权' };
  }

  // 过期清理（只清记录本身；观察数据的过期由 ObservationStore 自己管）
  async purgeExpired() {
    const at = this.#now();
    let n = 0;
    for (const [id, g] of this.#grants) {
      if (!(Number(g.expiresAt) > at)) { this.#grants.delete(id); this.#uses.delete(id); n += 1; }
    }
    if (n) await this.#save();
    return n;
  }
}
