// ModelProvider port —— V2 T1.1
//
// 这一层只定义「一次模型调用长什么样」，不含任何供应商细节。
// 四条约定（见 `docs/V2-任务分解.md` T1.1）：
//
//   1) 超时由 provider 自己兜（`timeoutMs`），不靠 Core 另掐一个计时器；
//   2) 取消走 `AbortSignal`，用户停生成时能真断；
//   3) 失败**只抛 `ProviderError`**，`kind` 限定在 KINDS 里 —— Core 只认这几类，
//      不认某家供应商的错误码文案；
//   4) 供应商特例（余额端点、图片降级重试）留在实现里，不许回流 Core。
//
// 形状：
//
//   complete({ messages, model, temperature, maxTokens, timeoutMs, signal })
//     → { text, usage: { totalTokens }, model }
//
//   messages 就是 OpenAI 的 messages 数组（system / user / assistant，
//   content 可以是字符串或 `[{type:'text'},{type:'image_url'}]`）。
//
// 流式（`chunk`）暂不做 —— 架构文档 §12 把「brain 流式输出」留在 V2 之后，
// 但 port 的形状要能容纳它：将来加 `stream()`，返回 async iterator，别改 `complete()`。

export const KINDS = Object.freeze({
  AUTH: 'auth',                       // 401/403：密钥不对、没权限
  RATE_LIMIT: 'rate_limit',           // 429：限流/欠费
  NETWORK: 'network',                 // 连不上、DNS、连接被重置
  MODEL_UNAVAILABLE: 'model_unavailable', // 5xx、模型不存在、模板 400
  ABORTED: 'aborted',                 // 调用方主动取消
  TIMEOUT: 'timeout',                 // 超时
  BAD_RESPONSE: 'bad_response',       // 200 但不是 JSON / 没有 choices
});

const RETRYABLE = new Set([KINDS.RATE_LIMIT, KINDS.NETWORK, KINDS.TIMEOUT]);

export class ProviderError extends Error {
  constructor(kind, message, extra = {}) {
    super(message);
    this.name = 'ProviderError';
    this.kind = kind;
    this.status = Number(extra.status ?? 0);
    // 能不能直接重试，由分类决定；供应商文案不参与判断
    this.retryable = extra.retryable ?? RETRYABLE.has(kind);
    this.detail = extra.detail ? String(extra.detail).slice(0, 400) : '';
    if (extra.cause) this.cause = extra.cause;
  }

  toJSON() {
    return { name: 'ProviderError', kind: this.kind, status: this.status, retryable: this.retryable, message: this.message };
  }
}

export function classifyStatus(status) {
  const s = Number(status) || 0;
  if (s === 401 || s === 403) return KINDS.AUTH;
  if (s === 429) return KINDS.RATE_LIMIT;
  if (s >= 500) return KINDS.MODEL_UNAVAILABLE;
  if (s >= 400) return KINDS.MODEL_UNAVAILABLE; // 400/404/415：请求本身不合模型要求
  return KINDS.BAD_RESPONSE;
}

// 外部取消 + 超时合成一个 signal；同时能分辨是谁触发的
export function makeSignal(timeoutMs = 120000, outer = null) {
  const timeout = AbortSignal.timeout(Math.max(1, Number(timeoutMs) || 1));
  const signal = outer ? AbortSignal.any([outer, timeout]) : timeout;
  return {
    signal,
    timedOut: () => timeout.aborted,
    callerAborted: () => Boolean(outer?.aborted),
  };
}

// fetch 抛出来的东西 → ProviderError（区分超时 / 主动取消 / 网络）
export function toProviderError(err, { timedOut, callerAborted } = {}) {
  if (err instanceof ProviderError) return err;
  // 先看错误本身的种类，再看两个 flag。
  // 反过来的话：超时触发后调用方紧接着做清理性 abort（两者都置位），会误判成 ABORTED，
  // 而真相是 TimeoutError。
  if (err?.name === 'TimeoutError') return new ProviderError(KINDS.TIMEOUT, '模型超时没回', { cause: err });
  if (err?.name === 'AbortError') {
    if (timedOut?.() && !callerAborted?.()) return new ProviderError(KINDS.TIMEOUT, '模型超时没回', { cause: err });
    return new ProviderError(KINDS.ABORTED, '调用方取消了这次生成', { cause: err });
  }
  if (callerAborted?.()) return new ProviderError(KINDS.ABORTED, '调用方取消了这次生成', { cause: err });
  if (timedOut?.()) return new ProviderError(KINDS.TIMEOUT, '模型超时没回', { cause: err });
  return new ProviderError(KINDS.NETWORK, `连不上模型服务：${String(err?.message ?? err)}`, { cause: err });
}

