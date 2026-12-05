// 对话历史面板 —— 由 app.js 按 VIEW 拆出（classic script，和 app.js 共用全局词法环境）。
// 只在 index.html 通过 app-view-loader.js 按 ?view= 注入；其余视图用 app.js 里的同名兜底。
// —— 看历史（对话记录）——
const histEl = document.getElementById('history');
const histList = document.getElementById('histList');

function histOpen() { return histEl?.classList.contains('on') ?? false; }

// 今天的只显示时刻；更早的补上「几月几号」，否则昨天的 21:27 看着像今天的
function fmtHistTime(d) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const hm = d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
  return sameDay ? hm : `${d.getMonth() + 1}-${d.getDate()} ${hm}`;
}

function renderHistory(entries) {
  if (!histList) return;
  histList.textContent = '';
  if (!entries?.length) {
    const p = document.createElement('div');
    p.className = 'mem-empty';
    p.textContent = '还没有对话记录。跟她聊两句，这里会留着。';
    histList.appendChild(p);
    return;
  }
  for (const e of entries) {
    const row = document.createElement('div');
    row.className = `hist-row${e.role === 'user' ? ' me' : ''}`;
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = e.role === 'user' ? '你' : displayName();
    const txt = document.createElement('div');
    txt.className = 'txt';
    txt.textContent = e.text;
    const meta = document.createElement('span');
    meta.className = 'meta';
    // 会话标：桌面不标，QQ 群/私聊、微信私聊、主动各给一个短标签
    const tag = (() => {
      const s = String(e.session ?? '');
      if (s.startsWith('qq:group')) return '群';
      if (s.startsWith('qq')) return 'QQ';
      if (s.startsWith('wechat')) return '微信';
      if (s === 'proactive') return '主动';
      return '';
    })();
    meta.textContent = [tag, e.ts ? fmtHistTime(new Date(e.ts)) : ''].filter(Boolean).join(' · ');
    row.append(who, txt, meta);
    histList.appendChild(row);
  }
  histList.scrollTop = histList.scrollHeight;
}

function openHistory() {
  if (VIEW !== 'history') { closeRing(); api.panelOpen?.('history'); return; }
  if (!ringOpen) openRing();
  histEl.classList.add('on');
  histEl.setAttribute('aria-hidden', 'false');
  setInteractive(true);
  renderHistory([]);
  // 不带 session：桌面 / QQ 群 / QQ 私聊 / 主动，都在这一个面板里按标签分开看
  api.chatHistory?.({ limit: 60 }).catch(() => {});
}

function closeHistory() {
  if (VIEW !== 'main') { closeRing(); api.panelClose?.(); return; }
  histEl.classList.remove('on');
  histEl.setAttribute('aria-hidden', 'true');
}

api.onChatHistory?.((entries) => { if (histOpen()) renderHistory(entries); });

