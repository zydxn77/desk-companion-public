// 灵溪装机 · 填 QQ 号/群号到 hub.json 模板（2026-12-02 最小版）
//
// 把 hub.template.json 里的 {{QQ号}} / {{群号}} 占位符换成对方的值，写到 config/hub.json。
// 路径占位不在这里处理——那是 relocate.mjs 的活，两步各自独立。
//
// 用法：
//   node installer/scripts/fill-config.mjs --dir D:\lingxi --qq 123456789 --group 987654321
//   node installer/scripts/fill-config.mjs --dir D:\lingxi --qq 123456789 --group '' --dry-run
//
// --group 留空 = 不进任何群，群策略保持 allow 但列表为空（她只私聊）。
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const arg = (k, d = '') => { const i = argv.indexOf(k); return i >= 0 ? (argv[i + 1] ?? '') : d; };
const ROOT = path.resolve(arg('--dir'));
const QQ = String(arg('--qq')).trim();
const GROUP = String(arg('--group')).trim();
const DRY = argv.includes('--dry-run');

if (!ROOT || !QQ) {
  console.error('用法：node fill-config.mjs --dir <项目目录> --qq <QQ号> [--group <群号>] [--dry-run]');
  process.exit(2);
}
if (!/^\d{5,12}$/.test(QQ)) { console.error('QQ 号要是 5–12 位数字'); process.exit(2); }
if (GROUP && !/^\d{5,12}$/.test(GROUP)) { console.error('群号要是 5–12 位数字，或者留空'); process.exit(2); }

const TPL = path.join(ROOT, 'installer/pack/config/hub.template.json');
if (!fs.existsSync(TPL)) { console.error(`找不到配置模板：${TPL}`); process.exit(2); }
let s = fs.readFileSync(TPL, 'utf8');
const qqSlots = (s.match(/{{QQ号}}/g) || []).length;
const groupSlots = (s.match(/{{群号}}/g) || []).length;
s = s.replace(/{{QQ号}}/g, QQ).replace(/{{群号}}/g, GROUP);

// 群号留空时，allowGroups / groups 数组会变成 [""]，要清成 []
if (!GROUP) {
  s = s.replace(/"allowGroups":\s*\[\s*""\s*\]/g, '"allowGroups": []');
  s = s.replace(/"groups":\s*\[\s*""\s*\]/g, '"groups": []');
}
JSON.parse(s);   // 填完必须还是合法 JSON，非法就别写

if (DRY) {
  console.log(`[dry-run] QQ ${qqSlots} 处、群号 ${groupSlots} 处；不写盘`);
  process.exit(0);
}
const dst = path.join(ROOT, 'config/hub.json');
fs.mkdirSync(path.dirname(dst), { recursive: true });
fs.writeFileSync(dst, s, 'utf8');
console.log(`RESULT config=ok qq=${QQ} group=${GROUP || '（不进群）'} qqSlots=${qqSlots} groupSlots=${groupSlots}`);
