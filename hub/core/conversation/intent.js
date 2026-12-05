// 意图解析 —— V2 T1.3（Phase 2 的 Intent 层先长这么一小块）
//
// 模型可以「提出」要做的事，写法是回答最后单独一行 `[[run:工具id|参数1|参数2]]`。
// 这里只负责**认出来、拆开**；能不能做、谁授权、要不要确认，都不归它 ——
// 那是 ActionManager / Permission 的事（T2.1–T2.3、T3.2）。
//
// 拆出来之前这段正则埋在 `hub/adapters/brain/index.js` 里，
// 换适配器就得重抄一遍；现在是 core 的东西。
//
// 2026-11-20：加 JSON 形式 `[[run:file_write|{"path":"a.js","text":"x || y"}]]`。
// 位置参数切 `|` 的老路会把内容里的 `|` 当分隔符 —— 写代码必坏，所以带内容的工具改走 JSON。

const DIRECTIVE = /\[\[run:([^|\]]+)(?:\|([^\]]*))?\]\]/;

// 返回值：null（没有意图）或 { toolId, args, rest, raw, json }
//   rest = 去掉标记后的正文（原文保留首尾裁剪结果，调用方决定怎么用）
//   json = 传了 JSON 对象时原样带回（内容/路径里的空格与竖线都不动）
export function parseIntent(answer) {
  const text = String(answer ?? '');
  const m = DIRECTIVE.exec(text);
  if (!m) return null;
  const toolId = String(m[1] ?? '').trim();
  if (!toolId) return null;
  const body = String(m[2] ?? '');

  // JSON 形式：内容里有 `|`、有换行、首尾有空格都不会被拆坏
  if (/^\s*\{/.test(body)) {
    try {
      const obj = JSON.parse(body);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const args = Object.values(obj).map((v) => (typeof v === 'string' ? v : (v == null ? '' : String(v))));
        return { toolId, args, json: obj, rest: text.replace(m[0], '').trim(), raw: m[0] };
      }
    } catch { /* JSON 写坏了就退回按位置拆，下面会报参数不对 */ }
  }

  // 位置形式：**保留空位**。以前 filter(Boolean) 会把中间的空参数吃掉，
  // 后面的值整体前移（`desktop_scroll|500|700||3` 的 3 会掉到 direction 上）。
  // 空串交给契约层按「没给」处理（2026-11-21 异源复核 #2）。
  const body2 = String(body ?? '').trim();
  const args = body2 === '' ? [] : body.split('|').map((s) => s.trim());
  return { toolId, args, json: null, rest: text.replace(m[0], '').trim(), raw: m[0] };
}

// 只抹掉标记、不解析（发到 QQ 这类外部渠道前的兜底清洗用）
export function stripIntent(answer) {
  return String(answer ?? '').replace(new RegExp(DIRECTIVE.source, 'g'), ' ').replace(/[ \t]{2,}/g, ' ').trim();
}
