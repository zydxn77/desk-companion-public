// 判断留痕 CLI（A-出口，2026-11-17）
//
//   node tools/cog-trace.mjs --claim c-trust-2 \
//     --step "检索用 c-trust-2 的原句：按 20% 缴税" \
//     --step "排除了 c-fr-2 的反驳：那条讲的是法国，范围不同" \
//     --conclusion "信托新规是征管补课，不是打土豪" --apply
//
// 为什么单独一条路：DS 的判断**不是**「资料观点」，不能写成 claim（那要人批），
// 也不能进记忆（那是她经历过的事）。判断是推理轨迹：用了哪几条、结论是什么、排除了什么。
// 默认只打印不落盘；带 --apply 才写 data/cognition/graph.jsonl 的 trace 行。
import path from 'node:path';
import { createCognitiveAdapter } from '../hub/core/cognition/index.js';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const arg = (f, d = '') => {
  const i = argv.indexOf(f);
  return i >= 0 ? (argv[i + 1] ?? d) : d;
};
const all = (f) => {
  const out = [];
  for (let i = 0; i < argv.length; i++) if (argv[i] === f && argv[i + 1] != null) out.push(argv[i + 1]);
  return out;
};

const claimId = arg('--claim');
const conclusion = arg('--conclusion');
const steps = all('--step');
if (!claimId || !conclusion || !steps.length) {
  console.error('用法：--claim <主张id> --conclusion "结论" --step "一步" [--step "两步"] [--apply] [--dir 数据目录]');
  process.exit(2);
}

const dataDir = path.resolve(arg('--dir', path.join(import.meta.dirname, '..', 'data')));
const cog = createCognitiveAdapter({ dataDir });
await cog.reload();

const claim = cog.listClaims().find((c) => c.id === claimId);
if (!claim) {
  console.error(`没有这条主张：${claimId}（轨迹要挂在已有的 claim 上）`);
  process.exit(1);
}
if (claim.invalidatedAt) {
  console.error(`这条主张已失效（${claim.invalidReason || '无原因'}），不能往上挂新判断`);
  process.exit(1);
}

const payload = {
  claimId,
  steps: steps.map((detail, i) => ({ step: `第${i + 1}步`, detail: String(detail).slice(0, 500) })),
  conclusion: String(conclusion).slice(0, 500),
};

if (!has('--apply')) {
  console.log(JSON.stringify({ written: false, note: '加 --apply 才写入 trace', ...payload }, null, 2));
  process.exit(0);
}

const trace = await cog.addTrace(payload);
console.log(JSON.stringify({ written: true, ...trace, health: cog.health() }, null, 2));
