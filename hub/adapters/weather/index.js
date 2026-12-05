// hub/adapters/weather —— 天气感知（只读）
//
// 只做一件事：定时把「现在 / 今天 / 明天 / 后天」拉回来，发成 metric 进状态缓存。
//
// 它**不判断、不说话、不写盘**：
//   · 要不要提醒你带伞 —— 那是 life / brain 的事，不是适配器的；
//   · 不落任何文件（所以不欠 B1 统一 writer 的债）；
//   · 不弹 notice（弹了就变成它自己插嘴）。
//
// 出网只有一处：wttr.in。T8.0 的统一出网闸还没做，所以这里自己守三条：
//   单域名、超时（config.timeoutMs）、最小轮询间隔（configSchema 卡 10 分钟）。
//
// 已知限制：wttr 是免费源，偶尔抖；中文只有图标级，文案由 CODE_ZH 翻。

import { drain } from '../../core/http-drain.js';

const HOST = 'https://wttr.in';

// wttr 的 weatherCode → 中文。只收常见的，认不出就退回原文。
const CODE_ZH = {
  113: '晴', 116: '多云', 119: '阴', 122: '阴', 143: '雾', 149: '霾',
  176: '零星小雨', 179: '零星小雪', 182: '雨夹雪', 185: '冻雨',
  200: '雷阵雨', 248: '雾', 260: '雾',
  263: '毛毛雨', 266: '小雨', 281: '冻毛毛雨', 284: '冻雨',
  293: '小雨', 296: '小雨', 299: '中雨', 302: '中雨',
  305: '大雨', 308: '大雨', 311: '暴雨', 314: '暴雨',
  317: '冻雨', 320: '雨夹雪',
  323: '小雪', 326: '小雪', 329: '中雪', 332: '中雪', 335: '大雪', 338: '大雪',
  350: '冰粒', 353: '阵雨', 356: '中阵雨', 359: '暴雨',
  362: '阵雪', 365: '阵雪', 368: '小雪', 371: '大雪',
  374: '冰粒', 377: '冰粒',
  386: '雷阵雨', 389: '强雷阵雨', 392: '雷雪', 395: '强雷雪',
};

const zh = (code, fallback) => CODE_ZH[Number(code)] ?? (String(fallback ?? '').trim() || '—');

/** 从 wttr 的 j1 JSON 里算出要用的那几个数。纯函数，方便单测。 */
export function summarize(json, now = Date.now()) {
  const days = json?.weather;
  if (!Array.isArray(days) || days.length === 0) throw new Error('wttr 返回里没有 weather 数组');
  const cur = json.current_condition?.[0] ?? {};
  const [today, tomorrow, dayafter] = days;

  // wttr 的 hourly[].time 是「当天第几分钟」×60 的秒数写法：0 / 300 / 600 …
  const hourMs = (h) => {
    const raw = String(h?.time ?? '0').padStart(3, '0');
    return (Number(raw.slice(0, raw.length - 2)) || 0) * 3600 * 1000;
  };
  const dayStart = today?.date ? new Date(`${today.date}T00:00:00+08:00`).getTime() : now;
  const at = (h) => dayStart + hourMs(h);

  const maxRainNext12h = Math.max(
    0,
    ...(today?.hourly ?? [])
      .filter((h) => at(h) >= now - 3600 * 1000 && at(h) <= now + 12 * 3600 * 1000)
      .map((h) => Number(h.chanceofrain) || 0),
  );

  const day = (d) => {
    if (!d) return null;
    const rain = Math.max(0, ...(d.hourly ?? []).map((h) => Number(h.chanceofrain) || 0));
    const wet = Math.max(0, ...(d.hourly ?? []).map((h) => Number(h.precipMM) || 0));
    // 取一天里「有降水」的那个时段来描述；没有降水就取正午前后
    const flag = (d.hourly ?? []).find((h) => Number(h.precipMM) > 0)
      ?? d.hourly?.find((h) => String(h.time) === '1200')
      ?? d.hourly?.[0];
    return {
      date: d.date,
      low: Number(d.mintempC),
      high: Number(d.maxtempC),
      rain,
      wet,
      desc: zh(flag?.weatherCode, flag?.weatherDesc?.[0]?.value),
    };
  };

  return {
    nowTemp: Number(cur.temp_C),
    feels: Number(cur.FeelsLikeC),
    humidity: Number(cur.humidity),
    windKmph: Number(cur.windspeedKmph),
    windDir: cur.winddir16Point ?? '',
    nowDesc: zh(cur.weatherCode, cur.weatherDesc?.[0]?.value),
    rainNext12h: maxRainNext12h,
    today: day(today),
    tomorrow: day(tomorrow),
    dayafter: day(dayafter),
    observedAt: cur.observation_time ?? '',
  };
}

