// 任务信箱（2026-11-21）：桌面灵溪把活交给 DSH 那边，走文件，不走进程
//
// 为什么是文件：DSH 不是常驻进程，她起不了它、也不该拿它的权限；写信箱只追加事实，
// 我下次开会话时读走执行。这样每一步都能查，也不会出现「她悄悄跑了一堆命令」。
//
// 目录：data/mailbox/  一条一个 json，处理完由 DSH 侧删掉或移进 done/。

import { mkdir, writeFile, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX_TEXT = 2000;

export function createMailbox({ dir, log = () => {} } = {}) {
  const root = path.resolve(String(dir ?? 'data/mailbox'));

  async function send({ text, urgent = false, due = '' } = {}) {
    const body = String(text ?? '').replace(/\s+$/g, '').slice(0, MAX_TEXT);
    if (!body.trim()) throw new Error('任务不能是空的');
    await mkdir(root, { recursive: true });
    const item = {
      id: randomUUID(),
      text: body,
      urgent: !!urgent,
      due: String(due ?? '').slice(0, 32),
      ts: Date.now(),
      from: 'desk-lingxi',
      state: 'pending',
    };
    const file = path.join(root, `task-${item.ts}-${item.id.slice(0, 8)}.json`);
    await writeFile(file, JSON.stringify(item, null, 2), 'utf8');
    return { ok: true, id: item.id, file };
  }

  async function list() {
    try {
      const names = (await readdir(root)).filter((f) => /^task-.*\.json$/.test(f)).sort();
      const out = [];
      for (const n of names) {
        try {
          const raw = JSON.parse(await readFile(path.join(root, n), 'utf8'));
          out.push({ ...raw, file: n });
        } catch { /* 坏文件跳过 */ }
      }
      return out;
    } catch {
      return [];
    }
  }

  return { dir: root, send, list };
}

export default createMailbox;
