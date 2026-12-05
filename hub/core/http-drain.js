// fetch 响应体消费工具 —— 防 Node 22 undici 的 Parser.finish 断言崩溃。
//
// 背景（2026-11-28 实测）：fetch 在响应头到达时就 resolve，body 还在流里。
// 如果调用方只看 res.ok / res.status 就直接 return 或 throw，body 没被读完，
// undici 会 pause 解析器；对端一关连接就在 Parser.finish 抛 assert(!this.paused)。
// 这是未捕获异常，中枢的 uncaughtException 处理器只能 exit(1) 让壳重启 ——
// 日志里 14:03 / 15:50 / 20:30 三次中枢崩溃都是这个。
//
// 用法：任何「不打算完整读 body」的分支，先 `await drain(res)`。
// 纯函数、吞掉所有读错（响应体已经没用了，读失败也不该再抛）。

/** 把响应体读到结束；失败也不抛。幂等：读过的 res 再调一次也不会出错。 */
export async function drain(res) {
  if (!res) return;
  try {
    if (res.bodyUsed) {
      // bodyUsed 只表示开始读过；流没读完仍可能产生 paused 状态，
      // 但 Node 的 fetch 没有公开的「读完了吗」判断，重复读会抛，直接吞掉即可。
      return;
    }
    if (typeof res.arrayBuffer === 'function') await res.arrayBuffer();
    else if (typeof res.text === 'function') await res.text();
    else if (res.body?.cancel) await res.body.cancel();
  } catch { /* 响应体已经不要了 */ }
}

/** 读 JSON 并自动消费；非 ok 也读 msg，绝不留下半截 body。 */
export async function readJson(res) {
  if (!res) return null;
  try {
    const text = await res.text();
    try { return text ? JSON.parse(text) : null; } catch { return null; }
  } catch { return null; }
}
