// TTS 朗读文本归一化 —— 「数字/英文念不出来」的统一前置处理（2026-12-06）
//
// 起因：GSVI/GSV-Lite 的中文音色遇到阿拉伯数字、英文缩写时，要么跳过，
//       要么念成奇怪的字母；自动朗读的 speakable() 还会因为中文比例不够，
//       把「HP 还有 30%，BOSS 要放大招了」这类句子整句丢掉。
//
// 做什么：只改「送去合成的文字」，不改气泡/历史里显示的原文。
//   - 数字 → 中文读法：250→二百五十、30%→百分之三十、12:30→十二点三十
//   - 英文 → 游戏/常用词表优先，其余按字母中文名拼读，保证声母能发出来
//   - 全角数字/字母先折成半角，避免模型直接跳过
//
// 不做什么：不翻译长句、不改人格、不碰网络、不写文件；纯函数，可单测。

const CN_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
const SMALL_UNITS = ['', '十', '百', '千'];
const BIG_UNITS = ['', '万', '亿', '兆'];

const LETTER_NAMES = {
  A: '诶', B: '比', C: '西', D: '迪', E: '伊', F: '艾弗', G: '吉',
  H: '艾尺', I: '爱', J: '杰', K: '开', L: '艾勒', M: '艾姆', N: '恩',
  O: '哦', P: '批', Q: '丘', R: '阿尔', S: '艾斯', T: '提', U: '优',
  V: '维', W: '达不溜', X: '艾克斯', Y: '歪', Z: '贼德',
};

// 命中即换成「玩家实际会念出来的中文」。长词先于短词，避免 deepseek 被拆成 deep+seek。
const TERMS = new Map(Object.entries({
  maplestory: '冒险岛', deepseek: '深度求索', chatgpt: '查特吉批踢',
  openai: '欧普艾', gemini: '杰米尼', claude: '克劳德',
  gsv: '吉艾斯维', lite: '莱特', live2d: '直播二弟',
  tts: '替替艾斯', asr: '艾斯阿尔', llm: '大模型', api: '诶批艾',
  ui: '优艾', ai: '人工智能', fps: '帧率', ok: '欧克',
  hello: '哈喽', hi: '嗨', yes: '耶斯', no: '诺',
  boss: '波斯', buff: '巴夫', debuff: '德巴夫', aoe: '阿欧伊',
  dps: '迪皮艾斯', pvp: '匹威皮', pve: '匹威伊', mvp: '艾姆维皮',
  gg: '吉吉', lv: '等级', level: '等级', exp: '经验',
  atk: '攻击', def: '防御', spd: '速度', crit: '暴击',
  hp: '血量', mp: '蓝量', mana: '魔法值', cd: '冷却',
  v: '维', x: '艾克斯',
}));

function sayDigits(digits) {
  return String(digits ?? '').split('').map((d) => CN_DIGITS[Number(d)] ?? d).join('');
}

function saySmall(n) {
  const value = Math.max(0, Math.floor(Number(n) || 0));
  if (value === 0) return '零';
  if (value < 10) return CN_DIGITS[value];
  let out = '';
  let pendingZero = false;
  for (let i = 3; i >= 0; i -= 1) {
    const d = Math.floor(value / (10 ** i)) % 10;
    if (d) {
      if (pendingZero && out) out += '零';
      out += `${CN_DIGITS[d]}${SMALL_UNITS[i]}`;
      pendingZero = false;
    } else if (out) {
      pendingZero = true;
    }
  }
  return out.replace(/^一十/, '十');
}

function sayInteger(n) {
  const value = Math.floor(Number(n) || 0);
  if (value < 10000) return saySmall(value);
  const groups = [];
  let rest = value;
  while (rest > 0) {
    groups.unshift(rest % 10000);
    rest = Math.floor(rest / 10000);
  }
  let out = '';
  for (let i = 0; i < groups.length; i += 1) {
    const g = groups[i];
    const unit = BIG_UNITS[groups.length - 1 - i] ?? '';
    if (g === 0) {
      if (out && !out.endsWith('零')) out += '零';
      continue;
    }
    if (out && g < 1000 && !out.endsWith('零')) out += '零';
    out += `${saySmall(g)}${unit}`;
  }
  return out.replace(/零+$/, '');
}

