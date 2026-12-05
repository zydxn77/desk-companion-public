// 记忆面板 —— 由 app.js 按 VIEW 拆出（classic script，和 app.js 共用全局词法环境）。
// 只在 index.html 通过 app-view-loader.js 按 ?view= 注入；其余视图用 app.js 里的同名兜底。
// —— 记忆面板 ——
const memEl = document.getElementById('memory');
const memList = document.getElementById('memList');

function memOpen() { return memEl.classList.contains('on'); }

function renderMemory(items) {
  if (!memList) return;
  memList.textContent = '';
  if (!items?.length) {
    const p = document.createElement('div');
    p.className = 'mem-empty';
    p.textContent = '还没记住什么。说「记一下 …」或者多聊几句，她会自己记。';
    memList.appendChild(p);
    return;
  }
  for (const it of items) {
    const row = document.createElement('div');
    row.className = 'mem-row';
    const txt = document.createElement('div');
    txt.className = 'txt';
    txt.textContent = it.text;
    const meta = document.createElement('span');
    meta.className = 'meta';
    const day = it.ts ? new Date(it.ts).toISOString().slice(5, 10) : '';
    meta.textContent = `${it.source === 'web' ? '看来的 · ' : ''}${day}`;
    // V2 #5：改（纠错）与撤（撤回，记录留着）—— 与硬删 × 分开。
    // 语义差别要看得见：改 = 她记错了，改成对的；撤 = 这条不再算数但留痕；× = 当作没记过。
    const edit = document.createElement('button');
    edit.className = 'act';
    edit.type = 'button';
    edit.title = '改这条（旧正文进历史）';
    edit.textContent = '改';
    edit.addEventListener('click', () => beginMemoEdit(it, row));
    const ret = document.createElement('button');
    ret.className = 'act';
    ret.type = 'button';
    ret.title = '撤回这条（记录还在，只是不再算数）';
    ret.textContent = '撤';
    ret.addEventListener('click', () => {
      memAction('memory.retract', { id: it.id }, '撤回一条记忆');
    });
    const del = document.createElement('button');
    del.className = 'del';
    del.type = 'button';
    del.title = '删掉这条（当作没记过）';
    del.textContent = '×';
    del.addEventListener('click', () => {
      const cid = crypto.randomUUID?.() ?? `m${Date.now()}`;
      pendingAction = { cid, label: '删一条记忆' };
      api.sendAction?.('memory.forget', { id: it.id }, cid).catch(() => {});
      setTimeout(openMemory, 600);
    });
    row.append(txt, meta, edit, ret, del);
    memList.appendChild(row);
  }
}

// 记忆动作：改 / 撤 都走动作（有审计），完成后回来重画
let memPending = 0;
function memAction(id, payload, label) {
  const cid = crypto.randomUUID?.() ?? `m${Date.now()}${Math.random().toString(16).slice(2)}`;
  memPending += 1;
  // 把「回来重画」放在 finally 里：成功也要减计数、也要重画 —— 只写 success 分支的话
  // 计数永远回不到 0，面板就再也不刷新了（这一版真踩过：走查里「存」点了却没变）
  const settle = () => {
    memPending = Math.max(0, memPending - 1);
    setTimeout(() => { if (memPending === 0) api.memoryList?.().catch(() => {}); }, 400);
  };
  api.sendAction?.(id, payload, cid)
    .then((r) => { if (!r?.ok) flash(`发不出去：${r?.reason ?? '中枢没连上'}`, 'bad'); })
    .catch(() => flash(`发不出去（${label}）`, 'bad'))
    .finally(settle);
}

// 就地改：整行换成输入框，存了才发动作（Esc 或「算了」退回只读）
function beginMemoEdit(it, row) {
  row.textContent = '';
  const input = document.createElement('input');
  input.className = 'txt-edit';
  input.maxLength = 500;
  input.value = it.text;
  const save = document.createElement('button');
  save.className = 'act';
  save.type = 'button';
  save.textContent = '存';
  const cancel = document.createElement('button');
  cancel.className = 'act';
  cancel.type = 'button';
  cancel.textContent = '算了';
  const commit = () => {
    const text = String(input.value ?? '').trim();
    if (!text) { flash('改成空的就按 × 删掉', 'bad'); return; }
    if (text === it.text) { api.memoryList?.().catch(() => {}); return; }
    memAction('memory.correct', { id: it.id, text }, '改一条记忆');
  };
  save.addEventListener('click', commit);
  cancel.addEventListener('click', () => api.memoryList?.().catch(() => {}));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    else if (e.key === 'Escape') { e.stopPropagation(); api.memoryList?.().catch(() => {}); }
  });
  row.append(input, save, cancel);
  input.focus();
  input.select();
}

function openMemory() {
  if (VIEW !== 'memory') { api.panelOpen?.('memory'); return; }
  if (!ringOpen) openRing();
  memEl.classList.add('on');
  memEl.setAttribute('aria-hidden', 'false');
  setInteractive(true);
  renderMemory([]);
  api.memoryList?.().catch(() => {});
}

function closeMemory() {
  if (VIEW !== 'main') { closeRing(); api.panelClose?.(); return; }
  memEl.classList.remove('on');
  memEl.setAttribute('aria-hidden', 'true');
}

api.onMemory?.((items) => { if (memOpen()) renderMemory(items); });


// 记忆面板的走查：改一条（再改回原样），撤一条。
// ⚠️ 只碰带「（自检）」标记的种子行，而且**找不到两条就罢工** ——
// 走查脚本要是跑在真库上，宁可什么都不做，也不能改到他的真记忆（2026-11-15 踩过）。
window.__memWalk = async () => {
  const SEED = '（自检）';
  const out = { steps: {} };
  const seeded = () => [...(memList?.querySelectorAll('.mem-row') ?? [])].filter((r) => r.textContent.includes(SEED));
  out.steps.ready = await walkUntil(() => seeded().length >= 2);
  if (seeded().length < 2) {
    return { ...out, error: `只找到 ${seeded().length} 条自检种子，拒绝动真记忆` };
  }
  const [first, victim] = seeded();
  const orig = first.querySelector('.txt')?.textContent ?? '';
  clickByText(first, '改');
  const input = memList?.querySelector('.txt-edit');
  out.steps.editOpened = !!input;
  if (input) { input.value = '走查改过的一条（自检）'; clickByText(memList, '存'); }
  out.steps.edited = await walkUntil(() => (memList?.textContent ?? '').includes('走查改过的一条（自检）'));
  // 改回原样：别把种子留在库里
  const edited = seeded().find((r) => r.textContent.includes('走查改过的一条（自检）'));
  clickByText(edited, '改');
  const input2 = memList?.querySelector('.txt-edit');
  if (input2) { input2.value = orig; clickByText(memList, '存'); }
  out.steps.restored = await walkUntil(() => !(memList?.textContent ?? '').includes('走查改过的一条（自检）'));
  // 撤第二条种子（改过的那条已经还原，撤的是另一条）
  const before = memList?.querySelectorAll('.mem-row').length ?? 0;
  const victimText = victim?.querySelector('.txt')?.textContent ?? '';
  clickByText(seeded().find((r) => r.textContent.includes(victimText.slice(0, 8))), '撤');
  out.steps.retracted = await walkUntil(() => (memList?.querySelectorAll('.mem-row').length ?? 0) < before);
  out.retractedText = victimText;
  out.rows = seeded().map((r) => r.textContent.trim());
  return out;
};

