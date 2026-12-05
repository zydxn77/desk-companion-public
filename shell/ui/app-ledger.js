// 她的账本面板 —— 由 app.js 按 VIEW 拆出（classic script，和 app.js 共用全局词法环境）。
// 只在 index.html 通过 app-view-loader.js 按 ?view= 注入；其余视图用 app.js 里的同名兜底。
// —— 账本（V2 #5 界面入口）——
// 四块：目标（提/确认/推进/暂停/完成/放弃）、观察授权（授/撤销）、待确认推断（接受/拒绝）、
// 浏览器只读（连/断）。读走 ledger:read 一条只读控制消息，写一律走动作 —— 才有审计与确认。
const ledgerEl = document.getElementById('ledger');
const goalList = document.getElementById('goalList');
const permList = document.getElementById('permList');
const candList = document.getElementById('candList');
const browserList = document.getElementById('browserList');
const goalNote = document.getElementById('goalNote');
const permNote = document.getElementById('permNote');
const candNote = document.getElementById('candNote');
const browserNote = document.getElementById('browserNote');
const goalTitleEl = document.getElementById('goalTitle');
const ledgerConfirm = document.getElementById('ledgerConfirm');
const ledgerConfirmText = document.getElementById('ledgerConfirmText');

function ledgerOpen() { return ledgerEl?.classList.contains('on') ?? false; }
let ledgerPending = null;   // { cid, label } 正在等结果的那一发（含等确认）

const GOAL_LABEL = {
  PROPOSED: '待确认', CONFIRMED: '已确认', ACTIVE: '进行中',
  PAUSED: '暂停', COMPLETED: '完成', ABANDONED: '放弃', EXPIRED: '过期',
};
const GOAL_ORDER = { PROPOSED: 0, ACTIVE: 1, CONFIRMED: 2, PAUSED: 3, COMPLETED: 4, ABANDONED: 5, EXPIRED: 6 };

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function emptyRow(text) {
  return el('div', 'lg-empty', text);
}

function refreshLedger() {
  if (!ledgerOpen()) return;
  api.ledgerRead?.().catch(() => {});
}

// 发一个账本动作。danger 的（授权、连浏览器）会在 confirming 时浮出确认条。
function ledgerAction(id, payload, label) {
  if (ledgerPending) { flash('上一发还没回，等一下', 'warn'); return; }
  const cid = crypto.randomUUID?.() ?? `l${Date.now()}${Math.random().toString(16).slice(2)}`;
  ledgerPending = { cid, label };
  api.sendAction?.(id, payload, cid)
    .then((r) => { if (!r?.ok) { ledgerPending = null; flash(`发不出去：${r?.reason ?? '中枢没连上'}`, 'bad'); } })
    .catch(() => { ledgerPending = null; flash('发不出去', 'bad'); });
}

function showLedgerConfirm(text) {
  if (!ledgerConfirm) return;
  ledgerConfirmText.textContent = text;
  ledgerConfirm.classList.remove('hidden');
}

function hideLedgerConfirm() {
  ledgerConfirm?.classList.add('hidden');
}

// 动作事件：账本只看自己发起的那一发
api.onEvent?.((e) => {
  if (e?.type !== 'action' || !ledgerPending || e.correlationId !== ledgerPending.cid) return;
  const state = e.payload?.state;
  if (state === 'confirming') {
    showLedgerConfirm(`要执行：${ledgerPending.label}？`);
    flash(`要确认：${ledgerPending.label}`, 'warn');
  } else if (state === 'done') {
    hideLedgerConfirm();
    flash(`✓ ${ledgerPending.label}`, 'ok');
    ledgerPending = null;
    refreshLedger();
  } else if (state === 'failed') {
    hideLedgerConfirm();
    flash(`✗ ${ledgerPending.label}：${e.payload?.error ?? '失败'}`, 'bad');
    ledgerPending = null;
    refreshLedger();
  } else if (state === 'cancelled') {
    hideLedgerConfirm();
    ledgerPending = null;
  }
});

