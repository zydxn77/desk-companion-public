// 统一缩放状态（2026-11-28 · 把盘 / 圆标 / 面板的「三套记忆」收成一套）
//
// 旧状态：ringScale、dotScale 在 localStorage，面板尺寸在 panel-pos.json，
// 各自钳制范围、各自滚轮步进；盘开着滚轮缩盘、没开盘就缩图标，用户根本预判不了。
// 现在：一个控制器管所有比例，统一范围 / 统一指数步进 / 统一落盘入口。
//
// 依赖全注入（storage / bridge / onChange），Node 里可直接单测。
// 浏览器里挂 globalThis.LingxiScale。

(function (root) {
  'use strict';

  // 范围不动是为了兼容既有布局（盘 700 窗口、折叠窗 440），但步进与记忆统一。
  const LIMITS = {
    ring: { min: 0.6, max: 1.15, step: 1.06, reset: 1, legacy: 'ringScale' },
    dot: { min: 0.5, max: 6.0, step: 1.08, reset: 1, legacy: 'dotScale' },
  };
  const TARGETS = Object.keys(LIMITS);

  function safeStorage() {
    try {
      if (root.localStorage) return root.localStorage;
    } catch { /* 沙箱里可能禁止访问 */ }
    const m = new Map();
    return {
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => m.set(k, String(v)),
      removeItem: (k) => m.delete(k),
    };
  }

  function clampValue(limit, value) {
    // null/undefined/'' 是「没存过」，不能当 0 钳到下限（否则图标一开机就 50%）
    if (value === null || value === undefined || value === '') return limit.reset;
    const v = Number(value);
    if (!Number.isFinite(v)) return limit.reset;
    return Math.min(limit.max, Math.max(limit.min, Math.round(v * 100) / 100));
  }

  function createScaleController(opts = {}) {
    const storage = opts.storage ?? safeStorage();
    const bridge = opts.bridge ?? (root.desk ?? {});
    const onChange = opts.onChange ?? (() => {});

    // 2026-11-28 收口：主进程同步读权威值（ui-scale.json），localStorage 只做一次性迁移源。
    // 同步是为了开机不闪：异步 IPC 会让盘先 100% 再跳回来。
    let saved = null;
    try { saved = bridge.getScaleStateSync?.() ?? null; } catch { /* 没同步通道 */ }
    const hasSaved = !!saved && TARGETS.some((t) => saved[t] !== undefined && saved[t] !== null);
    const state = {};
    for (const t of TARGETS) {
      let v = hasSaved ? saved[t] : null;
      if (!hasSaved) {
        try { v = storage.getItem(LIMITS[t].legacy); } catch { /* ignore */ }
      }
      state[t] = clampValue(LIMITS[t], v);
    }
    // 迁移只做一次：旧值写进权威文件后，两份 localStorage 键就地删除。
    if (!hasSaved) {
      for (const t of TARGETS) {
        try { bridge.setScaleValue?.(t, state[t]); } catch { /* ignore */ }
      }
    }
    for (const t of TARGETS) {
      try { storage.removeItem?.(LIMITS[t].legacy); } catch { /* ignore */ }
    }

    function emit() { onChange({ ...state }); }
    function get(target) { return state[target]; }
    function snapshot() { return { ...state }; }

    function set(target, next) {
      const limit = LIMITS[target];
      if (!limit) return false;
      const v = clampValue(limit, next);
      if (state[target] === v) return false;
      state[target] = v;
      // 唯一落盘点是主进程的 ui-scale.json，不再写 localStorage 镜像。
      try { bridge.setScaleValue?.(target, v); } catch { /* ignore */ }
      emit();
      return true;
    }

    // 滚轮/快捷键统一走这里：上滚放大、下滚缩小，指数步进，不再各写各的 1.06/1.08/0.93。
    function zoom(target, deltaY) {
      const limit = LIMITS[target];
      if (!limit) return false;
      const factor = Number(deltaY) < 0 ? limit.step : 1 / limit.step;
      return set(target, state[target] * factor);
    }

    function reset(target) {
      const limit = LIMITS[target];
      if (!limit) return false;
      return set(target, limit.reset);
    }

    // 异步复核：同步通道拿不到时（或主进程稍后才就绪）用 invoke 补一次。
    function hydrate(next) {
      if (!next) return;
      let changed = false;
      for (const t of TARGETS) {
        if (next[t] === undefined || next[t] === null) continue;
        const v = clampValue(LIMITS[t], next[t]);
        if (state[t] !== v) { state[t] = v; changed = true; }
      }
      if (changed) emit();
    }

    async function ready() {
      let next = null;
      try { next = await bridge.getScaleState?.(); } catch { /* 主进程还没起来 */ }
      hydrate(next);
      return snapshot();
    }

    return { get, set, zoom, reset, hydrate, ready, snapshot, LIMITS, TARGETS };
  }

  const api = { createScaleController, clampValue, LIMITS, TARGETS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.LingxiScale = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
