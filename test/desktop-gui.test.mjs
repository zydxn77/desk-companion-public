// X11：GUI 操作（复刻 dsh-orb 的手）—— 坐标校验、命令内容、授权门、禁用态
import { makeDesktop } from '../hub/desktop/control.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };
const throws = async (p, code, w) => {
  try { await p; } catch (e) { eq(e?.code, code, `${w} 错误码`); return e; }
  throw new Error(`${w ?? ''} 应该抛错`);
};

function stub(result = { code: 0, out: 'OK', err: '' }) {
  const calls = [];
  const runImpl = async (cmd, args) => { calls.push({ cmd, args }); return result; };
  return { calls, runImpl };
}

try {
  await check('点击：坐标进命令、右键位、返回结果', async () => {
    const { calls, runImpl } = stub();
    const d = makeDesktop({ config: { enabled: true }, runImpl, authorize: () => true });
    const r = await d.click(120, 340);
    ok(r.ok && r.x === 120 && r.y === 340, '应返回坐标');
    const script = calls[0].args.at(-1);
    ok(script.includes('SetCursorPos(120, 340)'), '命令里应带坐标');
    ok(script.includes('0x0002') && script.includes('0x0004'), '左键按下/抬起');
    await d.click(1, 2, { button: 'right' });
    ok(calls[1].args.at(-1).includes('0x0008'), '右键按下');
  });

  await check('点击：坐标越界/非数拒；组合键点击明确拒', async () => {
    const d = makeDesktop({ config: { enabled: true }, runImpl: stub().runImpl, authorize: () => true });
    await throws(d.click('abc', 1), 'BAD_COORD');
    await throws(d.click(1, 1e9), 'BAD_COORD');
    await throws(d.click(1, 1, { modifiers: ['ctrl'] }), 'MODIFIERS_UNSUPPORTED');
  });

  await check('输入：私密剪贴板+Ctrl+V+回读验+恢复；空/超长拒', async () => {
    const { calls, runImpl } = stub();
    const d = makeDesktop({ config: { enabled: true }, runImpl, authorize: () => true });
    const r = await d.typeText('阿锦，我回来了');
    ok(r.ok && r.chars === 7 && r.clipboard === 'restored', '应返回字数与恢复标记');
    const script = calls[0].args.at(-1);
    ok(!script.includes('Set-Clipboard'), '不许用全局 Set-Clipboard 污染剪贴板');
    ok(script.includes('CreateWindowEx') && script.includes('new IntPtr(-3)'), '应有 message-only owner HWND');
    ok(script.includes('RegisterClipboardFormat("LingxiPrivateClipToken")'), '应有 token 格式');
    ok(script.includes('SaveAll()') && script.includes('Restore()'), '应保存并恢复原剪贴板');
    ok(script.includes('VerifyToken()') && script.includes("SendWait('^v')"), '应粘贴前后回读验 token');
    ok(script.includes("throw 'PASTE_UNVERIFIED'"), '验不过应报 PASTE_UNVERIFIED');
    // 2026-11-28 复核修 N5/N6：只恢复 HGLOBAL 类格式；并告诉系统别把这段收进剪贴板历史
    ok(/IsCopyableFormat/.test(script) && /if \(!IsCopyableFormat\(f\)\) continue;/.test(script), 'SaveAll 应跳过非 HGLOBAL 格式');
    ok(script.includes('CanIncludeInClipboardHistory'), '应声明不进剪贴板历史');
    ok(script.includes('CanUploadToCloudClipboard'), '应声明不上传云剪贴板');
    await throws(d.typeText('   '), 'EMPTY_TEXT');
    await throws(d.typeText('长'.repeat(301)), 'TEXT_TOO_LONG');
  });

  await check('输入：回读验不过报 PASTE_UNVERIFIED，不谎报成功', async () => {
    const { runImpl } = stub({ code: 5, out: 'PASTE_UNVERIFIED', err: '' });
    const d = makeDesktop({ config: { enabled: true }, runImpl, authorize: () => true });
    await throws(d.typeText('测试'), 'PASTE_UNVERIFIED');
  });

  await check('输入：剪贴板初始化失败单独报错', async () => {
    const { runImpl } = stub({ code: 5, out: 'OWNER_WINDOW_FAILED', err: '' });
    const d = makeDesktop({ config: { enabled: true }, runImpl, authorize: () => true });
    await throws(d.typeText('测试'), 'PRIVATE_CLIPBOARD_FAILED');
  });

  await check('滚动/拖拽：命令里带坐标与方向', async () => {
    const { calls, runImpl } = stub();
    const d = makeDesktop({ config: { enabled: true }, runImpl, authorize: () => true });
    const s = await d.scroll(10, 20, { direction: 'up', amount: 2 });
    eq([s.direction, s.amount], ['up', 2]);
    ok(calls[0].args.at(-1).includes('0x0800'), '滚轮事件');
    const g = await d.drag(1, 2, 300, 400);
    eq(g.to, [300, 400]);
    ok(calls[1].args.at(-1).includes('0x0002') && calls[1].args.at(-1).includes('0x0004'), '按下再抬起');
  });

  await check('列窗口：JSON 解析成 pid/process/title', async () => {
    const rows = [{ Id: 1, ProcessName: 'notepad', MainWindowTitle: '无标题 - 记事本' }];
    const { runImpl } = stub({ code: 0, out: JSON.stringify(rows), err: '' });
    const d = makeDesktop({ config: { enabled: true }, runImpl, authorize: () => true });
    const list = await d.listWindows();
    eq(list, [{ pid: 1, process: 'notepad', title: '无标题 - 记事本' }]);
  });

  await check('截图：返回路径与尺寸；没窗口时报错', async () => {
    const { runImpl } = stub({ code: 0, out: 'OK 800x600', err: '' });
    const d = makeDesktop({ config: { enabled: true }, runImpl, authorize: () => true });
    const r = await d.screenshot();
    ok(r.path.endsWith('.png') && r.size === '800x600', '应返回路径与尺寸');
    const bad = makeDesktop({ config: { enabled: true }, runImpl: stub({ code: 4, out: 'NO_WINDOW', err: '' }).runImpl, authorize: () => true });
    await throws(bad.screenshot(), 'SCREENSHOT_FAILED');
  });

  await check('授权门：authorize 拒绝时 PERMISSION_DENIED；关着时 DESKTOP_DISABLED', async () => {
    const deny = makeDesktop({ config: { enabled: true }, runImpl: stub().runImpl, authorize: () => ({ allowed: false, reason: '没授' }) });
    await throws(deny.click(1, 1), 'PERMISSION_DENIED');
    const off = makeDesktop({ config: { enabled: false }, runImpl: stub().runImpl, authorize: () => true });
    await throws(off.click(1, 1), 'DESKTOP_DISABLED');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