ledgerConfirm?.querySelectorAll('button').forEach((b) => {
  b.addEventListener('click', () => {
    if (!ledgerPending) { hideLedgerConfirm(); return; }
    const yes = b.id === 'ledgerConfirmOk';
    api.sendControl?.(yes ? 'confirm' : 'cancel', ledgerPending.cid);
    if (!yes) ledgerPending = null;
    hideLedgerConfirm();
  });
});

// —— 目标 ——
function renderGoals(goals) {
  if (!goalList) return;
  goalList.textContent = '';
  const rows = [...(goals ?? [])].sort((a, b) => (GOAL_ORDER[a.status] ?? 9) - (GOAL_ORDER[b.status] ?? 9));
  if (!rows.length) { goalList.appendChild(emptyRow('还没有目标。写下他最近在忙的那件事，她会跟着。')); return; }
  for (const g of rows) {
    const row = el('div', 'lg-row goal');
    if (['COMPLETED', 'ABANDONED', 'EXPIRED'].includes(g.status)) row.classList.add('off');
    // 两行：上一行标题+状态+进度，下一行操作 —— 一行塞满按钮会把标题挤成一列竖排（走查截图里就是这样）
    const main = el('div', 'lg-main');
    const txt = el('div', 'txt', String(g.title ?? '（没标题）'));
    const tag = el('span', `tag${g.status === 'PROPOSED' ? ' warn' : g.status === 'ACTIVE' ? ' ok' : ''}`, GOAL_LABEL[g.status] ?? g.status);
    main.append(txt, tag);
    if (Number.isFinite(g.progress)) main.append(el('span', 'meta', `${Math.round(g.progress * 100)}%`));
    row.appendChild(main);
    const ops = el('div', 'lg-ops');
    row.appendChild(ops);

    const op = (id, label, payload = {}) => {
      const b = el('button', '', label);
      b.type = 'button';
      b.addEventListener('click', () => ledgerAction('hub/goalUpdate', { id: g.id, op: id, ...payload }, label));
      return b;
    };
    if (g.status === 'PROPOSED') ops.appendChild(op('confirm', '确认'));
    if (g.status === 'CONFIRMED') ops.appendChild(op('activate', '开始'));
    if (g.status === 'ACTIVE') {
      // 推进：就地一个百分比输入，省掉弹窗（Electron 不支持 prompt）
      const p = el('input');
      p.type = 'number'; p.min = '0'; p.max = '100'; p.step = '5';
      p.value = String(Math.round((Number(g.progress) || 0) * 100));
      const go = el('button', '', '记');
      go.type = 'button';
      go.title = '记下现在的进度（%）';
      go.addEventListener('click', () => {
        const v = Math.max(0, Math.min(100, Number(p.value) || 0));
        ledgerAction('hub/goalUpdate', { id: g.id, op: 'progress', progress: v / 100 }, '记进度');
      });
      ops.append(el('span', 'meta', '进度'), p, go, op('pause', '暂停'));
    }
    if (g.status === 'PAUSED') ops.appendChild(op('resume', '继续'));
    if (['ACTIVE', 'PAUSED'].includes(g.status)) ops.appendChild(op('complete', '完成'));
    if (!['COMPLETED', 'ABANDONED', 'EXPIRED'].includes(g.status)) {
      const ab = op('abandon', '放弃');
      ab.classList.add('quiet');
      ops.appendChild(ab);
    }
    goalList.appendChild(row);
  }
}

goalTitleEl?.addEventListener('keydown', (e) => { if (e.key === 'Enter') document.getElementById('goalAdd')?.click(); });
document.getElementById('goalAdd')?.addEventListener('click', () => {
  const title = String(goalTitleEl?.value ?? '').trim();
  if (!title) { flash('目标得有个名字', 'bad'); return; }
  goalTitleEl.value = '';
  // source: 'user' —— 这条是他亲手提的，不是模型猜的（来源要能分得清）
  ledgerAction('hub/goalCreate', { title, source: 'user' }, '记一个目标');
});

