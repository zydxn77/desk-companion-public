// 本机小入口：别的程序（比如 DSH 插件）喊一声，桌面灵溪就响一下。
//
// 为什么单独开端口：中枢的 WS 是「单壳」的（§2.5.6），壳已经占着它，
// 外部没法再连。这个 HTTP 只收一条很小的 POST，绑 127.0.0.1，用中枢 token 校验。
//
//   POST /notify  { sound: 'ok' | 'ask' | 'alarm' | 'voice', text?: '...' }
//   header: x-desk-token: <中枢 token>
import http from 'node:http';

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

export async function startNotify({ port = 8763, token, bus, log, tts = null, game = null }) {
  const server = http.createServer(async (req, res) => {
    const url = req.url || '';
    if (req.method !== 'POST' || (!url.startsWith('/notify') && !url.startsWith('/game'))) {
      return sendJson(res, 404, { ok: false, error: 'not found' });
    }
    if (token && String(req.headers['x-desk-token'] ?? '') !== token) return sendJson(res, 401, { ok: false, error: 'bad token' });

    let raw = '';
    for await (const c of req) {
      raw += c;
      if (raw.length > 8 * 1024) { req.destroy(); return sendJson(res, 413, { ok: false, error: 'too large' }); }
    }
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { return sendJson(res, 400, { ok: false, error: 'bad json' }); }

    // /game：灵溪自己的游戏模式控制。复用同一个 token 和端口，不开新口。
    // 关键：这里只改「游戏态 + 语音进程」，绝不碰中枢进程——外部 kill 中枢会被壳记成崩溃，
    // 10 分钟内 5 次就熔断；而且新中枢启动预热又会把 9882 拉回来，等于白卸。
    if (url.startsWith('/game')) {
      if (!game) return sendJson(res, 503, { ok: false, error: '游戏模式控制未启用' });
      const action = String(body.action ?? '').trim();
      if (action === 'status') return sendJson(res, 200, { ok: true, game: game.status() });
      if (action === 'on') return sendJson(res, 200, { ok: true, game: await game.on() });
      if (action === 'off') {
        const st = game.off(); // warm 慢（要预热 50 条短语），后台做，别让 CLI 等满 300s
        return sendJson(res, 200, { ok: true, game: st, queued: 'warm' });
      }
      return sendJson(res, 400, { ok: false, error: 'action 只能是 on / off / status' });
    }

    // speak：让桌面灵溪把这句话合成出来再念（后台调 GSVI，慢，所以立刻回 200 再异步做）
    //
    // 2026-11-14 定的规矩：**同时给了 sound 和 speak 的，只放提示音，不念**。
    // 原因是 dsh-desk-sound 每条回复结束都发 {sound:'ok', speak:'<整段回复>'}，
    // 结果每次都在实时合成、念几十秒；他要的是「响一声预生成的椿」。
    // 只有只带 speak（不带 sound）的请求，才算「明确要念一句」。
    const speak = String(body.speak ?? '').trim();
    const soundIn = String(body.sound ?? '').trim();
    if (speak && tts && !soundIn) {
      sendJson(res, 200, { ok: true, queued: 'speak' });
      tts.synth(speak).then((r) => {
        if (!r.ok) return;
        bus.emitFromHub({
          type: 'notice',
          payload: { title: '灵溪', text: speak.slice(0, 60), level: 'info', playAudio: r.file, quiet: true },
        });
      }).catch(() => { /* 已经记过日志 */ });
      return;
    }

    const sound = soundIn || 'ok';
    const text = String(body.text ?? '').slice(0, 2000);
    try {
      bus.emitFromHub({
        type: 'notice',
        payload: {
          title: 'DSH',
          text: text || (sound === 'ask' ? '需要你确认' : '她回完了'),
          level: sound === 'ask' ? 'warn' : 'info',
          deskSound: sound,     // 壳认这个字段来放声音
          chat: !!text,         // 有正文就显示，没正文（只提示音）不进面板
          quiet: !text,         // 只响一声的，不占对话面板
        },
      });
    } catch (err) {
      log?.warn?.('notify', `广播失败：${String(err?.message ?? err)}`);
    }
    return sendJson(res, 200, { ok: true });
  });

  server.keepAliveTimeout = 5000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const actual = server.address().port;
  log?.info?.('notify', `通知入口已监听 127.0.0.1:${actual}`);
  return { port: actual, close: () => new Promise((r) => server.close(() => r())) };
}
