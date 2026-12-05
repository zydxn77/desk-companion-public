// 执行适配器 —— 让她能在这台机器上跑工具（架构 §13.29）
//
// ⚠️ 这是全项目最危险的模块，所以只做**白名单工具**，不做自由 shell：
//   - 只认 config.tools 里列出的 id；参数只做简单替换（{arg1}…），不透传任意命令拼接；
//   - `danger: true` 的工具**不能**被模型直接调起：brain 会先问人，人回「确认」才执行；
//   - 输出截断（默认 2000 字），超时杀进程树；
//   - 不做常驻：每次调用起一个子进程，跑完就退。

import { spawn } from 'node:child_process';

const DEFAULT_TIMEOUT = 30_000;
const MAX_OUT = 2000;

export default {
  apiVersion: 1,
  id: 'exec',
  configSchema: {
    type: 'object',
    properties: {
      allowedCwdPrefixes: { type: 'array', items: { type: 'string' }, default: [] },  // 空 = 不限制前缀
      tools: {
        type: 'array',
        default: [],
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', minLength: 1 },
            label: { type: 'string' },
            cmd: { type: 'string', minLength: 1 },
            args: { type: 'array', items: { type: 'string' }, default: [] },
            cwd: { type: 'string' },
            danger: { type: 'boolean', default: false },
            argPattern: { type: 'string', default: '' },   // 参数必须匹配这个正则（有占位符时必填）
            allowAnyArgs: { type: 'boolean', default: false },  // 明确声明「这个工具就是要收任意参数」
            timeoutMs: { type: 'integer', minimum: 1000, default: DEFAULT_TIMEOUT },
            desc: { type: 'string' },
          },
          required: ['id', 'cmd'],
          additionalProperties: false,
        },
      },
    },
    additionalProperties: false,
  },

  actions: [
    {
      id: 'exec.run',
      label: '执行一个白名单工具',
      danger: true,   // 手动执行也走确认
      payloadSchema: {
        type: 'object',
        properties: { tool: { type: 'string', minLength: 1 }, args: { type: 'array', items: { type: 'string' } } },
        required: ['tool'],
        additionalProperties: false,
      },
    },
  ],
  menu: [],

  _ctx: null,
  _cfg: null,

  async start(ctx) {
    this._ctx = ctx;
    this._cfg = { tools: [] };
    this._cfg = { ...this._cfg, ...(ctx.config ?? {}) };
    const bad = [];
    for (const t of this._cfg.tools) {
      const hasPlaceholder = (t.args ?? []).some((x) => /\{arg\d+\}/.test(String(x)));
      if (hasPlaceholder && !t.argPattern && !t.allowAnyArgs) bad.push(t.id);
    }
    if (bad.length) {
      ctx.log('warn', `这些工具没有参数模式，已禁用：${bad.join(', ')}`);
      this._cfg.tools = this._cfg.tools.filter((t) => !bad.includes(t.id));
    }
    ctx.log('info', `执行适配器已启动（白名单工具 ${this._cfg.tools.length} 个）`);
  },

  async stop() { this._ctx = null; },

  async onAction(action, ctx) {
    if (action.id !== 'exec.run') throw new Error(`不认识的动作 ${action.id}`);
    const r = await this.runTool(action.payload?.tool, action.payload?.args ?? []);
    if (!r.ok) throw new Error(r.error ?? `退出码 ${r.code}`);
    return r;
  },

  // 给别的适配器（brain）看的工具清单
  listTools() {
    return (this._cfg?.tools ?? []).map((t) => ({ id: t.id, label: t.label ?? t.id, danger: !!t.danger, desc: t.desc ?? '' }));
  },

  // 真正执行；只认白名单
  async runTool(toolId, args = []) {
    const tool = (this._cfg?.tools ?? []).find((t) => t.id === toolId);
    if (!tool) return { ok: false, error: `没有这个工具：${toolId}` };

    // cwd 校验：必须存在；配了 allowedCwdPrefixes 就必须落在前缀里
    if (tool.cwd) {
      const fsx = await import('node:fs');
      if (!fsx.existsSync(tool.cwd)) return { ok: false, error: '工具的工作目录不存在' };
      const prefixes = this._cfg.allowedCwdPrefixes ?? [];
      if (prefixes.length && !prefixes.some((p) => String(tool.cwd).toLowerCase().startsWith(String(p).toLowerCase()))) {
        return { ok: false, error: '工具的工作目录不在允许范围内' };
      }
    }
    const extra = (args ?? []).map(String);
    // Gate 5：工具可声明参数模式，不匹配就不执行（挡路径穿越/命令拼接）
    if (extra.length && !tool.argPattern && !tool.allowAnyArgs) {
      return { ok: false, error: '这个工具没有声明参数模式，拒绝带参数调用' };
    }
    if (tool.argPattern) {
      const joined = extra.join(' ');
      let re;
      try { re = new RegExp(tool.argPattern); } catch { return { ok: false, error: 'argPattern 配置错了' }; }
      if (!re.test(joined)) return { ok: false, error: '参数不符合该工具允许的模式' };
    }
    const argv = (tool.args ?? []).map((a) => String(a).replace(/\{arg(\d+)\}/g, (_, i) => String(args[Number(i) - 1] ?? '')));

    return await new Promise((resolve) => {
      let done = false;
      const finish = (r) => { if (!done) { done = true; resolve(r); } };

      let child;
      try {
        child = spawn(tool.cmd, [...argv, ...extra], {
          cwd: tool.cwd || undefined,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (e) {
        return finish({ ok: false, error: String(e?.message ?? e) });
      }

      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* 已退 */ }
        finish({ ok: false, error: '超时' });
      }, tool.timeoutMs ?? DEFAULT_TIMEOUT);

      // 中文 Windows 的 powershell/cmd 默认按 GBK 输出，硬按 UTF-8 解会得到一串 ◆。
      // 所以先攒 Buffer，再试 UTF-8；出现替换符就退回 GBK。分块跨字符也不会被截坏。
      const chunks = [];
      const errChunks = [];
      let bytes = 0;
      const BUF_CAP = 256 * 1024;   // 只留够截断的料，别让一个刷屏的进程吃光内存
      const push = (list, c) => {
        if (bytes >= BUF_CAP) return;
        bytes += c.length;
        list.push(c);
      };
      const decode = (list) => {
        const buf = Buffer.concat(list);
        const utf8 = buf.toString('utf8');
        if (!utf8.includes('\uFFFD')) return utf8;
        try { return new TextDecoder('gbk', { fatal: false }).decode(buf); } catch { return utf8; }
      };
      child.stdout.on('data', (c) => push(chunks, c));
      child.stderr.on('data', (c) => push(errChunks, c));
      child.on('error', (e) => { clearTimeout(timer); finish({ ok: false, error: String(e?.message ?? e) }); });
      child.on('exit', (code) => {
        clearTimeout(timer);
        const out = decode(chunks);
        const err = decode(errChunks);
        finish({ ok: code === 0, code, stdout: out.slice(0, MAX_OUT), stderr: err.slice(0, MAX_OUT) });
      });
    });
  },
};
