// 通过 NapCat WebUI API 热切 QQ 消息路由，不杀进程、QQ 不掉线。
// 用法：node napcat-switch.mjs astrbot|direct
import crypto from 'node:crypto';
import fs from 'node:fs';

const mode = process.argv[2] || 'astrbot';
const NAPCAT = 'http://127.0.0.1:6099';
const webui = JSON.parse(fs.readFileSync('I:/desk-companion/NapCat.Shell.Windows.Node/napcat/config/webui.json', 'utf8').replace(/^\uFEFF/, ''));
const hash = crypto.createHash('sha256').update(webui.token + '.napcat').digest('hex');

const login = await fetch(`${NAPCAT}/api/auth/login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ hash }),
}).then((r) => r.json());
if (login.code !== 0 || !login.data?.Credential) {
  console.log('登录失败:', JSON.stringify(login).slice(0, 200));
  process.exit(1);
}
const auth = { Authorization: `Bearer ${login.data.Credential}`, 'Content-Type': 'application/json' };

const cfgRes = await fetch(`${NAPCAT}/api/OB11Config/GetConfig`, {
  method: 'POST', headers: auth, body: JSON.stringify({}),
}).then((r) => r.json());
let cfg = JSON.parse(typeof cfgRes.data === 'string' ? cfgRes.data : JSON.stringify(cfgRes.data ?? {}));
for (const c of cfg.network?.websocketClients ?? []) {
  if (c.name === 'AstrBot') c.enable = mode === 'astrbot';      // 连 ws://127.0.0.1:6199/ws
  if (c.name === 'LingxiDirect') c.enable = mode !== 'astrbot'; // 连 ws://127.0.0.1:8792
}
const setRes = await fetch(`${NAPCAT}/api/OB11Config/SetConfig`, {
  method: 'POST', headers: auth, body: JSON.stringify({ config: JSON.stringify(cfg) }),
}).then((r) => r.json());
console.log(`切换 ${mode}:`, JSON.stringify(setRes).slice(0, 150),
  mode === 'astrbot' ? '(QQ → AstrBot 6199)' : '(QQ → 中枢直连 8792)');
