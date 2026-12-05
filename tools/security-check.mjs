// 安全证据：绑定、脱敏、认证（5.3 / 5.11 / 5.12）
// 认证部分真的打一次：无 bearer/无 token 必须被拒。
import { execFileSync } from 'node:child_process';
import { writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';

const ps = (cmd) => execFileSync('powershell.exe', ['-NoProfile', '-Command', cmd], { encoding: 'utf8' }).trim();
const json = JSON.parse(await readFile('config/hub.json', 'utf8'));

const ports = [8790, 8791, 8792, 6185, 6199, 6099];
const binds = {};
for (const p of ports) {
  const out = ps(`$c=Get-NetTCPConnection -LocalPort ${p} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if($c){$c.LocalAddress}else{''}`);
  binds[p] = out || null;
}
const missingPorts = ports.filter((p) => !binds[p]);

const diagText = execFileSync(process.execPath, ['tools/diag.mjs'], { encoding: 'utf8' });
const token = (await readFile('private/openai-token.txt', 'utf8')).trim();
const qqToken = (await readFile('private/qq-token.txt', 'utf8')).trim();

// —— 真认证探测 ——
const wsRejected = (url, headers = {}) => new Promise((resolve) => {
  let opened = false;
  const ws = new WebSocket(url, { headers });
  const done = (v) => { try { ws.close(); } catch { /* 已关 */ } resolve(v); };
  ws.on('open', () => { opened = true; setTimeout(() => done(false), 800); }); // 连上且没被踢 → 不安全
  ws.on('close', () => resolve(true));
  ws.on('error', () => resolve(true));
  setTimeout(() => done(!opened), 2500);
});

const openaiNoAuth = await (async () => {
  try {
    const r = await fetch('http://127.0.0.1:8791/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
      signal: AbortSignal.timeout(5000),
    });
    return r.status;
  } catch { return null; }
})();

const auth = {
  openaiNoAuthStatus: openaiNoAuth,
  openaiRequiresBearer: openaiNoAuth === 401,
  qqRejectsNoToken: await wsRejected('ws://127.0.0.1:8792'),
  hubRejectsBadToken: await wsRejected('ws://127.0.0.1:8790', { 'x-hub-token': 'wrong-token' }),
};

const report = {
  ts: new Date().toISOString(),
  binds,
  missingPorts,
  loopbackOnly: ports.filter((p) => binds[p] && /^(::|0\.0\.0\.0)$/.test(binds[p])),
  data: {
    workspaceData: path.resolve('data'),
    inOneDrive: path.resolve('data').toLowerCase().includes('onedrive'),
    shellUserData: path.join(process.env.APPDATA ?? '', 'desk-companion'),
    shellUserDataExists: existsSync(path.join(process.env.APPDATA ?? '', 'desk-companion')),
  },
  redact: {
    diagHasUsername: diagText.includes('<用户名>'),
    diagHasOpenaiToken: diagText.includes(token),
    diagHasQqToken: diagText.includes(qqToken),
    diagHasConfigSecrets: /lingxi-local|lingxi-qq/.test(diagText),
  },
  auth,
  configTokensInPlain: {
    openai: json.openai?.token ?? null,
    qq: json.adapters?.qq?.config?.token ?? null,
  },
};
report.ok = report.loopbackOnly.length === 0
  && missingPorts.length === 0
  && !report.redact.diagHasUsername
  && !report.redact.diagHasOpenaiToken
  && !report.redact.diagHasQqToken
  && !report.configTokensInPlain.openai
  && !report.configTokensInPlain.qq
  && auth.openaiRequiresBearer
  && auth.qqRejectsNoToken
  && auth.hubRejectsBadToken;

console.log(JSON.stringify(report, null, 2));
await writeFile(`docs/security-check-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(report, null, 2), 'utf8');
process.exit(report.ok ? 0 : 1);
