// 中枢崩溃熔断（Gate 1）：10 分钟内异常退出 5 次 → 停止自动重启。
//
// 抽成纯函数是为了能测：壳里那套定时器在 Electron 里跑，测不到；
// 这里只判「该不该停」，重启由壳自己去做。
export function makeCrashFuse({ limit = 5, windowMs = 10 * 60 * 1000, now = () => Date.now() } = {}) {
  const times = [];

  return {
    /** 记一次崩溃；返回 true = 该熔断（别再加自动重启了） */
    note() {
      const t = now();
      times.push(t);
      while (times.length && t - times[0] > windowMs) times.shift();
      return times.length >= limit;
    },

    /** 当前窗口里有几次崩溃 */
    count() {
      return times.length;
    },

    /** 只给人工「重启中枢」用（解封）：连上不清零 —— 计数靠 10 分钟滚动窗口自己过期 */
    reset() {
      times.length = 0;
    },
  };
}
