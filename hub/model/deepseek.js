// DeepSeek Provider —— V2 T1.1
//
// 跟 OpenAI 兼容的差别只有一处：它有余额端点。余额查询属于供应商特例，
// 以前写在 brain 适配器里（还只对 api.deepseek.com 生效），现在跟着它走。

import OpenAICompatProvider from './openai.js';
import { drain } from '../core/http-drain.js';

export default class DeepSeekProvider extends OpenAICompatProvider {
  id = 'deepseek';
  supportsBalance = true;

  constructor(cfg = {}) {
    super({ baseUrl: 'https://api.deepseek.com', ...cfg });
    this.balanceUrl = String(cfg.balanceUrl ?? 'https://api.deepseek.com/user/balance');
  }

  // 查不到就返回 null（余额是状态显示，不是主链路；失败不该影响回话）
  async balance({ timeoutMs = 15000, signal } = {}) {
    if (!this.apiKey) return null;
    try {
      const res = await fetch(this.balanceUrl, {
        headers: { Authorization: `Bearer ${this.apiKey}`, Accept: 'application/json' },
        signal: AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(timeoutMs)]),
      });
      if (!res.ok) { await drain(res); return null; }
      const data = await res.json();
      const info = Array.isArray(data?.balance_infos) ? data.balance_infos[0] : null;
      const total = Number(info?.total_balance);
      if (!Number.isFinite(total)) return null;
      return { currency: info.currency === 'CNY' ? '¥' : (info.currency ?? ''), total };
    } catch {
      return null;
    }
  }
}
