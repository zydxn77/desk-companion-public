// 菜单编辑器面板 —— 由 app.js 按 VIEW 拆出（classic script，和 app.js 共用全局词法环境）。
// 只在 index.html 通过 app-view-loader.js 按 ?view= 注入；其余视图用 app.js 里的同名兜底。
// —— 菜单编辑器（摆积木）——
function editorOpen() {
  return window.MenuEditor?.isOpen?.() ?? false;
}

function openMenuEditor() {
  if (VIEW !== 'editor') { closeRing(); api.panelOpen?.('editor'); return; }
  window.MenuEditor?.open?.();
}

window.MenuEditor?.init({
  getContainers: () => PETALS.map((c) => ({ ...c, accepts: [...c.accepts] })),
  categoryLabel: (cat) => (META?.petals ?? []).find((p) => p.id === cat)?.label ?? cat,
  toast: flash,
  onClose: () => { api.panelClose?.(); },
  onSave: async (containers) => {
    const r = (await api.saveMenuLayout?.(containers)) ?? { ok: false, reason: 'preload 没挂上' };
    if (r.ok) {
      userContainers = containers;
      refreshContainers();
      if (ringOpen) drawRing();
    }
    return r;
  },
  onReset: async () => {
    const r = (await api.resetMenuLayout?.()) ?? { ok: false, reason: 'preload 没挂上' };
    if (r.ok) {
      userContainers = null;
      refreshContainers();
      if (ringOpen) drawRing();
    }
    return r;
  },
});

