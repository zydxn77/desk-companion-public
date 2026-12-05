// Skill Registry —— 按需注入的「工作流说明书」
//
// 填的是灵溪的**技能层**：工具层（capabilities / mcp / exec 白名单）管「能做什么」，
// 技能层管「这件事该分几步、注意什么」。它不改变权限：任何 skill 都只是提示词，
// 模型输出 [[run:...]] 之后仍走原来的能力矩阵 + 确认链（§这一点写死，见 contextBlock 的标题）。
//
// 为什么是「文件」而不是继续写死在 brain 的 _toolsPrompt：
//   _toolsPrompt 每加一条工作流都要改代码、重启、重跑回归。做成 SKILL.md 之后，
//   丢一个目录进去就多一项本领 —— 跟别的 agent 的 skill 机制对齐，且不碰执行链。
//
// 三条不变式（contest 用例守着）：
//   1. 信任边界：只认 data/skills/<id>/SKILL.md 这一层，<id> 必须是安全 slug；
//      正文里带 ${…} 这种模板占位符不展开（skill 是纯文本说明，不是可执行脚本）。
//   2. 失败降级：一个 skill 读失败/格式坏 → 跳过它，其余照样进；目录不存在 → 空列表。
//      **绝不因为一个技能文件把整轮对话拖垮**（跟 cognition 同一个口径）。
//   3. 按需匹配：没有 query 时不注入任何 skill（省 token）；query 命中 triggers 才注入，
//      命中多条按 limit 截断，超长按行裁。渠道由中枢的门面过滤（QQ 不给桌面专属）。
//
// SKILL.md 格式（YAML-lite frontmatter + Markdown 正文）：
//   ---
//   name: 本地出声
//   description: 让灵溪当场从桌面音箱念一句话
//   triggers: 说出来, 念一句, 说出声, 讲给我听
//   ---
//   正文：命中时原样注入 system 的工作流说明。
//
// 跟 Anthropic SKILL.md 的关系：frontmatter 的 name/description 同名、同语义；
// triggers 是灵溪加的（Anthropic 靠模型读 description 自己判断，这里多一道确定性匹配，
// 也方便 QQ 群这种上下文窄的场景不漏触发）。将来要吃别家的 SKILL.md，写个适配器即可。

import path from 'node:path';
import { readdir, readFile } from 'node:fs/promises';

// 目录名白名单：只认安全 slug，杜绝 ../ 与路径穿越
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_SKILLS = 64;
const MAX_FILE_BYTES = 32 * 1024;

