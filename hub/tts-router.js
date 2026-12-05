// TTS 引擎路由 —— 两套合成引擎共存，切换时只换委托目标。
//
// 为什么要有这一层：registry.setServices() 是就地合并，tts 适配器启动时
// 抓着 `ctx.services.tts` 的引用不放。若切换时把中枢里的 ttsService 换成
// 另一个对象，适配器、notify、tts_synth 仍握着旧实例，切了等于没切。
// 给它们一个稳定的外壳，内部委托给当前引擎，所有调用方都不用改。
//
// 纯路由：不写 settings、不拉服务、不发事件 —— 那些编排留在中枢。
export function createTtsRouter({ providers, initial } = {}) {
  const map = providers && typeof providers === 'object' ? providers : {};
  const names = Object.keys(map);
  if (!names.length) throw new Error('TTS 路由没有可用引擎');
  let name = names.includes(initial) ? initial : names[0];
  const at = () => map[name];

  const service = {
    synth: (...args) => at()?.synth?.(...args),
    speakable: (...args) => at()?.speakable?.(...args),
    health: () => at()?.health?.(),
    warm: () => at()?.warm?.(),
    stopService: (reason) => at()?.stopService?.(reason),
    listVoices: () => at()?.listVoices?.(),
    setVoice: (voice) => at()?.setVoice?.(voice),
    // 2026-12-03 添加音色：写完 voices.json 后让 GSVI 重读清单/参考音，不用重启中枢。
    reloadVoices: () => at()?.reloadVoices?.() ?? { ok: true, skipped: true },
    info: () => at()?.info?.(),
  };

  return {
    service,
    get current() { return name; },
    get active() { return at(); },
    select(next) {
      const key = String(next ?? '').trim();
      if (!names.includes(key)) throw new Error(`没有这个 TTS 引擎：${key || '(空)'}`);
      name = key;
      return name;
    },
    names: () => [...names],
  };
}
