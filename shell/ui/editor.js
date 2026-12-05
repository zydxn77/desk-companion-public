// 菜单编辑器 —— 把入口当积木摆（容器 + 类别）
//
// 模型：适配器只声明「类别」，容器声明 accepts；这个面板拖的是**类别**。
// 布局存壳本地 userData（界面偏好），不进中枢。
//
// 交互：按住小方块拖到别的组 → 松手即换组；双击组名改名字；组满了会提示。

window.MenuEditor = (() => {
  let deps = null;
  let containers = [];
  let drag = null;      // { cat, from, ghost }
  let rowUnder = null;

  const el = (id) => document.getElementById(id);
  const overlay = () => el('editor');

  function init(d) {
    deps = d;
    el('edAdd').addEventListener('click', addContainer);
    el('edReset').addEventListener('click', resetAll);
    el('edSave').addEventListener('click', saveAll);
    el('edClose').addEventListener('click', close);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', endDrag);
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isOpen()) { e.stopPropagation(); close(); }
    });
  }

  const isOpen = () => overlay().classList.contains('on');

  function open() {
    containers = deps.getContainers().map((c) => ({ ...c, accepts: [...c.accepts] }));
    render();
    overlay().classList.add('on');
    overlay().setAttribute('aria-hidden', 'false');
  }

  function close() {
    const wasOpen = isOpen();
    overlay().classList.remove('on');
    overlay().setAttribute('aria-hidden', 'true');
    if (wasOpen) deps.onClose?.();
  }

  function render() {
    const rows = el('editorRows');
    rows.textContent = '';
    containers.forEach((c, idx) => {
      const row = document.createElement('div');
      row.className = 'ed-row';
      row.dataset.cid = c.id;

      const head = document.createElement('div');
      head.className = 'ed-head';

      const name = document.createElement('span');
      name.className = 'ed-name';
      name.textContent = c.label;
      name.title = '双击改名';
      name.addEventListener('dblclick', () => renameInline(name, c));
      head.appendChild(name);

      const count = document.createElement('span');
      count.className = 'ed-count';
      count.textContent = `${c.accepts.length} 类`;
      head.appendChild(count);

      // 空组才能删（有类别的组删了，那些入口会整类消失，不让人误点）
      if (c.accepts.length === 0 && containers.length > 1) {
        const del = document.createElement('button');
        del.className = 'ed-del';
        del.textContent = '×';
        del.title = '删掉这个空组';
        del.addEventListener('click', () => {
          containers = containers.filter((x) => x.id !== c.id);
          render();
        });
        head.appendChild(del);
      }
      row.appendChild(head);

      const chips = document.createElement('div');
      chips.className = 'ed-chips';
      if (!c.accepts.length) {
        const empty = document.createElement('span');
        empty.className = 'ed-empty';
        empty.textContent = '把下面别的组里的方块拖过来';
        chips.appendChild(empty);
      }
      for (const cat of c.accepts) {
        const chip = document.createElement('span');
        chip.className = 'ed-chip';
        chip.dataset.cat = cat;
        chip.textContent = deps.categoryLabel(cat);
        chip.title = `类别：${cat}`;
        chip.addEventListener('pointerdown', (e) => {
          e.preventDefault();
          startDrag(cat, c.id, e);
        });
        chips.appendChild(chip);
      }
      row.appendChild(chips);
      rows.appendChild(row);
    });
  }

  function renameInline(nameEl, container) {
    const input = document.createElement('input');
    input.className = 'ed-rename';
    input.value = container.label;
    input.maxLength = 16;
    nameEl.replaceWith(input);
    input.focus();
    input.select();
    const done = (commit) => {
      if (commit) {
        const v = input.value.trim();
        if (v) container.label = v;
      }
      render();
    };
    input.addEventListener('blur', () => done(true));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
      if (e.key === 'Escape') { e.preventDefault(); input.value = container.label; input.blur(); }
    });
  }

  function addContainer() {
    const order = Math.max(0, ...containers.map((c) => c.order ?? 0)) + 10;
    containers.push({ id: `box${Date.now().toString(36)}`, label: '新的一组', order, accepts: [] });
    render();
  }

  // —— 拖 ——
  function startDrag(cat, from, e) {
    const ghost = document.createElement('div');
    ghost.className = 'ed-ghost';
    ghost.textContent = deps.categoryLabel(cat);
    document.body.appendChild(ghost);
    drag = { cat, from, ghost };
    moveGhost(e);
    render(); // 被拖的方块先变淡
  }

  function moveGhost(e) {
    if (!drag) return;
    drag.ghost.style.left = `${e.clientX + 10}px`;
    drag.ghost.style.top = `${e.clientY + 8}px`;
  }

  function onMove(e) {
    if (!drag) return;
    moveGhost(e);
    const under = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('.ed-row');
    if (under !== rowUnder) {
      rowUnder?.classList.remove('hot');
      rowUnder = under ?? null;
      rowUnder?.classList.add('hot');
    }
  }

  function onUp(e) {
    if (!drag) return;
    const targetCid = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('.ed-row')?.dataset.cid;
    const { cat, from } = drag;
    if (targetCid && targetCid !== from) {
      const src = containers.find((c) => c.id === from);
      const dst = containers.find((c) => c.id === targetCid);
      if (src && dst && !dst.accepts.includes(cat)) {
        src.accepts = src.accepts.filter((x) => x !== cat);
        dst.accepts = [...dst.accepts, cat];
      }
    }
    endDrag();
    render();
  }

  function endDrag() {
    drag?.ghost?.remove();
    drag = null;
    rowUnder?.classList.remove('hot');
    rowUnder = null;
  }

  // —— 保存 / 恢复 ——
  async function saveAll() {
    const r = await deps.onSave(containers);
    if (r?.ok) { deps.toast?.('菜单摆好了，已经存下', 'ok'); close(); }
    else deps.toast?.(`没存上：${r?.reason ?? '未知原因'}`, 'bad');
  }

  async function resetAll() {
    const r = await deps.onReset();
    if (r?.ok) { containers = deps.getContainers().map((c) => ({ ...c, accepts: [...c.accepts] })); render(); deps.toast?.('恢复成默认的摆法', 'ok'); }
  }

  return { init, open, close, isOpen: () => overlay().classList.contains('on') };
})();
