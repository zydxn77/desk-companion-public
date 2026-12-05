// 会话摘要（六分区 + 跨会话继承）：借鉴 NagaAgent 的上下文压缩。
// 确定性纯函数单测 + 中枢链路装配断言（单 system、预算、purpose、会话过滤）。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSummary, formatSummaryBlock, shouldInherit, SECTIONS, SUMMARY_SYSTEM } from '../hub/core/session-summary/index.js';
import { createContextAssembler, DEFAULT_BUDGET } from '../hub/core/context/index.js';
import { PURPOSES, DEFAULT_MODEL_LIMITS, DEFAULT_DAILY_CAPS } from '../hub/model/policy.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

const results = [];
function check(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      const row = { ok: true, name };
      row.promise = r.then(() => {}, (err) => { row.ok = false; row.error = String(err?.stack ?? err); });
      results.push(row);
    } else results.push({ ok: true, name });
  } catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

check('六分区齐全，提示词只让模型填真实事实', () => {
  ok(SECTIONS.length === 6, '不是六分区');
  for (const s of ['关键事实', '用户偏好', '重要决定', '待办事项', '背景信息', '最近状态']) ok(SECTIONS.includes(s), `缺分区「${s}」`);
  ok(SUMMARY_SYSTEM.includes('不推测、不编造'), '提示词没要求不编造');
  for (const s of SECTIONS) ok(SUMMARY_SYSTEM.includes('## ' + s), `提示词缺标题 ${s}`);
});

check('parseSummary：三种标题格式都能解析，空分区留空', () => {
  const text = [
    '## 关键事实', '- 他叫阿锦', '- 养了只猫',
    '',
    '【用户偏好】', '喜欢喝咖啡',
    '',
    '待办事项：', '周五前交报告',
  ].join('\n');
  const p = parseSummary(text);
  ok(p['关键事实'].length === 2 && p['关键事实'][0] === '他叫阿锦', '## 标题解析失败');
  ok(p['用户偏好'][0] === '喜欢喝咖啡', '【】标题解析失败');
  ok(p['待办事项'][0] === '周五前交报告', '冒号标题解析失败');
  ok(p['重要决定'].length === 0, '空分区不该有内容');
});

check('parseSummary：没标题就整段塞进最近状态，不丢内容', () => {
  const p = parseSummary('他昨天说想去海边\n后来改主意了');
  ok(p['最近状态'].length === 2, '无标题正文没进最近状态');
  ok(p['最近状态'][0] === '他昨天说想去海边', '内容被改写');
  ok(parseSummary('')['最近状态'].length === 0, '空文本应有空对象');
});

check('formatSummaryBlock：空分区不输出、超长截断、带摘要标注', () => {
  const p = { '关键事实': ['A', 'B'], '用户偏好': [], '最近状态': ['C'] };
  const block = formatSummaryBlock(p);
  ok(block.includes('【关键事实】') && block.includes('- A'), '缺关键事实');
  ok(!block.includes('【用户偏好】'), '空分区被输出了');
  ok(block.includes('- C'), '缺最近状态');
  const long = { '关键事实': ['x'.repeat(200)] };
  ok(formatSummaryBlock(long, { maxChars: 60 }).length <= 60, '没截断到预算内');
});

check('shouldInherit：桌面可继承，QQ 群/未判/内部会话不继承', () => {
  ok(shouldInherit('desktop') === true, '桌面不该被拦');
  ok(shouldInherit('qq:private:123') === true, 'QQ 私聊不该被拦');
  ok(shouldInherit('qq:group:456') === false, 'QQ 群不该继承私有摘要');
  ok(shouldInherit('qq:private:9:unjudged') === false, '未判会话不该继承');
});

check('context 装配：summaryBlock 进预算、进输出、可被裁剪', () => {
  ok(DEFAULT_BUDGET.summaryTokens === 600, '缺摘要预算');
  const asm = createContextAssembler({
    getPersona: () => '你是一个人',
    getSummaryBlock: () => '【关键事实】\n- 阿锦养了猫',
  });
  return asm.collect({ session: 'desktop' }).then((out) => {
    ok(out.summaryBlock.includes('阿锦养了猫'), '摘要没进 collect 输出');
    ok(out.budget.usedTokens > 0, '摘要没计入预算');
  });
});

check('orchestrator：summaryBlock 并入唯一 system，不新开第二条', () => {
  const orch = read('hub/core/conversation/orchestrator.js');
  ok(/summaryBlock = ''/.test(orch), 'assemble 参数缺 summaryBlock');
  ok(/if \(summaryBlock\) sysParts\.push\(summaryBlock\)/.test(orch), '摘要没并入 sysParts');
  ok(/role: 'system', content: composeSystem\(sysParts\)/.test(orch), '不再是单 system 消息');
  const messages = [{ role: 'system', content: 'x' }];
  ok(messages.filter((m) => m.role === 'system').length === 1, '测试自身约束');
});

check('model policy：summary 是独立 purpose，有独立额度', () => {
  ok(PURPOSES.includes('summary'), 'summary 不在 purpose 白名单');
  ok(DEFAULT_MODEL_LIMITS.summary.maxOutputTokens > 0, 'summary 缺输出上限');
  ok(DEFAULT_DAILY_CAPS.summary > 0, 'summary 缺每日额度');
});

check('brain 适配器：摘要存储/生成/注入三处接线齐全', async () => {
  const brain = read('hub/adapters/brain/index.js');
  ok(/createSessionSummaries/.test(brain) && /this\._summaries = createSessionSummaries/.test(brain), '没建摘要存储');
  ok(/getSummaryBlock: async \(session\)/.test(brain), '没接注入 getter');
  ok(/async _maybeSummarize\(session\)/.test(brain), '没接生成触发');
  ok(/_maybeSummarize\(session\)\.catch/.test(brain), '生成没在回话后触发');
  ok(/summaryEvery/.test(brain) && /summaryEnabled/.test(brain), '缺配置开关');
  ok(/purpose: 'summary'/.test(brain), '摘要没走独立 purpose');
});

// 异步 check 支持：collect 那条返回 Promise，这里统一 await。
const pending = results.filter((r) => r.promise).map((r) => r.promise);
await Promise.all(pending);

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.error ? `\n    ${r.error.split('\n')[0]}` : ''}`);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
