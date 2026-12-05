// Goal 的「上下文块」—— V2 T4.4
//
// 目的：让她知道「他正在做什么」，但**不把 Goal 复制进记忆**。
// 这里只读 Goal 域（active/confirmed/paused），拼一小段给人看的话；不写任何存储。
//
// 为什么单独一个文件：T4.4 的验收就一句「上下文里能看到当前目标，但 Goal 不被复制成记忆」——
// 把「怎么念」固定在一处，才好用用例守住「只读」。

function fmtDate(ts) {
  try { return new Date(Number(ts)).toISOString().slice(0, 10); } catch { return ''; }
}

// 只念「已经确认过」的目标：PROPOSED 是她自己猜的，不该进上下文冒充他的计划
export function buildGoalBlock(goals = []) {
  const list = (Array.isArray(goals) ? goals : [])
    .filter((g) => g && ['CONFIRMED', 'ACTIVE', 'PAUSED'].includes(String(g.status)));
  if (!list.length) return '';
  const lines = list.slice(0, 5).map((g) => {
    const tags = [];
    tags.push(g.status === 'PAUSED' ? '已暂停' : '进行中');
    const p = Math.round((Number(g.progress) || 0) * 100);
    if (p > 0) tags.push(`进度 ${p}%`);
    if (g.dueAt) tags.push(`${fmtDate(g.dueAt)} 前`);
    const head = String(g.title ?? '').slice(0, 80);
    return `- ${head}（${tags.join('，')}）`;
  });
  return ['【他现在在做的事】', ...lines].join('\n');
}
