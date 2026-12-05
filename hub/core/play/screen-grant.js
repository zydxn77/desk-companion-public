// 看屏授权 —— 2026-12-06
//
// 背景：desktop.screenshot() 走 PermissionPolicy.check('desktop.screenshot','desktop')，
// 是 high 敏感授权，必须有一条 ttl 内的用户授权。副本陪玩/解说陪玩都是「用户点开关
// 让她看屏幕」，这个动作本身就是授权，但之前没接上，导致每轮截图都被拒（日志可见
// 「没有这个授权：desktop.screenshot / desktop」），整套看图链路空转。
//
// 本模块把这份授权绑在陪玩开关上：
//   - 开：ensure() 申请一条 30 分钟授权（high 上限，by:'user' —— 开关是用户点的）
//   - 每轮截图前再 ensure()：快到期自动续，被用户手动撤销也能重新申请
//   - 关：release() 立刻撤销，不留长期看屏权限
//
// ⚠️ 不认「完全权限」短路：desktop.screenshot() 内部走的是 permissions.check()，
// 而 isFullAccess 只在 runTool 那条工具闸口放行 —— 陪玩循环是直接调 screenshot()，
// 不过 runTool，所以完全权限开着也照样被拒。点开关就申请，是唯一可靠的路。
//
// 边界：只申请 desktop.screenshot 一项，不碰 click/type/scroll/drag —— 只读屏幕，不碰键鼠。
// 依赖全注入，可单测。

const CAPABILITY = 'desktop.screenshot';
const SCOPE = 'desktop';
const DEFAULT_TTL_MS = 30 * 60 * 1000;      // high 敏感硬上限就是 30 分钟
const DEFAULT_RENEW_BEFORE_MS = 2 * 60 * 1000;  // 剩不到 2 分钟就续

/**
 * makeScreenGrant({ permissions, now, ttlMs, renewBeforeMs, log })
 * → { ensure, release, state }
 */
export function makeScreenGrant({
  permissions,
  now = () => Date.now(),
  ttlMs = DEFAULT_TTL_MS,
  renewBeforeMs = DEFAULT_RENEW_BEFORE_MS,
  log = () => {},
} = {}) {
  if (!permissions || typeof permissions.check !== 'function'
    || typeof permissions.grant !== 'function' || typeof permissions.revoke !== 'function') {
    throw new Error('screen grant 缺 permissions');
  }

  let grantId = null;
  let expiresAt = 0;
  let holders = 0;   // 两个陪玩开关互斥，但计数能防「关一个把另一个的授权撤了」

  const emit = (level, msg) => {
    try { log(level, 'play', msg); } catch { /* 忽略 */ }
  };

  async function ensure() {
    const t = now();
    // 已有授权且余量足够 → 确认它还在（用户可能中途手动撤了）
    if (grantId && expiresAt - t > renewBeforeMs) {
      const chk = permissions.check({ capability: CAPABILITY, scope: SCOPE });
      if (chk?.allowed) return { ok: true, mode: 'valid' };
      grantId = null; expiresAt = 0;   // 外部撤了：当没授权，下面重新申请
    }

    // 续期/重授：先撤掉旧的那条，避免短期内有两条看屏授权并存
    if (grantId) {
      try { await permissions.revoke(grantId); } catch { /* 已过期/被撤，忽略 */ }
      grantId = null; expiresAt = 0;
    }

    try {
      const g = await permissions.grant({
        capability: CAPABILITY,
        scope: SCOPE,
        purpose: '陪玩看屏（点开关即授权，关掉即撤）',
        ttlMs,
        by: 'user',
      });
      grantId = g.id;
      expiresAt = Number(g.expiresAt) || (t + ttlMs);
      emit('info', `看屏授权：已申请 ${Math.round((expiresAt - t) / 60000)} 分钟`);
      return { ok: true, mode: grantId ? 'granted' : 'renewed' };
    } catch (err) {
      emit('warn', `看屏授权申请失败：${String(err?.message ?? err)}`);
      return { ok: false, mode: 'error', error: String(err?.message ?? err) };
    }
  }

  async function acquire() {
    holders += 1;
    const r = await ensure();
    if (!r.ok) holders = Math.max(0, holders - 1);
    return r;
  }

  async function release() {
    holders = Math.max(0, holders - 1);
    if (holders > 0) return { ok: true, mode: 'still-held' };   // 另一个开关还开着
    const id = grantId;
    grantId = null; expiresAt = 0;
    if (!id) return { ok: true, mode: 'none' };
    try {
      await permissions.revoke(id);
      emit('info', '看屏授权：已撤销（陪玩关了）');
      return { ok: true, mode: 'revoked' };
    } catch (err) {
      // 过期/已被用户撤销都算成正常收尾，别把关开关卡住
      emit('info', `看屏授权收尾：${String(err?.message ?? err)}`);
      return { ok: true, mode: 'already-gone' };
    }
  }

  function state() {
    return {
      active: !!grantId,
      holders,
      expiresAt: grantId ? expiresAt : 0,
      remainingMs: grantId ? Math.max(0, expiresAt - now()) : 0,
    };
  }

  return Object.freeze({ ensure, acquire, release, state });
}

export default makeScreenGrant;
