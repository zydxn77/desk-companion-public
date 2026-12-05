// Mock Provider —— V2 T1.1
//
// 不联网，回一句固定形状的话，用来验通路（和以前 brain 里的 mock 分支输出一致）。
// 保留它的意义：Core 的编排逻辑在没有任何网络的情况下也能端到端跑。

function lastUserText(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.role !== 'user') continue;
    const c = list[i].content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('');
  }
  return '';
}

export default class MockProvider {
  id = 'mock';
  supportsImages = false;
  supportsBalance = false;

  constructor(cfg = {}) {
    this.prefix = String(cfg.mockPrefix ?? '（mock）我听见了：');
    // 脚本化工具调用：[{ name, arguments, text? }]，用完即出队。
    // 只在测试/自检里配，生产 config 不写这个字段。
    this.mockToolCalls = Array.isArray(cfg.mockToolCalls) ? cfg.mockToolCalls.map((x) => ({ ...x })) : null;
  }

  async complete({ messages, tools } = {}) {
    const text = lastUserText(messages).slice(0, 40);
    // 可选：按配置吐一次工具调用，用来端到端验「原生 tool_calls → core 执行 → 回灌」
    // 不配就走老行为（回一句话），现有 mock 测试一个都不用改。
    const scripted = Array.isArray(this.mockToolCalls) && this.mockToolCalls.length ? this.mockToolCalls.shift() : null;
    if (scripted) {
      const name = String(scripted?.name ?? scripted?.id ?? '');
      const callId = String(scripted?.id ?? `call_mock_${Math.random().toString(36).slice(2, 10)}`);
      const args = scripted?.arguments ?? {};
      return {
        text: scripted?.text ?? '',
        toolCalls: name ? [{ id: callId, name, arguments: args }] : [],
        rawMessage: name ? {
          role: 'assistant', content: scripted?.text ?? null,
          tool_calls: [{ id: callId, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
        } : { role: 'assistant', content: scripted?.text ?? '' },
        usage: { totalTokens: 0 },
        model: 'mock',
      };
    }
    return {
      text: `${this.prefix}${text}`,
      toolCalls: [],
      rawMessage: { role: 'assistant', content: `${this.prefix}${text}` },
      usage: { totalTokens: 0 },
      model: 'mock',
    };
  }
}
