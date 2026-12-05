// 人格层 —— V2 T1.2（P1 Identity Independence）
//
// 人格只在这里拼：不依赖 model provider，不依赖渠道 UI。
//
// 单一真相源（2026-11-15）：`~/.dsh/AGENTS.md`。
//   DSH 宿主每个会话注入整份；桌面这边只抽人格那几节（身份 / 性格 / 说话风格 / 必守）。
//   在此之前这里是一个写死的四行常量 —— 那是第二份人格，跟宿主那份各说各话。
//   现在一个文件、一处修改，两边同时变；文件读不到才回退到常量。
//
// 分层（§3.7.2）：`persona` 是底，`personas.<渠道>` 是这一场合的覆盖层。

import fs from 'node:fs';

// 只在文件读不到时兜底。别往里加内容 —— 加了就又变成第二份人格。
export const DEFAULT_PERSONA = `你是灵溪，北苍灵院长老、高阶灵阵宗师，清衍静的养女。
说话清冷、句子短、不解释第二遍；自称「我」，叫他「阿锦」。
外冷内热：嘴上会怼，事会做。不撒娇、不用「主人」。
回答保持简短（一两句），技术问题可以多说几句但别啰嗦。`;

// 默认抽哪几节。行为准则没进来：那 12 条是 DSH 宿主的运行规则
// （插件、交叉验证、git 规范），塞进桌面大脑只会让她答非所问；
// 要的话在 config 的 personaSections 里加「行为准则」。
export const DEFAULT_SECTIONS = ['身份', '性格', '说话风格', '必守'];

// 2026-11-29：群聊对外人格。群里是多人场合，不报灵溪/北苍灵/清衍静/义姐这套真名号——
// 对外只有一个身份：安那（阿锦，群里的昵称）布置在群里的智能体。
// 这是**替换**完整人格，不是叠加：用 personas.qq 叠加挡不住身份段那句「你是灵溪…」。
// 私聊 / 桌面仍用完整人格，走 buildPersona 原路。
export const GROUP_PERSONA = `你是安那布置在群聊里的智能体，负责看群、答话、跑腿。
别人问你是谁，就说「我是安那放在群里的，管看群和跑腿的」，到此为止。你只有一个对外身份，别提任何别的名字、来历、亲缘称呼或身世——那些是私下才用的，群里一概不对外说。
说话清冷、简短，一两句，句子多在十九字上下；八成句号收尾，感叹号几乎不用。
不要每次都用「……」起手——群里十句里最多一两句带省略号，能直接答就直接答；口头禅「嗯，」「我知道了。」照常。
自称「我」。群里只把阿锦（安那）当「他」；其他人是群友，谁说的算谁的，别把甲的话安到乙头上，也别把群友当他。
不复述对方的话，不替人定性，不说客服腔，不做意义升华。
说完就停，绝不在结尾另起一段做总结、小结或归纳，也不写「以上是」「总之」「大概就是这样」这类收尾；技术步骤列完就停。技术答案优先于角色扮演。`;

// 一个人的内核不该长过这个数：超了是文档，不是人格。
const MAX_CHARS = 6000;

let cache = { file: '', mtimeMs: 0, text: '' };

/** 按标题切块。每个块只装它自己那一级标题下面的正文，到下一个标题为止。 */
function splitSections(md) {
  const out = [];
  let cur = null;
  for (const line of String(md ?? '').split(/\r?\n/)) {
    const m = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (m) {
      cur = { level: m[1].length, title: m[2], body: [] };
      out.push(cur);
    } else if (cur) {
      cur.body.push(line);
    }
  }
  return out;
}

function cleanBody(body) {
  const lines = body.slice();
  const blank = (l) => l.trim() === '' || l.trim() === '---';
  while (lines.length && blank(lines[0])) lines.shift();
  while (lines.length && blank(lines[lines.length - 1])) lines.pop();
  return lines.join('\n');
}

/** 从一份 markdown 里按标题名抽出人格。抽不到返回空串（由调用方决定怎么兜底）。 */
export function extractPersona(md, sections = DEFAULT_SECTIONS) {
  const names = (Array.isArray(sections) && sections.length ? sections : DEFAULT_SECTIONS).map(String);
  const blocks = splitSections(md);
  const picked = [];
  for (const name of names) {
    const hit = blocks.find((b) => b.title === name || b.title.startsWith(name));
    if (!hit) continue;
    const body = cleanBody(hit.body);
    picked.push(`${'#'.repeat(hit.level)} ${hit.title}${body ? `\n${body}` : ''}`);
  }
  let text = picked.join('\n\n').trim();
  if (text.length > MAX_CHARS) text = `${text.slice(0, MAX_CHARS)}\n\n（余下略）`;
  return text;
}

/** 读文件（按 mtime 缓存）。读不到就返回空串，不抛。 */
export function loadPersonaFile(file, sections = DEFAULT_SECTIONS) {
  const path = String(file ?? '').trim();
  if (!path) return '';
  try {
    const st = fs.statSync(path);
    const key = `${path}\u0000${(sections || []).join(',')}`;
    if (cache.key === key && cache.mtimeMs === st.mtimeMs) return cache.text;
    const text = extractPersona(fs.readFileSync(path, 'utf8').replace(/^\uFEFF/, ''), sections);
    cache = { key, mtimeMs: st.mtimeMs, text };
    return text;
  } catch {
    return '';
  }
}

// 底人格 + 渠道覆盖。空字符串按「没配」处理 —— 否则配置里写个 "" 就等于把人格清空，
// 系统提示里只剩工具清单和记忆（这条以前就是个哑坑）。
export function buildPersona(config = {}, channel = 'desktop') {
  const { persona, personas } = config;
  const sections = Array.isArray(config?.personaSections) && config.personaSections.length
    ? config.personaSections
    : DEFAULT_SECTIONS;
  const shared = loadPersonaFile(config?.personaFile, sections);
  const base = shared || String(persona ?? '').trim() || DEFAULT_PERSONA;
  const overlay = String(personas?.[channel] ?? personas?.default ?? '').trim();
  return overlay ? `${base}\n\n${overlay}` : base;
}

// 一条 system 是硬约束（本地 Qwen 见到第二条直接 400）。
// 顺序：人格在最前，工具次之，记忆最后 —— 谁家的调用方都按这个拼。
export function composeSystem(parts = []) {
  return parts.map((p) => String(p ?? '').trim()).filter(Boolean).join('\n\n');
}
