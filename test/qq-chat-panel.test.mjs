// 独立 QQ 风对话面板：先验骨架与图片/文件交互是否齐全，不依赖中枢。
import { readFileSync } from 'node:fs';
import path from 'node:path';

const results = [];
const check = (name, fn) => {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
};
const ok = (c, w) => { if (!c) throw new Error(w); };

const html = readFileSync(path.resolve('shell/ui/qq-chat-panel.html'), 'utf8');

check('独立面板骨架：头部 / 消息区 / 附件区 / 输入区', () => {
  ok(/id="shell"/.test(html) && /class="topbar"/.test(html), '缺面板头部');
  ok(/id="messages"[\s\S]{0,200}id="thread"/.test(html), '缺消息区');
  ok(/id="composer"[\s\S]{0,200}id="attachments"/.test(html), '缺附件区');
  ok(/id="input"[^>]*placeholder=/.test(html) && /id="sendBtn"/.test(html), '缺输入框或发送按钮');
  ok(/独立预览面板 · 尚未接入中枢/.test(html), '缺独立预览说明');
});

check('图片与文件消息：缩略图 / 卡片 / 放大预览', () => {
  ok(/class="photo"/.test(html) && /class="asset-meta"/.test(html), '图片消息缺缩略图或说明');
  ok(/class="file-card"/.test(html) && /class="file-badge"/.test(html), '文件消息缺卡片');
  ok(/id="lightbox"[\s\S]{0,400}id="lightboxImg"/.test(html), '缺图片放大预览');
  ok(/img-src 'self' data: blob:/.test(html), 'CSP 没放行 blob 预览');
});

check('附件交互：选择 / 拖拽 / 附件条 / 清空与空状态', () => {
  ok(/id="imageInput"[^>]*accept="image\/\*"[^>]*multiple/.test(html), '图片输入没限图片类型或多选');
  ok(/id="fileInput"[^>]*multiple/.test(html), '文件输入不支持多选');
  ok(/shell\.addEventListener\('dragenter'/.test(html) && /shell\.addEventListener\('drop'/.test(html), '没接拖拽');
  ok(/function renderAttachments/.test(html) && /chip-remove/.test(html), '附件条没有移除能力');
  ok(/id="clearBtn"/.test(html) && /id="empty"[^>]*hidden/.test(html) && /function clearAll/.test(html), '清空/空状态没接上');
  ok(/sendBtn\.disabled = !input\.value\.trim\(\) && pending\.length === 0/.test(html), '发送按钮禁用条件不对');
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.error ? ' — ' + r.error : ''}`);
console.log(`qq-chat-panel: ${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exitCode = 1;
