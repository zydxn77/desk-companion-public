// OpenAI 兼容 Provider —— V2 T1.1
//
// DeepSeek / Ollama / LM Studio / vLLM / 任何 OpenAI 兼容端点都走这里。
// 供应商特例放子类（见 `deepseek.js`）。

import {
  KINDS, ProviderError, classifyStatus, makeSignal, toProviderError, extractToolCalls,
} from '../ports/model-provider.js';
import { drain } from '../core/http-drain.js';

function asText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('');
}

function hasImages(messages) {
  return Array.isArray(messages) && messages.some((m) => Array.isArray(m?.content)
    && m.content.some((p) => p?.type === 'image_url'));
}

// 把带图的 user 消息降回纯文本（模型不吃图时重试一次用）
function textOnly(messages) {
  return messages.map((m) => (Array.isArray(m?.content)
    ? { ...m, content: asText(m.content) }
    : m));
}

export default class OpenAICompatProvider {
  id = 'openai';
  supportsImages = true;
  supportsBalance = false;

  constructor(cfg = {}) {
    this.baseUrl = String(cfg.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
    this.model = String(cfg.model ?? '');
    this.apiKey = String(cfg.apiKey ?? '');
  }

  get url() { return `${this.baseUrl}/chat/completions`; }

  get headers() {
    const h = { 'Content-Type': 'application/json' };
    if (this.apiKey) h.Authorization = `Bearer ${this.apiKey}`;
    return h;
  }

  _body({ messages, model, temperature, maxTokens, tools }) {
    return {
      model: model ?? this.model,
      messages,
      temperature,
      stream: false,
      // 原生工具调用：only 传了非空 tools 才带这个字段 —— 老端点见到陌生的 tools 会 400
      ...(Array.isArray(tools) && tools.length ? { tools, tool_choice: 'auto' } : {}),
      // 本地 thinking 型模型必须给上限，否则它能把整个 timeout 烧在思考上
      ...(Number(maxTokens) > 0 ? { max_tokens: Number(maxTokens) } : {}),
    };
  }

  // 一次请求 + 一次重试共用一个 signal：这样「响应体读到一半超时/被取消」也能判对（见 complete）
  async _post(body, s) {
    try {
      return await fetch(this.url, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(body),
        signal: s.signal,
      });
    } catch (err) {
      throw toProviderError(err, s);
    }
  }

  async complete({ messages, model, temperature, maxTokens, tools, timeoutMs = 120000, signal } = {}) {
    const s = makeSignal(timeoutMs, signal);
    let res = await this._post(this._body({ messages, model, temperature, maxTokens, tools }), s);

    // 模型不吃图（400/415）：退回纯文本重试一次，别让整轮对话失败。
    // 2026-11-28：重试前必须读完旧响应体，否则 undici 在连接关闭时抛
    // assert(!this.paused) 未捕获异常，直接把中枢打崩（日志里 3 次）。
    if (!res.ok && hasImages(messages) && (res.status === 400 || res.status === 415)) {
      await drain(res);
      res = await this._post(this._body({ messages: textOnly(messages), model, temperature, maxTokens, tools }), s);
    }

    // 端点不认 tools（400 / 404 / 422）：去掉 tools 再试一次。
    // 这是兼容路线的关键 —— 不支持原生调用的本地小模型照样能用文本标记那条老路。
    if (!res.ok && Array.isArray(tools) && tools.length && (res.status === 400 || res.status === 404 || res.status === 422)) {
      await drain(res);
      res = await this._post(this._body({ messages, model, temperature, maxTokens }), s);
    }

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new ProviderError(classifyStatus(res.status), `模型返回 ${res.status} ${detail.slice(0, 200)}`, {
        status: res.status,
        detail,
      });
    }

    let data;
    try {
      data = await res.json();
    } catch (err) {
      // fetch 只在 headers 到了就 resolve；读 body 时超时/取消也会在这里抛，
      // 不能一律当「坏响应」——那是「模型没回 JSON」，这是「回了一半断了」。
      if (s.timedOut() || s.callerAborted() || err?.name === 'AbortError' || err?.name === 'TimeoutError') {
        throw toProviderError(err, s);
      }
      throw new ProviderError(KINDS.BAD_RESPONSE, '模型回的不是 JSON', { cause: err });
    }
    if (!data || !Array.isArray(data.choices)) {
      throw new ProviderError(KINDS.BAD_RESPONSE, '模型回的结构不对（没有 choices）', { detail: JSON.stringify(data).slice(0, 200) });
    }

    const msg = data?.choices?.[0]?.message ?? {};
    const toolCalls = extractToolCalls(msg?.tool_calls);
    return {
      text: String(msg?.content ?? '').trim(),
      // 没有 tool_calls 时给 []（不是 undefined），调用方不用到处判空
      toolCalls,
      // 原始 message 留给回灌：OpenAI 协议要求 assistant 消息带完整的 tool_calls
      // （含 id/type/function.arguments 原文），不能拿归一化后的对象重新拼。
      rawMessage: msg,
      usage: { totalTokens: Number(data?.usage?.total_tokens ?? 0) },
      model: String(data?.model ?? model ?? this.model ?? ''),
    };
  }

  // X8：流式（SSE）。onDelta 每来一段就回调一次；返回最终全文与用量。
  // 用途：本地小模型首字要快 —— 不流式的话，界面在整段生成完之前一直是空的。
  async stream({ messages, model, temperature, maxTokens, timeoutMs = 120000, signal } = {}, onDelta = null) {
    const s = makeSignal(timeoutMs, signal);
    const res = await this._post({ ...this._body({ messages, model, temperature, maxTokens }), stream: true }, s);
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new ProviderError(classifyStatus(res.status), `模型返回 ${res.status} ${detail.slice(0, 200)}`, { status: res.status, detail });
    }
    if (!res.body) throw new ProviderError(KINDS.BAD_RESPONSE, '流式响应没有 body');

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let text = '';
    let usage = 0;
    let first = true;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          let j;
          try { j = JSON.parse(payload); } catch { continue; }
          const delta = String(j?.choices?.[0]?.delta?.content ?? j?.choices?.[0]?.text ?? '');
          if (j?.usage?.total_tokens) usage = Number(j.usage.total_tokens) || usage;
          if (!delta) continue;
          text += delta;
          if (first) { first = false; onDelta?.({ delta, text, first: true }); }
          else onDelta?.({ delta, text, first: false });
        }
      }
    } catch (err) {
      if (s.timedOut() || s.callerAborted() || err?.name === 'AbortError' || err?.name === 'TimeoutError') {
        throw toProviderError(err, s);
      }
      throw new ProviderError(KINDS.BAD_RESPONSE, '流式响应读了一半断了', { cause: err });
    }
    return { text: text.trim(), usage: { totalTokens: usage }, model: String(model ?? this.model ?? '') };
  }
}
