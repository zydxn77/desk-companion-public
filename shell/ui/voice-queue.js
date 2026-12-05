// 语音播放队列的纯逻辑状态机。
//
// 为什么独立成文件：app.js 里的播放队列牵着 Audio / DOM / 定时器，不好单测。
// 这里只管「逐句排队 + 清空」，不碰浏览器 API，Node 里可直接 require 测试。
//
// 语义（2026-11-26 定稿）：
//   - 流式播报逐句入队，取一句播一句；队列空了由调用方兜个 500ms 句间空档。
//   - 打断（他开口 / 按住 F3 / 按停止）走 clear()：停当前音频、清空队列。
//   - 不做插话断点、不做松手续播——想回看内容用面板上下翻历史。
(function (root) {
  'use strict';

  function createVoiceQueue() {
    let queue = [];
    let current = null;      // 当前正在播的项

    const api = {
      /** 新的一句入队。返回 true（兼容旧调用方，无特殊含义）。 */
      enqueue(item) {
        queue.push(item);
        return true;
      },

      /** 取出下一句开始播。 */
      take() {
        current = queue.length ? queue.shift() : null;
        return current;
      },

      /** 只看下一句不取出：播当前块时用它预加载下一块，消除块间 gap。 */
      peek() {
        return queue.length ? queue[0] : null;
      },

      /** 当前句播完/播失败，清掉游标。 */
      endCurrent() {
        current = null;
      },

      /** 队列和当前项都空了？ */
      isEmpty() {
        return queue.length === 0 && current === null;
      },

      pending() {
        return queue.length;
      },

      /** 直接打断：真的清掉一切，不续播。 */
      clear() {
        queue = [];
        current = null;
      },

      snapshot() {
        return {
          pending: queue.length,
          current: current ? { rel: current.rel } : null,
        };
      },
    };
    return api;
  }

  root.VoiceQueue = { createVoiceQueue };
})(typeof window !== 'undefined' ? window : globalThis);

if (typeof module !== 'undefined' && module.exports) module.exports = globalThis.VoiceQueue;
