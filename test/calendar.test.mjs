// X26：ICS 只读日历
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseIcs, makeCalendar } from '../hub/core/calendar/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const ICS = `BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
DTSTART;TZID=Asia/Shanghai:20261117T090000
DTEND;TZID=Asia/Shanghai:20261117T100000
SUMMARY:周会
LOCATION:三楼
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20261117
SUMMARY:交房租
END:VEVENT
BEGIN:VEVENT
DTSTART;TZID=Asia/Shanghai:20261116T213000
DTEND;TZID=Asia/Shanghai:20261116T220000
SUMMARY:健身
RRULE:FREQ=DAILY;COUNT=5
END:VEVENT
END:VCALENDAR
`;

await check('解析：单次 / 全天 / 重复', async () => {
  const evs = parseIcs(ICS);
  eq(evs.length, 3, '事件数');
  ok(evs.some((e) => e.summary === '周会'), '应有周会');
  const allDay = evs.find((e) => e.summary === '交房租');
  ok(allDay.allDay, '交房租应是全天');
});

await check('上下文：今天/明天，重复展开', async () => {
  const now = () => new Date(2026, 10, 17, 8, 0, 0).getTime();
  const dir = await mkdtemp(path.join(tmpdir(), 'ics-'));
  try {
    const file = path.join(dir, 'calendar.ics');
    await writeFile(file, ICS, 'utf8');
    const cal = makeCalendar({ config: { sources: [{ name: '测试', path: file }], lookaheadDays: 2 }, now });
    const block = await cal.contextBlock();
    ok(block.includes('今天的日程'), '应有今天');
    ok(block.includes('周会'), '今天应有周会');
    ok(block.includes('交房租'), '今天应有全天事件');
    ok(block.includes('健身'), '重复事件应出现');
    ok(!block.includes('undefined'), '不应有 undefined');
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

await check('没有文件：空字符串，不报错', async () => {
  const cal = makeCalendar({ config: { sources: [{ name: '空', path: path.join(tmpdir(), 'nope-' + Date.now() + '.ics') }] } });
  eq(await cal.contextBlock(), '');
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