// —— 观察授权 ——
function fmtMinutes(ms) {
  const m = Math.max(0, Math.round(Number(ms) / 60000));
  if (m < 1) return `${Math.max(1, Math.round(Number(ms) / 1000))} 秒`;
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  return `${h} 小时${m % 60 ? ` ${m % 60} 分` : ''}`;
}

function renderPerms(view) {
  if (!permList) return;
  permList.textContent = '';
  const caps = view?.capabilities ?? [];
  const grants = view?.grants ?? [];
  const now = Date.now();
  if (!caps.length) { permList.appendChild(emptyRow('能力名单没读到。')); return; }
  for (const cap of caps) {
    const grant = grants.find((g) => g.capability === cap.id && Number(g.expiresAt) > now);
    const row = el('div', 'lg-row');
    const txt = el('div', 'txt', `${cap.label}（${cap.scope}）`);
    const tag = el('span', `tag${grant ? ' ok' : ''}`, grant ? `剩 ${fmtMinutes(grant.expiresAt - now)}` : '未授权');
    row.append(txt, tag);
    if (grant) {
      const rv = el('button', 'quiet', '撤销');
      rv.type = 'button';
      rv.addEventListener('click', () => ledgerAction('hub/permissionRevoke', { id: grant.id }, '撤销观察权限'));
      row.appendChild(rv);
    } else {
      const gr = el('button', '', '授 30 分钟');
      gr.type = 'button';
      gr.title = cap.sensitive === 'high' ? 'high 敏：最多 30 分钟（M2 硬上限）' : '默认 30 分钟';
      gr.addEventListener('click', () => ledgerAction('hub/permissionGrant', {
        capability: cap.id, scope: cap.scope, ttlMinutes: 30,
      }, '授予观察权限'));
      row.appendChild(gr);
    }
    if (cap.sensitive === 'high') row.appendChild(el('span', 'meta', '最多 30 分钟'));
    permList.appendChild(row);
  }
}

// —— 待确认推断 ——
function renderCandidates(cands) {
  if (!candList) return;
  candList.textContent = '';
  const rows = cands ?? [];
  if (!rows.length) { candList.appendChild(emptyRow('没有待确认的推断。')); return; }
  for (const c of rows) {
    const row = el('div', 'lg-row');
    row.append(el('div', 'txt', String(c.text ?? '')), el('span', 'meta', `${Math.round((Number(c.confidence) || 0) * 100)}%`));
    const ok = el('button', '', '记住');
    ok.type = 'button';
    ok.addEventListener('click', () => ledgerAction('hub/observationAccept', { id: c.id }, '确认一条推断'));
    const no = el('button', 'quiet', '不');
    no.type = 'button';
    no.addEventListener('click', () => ledgerAction('hub/observationReject', { id: c.id }, '拒绝一条推断'));
    row.append(ok, no);
    candList.appendChild(row);
  }
}

// —— 浏览器只读 ——
function renderBrowser(b) {
  if (!browserList) return;
  browserList.textContent = '';
  const row = el('div', 'lg-row');
  row.append(el('div', 'txt', b?.connected ? `已连（${b.host ?? '127.0.0.1'}:${b.port ?? 9222}）` : '没连 —— 连上只读标签页，不点不输'));
  if (b?.connected) {
    const st = el('button', 'quiet', '断开');
    st.type = 'button';
    st.addEventListener('click', () => ledgerAction('browser.stop', {}, '断开浏览器'));
    row.appendChild(st);
  } else {
    const st = el('button', '', '连上');
    st.type = 'button';
    st.title = '要确认：会连本机调试端口 9222（只读）';
    st.addEventListener('click', () => ledgerAction('browser.start', {}, '连浏览器（只读）'));
    row.appendChild(st);
  }
  browserList.appendChild(row);
  if (b?.lastError) browserList.appendChild(el('div', 'lg-empty', `上次失败：${b.lastError}`));
}

