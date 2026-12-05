// 外部节点健康探活：AstrBot / NapCat 不是中枢的适配器，但要在灵溪星图上当星体显示。
// 2026-12-01：用户提出「把 astrbot 和 napcat 做成星图星体」。星图只画 health.json 的
// adapters 字典里存在的东西，所以这里做两件事：
//   ① 纯 TCP 探活两个端口（NetCat 6099 / AstrBot 6199，watchdog 也用这俩判活）；
//   ② 把结果以 online/offline 合并进 adapters 字典，交给网关写 health.json。
// 不碰 registry（它们不是真适配器、不进菜单/动作/诊断），只借 health.json 这个只读出口。
//
// 纯函数 mergeExternalAdapters 单独导出供契约测试用；probePort 的 net 实现可注入。

import net from 'node:net';

// 默认端口。config.externalNodes 可覆盖（例如换了 NapCat 端口）。
export const DEFAULT_EXTERNAL_NODES = Object.freeze({
  astrbot: 6199, // AstrBot 侧 aiocqhttp 反向 WS 监听端口
  napcat: 6099,  // NapCat 侧 OneBot HTTP API 端口
});

// 只允许这几个键进 adapters，别把外部传入的任意键混进健康字典。
const ALLOWED = new Set(Object.keys(DEFAULT_EXTERNAL_NODES));

// 纯函数：把探活结果合并进适配器字典。statuses 里 true=online / false=offline / 其它=offline。
// 原字典不动；没有 statuses 时原样返回（浅拷贝）。
export function mergeExternalAdapters(adapters, statuses) {
  const out = { ...(adapters ?? {}) };
  for (const [name, ok] of Object.entries(statuses ?? {})) {
    if (ALLOWED.has(name)) out[name] = ok === true ? 'online' : 'offline';
  }
  return out;
}

// TCP 探活：连上即 online，超时/拒绝即 offline。netImpl 可注入以便测试。
export function probePort(port, timeoutMs = 700, netImpl = net) {
  return new Promise((resolve) => {
    const p = Number(port);
    if (!Number.isInteger(p) || p <= 0 || p > 65535) { resolve(false); return; }
    let settled = false;
    const sock = netImpl.createConnection({ host: '127.0.0.1', port: p });
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* 已关 */ }
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

// 探全部节点：返回 { astrbot: bool, napcat: bool }。probe 可注入。
export async function probeExternalNodes(nodes, probe = probePort) {
  const entries = await Promise.all(
    Object.entries(nodes ?? {}).map(async ([name, port]) => [name, await probe(port)])
  );
  return Object.fromEntries(entries);
}
