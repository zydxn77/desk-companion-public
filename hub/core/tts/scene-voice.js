// 场景音色自动判断（2026-12-03）
//
// 背景：唐语歌 v2ProPlus 的 19 个场景音色共用同一套权重，只靠参考音区分语气。
//      服务端按请求里的 voice 字段选参考音，所以可以「按这一句的内容」挑场景，
//      不必让人在菜单里手动切 19 次。
//
// 边界（很重要）：
//   1. 只在当前音色属于唐语歌场景组时生效 —— 用户选了弗洛洛/步非烟/灵溪，
//      绝不能被自动切成唐语歌。这是按次微调，不是改用户的选择。
//   2. 不写 settings、不改主音色；只影响这一句合成请求的 voice 字段。
//   3. 判断顺序：文本强信号 > 记下来的状态(mood) > 保持当前音色。
//      文本跟随「这一句」，mood 跟随「她现在的状态」，前者更直接。
//
// 纯函数、无副作用，便于单测。

const GROUP_PREFIX = 'tangyuge-';

// 文本规则：先具体后笼统。命中第一条即停；目标 id 不在已知清单里会跳过。
const TEXT_RULES = [
  [/(对不起|抱歉|不好意思|是我太|不小心|失礼|原谅)/, 'tangyuge-apology'],
  [/(早上好|早安|早呀|这么早|一大早)/, 'tangyuge-morning'],
  [/(亲爱的|抱抱|想你了|晚安|睡吧|别怕|有我在)/, 'tangyuge-intimate-reassure'],
  [/(小点声|别让|悄悄|压低|轻点)/, 'tangyuge-command-gentle'],
  [/(你是不是|你真的|凭什么|怎么会|居然|你说什么)/, 'tangyuge-question-firm'],
  // 点单要排在食物前面：「来一杯奶茶」既是食物也是点单，点单语义更强。
  [/(来一份|一杯|点单|我要一份)/, 'tangyuge-cafeteria'],
  [/(早餐|吃饭|蛋糕|奶茶|好吃|饿了|食堂)/, 'tangyuge-food-daily'],
  [/(烟火|花火|大会|计划|重新启动|期待)/, 'tangyuge-bright-fireworks'],
  [/(太好了|好耶|哈哈|恭喜|真棒|开心)/, 'tangyuge-high-brightness'],
  [/(要不要一起|出去走走|一起吧|来不来)/, 'tangyuge-casual-invite'],
  [/(慢慢|随意|别急|休息|不着急)/, 'tangyuge-soft-daily'],
  [/(怎么了|还好吗|生病|难受|关心)/, 'tangyuge-question-clear'],
  [/(哇|竟然|天哪|我的天)/, 'tangyuge-exclaim'],
  // 标点兜底：没有具体词时，问句走关切、感叹走明亮期待。
  [/[？?]/, 'tangyuge-question-clear'],
  [/[！!]/, 'tangyuge-bright-fireworks'],
];

// 状态兜底（来自 hub/core/affect → tts 适配器的 mood 三档）
const MOOD_RULES = {
  happy: 'tangyuge-high-brightness',
  sad: 'tangyuge-low-energy',
  calm: 'tangyuge-narration-calm',
};

/**
 * 给这一句话挑一个场景音色。
 * @returns {string} 场景音色 id；空串表示「保持当前音色，不自动切换」。
 */
export function pickSceneVoice({ text = '', mood = '', currentVoice = '', knownIds = [] } = {}) {
  const cur = String(currentVoice ?? '');
  // 非唐语歌音色：直接不碰。这条比什么都优先。
  if (!cur.startsWith(GROUP_PREFIX)) return '';
  const ids = Array.isArray(knownIds) ? knownIds.map(String) : [];
  if (!ids.includes(cur)) return '';   // 主音色已不在清单里，别拿废 id 去合成

  const s = String(text ?? '');
  let picked = '';
  if (s) {
    for (const [re, id] of TEXT_RULES) {
      if (re.test(s) && ids.includes(id)) { picked = id; break; }
    }
  }
  if (!picked) {
    const byMood = MOOD_RULES[String(mood ?? '')];
    if (byMood && ids.includes(byMood)) picked = byMood;
  }
  // 命中当前音色也照常返回，上层用同一个值，无副作用。
  return picked;
}

export const SCENE_VOICE_GROUP = GROUP_PREFIX;