// —— 原生工具调用（2026-11-24）——
//
// 老协议：工具清单塞进 system，模型输出 `[[run:id|a|b]]` 文本标记，core 解析。
// 新协议：tools 字段随请求下发，模型回 message.tool_calls（结构化），core 直接执行。
// 两条路并存：模型/端点不支持 tools 时自动退回文本标记，老对话历史不用改。
//
// 形状（与 OpenAI 兼容）：
//   toolSpec  = { id, label, desc, danger, input? }   // ctx.tools() 的条目，或契约
//   tools     = [{ type:'function', function:{ name, description, parameters } }]
//   toolCalls = [{ id, name, arguments:{} }]         // arguments 已 JSON.parse

// 把内部工具清单转成 OpenAI tools 数组。
// 参数形状优先取 CONTRACTS[id].input（B6 已定义的 13 个能力），没有就给一个自由对象
// （exec 白名单工具没有契约，不能因为它没契约就不让模型调）。
export function normalizeToolSpecs(specs, contractInput = null) {
  if (!Array.isArray(specs) || !specs.length) return [];
  const out = [];
  const seen = new Set();
  for (const s of specs) {
    const name = String(s?.id ?? s?.name ?? '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const desc = [s?.label, s?.desc ?? s?.description, s?.danger ? '危险操作，需要人确认' : '']
      .filter(Boolean).join('：').slice(0, 500);
    const schema = contractInput?.(name) ?? s?.input ?? { type: 'object', properties: {} };
    out.push({
      type: 'function',
      function: {
        name,
        description: desc || name,
        parameters: schema && typeof schema === 'object' ? schema : { type: 'object', properties: {} },
      },
    });
  }
  return out;
}

// 从 provider 拿到的原始 message.tool_calls → 本项目的统一形状。
// 解析失败的那条只记 error、不当整轮失败：模型偶尔会把 arguments 写成字符串里的字符串。
export function extractToolCalls(rawCalls) {
  if (!Array.isArray(rawCalls)) return [];
  const out = [];
  for (const c of rawCalls) {
    if (!c || c.type !== 'function') continue;
    const name = String(c?.function?.name ?? '').trim();
    if (!name) continue;
    let args = {};
    let error = null;
    const raw = c?.function?.arguments;
    if (raw == null || raw === '') args = {};
    else if (typeof raw === 'object') args = raw;
    else {
      try {
        const parsed = JSON.parse(String(raw));
        args = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed };
      } catch (err) {
        error = `参数不是合法 JSON：${String(err?.message ?? err)}`;
      }
    }
    out.push({ id: String(c?.id ?? ''), name, arguments: args, ...(error ? { error } : {}) });
  }
  return out;
}

// 模型偶尔把工具名写错大小写（DeepSeek / 本地小模型常见：echo → Echo、memory_add → MEMORY_ADD）。
// 只做「大小写不敏感地唯一命中已有工具」的改写；认不出来的一律原样交给执行层（它会明确回「没这个工具」，
// 比擅自猜一个工具去执行安全）。空名在 extractToolCalls 已经丢掉了，这里不再兜。
//
// allowedNames 是 ctx.tools() 的 id 集合；两个工具仅差大小写时视为歧义，跳过不猜。
export function repairToolCallNames(calls, allowedNames) {
  if (!Array.isArray(calls) || !calls.length) return [];
  const allowed = Array.isArray(allowedNames) ? allowedNames : [];
  if (!allowed.length) return calls;

  const byLower = new Map();
  for (const raw of allowed) {
    const name = String(raw?.id ?? raw?.name ?? raw ?? '').trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (byLower.has(key) && byLower.get(key) !== name) byLower.set(key, null); // 歧义
    else if (!byLower.has(key)) byLower.set(key, name);
  }

  return calls.map((c) => {
    const name = String(c?.name ?? '').trim();
    if (!name) return c;
    const canonical = byLower.get(name.toLowerCase());
    if (!canonical || canonical === name) return c;
    return { ...c, name: canonical };
  });
}

// 实现必须长这样；启动时查一遍，别等第一次对话才发现少方法
export function assertProvider(p) {
  const need = ['complete'];
  for (const k of need) {
    if (typeof p?.[k] !== 'function') throw new Error(`ModelProvider 缺方法 ${k}`);
  }
  if (!p.id) throw new Error('ModelProvider 缺 id');
  return p;
}
