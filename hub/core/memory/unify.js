// 记忆归一（2026-11-29）：DSH 手写长期记忆 ⇄ 灵溪 memory.jsonl
//
// 真相源：JSONL（灵溪这边的三型记忆库）。markdown 是导出物，不是第二份真相。
//
// 边界（改动前先读）：
//   · DSH 的 ~/.dsh/memory/长期记忆.md 是**它在写的活文件**（AGENTS.md 明写「新增记忆写进那份」）。
//     灵溪绝不整份重写它 —— 只在文件末尾维护一个标记区，DSH 写的前面部分原样保留。
//   · 标记区必须有 begin/end 两行且独占一行；没有 begin 就当「还没导出过」，只追加不动前文。
//   · 导入是只读 + 幂等：把 md 的条目解析出来，按稳定 id 合并进 JSONL；已存在的 id 不重复写。
//   · 稳定 id 用内容指纹（section + 正文），同一条每次算出来一样 —— 重跑不会堆重复。
//   · 导出只写灵溪自己的条目（source=interaction/model/observation），DSH 手写条目不导出回它自己。
//   · 读不到 / 格式不对 → 返回空结果，不抛（记忆读不到不该拖垮启动）。
//
// 这不是「把宿主的散文拆成条目当另一份真相」（host.js 的旧边界）—— 这里写进来的条目
// 带 source='host' 与 evidence 指向 md 的节，是 JSONL 真相源的一部分，可被纠错/撤回/召回。

import { createHash } from 'node:crypto';

export const MARK_BEGIN = '<!-- lingxi:begin -->';
export const MARK_END = '<!-- lingxi:end -->';
export const EXPORT_TITLE = '## 桌面灵溪记的（她自己的，别手改）';
export const SOURCE_HOST = 'host';

// md 里这几节的条目是「人明确交代的」，导进 JSONL 时按 fact；其余按 event。
const FACT_SECTIONS = ['固定事实', '称呼与关系', '信用卡还款', '必记'];
// 纯运行笔记，不进她的记忆库（和 host.js 的 WANTED_SECTIONS 同一判断口径）
const SKIP_SECTIONS = ['长期项目（索引）', '已结论 · 别再重查', '边界', '元数据与私密边界', '变更记录'];

/** 稳定 id：section + 正文，去掉空白差异。同一条每次算出来一样。 */
export function stableId(section, text) {
  const seed = `${String(section ?? '').trim()}|${String(text ?? '').replace(/\s+/g, ' ').trim()}`;
  return `host_${createHash('sha256').update(seed).digest('hex').slice(0, 16)}`;
}

/** 解析 md 里的条目行：`- ` 开头；跳过 `> ` 说明行、缩进续行、空行。
 *  返回 [{ section, text, date?, id }]，按文件顺序。 */
export function parseHostEntries(md) {
  const lines = String(md ?? '').split(/\r?\n/);
  const out = [];
  let section = '';
  let inOwnBlock = false;
  for (const raw of lines) {
    // 灵溪导出块是「她自己的记忆」，不是 DSH 手写输入；跳过它，否则导出→导入→再导出会滚雪球。
    if (raw.trim() === MARK_BEGIN) { inOwnBlock = true; continue; }
    if (raw.trim() === MARK_END) { inOwnBlock = false; continue; }
    if (inOwnBlock) continue;
    const h = /^##\s+(.+?)\s*$/.exec(raw);
    if (h) { section = h[1].trim(); continue; }
    if (SKIP_SECTIONS.some((s) => section.startsWith(s))) continue;
    const m = /^-\s+(.+?)\s*$/.exec(raw);
    if (!m) continue;                       // 缩进续行、说明行、空行都不要
    let text = m[1].trim();
    if (!text || text.startsWith('>')) continue;
    const dm = /^\[(\d{4}-\d{2}-\d{2}|[^\]]+)\]\s*(.+)$/.exec(text);
    const date = dm ? dm[1] : null;
    if (dm) text = dm[2].trim();            // 去掉 [日期] 前缀，正文更干净
    if (!text) continue;
    out.push({ section, text, date, id: stableId(section, text) });
  }
  return out;
}