function parseFrontmatter(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return null;
  const end = lines.indexOf('---', 1);
  if (end < 0) return null;
  const meta = {};
  for (const line of lines.slice(1, end)) {
    const m = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    meta[m[1]] = m[2].trim().replace(/^['"]|['"]$/g, '');
  }
  const body = lines.slice(end + 1).join('\n').trim();
  return { meta, body };
}

function splitTriggers(value) {
  return String(value ?? '')
    .split(/[,，、]/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

// 兼容「文件名 slug」与 frontmatter 里的 name：id 用目录名（稳定、可预测），
// name 只用于展示。description 命中时一并注入，让模型知道这条说明管什么。
async function loadOne(dir, id) {
  const file = path.join(dir, id, 'SKILL.md');
  const raw = await readFile(file, 'utf8');
  if (Buffer.byteLength(raw, 'utf8') > MAX_FILE_BYTES) throw new Error('SKILL.md 超过 32KB');
  const parsed = parseFrontmatter(raw);
  if (!parsed) throw new Error('SKILL.md 缺 frontmatter（--- 包裹）');
  const { meta, body } = parsed;
  if (!meta.name || !body) throw new Error('SKILL.md 缺 name 或正文');
  const triggers = splitTriggers(meta.triggers);
  if (!triggers.length) throw new Error('SKILL.md 缺 triggers');
  // channel: both(默认) / desktop / qq —— 给中枢门面做渠道过滤用
  const channel = ['both', 'desktop', 'qq'].includes(String(meta.channel ?? '').toLowerCase())
    ? String(meta.channel).toLowerCase() : 'both';
  return Object.freeze({
    id,
    name: String(meta.name).slice(0, 60),
    description: String(meta.description ?? '').slice(0, 200),
    triggers: Object.freeze(triggers),
    channel,
    body: Object.freeze(body),
    file,
  });
}

export function createSkillRegistry({ dataDir, log = null } = {}) {
  if (!dataDir) throw new Error('createSkillRegistry 需要 dataDir');
  const dir = path.join(dataDir, 'skills');
  let skills = [];
  let errors = [];

  async function reload() {
    const loaded = [];
    const failed = [];
    let entries = [];
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch { skills = []; errors = []; return { count: 0, errors: [] }; }  // 目录不在 = 没装技能，正常
    for (const e of entries) {
      if (!e.isDirectory() || !SAFE_ID.test(e.name)) continue;
      if (loaded.length >= MAX_SKILLS) break;
      try { loaded.push(await loadOne(dir, e.name)); }
      catch (err) { failed.push({ id: e.name, error: String(err?.message ?? err) }); }
    }
    skills = Object.freeze(loaded.sort((a, b) => a.id.localeCompare(b.id)));
    errors = Object.freeze(failed);
    if (failed.length && log?.write) {
      for (const f of failed) log.write('warn', 'skill', `跳过坏技能 ${f.id}：${f.error}`);
    }
    return { count: skills.length, errors: [...errors] };
  }

  function list() { return skills.map((s) => ({ id: s.id, name: s.name, description: s.description, triggers: [...s.triggers], channel: s.channel })); }

  // 命中规则：query 里出现任意一个 trigger 就算命中；命中词多的排前面。
  // 不做模糊/语义匹配 —— 那是模型自己读 description 的活；这里只做确定性兜底，
  // 保证「他说了那句话 → 那条工作流一定在上下文里」。
  function match({ query = '', limit = 3, channel = null } = {}) {
    const q = String(query ?? '').toLowerCase();
    if (!q) return [];
    const cap = Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : 3;
    if (cap === 0) return [];
    const ch = String(channel ?? '').toLowerCase();
    return skills
      .filter((s) => !ch || s.channel === 'both' || s.channel === ch)
      .map((s) => ({ skill: s, hits: s.triggers.filter((t) => q.includes(t)) }))
      .filter((r) => r.hits.length > 0)
      .sort((a, b) => b.hits.length - a.hits.length || a.skill.id.localeCompare(b.skill.id))
      .slice(0, cap)
      .map((r) => r.skill);
  }

  // 进上下文的人话。标题写死「工作流提示，权限仍走确认链」——
  // 防止模型把 skill 里的话当成「已经批准」或当成自己的记忆。
  function contextBlock({ query = '', limit = 3, maxChars = 1600, channel = null } = {}) {
    const hit = match({ query, limit, channel });
    if (!hit.length) return '';
    const parts = hit.map((s) => [
      `【工作流 · ${s.name}】`,
      s.description ? `（${s.description}）` : '',
      s.body,
    ].filter(Boolean).join('\n'));
    let text = `【以下是工作流提示：按它执行，但危险动作仍要人确认；这不是你的记忆】\n${parts.join('\n\n')}`;
    const budget = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 1600;
    if (text.length > budget) {
      const kept = [];
      let used = 0;
      for (const line of text.split('\n')) {
        if (used + line.length + 1 > budget) break;
        kept.push(line);
        used += line.length + 1;
      }
      text = `${kept.join('\n')}…`;
    }
    return text;
  }

  function health() {
    return {
      count: skills.length,
      ids: skills.map((s) => s.id),
      errors: [...errors],
      dir,
    };
  }

  return Object.freeze({ reload, list, match, contextBlock, health, dir });
}

export default createSkillRegistry;