function renderLedger(view) {
  const goals = view?.goals ?? [];
  const cands = view?.candidates ?? [];
  if (goalNote) goalNote.textContent = goals.length ? `共 ${goals.length} 条` : '';
  if (permNote) permNote.textContent = view?.observationCount ? `手上 ${view.observationCount} 条观察` : '授权后才看得见她的观察';
  if (candNote) candNote.textContent = `观察出来的，得你点头才进记忆${cands.length ? ` · ${cands.length} 条` : ''}`;
  if (browserNote) browserNote.textContent = view?.browser?.connected ? '只读' : '默认关着';
  renderGoals(goals);
  renderPerms(view);
  renderCandidates(cands);
  renderBrowser(view?.browser);
}

function openLedger() {
  if (VIEW !== 'ledger') { api.panelOpen?.('ledger'); return; }
  if (!ringOpen) openRing();
  ledgerEl.classList.add('on');
  ledgerEl.setAttribute('aria-hidden', 'false');
  setInteractive(true);
  renderLedger(null);
  refreshLedger();
}

function closeLedger() {
  if (VIEW !== 'main') { closeRing(); api.panelClose?.(); return; }
  ledgerEl.classList.remove('on');
  ledgerEl.setAttribute('aria-hidden', 'true');
}

api.onLedger?.((view) => { if (ledgerOpen()) renderLedger(view); });

// 动作落地后：面板开着就跟着刷新（授权、目标、推断都可能改了这一屏）
api.onEvent?.((e) => {
  if (!ledgerOpen() || e?.type !== 'action') return;
  if (e.payload?.state === 'done') refreshLedger();
});


window.__ledgerWalk = async () => {
  const out = { steps: {} };
  out.steps.ready = await walkUntil(() => (permList?.querySelectorAll('.lg-row').length ?? 0) > 0);
  // ① 提一个目标
  if (goalTitleEl) goalTitleEl.value = '把 V2 的最后一刀切完';
  document.getElementById('goalAdd')?.click();
  out.steps.proposed = await walkUntil(() => goalTag('待确认'));
  // ② 确认 → 开始
  clickByText(goalList, '确认');
  out.steps.confirmed = await walkUntil(() => goalTag('已确认'));
  clickByText(goalList, '开始');
  out.steps.active = await walkUntil(() => goalTag('进行中'));
  // ③ 记进度 40%
  const num = goalList?.querySelector('input[type="number"]');
  if (num) { num.value = '40'; clickByText(goalList, '记'); }
  out.steps.progress = await walkUntil(() => (goalList?.textContent ?? '').includes('40%'));
  // ④ 授权（危险动作 → 确认条 → 确认）
  const grantBtn = [...(permList?.querySelectorAll('button') ?? [])].find((b) => /授 30 分钟/.test(b.textContent));
  grantBtn?.click();
  out.steps.confirmBar = await walkUntil(() => !ledgerConfirm?.classList.contains('hidden'));
  document.getElementById('ledgerConfirmOk')?.click();
  out.steps.granted = await walkUntil(() => (permList?.textContent ?? '').includes('剩 '));
  // ⑤ 撤销 → 账上没了
  clickByText(permList, '撤销');
  out.steps.revoked = await walkUntil(() => !(permList?.textContent ?? '').includes('剩 '));
  // ⑥ 再授一次，让截图里留着一条在有效期内的授权
  const grant2 = [...(permList?.querySelectorAll('button') ?? [])].find((b) => /授 30 分钟/.test(b.textContent));
  grant2?.click();
  await walkUntil(() => !ledgerConfirm?.classList.contains('hidden'));
  document.getElementById('ledgerConfirmOk')?.click();
  out.steps.grantedAgain = await walkUntil(() => (permList?.textContent ?? '').includes('剩 '));
  out.goals = goalRows().map((r) => r.textContent.trim());
  out.perms = [...(permList?.querySelectorAll('.lg-row') ?? [])].map((r) => r.textContent.trim());
  out.browser = (browserList?.textContent ?? '').trim();
  return out;
};