const line = (d) => (d ? `${d.low}~${d.high}°C ${d.desc}` : '—');

// 模块级：动作「刷新天气」要能立刻跑一次
let runNow = null;

export default {
  apiVersion: 1,
  id: 'weather',
  // 只感知：不给 exec、不读私聊事件、不碰目标
  capabilities: [],
  origin: 'hub',
  configSchema: {
    type: 'object',
    properties: {
      city: { type: 'string', default: 'Hengyang' },
      // 10 分钟是下限：免费源别按秒刷
      pollMs: { type: 'integer', minimum: 600000, default: 1800000 },
      timeoutMs: { type: 'integer', minimum: 3000, default: 15000 },
    },
  },
  actions: [{ id: 'weather.refresh', label: '刷新天气' }],
  // 2026-11-24：天气两项从盘上撤掉（数据照常采集，模型问天气还能答），盘位留给常用功能
  menu: [],

  async start(ctx) {
    const cfg = ctx.config ?? {};
    let timer = null;

    const metric = (id, label, value, unit = '', level = 'ok', repairable = false) => {
      try {
        ctx.emit({
          type: 'metric',
          payload: {
            id, label, value, unit, level,
            ...(repairable ? { fix: 'weather.refresh', fixLabel: '刷新' } : {}),
          },
        });
      } catch (err) {
        ctx.log('warn', `metric ${id} 发不出去：${String(err?.message ?? err)}`);
      }
    };

    const fetchOnce = async () => {
      const started = Date.now();
      const url = `${HOST}/${encodeURIComponent(String(cfg.city ?? 'Hengyang'))}?format=j1`;
      try {
        const res = await fetch(url, {
          signal: AbortSignal.timeout(Number(cfg.timeoutMs) || 15000),
          headers: { 'user-agent': 'desk-companion/weather' },
        });
        if (!res.ok) { await drain(res); throw new Error(`HTTP ${res.status}`); }
        const s = summarize(await res.json());

        metric('env.weather.now', '天气', `${s.nowDesc} ${s.nowTemp}°C（体感 ${s.feels}°C，湿度 ${s.humidity}%）`);
        metric('env.weather.today', '今天', line(s.today));
        metric('env.weather.tomorrow', '明天', line(s.tomorrow), '', (s.tomorrow?.rain ?? 0) >= 50 ? 'warn' : 'ok');
        metric('env.weather.dayafter', '后天', line(s.dayafter));
        metric('env.weather.rain', '今日降水概率', s.rainNext12h, '%', s.rainNext12h >= 50 ? 'warn' : 'ok');
        metric('weather.state', '天气源', '在线', '', 'ok');
        ctx.log('info', `${cfg.city} 天气已更新（${Date.now() - started}ms）`, {
          now: s.nowTemp, rain12h: s.rainNext12h, tomorrow: line(s.tomorrow),
        });
        return true;
      } catch (err) {
        // 失败不抛：适配器还在，只是这盏灯变红，可点「刷新」
        metric('weather.state', '天气源', '拉取失败', '', 'bad', true);
        ctx.log('warn', `天气拉取失败：${String(err?.message ?? err)}`);
        return false;
      }
    };

    runNow = fetchOnce;
    // 不 await：拉一次可能要好几秒（wttr 实测 0.9–3.2s，网络差时超时），
    // 卡在这里会让「适配器已上线」晚到，信息卡上一片空白。
    // 失败也不要等 30 分钟才重试 —— 先按 30s/60s/120s 补三次，成功了再交给轮询。
    let retries = 0;
    const attempt = async () => {
      const ok = await fetchOnce();
      if (!ok && retries < 3) {
        retries += 1;
        ctx.log('warn', `天气 30/60/120 秒后重试（第 ${retries} 次）`);
        setTimeout(attempt, 30000 * retries);
      }
    };
    attempt();
    timer = setInterval(() => { attempt(); }, Number(cfg.pollMs) || 1800000);
    ctx.signal?.addEventListener?.('abort', () => clearInterval(timer), { once: true });
  },

  async stop() {
    runNow = null;
  },

  async onAction(action) {
    if (action?.id !== 'weather.refresh') throw new Error(`weather 不认识动作 ${action?.id}`);
    if (!runNow) throw new Error('weather 还没启动');
    await runNow();
    return { ok: true };
  },
};
