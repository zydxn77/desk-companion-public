// Provider 工厂 —— 按配置挑实现。
//
// 判据只有一条：driver 是 mock 就 mock；baseUrl 是 DeepSeek 就 DeepSeek（为余额）；
// 其余一律 OpenAI 兼容。Core 不关心这里选了谁，只要能 `complete()`。

import OpenAICompatProvider from './openai.js';
import DeepSeekProvider from './deepseek.js';
import MockProvider from './mock.js';
import { assertProvider } from '../ports/model-provider.js';

export function createProvider(cfg = {}) {
  const driver = String(cfg.driver ?? 'mock');
  if (driver === 'mock') return assertProvider(new MockProvider(cfg));
  if (/api\.deepseek\.com/.test(String(cfg.baseUrl ?? ''))) return assertProvider(new DeepSeekProvider(cfg));
  return assertProvider(new OpenAICompatProvider(cfg));
}

export { OpenAICompatProvider, DeepSeekProvider, MockProvider };
