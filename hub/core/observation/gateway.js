// 观察与候选的**门面** —— V2 T3（2026-11-14 复核 #1/#2 之后加的）
//
// 为什么要有这一层：原来 `ctx.observations` 直接给的是 store 原对象，
// 等于「谁拿到 ctx，谁就能 list 全量观察」——授权只挡在 mock 适配器自己的 onAction 里，
// store 层等于没有闸。复核第一条就点在这儿。
//
// 现在适配器只能通过门面用：
//   observe({ source, type, data, ttlMs })  —— 自己去 check 授权，**不接受调用方传 permissionRef**
//   list({ capability, scope })             —— 只返回「当前有效授权」名下的观察，不是全量
//   get(id, { capability, scope })          —— 同上
//   candidates.add(candidate)               —— 候选必须带 permissionRef，且那条授权此刻仍有效
//   candidates.list()                       —— 只给有效授权名下的候选
//
// 门面不拥有数据，也不落盘；数据仍在 store / candidateStore 里，撤销清理仍由中枢的动作做。

function deny(message, code = 'PERMISSION_DENIED') {
  const err = new Error(message);
  err.code = code;
  return err;
}

// 完全权限下虚拟观察授权的有效期：30 分钟（与高敏项上限一致，避免无限期 grant）
const FULL_ACCESS_GRANT_TTL_MS = 30 * 60 * 1000;

export function createObservationGateway({ policy, store, candidates, capabilities, fullAccess }) {
  if (!policy || !store) throw new Error('observation gateway 需要 policy 与 store');
  const isFullAccess = typeof fullAccess === 'function' ? fullAccess : (() => false);
  // 2026-11-28 复核修 N3：虚拟 grant 的 id 必须整个会话稳定。
  // 原来是 `fullaccess:${Date.now() + 30min}`，每次调用都换 —— observe 写进 observation 的
  // permissionRef 与随后 list/get 算出来的 id 永远对不上，等于「完全权限下观察全读不回来」。
  const fullAccessGrantId = `fullaccess:session:${Date.now()}`;

  // 2026-11-28 复核修 N4：standing 授权没有 id（policy.check 只返回 { standing }），
  // 原来直接取 chk.grant.id 会 TypeError。统一走这个助手：真实 grant 用它的 id，standing 合成一个稳定串。
  const refOf = (chk, capability, scope) => chk?.grant?.id ?? `standing:${capability}:${scope}`;

  function capOf(id) {
    const cap = capabilities?.get?.(id);
    return cap ?? null;
  }

  // 2026-11-27 完全权限：观察授权这道「范围闸门」整体放开，但仍是同一个 check 路口，
  // 仍受 capability 是否存在、deny/三档（由调用方 toolGuard 把守）约束，并留下虚拟 grant 标记。
  // 关掉完全权限后，原本授过的 30 分钟 grant 照原时间走完，不自动撤销；
  // 虚拟 grant 的 id 带开启时刻，关掉后由 candidates.list 的有效集自然失效，不留永久后门。
  function checkObservation(capability, scope) {
    if (isFullAccess() === true) {
      const expiresAt = Date.now() + FULL_ACCESS_GRANT_TTL_MS;
      return {
        allowed: true,
        grant: {
          id: fullAccessGrantId, capability, scope, expiresAt,
          source: 'fullaccess', fullAccess: true,
        },
      };
    }
    return policy.check({ capability, scope });
  }

  return {
    // 观察：能力与范围自己查，permissionRef 由门面填 —— 调用方伪造不了
    observe({ source, type, data = {}, ttlMs } = {}) {
      const capId = String(source === 'browser' ? `browser.read_${type}` : `${source}.read_${type}`);
      const cap = capOf(capId);
      if (!cap) throw deny(`没有这个观察能力：${capId}`, 'UNKNOWN_CAPABILITY');
      const chk = checkObservation(cap.id, type);
      if (!chk.allowed) throw deny(`没有观察授权（${cap.id} / ${type}）：${chk.reason}`);
      const hardExpiresAt = Number(chk.grant?.expiresAt) || (Date.now() + FULL_ACCESS_GRANT_TTL_MS);
      const obs = store.add({
        source: cap.id.split('.')[0],
        type,
        data,
        permissionRef: refOf(chk, cap.id, type),
        ttlMs: ttlMs ?? Math.max(1000, hardExpiresAt - Date.now()),
        hardExpiresAt,
      });
      return obs;
    },

    // 读：只给这次授权名下的，不给全量
    list({ capability, scope, source } = {}) {
      const cap = capOf(capability);
      if (!cap) throw deny(`没有这个观察能力：${capability}`, 'UNKNOWN_CAPABILITY');
      const chk = checkObservation(cap.id, scope);
      if (!chk.allowed) throw deny(`没有观察授权（${cap.id} / ${scope}）：${chk.reason}`);
      const ref = refOf(chk, cap.id, scope);
      return store.list({ source })
        .filter((o) => o.permissionRef === ref)
        .map((o) => ({ ...o }));
    },

    get(id, { capability, scope } = {}) {
      const cap = capOf(capability);
      if (!cap) throw deny(`没有这个观察能力：${capability}`, 'UNKNOWN_CAPABILITY');
      const chk = checkObservation(cap.id, scope);
      if (!chk.allowed) throw deny(`没有观察授权（${cap.id} / ${scope}）：${chk.reason}`);
      const o = store.get(id);
      if (!o || o.permissionRef !== refOf(chk, cap.id, scope)) return null;
      return { ...o };
    },

    // 候选：必须带 permissionRef，且那条授权此刻仍有效（撤销后不许再塞）
    candidates: {
      add(candidate) {
        const ref = String(candidate?.permissionRef ?? '');
        if (!ref) throw deny('候选必须带 permissionRef（来自观察）', 'NO_PERMISSION_REF');
        // 2026-11-28 复核修 N3：完全权限的虚拟 grant 不在 policy 的 grants 表里，
        // 直接 findValid 必然判「已失效」。按会话 id 放行；关掉完全权限后
        // 下面对 list() 的过滤（只认 policy 里的有效授权）会自然把它筛掉。
        const virtual = ref === fullAccessGrantId && isFullAccess() === true;
        const g = policy.findValid(ref);
        if (!g && !virtual) throw deny('这条候选对应的授权已失效', 'PERMISSION_GONE');
        return candidates.add(candidate);
      },
      list() {
        const valid = new Set(policy.list().map((g) => g.id));
        return candidates.list().filter((c) => valid.has(c.permissionRef));
      },
      get(id) {
        const c = candidates.get(id);
        if (!c) return null;
        return policy.findValid(c.permissionRef) ? c : null;
      },
    },
  };
}