/** 条目 → JSONL 行（不写盘，交给调用方决定）。
 *  type：固定事实/称呼/还款 → fact，其余 → event。
 *  source='host'，evidence 指回 md 的节 —— 出处可追。 */
export function toMemoryRow(entry, { now = Date.now(), refPrefix = '' } = {}) {
  const type = FACT_SECTIONS.some((s) => String(entry.section ?? '').startsWith(s)) ? 'fact' : 'event';
  // refPrefix 只进 evidence（比如投递箱文件名），不进 stableId —— 跨 agent 同内容仍幂等去重。
  const suffix = refPrefix ? `（${refPrefix}）` : '';
  const evidence = [{ kind: 'host', ref: `${entry.section || '长期记忆'}${entry.date ? ` @${entry.date}` : ''}${suffix}` }];
  return {
    id: entry.id,
    type,
    text: String(entry.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 500),
    source: SOURCE_HOST,
    evidence,
    confidence: 0.9,
    importance: 0.6,
    status: 'active',
    createdAt: now,
    lastConfirmedAt: now,
    validUntil: null,
    revisions: [{ at: now, action: 'imported', by: 'unify:host' }],
  };
}

/** 从 md 解析出待导入条目，过滤掉 JSONL 里已存在的 id。
 *  existingIds 可以是 Set 或数组。返回 { rows, total, skipped }。 */
export function planImport(md, existingIds = [], { now = Date.now(), refPrefix = '' } = {}) {
  const have = existingIds instanceof Set ? existingIds : new Set(existingIds.map(String));
  const entries = parseHostEntries(md);
  const fresh = entries.filter((e) => !have.has(e.id));
  return {
    rows: fresh.map((e) => toMemoryRow(e, { now, refPrefix })),
    total: entries.length,
    skipped: entries.length - fresh.length,
  };
}

/** 把灵溪自己的记忆条目渲染成 md 标记区（含 begin/end 两行）。
 *  only 这些 source 会被导出：interaction / model / observation / web / daily / monthly。
 *  DSH 手写条目（source='host'）不导出 —— 它本来就在 md 里。 */
export function renderExportBlock(rows, { max = 60 } = {}) {
  const OWN = ['interaction', 'model', 'observation', 'web', 'daily', 'monthly'];
  const own = (Array.isArray(rows) ? rows : [])
    .filter((r) => r && r.status === 'active' && OWN.includes(r.source))
    .slice(-max);
  const lines = [MARK_BEGIN, EXPORT_TITLE, ''];
  for (const r of own) {
    const text = String(r.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (text) lines.push(`- ${text}`);
  }
  lines.push('', MARK_END);
  return lines.join('\n');
}

/** 把导出块写进 md：已有标记区就替换，没有就追加到末尾。
 *  返回 { text, appended }，调用方负责写盘（好备份）。 */
export function mergeExportBlock(md, block) {
  const raw = String(md ?? '');
  const lines = raw.split(/\r?\n/);
  const i = lines.findIndex((l) => l.trim() === MARK_BEGIN);
  const j = lines.findIndex((l) => l.trim() === MARK_END);
  if (i < 0) {
    if (!raw) return { text: `${block}\n`, appended: true };
    const prefix = raw.endsWith('\n') ? '\n' : '\n\n';
    return { text: `${raw}${prefix}${block}\n`, appended: true };
  }
  if (j < i || j < 0) throw new Error('长期记忆.md 的灵溪标记区缺 end，拒绝猜位置');
  const next = [...lines.slice(0, i), ...block.split('\n'), ...lines.slice(j + 1)];
  return { text: next.join('\n'), appended: false };
}

/** 只读抽掉导出块，用来核对「DSH 手写区」没被动过。 */
export function stripExportBlock(md) {
  const lines = String(md ?? '').split(/\r?\n/);
  const i = lines.findIndex((l) => l.trim() === MARK_BEGIN);
  const j = lines.findIndex((l) => l.trim() === MARK_END);
  if (i < 0) return String(md ?? '');
  if (j < i || j < 0) return String(md ?? '');
  // 把块前面那个分隔空行一起剥掉，才能还原原 md
  const from = i > 0 && lines[i - 1].trim() === '' ? i - 1 : i;
  return lines.slice(0, from).concat(lines.slice(j + 1)).join('\n');
}
