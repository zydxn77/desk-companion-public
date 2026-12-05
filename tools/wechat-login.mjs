// 微信 iLink 扫码登录（一次性运维工具，不是聊天功能）
//
// 用法：
//   node tools/wechat-login.mjs                 # 扫码，凭据写 data/wechat/credentials.json
//   node tools/wechat-login.mjs --status        # 看绑定状态，含完整微信用户 ID（填白名单用）
//   node tools/wechat-login.mjs --id            # 只打印机器人账号 ID（注意：白名单要填的是发消息的人，见 --status）
//   node tools/wechat-login.mjs --unbind        # 解绑并删除本地凭据
//   node tools/wechat-login.mjs --data DIR      # 指定 data 目录
//
// 流程与微信网页登录一致：拿二维码 → 微信扫 → 轮状态 → confirmed 落凭据。
// 凭据只写本地文件（0600），不打印 token 全值，不进日志/事件。

import path from 'node:path';
import { readFileSync } from 'node:fs';
import { IlinkTransport, QR, parseQrStatus, redirectBaseUrl, QR_SESSION_TTL_MS } from '../hub/adapters/wechat/ilink.js';
import { WechatStore } from '../hub/adapters/wechat/store.js';

const args = process.argv.slice(2);
const dataDir = args.includes('--data') ? String(args[args.indexOf('--data') + 1] ?? 'data') : 'data';
const credentialFile = path.resolve(process.cwd(), dataDir, 'wechat', 'credentials.json');
const statusOnly = args.includes('--status');
const idOnly = args.includes('--id');
const unbind = args.includes('--unbind');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readLogicQq() {
  try {
    const cfg = JSON.parse(readFileSyncConfig());
    return String(cfg?.adapters?.wechat?.config?.logicQq ?? '').trim();
  } catch { return ''; }
}

function readFileSyncConfig() {
  // 同步读只在 CLI 启动时做一次，避免异步层层传
  return readFileSync(path.resolve(process.cwd(), 'config', 'hub.json'), 'utf8');
}

// 缺陷 7：解绑/重登会改凭据文件。若中枢正在跑，它内存里的旧 state 会在下一次
// 落盘时把新 token 写回覆盖。所以写操作前先确认中枢没在跑，提示用户先停。
function hubRunning() {
  const runtime = path.resolve(process.cwd(), dataDir, 'runtime.json');
  try {
    const r = JSON.parse(readFileSync(runtime, 'utf8'));
    if (!r?.pid) return false;
    try { process.kill(Number(r.pid), 0); return true; } catch { return false; }
  } catch { return false; }
}
function requireHubStopped(op) {
  if (!hubRunning()) return;
  console.error(`微信 iLink：中枢正在运行，不能${op}。请先退出桌面灵溪（中枢会一起停），再跑本工具；否则新凭据会被运行中的旧状态覆盖。`);
  process.exit(1);
}

async function main() {
  const store = new WechatStore(credentialFile);
  await store.load();

  if (statusOnly || idOnly) {
    if (!store.hasCredentials()) {
      console.log(idOnly ? '' : '微信 iLink：未绑定');
      if (idOnly) process.exitCode = 1;
      return;
    }
    const c = store.credentials();
    // userId 只是白名单标识，不是密钥；完整打印，方便直接填 allowUsers
    if (idOnly) { console.log(String(c.userId)); return; }
    console.log(`微信 iLink：已绑定（account=${String(c.accountId).slice(0, 6)}…，逻辑 QQ ${readLogicQq() || '未设'}）`);
    const peers = store.state.peers ?? [];
    if (peers.length) {
      console.log('最近找过她的微信 ID（填进 allowUsers 才会回话）：');
      for (const p of peers.slice(-5)) console.log(`  ${p.id}`);
    } else {
      console.log('还没有收到过消息；先用微信给她发一条，再跑 --status 就能看到你的 ID');
    }
    return;
  }

  if (unbind) {
    requireHubStopped('解绑');
    await store.unbind();
    console.log('微信 iLink：已解绑，本地凭据已清除');
    return;
  }

  // 扫码会写新凭据：同样要求中枢先停，否则旧内存状态会把新 token 覆盖回去。
  requireHubStopped('重新扫码登录');
  const transport = new IlinkTransport({});
  const started = await transport.startQrLogin({});
  const deadline = Date.now() + QR_SESSION_TTL_MS;
  let verifyCode = '';
  let baseUrl = started.currentBaseUrl;

  console.log('请用微信扫这个二维码：');
  console.log(started.qrcodeUrl);
  console.log(`（二维码 ${Math.round(QR_SESSION_TTL_MS / 1000)} 秒内有效；confirm 后自动写凭据文件）`);
  // 二维码内容在终端里也打印：部分环境是 data URI / 短链，扫不出来时可直接看文本
  if (started.qrcode !== started.qrcodeUrl) console.log(`二维码标识：${started.qrcode.slice(0, 40)}…`);

  while (Date.now() < deadline) {
    await sleep(2000);
    let payload;
    try {
      payload = await transport.pollQrLogin({ baseUrl, qrcode: started.qrcode, verifyCode });
    } catch (err) {
      // 长轮询超时是常态（没人扫），继续等
      if (/abort|timeout/i.test(String(err?.message ?? err))) continue;
      throw err;
    }
    let result;
    try { result = parseQrStatus(payload); } catch (err) { console.log(`状态异常：${String(err?.message ?? err)}`); continue; }
    console.log(`  · ${result.message}`);
    if (result.status === QR.REDIRECT) {
      // 只接 https 裸 host，防被塞进奇怪地址
      baseUrl = redirectBaseUrl(result.redirectHost);
      continue;
    }
    if (result.status === QR.NEED_CODE) {
      // 非交互环境不能 readline（会挂死），通过 --verify 参数传入
      const idx = args.indexOf('--verify');
      verifyCode = idx >= 0 ? String(args[idx + 1] ?? '') : '';
      if (!verifyCode) console.log('  需要验证码：重跑并加 --verify 数字');
      continue;
    }
    if (result.status === QR.EXPIRED || result.status === QR.CODE_BLOCKED || result.status === QR.BOUND) {
      console.log('登录失败，请重新运行本工具');
      process.exitCode = 1;
      return;
    }
    if (result.status === QR.CONFIRMED) {
      await store.bind(result.credentials);
      console.log(`登录成功，凭据已写入 ${credentialFile}`);
      console.log('下一步：把 adapters.wechat.enabled 设为 true，然后重启灵溪');
      console.log('再用微信发一条消息，跑 node tools/wechat-login.mjs --status 拿到你的 ID，填进 allowUsers 后必须重启灵溪才生效（config 只在启动时读一次）');
      console.log('（白名单要填的是「发消息的人」，不是上面扫码账号的 ID）');
      return;
    }
  }
  console.log('二维码已过期，请重新运行');
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(`微信登录失败：${String(err?.stack ?? err)}`);
  process.exitCode = 1;
});