function sayNumberToken(raw) {
  const src = String(raw ?? '').replace(/,/g, '');
  const negative = src.startsWith('-');
  const body = src.replace(/^[+-]/, '');
  if (/^\d+$/.test(body)) {
    // 年份和长编号按位念；日常数量按数值念。
    const spoken = /^(?:19|20)\d{2}$/.test(body) || body.length >= 5
      ? sayDigits(body)
      : sayInteger(Number(body));
    return `${negative ? '负' : ''}${spoken}`;
  }
  if (/^\d+\.\d+$/.test(body)) {
    const [int, frac] = body.split('.');
    return `${negative ? '负' : ''}${sayInteger(Number(int) || 0)}点${sayDigits(frac)}`;
  }
  return sayDigits(body.replace(/\D/g, '')) || body;
}

function sayClock(hour, minute, second) {
  const h = sayInteger(Number(hour));
  if (second === undefined) {
    const m = Number(minute);
    if (m === 0) return `${h}点整`;
    const spokenMinute = m < 10 ? `零${CN_DIGITS[m]}` : sayInteger(m);
    return `${h}点${spokenMinute}`;
  }
  const m = Number(minute);
  const s = Number(second);
  const spokenMinute = m < 10 ? `零${CN_DIGITS[m]}` : sayInteger(m);
  const spokenSecond = s < 10 ? `零${CN_DIGITS[s]}` : sayInteger(s);
  return `${h}点${spokenMinute}分${spokenSecond}秒`;
}

function spellLatin(word) {
  return [...word].map((ch) => LETTER_NAMES[ch.toUpperCase()] ?? ch).join('');
}

/** 把一段文字改成「中文音色念得出来」的文本。纯中文/标点保持不变。 */
export function normalizeForSpeech(text) {
  let s = String(text ?? '');
  if (!s) return '';

  s = s
    .replace(/[\uFF10-\uFF19]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/[\uFF21-\uFF3A]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/[\uFF41-\uFF5A]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/〇/g, '零')
    .replace(/[，]/g, '，')
    .replace(/[\u0000-\u001F\u007F]/g, ' ');

  // 日期：2026-12-06 → 二零二六年十二月六日（先做，避免被按区间处理）
  s = s.replace(/\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/g, (_, y, m, d) => (
    `${sayDigits(y)}年${sayInteger(Number(m))}月${sayInteger(Number(d))}日`
  ));

  // 时间：12:30 / 12:30:05
  s = s.replace(/\b(\d{1,2}):(\d{2})(?::(\d{2}))?\b/g, (_, h, m, sec) => (
    sayClock(h, m, sec)
  ));

  // 百分比：30% → 百分之三十
  s = s.replace(/([+-]?\d+(?:\.\d+)?)\s*[%％]/g, (_, n) => `百分之${sayNumberToken(n)}`);

  // 英文：词表优先，其余按字母中文名拼读，保证每个字母都有发音。
  s = s.replace(/[A-Za-z]+/g, (word) => {
    const key = word.toLowerCase();
    return TERMS.get(key) ?? spellLatin(word);
  });

  // 剩下的阿拉伯数字：整数/小数按中文读法
  s = s.replace(/\d+(?:\.\d+)?/g, (m) => sayNumberToken(m));
  // 「二个」在中文口语里应念「两个」；但「第二」不能改。
  s = s.replace(/(?<!第)二(?=[个只条张间位名份本件台辆颗枚首支句页章层股把根座艘匹群袋包杯瓶节段篇幅面扇道次回下遍场局盘轮副双对])/g, '两');

  return s.replace(/\s+/g, ' ').trim();
}

export default normalizeForSpeech;
