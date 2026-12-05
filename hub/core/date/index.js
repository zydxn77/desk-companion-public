// X27：日期块 —— 今天/明天的阳历 + 星期 + 农历。
//
// 为什么单独一块：她以前不知道「明天农历几号」，因为上下文里只有阳历时间戳。
// 农历用 Node 自带的 Intl（-u-ca-chinese），不引数据表、不调外部服务。

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function lunarParts(date) {
  try {
    const fmt = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', { year: 'numeric', month: 'long', day: 'numeric' });
    const parts = fmt.formatToParts(date);
    const get = (t) => parts.find((p) => p.type === t)?.value ?? '';
    const year = get('year');        // 2026丙午年
    const month = get('month');      // 十月
    const day = Number(get('day'));  // 9
    if (!month || !Number.isFinite(day)) return '';
    const y = year.replace(/\d+/g, '').replace('年', '');   // 丙午
    return `${y ? y + '年' : ''}${month}${cnDay(day)}`;
  } catch {
    return '';
  }
}

function cnDay(n) {
  const names = ['', '初一', '初二', '初三', '初四', '初五', '初六', '初七', '初八', '初九', '初十',
    '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十',
    '廿一', '廿二', '廿三', '廿四', '廿五', '廿六', '廿七', '廿八', '廿九', '三十'];
  return names[n] ?? String(n);
}

function ymd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function hm(d) {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function dateLine(d) {
  const lunar = lunarParts(d);
  return `${ymd(d)} ${WEEK[d.getDay()]}${lunar ? `（农历${lunar}）` : ''}`;
}

/**
 * 今天/明天的日期块，带当前时分。
 * 2026-11-29：群里问「现在几点」，她以前只拿得到日期，答「我这边只有日期」——
 * 其实是真的没给。补上本机当前时分（本机时区），让她能直接报时。
 * maxChars 只是保险；加了时分后正常仍很短。
 */
export function buildDateBlock({ now = () => Date.now(), maxChars = 160 } = {}) {
  try {
    const t = new Date(now());
    const m = new Date(t.getTime() + 86400000);
    return `【日期】现在 ${hm(t)}（本机时间）；今天 ${dateLine(t)}；明天 ${dateLine(m)}。`.slice(0, maxChars);
  } catch {
    return '';
  }
}
