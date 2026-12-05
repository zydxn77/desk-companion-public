// 看日历读到了什么：node tools/calendar.mjs [--days 3] [--file 路径]
import { readFileSync } from 'node:fs';
import { makeCalendar } from '../hub/core/calendar/index.js';

const args = process.argv.slice(2);
const flag = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};

const cfg = JSON.parse(readFileSync('config/hub.json', 'utf8'));
const calendarCfg = { ...(cfg.calendar ?? {}) };
if (flag('file')) calendarCfg.sources = [{ name: '命令行指定', path: flag('file') }];
calendarCfg.lookaheadDays = Number(flag('days', calendarCfg.lookaheadDays ?? 2));

const cal = makeCalendar({ config: calendarCfg, log: { info: (s, m) => console.log(`[${s}]`, m), warn: (s, m) => console.warn(`[${s}]`, m) } });
const evs = await cal.upcoming();
if (!evs.length) console.log('（没有读到日程：看 config.calendar.sources 里的文件在不在）');
else for (const e of evs) {
  const d = e.start;
  const t = e.allDay ? '全天' : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  console.log(`${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')} ${t}  ${e.summary ?? '(无标题)'}${e.location ? ` @ ${e.location}` : ''}`);
}
console.log('\n--- 进上下文的样子 ---\n' + (await cal.contextBlock()));
