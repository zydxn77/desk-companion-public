// 游戏语音字幕窗（2026-11-28，2026-11-29 按「聋哑人双向沟通」补齐）
//
// 采集 VoiceMeeter 虚拟声卡（系统输出 = 游戏里队友的声音）→ VAD 断句 → 流式/整句转写 → 字幕。
// 2026-11-30：接上 sherpa-onnx 真流式，逐帧 feed 边说边出 partial；断句 commit 定稿，失败回退整句。
// 出站（打字 → 她念给队友）是队友/代说按钮；这里只管入站：队友说的话变成能看的字。
// 三个硬约束：
//   1. 不限总时长：VAD 断完一句立刻接着听，不设 60s 上限（单句 30s 安全断句防内存爆）；
//   2. 她说话时停转：主进程广播 caption:speak，屏蔽期间丢帧，不把灵溪自己的话转成字幕；
//   3. 只在本窗内存里跑：PCM 不落盘、不上云、不进中枢动作状态机。
// 11-29 补的三件事：电平条（看得出通道有没有声音）、「找声音」自动选通道、
// 断句排队（转写慢时排队不丢句）。转写引擎也改常驻，见 hub/asr/daemon.py。
(function () {
  'use strict';
  const api = window.captions || {};
  const AS = window.AudioSource;
  const PW = window.PcmWav;
  const VAD = window.Vad;
  if (!AS || !PW || !VAD) { document.getElementById('status').textContent = '依赖没加载（audio-source / pcm-wav / vad）'; return; }

  const $ = (id) => document.getElementById(id);
  const deviceSel = $('device');
  const toggleBtn = $('toggle');
  const realMicBtn = $('realMic');
  const loopbackBtn = $('loopback');
  const scanBtn = $('scan');
  const clearBtn = $('clear');
  const linesEl = $('lines');
  const statusEl = $('status');
  const meterEl = $('meter').querySelector('i');
  const fontSizeEl = $('fontSize');
  const fontSizeVal = $('fontSizeVal');
  const maxLinesEl = $('maxLines');
  const maxLinesVal = $('maxLinesVal');
  const immersiveBtn = $('immersiveBtn');
  // 2026-12-05：跟随主程序主题。主进程开窗/换肤都会推 caption:theme；
  // 首帧先同步取一次，避免刚开窗那一瞬闪旧色。只动 data-theme，样式令牌在 captions.html 里。
  const THEME_NAMES = ['cyber', 'mist', 'mint', 'slate', 'blush'];
  function applyTheme(t) {
    const name = THEME_NAMES.includes(t) ? t : 'cyber';
    if (document.body.dataset.theme !== name) document.body.dataset.theme = name;
  }
  applyTheme(new URLSearchParams(location.search).get('theme')); // 开窗时主进程 query 带入，首帧就是当前皮肤
  api.onTheme?.(applyTheme);   // 运行期换肤走 IPC；开窗晚于换肤时主进程 did-finish-load 还会补推一次
  // 2026-12-01：字幕字号 / 保留行数 / 沉浸模式（存 localStorage，重启不丢）。
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v) || lo));
  let capFont = clamp(localStorage.getItem('captionFontPx') || 17, 12, 34);
  let maxLines = clamp(localStorage.getItem('captionMaxLines') || 200, 3, 200);
  let immersiveOn = localStorage.getItem('captionImmersive') === 'on';
  let fadedTimer = null;
  function applyFont() {
    document.documentElement.style.setProperty('--cap-font', capFont + 'px');
    if (fontSizeEl) fontSizeEl.value = String(capFont);
    if (fontSizeVal) fontSizeVal.textContent = String(capFont);
  }
  function applyMaxLines() {
    if (maxLinesEl) maxLinesEl.value = String(maxLines);
    if (maxLinesVal) maxLinesVal.textContent = String(maxLines);
  }
  function applyImmersiveBtn() {
    if (!immersiveBtn) return;
    immersiveBtn.classList.toggle('on', immersiveOn);
    immersiveBtn.textContent = immersiveOn ? '沉浸·开' : '沉浸';
  }
  // 行数裁剪：partial 行(.line.live)可能被当成最旧行删掉，但它还被 partialEl 引用着。
  // 删了不清理引用 → showPartial 之后更新的是游离节点，字幕「闪一下又没」。统一在这里裁并同步引用。
  function trimLines() {
    while (linesEl.children.length > maxLines) {
      const old = linesEl.firstChild;
      if (old === partialEl) partialEl = null;
      linesEl.removeChild(old);
    }
  }
  // 沉浸：监听中且开关打开时，延迟 fadedTimer 后加 body.faded（边栏渐隐）；
  // 鼠标移进窗口立刻取消渐隐并清掉定时器，移出后再排一次。停止听 / 关开关立即恢复。
  function scheduleFade(delay = 2200) {
    clearTimeout(fadedTimer);
    if (!immersiveOn || !listening) { document.body.classList.remove('faded'); return; }
    fadedTimer = setTimeout(() => {
      if (immersiveOn && listening) document.body.classList.add('faded');
    }, delay);
  }
  function cancelFade() { clearTimeout(fadedTimer); document.body.classList.remove('faded'); }
  // 鼠标在窗口内活动：恢复边栏并重新开始倒计时（鼠标停住 2.2s 才渐隐）。
  // 不能只在 faded 时才处理——否则鼠标一直移动但 timer 没重置，照样会突然渐隐再被 mousemove 拉回，闪烁。
  function nudgeFade() {
    if (!immersiveOn || !listening) return;
    clearTimeout(fadedTimer);
    document.body.classList.remove('faded');
    scheduleFade();
  }

  let source = null;        // AudioSource 会话
  let offPCM = null;        // 帧订阅退订
  let listening = false;
  let ducked = false;       // 灵溪正在说话 → 屏蔽
  let teamPaused = false;   // 队友模式（标准版）：B1 被灵溪占用 → 整段暂停
  let asrReady = false;     // 常驻转写引擎是否加载完模型
  let scanning = false;     // 「找声音」扫描中
  let lastStatus = '设备：— · 待机';
  let level = 0;            // 平滑后的输入电平
  let meterAt = 0;
  let deviceId = localStorage.getItem('captionDeviceId') || '';
  // VoiceMeeter 虚拟声卡的 deviceId 每次重启 VM 都会变（Chromium 按实例生成 hash），
  // 硬存 ID 必然过期 → getUserMedia 采到静音通道。同时存 label（稳定），ID 失效时按 label 找回同一条线。
  let deviceLabel = localStorage.getItem('captionDeviceLabel') || '';
  let micDeviceId = '';      // 现实里的物理麦克风（非 VoiceMeeter 虚拟通道）
  const pending = [];       // 断句队列：转写慢时排队，绝不丢队友的话（流式失败时回退用）
  let busy = false;
  const MAX_PENDING = 6;
  // 真流式：逐帧 feed 给 sherpa-onnx，partial 先显示；VAD 断句时 commit 定稿。
  let streamReady = false;
  let streamStarting = null;
  let streamEpoch = 0;      // reset / 屏蔽时自增，丢弃迟到的 partial / final
  let streamCommitting = 0;
  let resetWhenIdle = false;  // 停止/重开/短噪声：等当前定稿落地后再清，不吞合法字幕
  let streamCommitSeq = 0;
  let partialEpoch = 0;     // partial 只对「本代」音频有效，reset 后迟到的 partial 直接丢
  let partialEl = null;
  let wasMuted = false;
  const mutedNow = () => ducked || teamPaused;
  // VoiceMeeter / 虚拟线缆 / 立体声混音 = 游戏队友那条路；其余输入才是现实麦克风。
  const isVm = (l) => /voicemeeter|cable|stereo mix/i.test(l || '');
  // 采集源模式：vm = 浏览器 getUserMedia 采 VoiceMeeter Out；
  // loopback = Python 采系统默认扬声器环回（冒险岛这类直接走 Realtek、不进 VM 的游戏）。
  // 2026-12-01：队友后端改用 VB-CABLE、不再拉起 VM，字幕默认也跟着走系统声。
  // 用新 key（V2）：老 key 里残留的 'vm' 是历史遗留值，读新 key 时不存在即默认 loopback，
  // 不依赖「首次运行迁移」是否恰好执行过。用户手动切回 vm 会写入 V2，之后一律尊重。
  const SOURCE_KEY = 'captionSourceModeV2';
  let sourceMode = localStorage.getItem(SOURCE_KEY) === 'vm' ? 'vm' : 'loopback';
  const sourceLabel = () => sourceMode === 'loopback' ? '系统声'
    : (deviceId && deviceId === micDeviceId ? '现实麦' : '游戏声卡');
  const listeningStatus = () => {
    const where = sourceMode === 'loopback'
      ? '系统扬声器'
      : (deviceSel.selectedOptions[0]?.textContent || '').slice(0, 24);
    return `监听中(${sourceLabel()}) · ${where} · ${streamReady ? '流式' : '整句'} · 不限时长`;
  };

  // Loopback 源适配器：接口和 AS.createMicrophoneSource 完全一致（start/stop/onPCM），
  // 让 startListening / VAD / partial / commit 链路对两种源零改动。
  // 主进程发来的是 16k/mono Int16 的 base64，这里解成 Int16Array 帧。
  function createLoopbackSource(opts = {}) {
    let listeners = [];
    let off = null;
    let running = false;
    let seq = 0;
    const decode = (b64) => {
      try {
        const bin = atob(String(b64 || ''));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.length / 2));
      } catch { return new Int16Array(0); }
    };
    return {
      async start() {
        try {
          const r = await api.loopbackStart?.();
          if (!r || r.ok !== true) { opts.onError?.(String(r?.reason || 'Loopback 启动失败')); return false; }
        } catch (err) {
          opts.onError?.(String(err?.message ?? err));
          return false;
        }
        off = api.onLoopbackPCM?.((audio) => {
          if (!running) return;
          const pcm = decode(audio);
          if (!pcm.length) return;
          seq += 1;
          const frame = { pcm, sampleRate: 16000, channels: 1, samples: pcm.length, t: Date.now(), seq };
          for (const cb of listeners.slice()) { try { cb(frame); } catch { /* 一帧失败不影响其他订阅者 */ } }
        });
        running = true;
        return true;
      },
      stop() {
        running = false;
        try { off?.(); } catch { /* 忽略 */ }
        off = null;
        try { api.loopbackStop?.(); } catch { /* 忽略 */ }
        return true;
      },
      onPCM(cb) {
        if (typeof cb !== 'function') return () => {};
        listeners.push(cb);
        return () => { listeners = listeners.filter((f) => f !== cb); };
      },
      get state() { return running ? 'running' : 'idle'; },
    };
  }

  const vad = VAD.createVad({
    onUtterance: (frames, info) => onUtterance(frames, info),
    // 咳嗽/按键声太短被 VAD 丢掉时，流式端也得分开，否则会并进下一句字幕。
    onDrop: () => { if (streamReady) resetStream(); },
  });

  function renderStatus() {
    const queued = pending.length ? ` · 待转 ${pending.length} 句` : '';
    const engine = streamReady ? '流式就绪' : (asrReady ? '转写就绪' : '转写预热中');
    statusEl.textContent = `${lastStatus}${queued} · ${engine}`;
  }
  function setStatus(text) { lastStatus = text; renderStatus(); }
  function nowHM() { const d = new Date(); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }

  // 电平条：这条通道到底有没有队友的声音，一眼就能看出来。
  // 静音/选错总线是「字幕没弄好」最常见的原因，别让用户对着黑屏猜。
  function updateLevel(pcm) {
    const v = VAD.rms(pcm);
    level = level * 0.65 + v * 0.35;
    const now = Date.now();
    if (now - meterAt < 100) return;
    meterAt = now;
    const pct = Math.min(100, Math.round(level / 2500 * 100));
    meterEl.style.width = pct + '%';
    meterEl.style.opacity = pct > 3 ? '1' : '.35';
  }
  function resetLevel() { level = 0; meterEl.style.width = '0%'; meterEl.style.opacity = '.35'; }

  function addLine(text) {
    const empty = linesEl.querySelector('.empty');
    if (empty) empty.remove();
    const div = document.createElement('div');
    div.className = 'line';
    const t = document.createElement('span');
    t.className = 't'; t.textContent = nowHM();
    div.appendChild(t);
    div.appendChild(document.createTextNode(text));
    linesEl.appendChild(div);
    // 2026-12-01：保留行数可调（partial 行也在 children 里，一并算）。
    trimLines();
    linesEl.scrollTop = linesEl.scrollHeight;
  }

  // 流式“正在听”行：只占一行，partial 原地刷新，不刷屏。
  function showPartial(text) {
    const t = String(text ?? '').trim() || '正在听…';
    // 兜底：若 partial 行被行数裁剪删掉仍留着旧引用，重建而不是更新游离节点。
    if (partialEl && !partialEl.isConnected) partialEl = null;
    if (!partialEl) {
      partialEl = document.createElement('div');
      partialEl.className = 'line live';
      linesEl.appendChild(partialEl);
    }
    partialEl.textContent = `${nowHM()} ${t}`;
    linesEl.scrollTop = linesEl.scrollHeight;
  }
  function clearPartial() {
    if (!partialEl) return;
    partialEl.remove();
    partialEl = null;
  }

  // 流式会话：开窗就预热，开局不用等队友第一句话替模型买单。
  function ensureStream() {
    if (streamReady) return Promise.resolve(true);
    if (streamStarting) return streamStarting;
    if (typeof api.asrStreamStart !== 'function') return Promise.resolve(false);
    streamStarting = (async () => {
      try {
        const r = await api.asrStreamStart();
        streamReady = !!r?.ok;
      } catch { streamReady = false; }
      streamStarting = null;
      if (streamReady) renderStatus();
      else setStatus('流式引擎没起来 · 回退整句转写');
      return streamReady;
    })();
    return streamStarting;
  }

  // 清掉当前流式半句。
  // immediate=true（灵溪开口 / 暂停 / 扫描）：立刻作废旧代，迟到 partial/final 都不能落屏；
  // 否则（停止 / 重开 / 短噪声）：有定稿在途就先排队，别把上一句合法字幕吞掉。
  function resetStream(opts = {}) {
    if (!streamReady) return;
    if (streamCommitting && !opts.immediate) { resetWhenIdle = true; return; }
    streamEpoch += 1;
    resetWhenIdle = false;
    try { api.asrStreamReset?.(); } catch { /* 已退 */ }
    clearPartial();
  }

  // VAD 断句 → commit 定稿。流式失败就把帧交回原来的整句转写队列，不吞队友的话。
  async function commitStream(frames) {
    const epoch = streamEpoch;
    const id = ++streamCommitSeq;
    streamCommitting += 1;
    try {
      const r = await api.asrStreamCommit?.(id);
      if (epoch !== streamEpoch) return;   // 期间被屏蔽 / reset，这句不要了
      if (!r?.ok) throw new Error(r?.reason ?? '流式转写失败');
      const text = String(r.text ?? '').trim();
      clearPartial();
      if (text) addLine(text);
    } catch {
      if (epoch === streamEpoch) {
        clearPartial();
        pending.push(frames);
        renderStatus();
        drain();
      }
    } finally {
      streamCommitting -= 1;
      if (resetWhenIdle && !streamCommitting) {
        resetWhenIdle = false;
        resetStream();
      }
    }
  }

  async function refreshDevices() {
    try {
      // getUserMedia 授权后 label 才可见；没授权也能拿到 deviceId
      const list = await navigator.mediaDevices.enumerateDevices();
      const inputs = list.filter((d) => d.kind === 'audioinput');
      deviceSel.innerHTML = '';
      const def = document.createElement('option');
      def.value = ''; def.textContent = inputs.length ? '选一个输入设备…' : '没找到输入设备';
      deviceSel.appendChild(def);
      for (const d of inputs) {
        const o = document.createElement('option');
        o.value = d.deviceId;
        o.textContent = d.label || `输入设备 ${d.deviceId.slice(0, 8)}`;
        deviceSel.appendChild(o);
      }
      // 默认选 VoiceMeeter Out B2（游戏/队友声专用总线，队友模式也是切到这条）。
      // 【2026-12-01】不能随便取第一个 VM 通道：A1~A5/B1/B3 全静音，取错就全静音。
      // 跳过 Default/Communications 别名：它们指向 B1（队友总线，游戏声不在这条）。
      const isB2 = (d) => /out\s*b2\b/i.test(d.label || '') && !/^(default|communications)/i.test(d.label || '');
      const preferred = inputs.find(isB2)
        || inputs.find((d) => isVm(d.label) && !/^(default|communications)/i.test(d.label || ''))
        || inputs.find((d) => isVm(d.label));
      // 现实麦克风：不是虚拟声卡、也不是 Default/Communications 别名的那个输入。
      micDeviceId = inputs.find((d) => !isVm(d.label) && !/^(default|communications)/i.test(d.label || '') && d.label)?.deviceId || '';

      // 【2026-12-01 修复】保存的 deviceId 可能已过期（VM 重启后 Chromium 重新生成 hash），
      // 直接用旧 ID 会 open 失败/采到静音。按稳定 label 找回同一条线，找不到才退回 preferred。
      const optionList = [...deviceSel.options];
      const hasId = (id) => !!id && optionList.some((o) => o.value === id);
      let want = deviceId;
      if (want && !hasId(want)) {
        // ID 失效：按上次保存的 label 找回同名设备（VM 重启只换 ID，不换名字）
        const byLabel = deviceLabel && optionList.find((o) => o.textContent === deviceLabel && /选一个|没找到/.test(o.textContent) === false);
        if (byLabel) want = byLabel.value;
        else {
          // 没有可信 label：退回首选虚拟总线，别停在过期 ID 上（否则采静音还没提示）。
          want = preferred?.deviceId || '';
          deviceLabel = '';
        }
        if (want) { deviceId = want; localStorage.setItem('captionDeviceId', want); localStorage.setItem('captionDeviceLabel', deviceLabel || ''); }
      }
      if (want && hasId(want)) deviceSel.value = want;
      else { deviceSel.value = ''; deviceId = ''; }
      // label 以当前选中项为准回写（ID 有效但 label 为空时也补上）。
      const sel = deviceSel.selectedOptions[0];
      if (deviceId && sel && !/选一个|没找到/.test(sel.textContent)) {
        deviceLabel = sel.textContent;
        localStorage.setItem('captionDeviceLabel', deviceLabel);
      }
      syncSourceButtons();
    } catch (err) {
      deviceSel.innerHTML = '';
      const o = document.createElement('option');
      o.textContent = '枚举设备失败：' + String(err?.message ?? err);
      deviceSel.appendChild(o);
    }
  }

  function syncSourceButtons() {
    const loopback = sourceMode === 'loopback';
    const real = !loopback && !!micDeviceId && deviceId === micDeviceId;
    realMicBtn.classList.toggle('on', real);
    realMicBtn.title = micDeviceId
      ? `切到现实麦克风：听身边真人说话（当前：${sourceLabel()}）`
      : '没找到现实麦克风（设备列表里都是虚拟声卡）';
    loopbackBtn?.classList.toggle('on', loopback);
    if (loopbackBtn) loopbackBtn.title = loopback
      ? '系统声采集已开：采系统扬声器正在播的声音（含冒险岛）。再点一次切回 VoiceMeeter 通道'
      : '采系统扬声器正在播的声音（冒险岛等直接走 Realtek、不进 VoiceMeeter 的游戏用这条）。需在 Realtek 属性里关掉「允许应用程序独占控制此设备」';
    deviceSel.disabled = loopback;   // loopback 模式下设备下拉无意义，禁用避免误操作
  }

  function rememberLabel(id) {
    const o = [...deviceSel.options].find((x) => x.value === id);
    if (o && !/选一个|没找到/.test(o.textContent)) {
      deviceLabel = o.textContent;
      localStorage.setItem('captionDeviceLabel', deviceLabel);
    }
  }
  function pickDevice(id) {
    if (!id || id === deviceId) return false;
    deviceId = id;
    localStorage.setItem('captionDeviceId', deviceId);
    rememberLabel(id);
    syncSourceButtons();
    if (listening) {
      stopListening();
      setTimeout(() => { startListening().catch(() => {}); }, 120);  // 换设备要重启会话
    }
    return true;
  }

  deviceSel.addEventListener('change', () => {
    deviceId = deviceSel.value;
    localStorage.setItem('captionDeviceId', deviceId);
    rememberLabel(deviceId);
    // 手动选了 VoiceMeeter 通道 = 退出 loopback 模式（两者互斥，别让用户以为还在采系统声）。
    if (sourceMode === 'loopback') { sourceMode = 'vm'; localStorage.setItem(SOURCE_KEY, 'vm'); }
    syncSourceButtons();
    if (listening) stopListening();   // 下拉手动换设备不强启，点「开始听」再开
  });

  realMicBtn.addEventListener('click', () => {
    if (!micDeviceId) {
      // 这台机器枚举到的全是 VoiceMeeter 虚拟通道，没有独立物理麦端点。
      // 现实里的人声要进来，得先把麦克风接进 VoiceMeeter 的硬件输入，再选它对应的 Out 通道。
      addLine('〔没找到独立麦克风：当前只有 VoiceMeeter 虚拟通道。把现实麦克风接进 VoiceMeeter 硬件输入，再在设备下拉里选它对应的 Voicemeeter Out 通道，就能收身边人说话〕');
      setStatus('现实麦：请在 VoiceMeeter 里接好麦克风并选对应 Out 通道');
      deviceSel.focus();
      return;
    }
    if (deviceId === micDeviceId) {
      deviceSel.focus();
      setStatus('现实麦已选中；要回游戏队友，请在设备下拉里选 VoiceMeeter 通道');
      return;
    }
    if (sourceMode === 'loopback') { sourceMode = 'vm'; localStorage.setItem(SOURCE_KEY, 'vm'); }
    if (pickDevice(micDeviceId)) {
      deviceSel.value = micDeviceId;
      setStatus(`已切到现实麦${listening ? '，正在重启监听…' : '，点「开始听」收身边人说话'}`);
    } else {
      syncSourceButtons();
      setStatus('已切回现实麦（VoiceMeeter 通道）');
    }
  });

  // 系统声 Loopback：一键在「采系统扬声器」和「采 VoiceMeeter 通道」之间切换。
  loopbackBtn?.addEventListener('click', () => {
    const wasListening = listening;
    if (sourceMode !== 'loopback') {
      sourceMode = 'loopback';
      localStorage.setItem(SOURCE_KEY, 'loopback');
      syncSourceButtons();
      if (wasListening) stopListening();
      addLine('〔已切到系统声：采系统扬声器正在播的声音。冒险岛语音会从这里进字幕；若提示采集没起来，去 Realtek 属性关掉「允许应用程序独占控制此设备」〕');
      setStatus(wasListening ? '已切到系统声，正在重启监听…' : '已切到系统声 · 点「开始听」采集扬声器');
      if (wasListening) setTimeout(() => { startListening().catch(() => {}); }, 150);
    } else {
      sourceMode = 'vm';
      localStorage.setItem(SOURCE_KEY, 'vm');
      syncSourceButtons();
      if (wasListening) stopListening();
      setStatus(wasListening ? '已切回 VoiceMeeter 通道，正在重启监听…' : '已切回 VoiceMeeter 通道');
      if (wasListening) setTimeout(() => { startListening().catch(() => {}); }, 150);
    }
  });

  // 「找声音」：逐个输入设备短采 700ms，把电平最高的那条总线选上。
  // 这台机器枚举到的 10 个输入全是 Voicemeeter Out A/B 虚拟通道，
  // 靠名字猜「哪条有队友声音」不现实；让队友说句话，扫一遍就知道了。
  async function measureDevice(id, ms) {
    let s = null;
    let off = null;
    let peak = 0;
    try {
      s = AS.createMicrophoneSource?.({ onError: () => {} });
      if (!s) return 0;
      const ok = await s.start({
        audio: {
          deviceId: { exact: id }, channelCount: 1,
          echoCancellation: false, noiseSuppression: false, autoGainControl: false,
        },
        video: false,
      });
      if (!ok) return 0;
      off = s.onPCM((f) => {
        const v = VAD.rms(f.pcm || f);
        if (v > peak) peak = v;
      });
      await new Promise((r) => setTimeout(r, ms));
    } catch { /* 单个设备打不开就跳过 */ }
    finally {
      try { off?.(); } catch { /* 忽略 */ }
      try { s?.stop?.(); } catch { /* 忽略 */ }
    }
    return peak;
  }

  async function scanDevices() {
    if (scanning) return;
    const opts = [...deviceSel.options].filter((o) => o.value && !/选一个|没找到|失败/.test(o.textContent));
    if (!opts.length) { setStatus('找声音：没有可扫描的输入设备'); return; }
    const wasListening = listening;
    vad.setMuted(true);
    if (listening) stopListening({ dropPending: true });
    scanning = true;
    scanBtn.disabled = true;
    const results = [];
    try {
      for (const o of opts) {
        setStatus(`找声音 ${results.length + 1}/${opts.length}：${o.textContent.slice(0, 18)}`);
        results.push({ id: o.value, label: o.textContent, peak: await measureDevice(o.value, 700) });
      }
    } finally {
      scanning = false;
      scanBtn.disabled = false;
    }
    results.sort((a, b) => b.peak - a.peak);
    const best = results[0];
    if (!best || best.peak < 120) {
      addLine('〔所有通道都几乎没声音：让队友说句话再点一次「找声音」。若仍然全静音，说明游戏 / QQ 语音走的是系统扬声器、没进 VoiceMeeter —— 把 Windows 默认输出设备改成「Voicemeeter Input」，再让 VM 的 A1 出声，字幕才采得到〕');
      setStatus('找声音：全部静音 · 检查 Windows 默认输出设备');
    } else {
      if (pickDevice(best.id)) deviceSel.value = best.id;
      addLine(`〔找到有声音的通道：${best.label.slice(0, 28)}（电平 ${Math.round(best.peak)}）〕`);
      setStatus(`已切到「${best.label.slice(0, 18)}」· 队友说话就出字幕`);
    }
    vad.setMuted(ducked || teamPaused);
    if (wasListening) await startListening();
  }

  async function startListening() {
    if (listening) return;
    if (sourceMode !== 'loopback' && !deviceId) { setStatus('先在上面选一个输入设备（VoiceMeeter 输出）'); return; }
    if (sourceMode === 'loopback' && typeof api.loopbackStart !== 'function') {
      setStatus('系统声采集不可用：版本不匹配'); return;
    }
    try {
      const constraints = {
        audio: {
          deviceId: { exact: deviceId },
          channelCount: 1,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
        video: false,
      };
      // loopback 模式走 Python 采系统扬声器；其余（vm / 现实麦）走浏览器麦克风。
      source = sourceMode === 'loopback'
        ? createLoopbackSource({ onError: (m) => setStatus('系统声采集异常：' + m) })
        : AS.createMicrophoneSource?.({ onError: (m) => setStatus('采集异常：' + m) });
      if (!source) { setStatus('AudioSource 没暴露 createMicrophoneSource'); return; }
      const ok = await source.start(sourceMode === 'loopback' ? undefined : constraints);
      if (!ok) { source = null; setStatus(sourceMode === 'loopback' ? '系统声采集没起来：检查 Realtek 独占是否已关' : '开麦失败：检查设备/权限'); return; }
      await ensureStream();
      if (streamReady) resetStream();   // 新会话从干净 recognizer 开始，不接上一路的半句
      offPCM = source.onPCM((frame) => {
        const pcm = frame.pcm || frame;
        updateLevel(pcm);
        if (streamReady && !mutedNow()) {
          partialEpoch = streamEpoch;   // 本帧之后的 partial 才允许显示
          try { api.asrStreamFeed?.(PW.toPcmBase64(pcm)); }
          catch { streamReady = false; }
        }
        vad.feed(frame);   // 仍用 VAD 断句：commit 时机和原来的静音/超长保护保持一致
      });
      listening = true;
      document.body.classList.add('listening');
      toggleBtn.classList.add('on');
      toggleBtn.textContent = '停止听';
      setStatus(listeningStatus());
      scheduleFade();   // 2026-12-01 沉浸：开始听后 2.2s 渐隐边栏，鼠标移进窗口即恢复。
    } catch (err) {
      source = null;
      setStatus('开麦失败：' + String(err?.message ?? err));
    }
  }

  function stopListening(opts = {}) {
    try { offPCM?.(); } catch { /* 忽略 */ }
    offPCM = null;
    if (opts.dropPending) { vad.reset(); if (streamReady) resetStream({ immediate: true }); }
    else {
      vad.end();                         // 收尾吐出半句（流式走 commit，回退走队列）
      // commit 在途时先排队：立刻 reset 会把这句合法定稿丢掉。
      if (streamReady && !streamCommitting) resetStream();
      else if (streamReady) resetWhenIdle = true;
    }
    try { source?.stop?.(); } catch { /* 忽略 */ }
    source = null;
    listening = false;
    resetLevel();
    document.body.classList.remove('listening');
    toggleBtn.classList.remove('on');
    toggleBtn.textContent = '开始听';
    setStatus('已停止');
    cancelFade();   // 停止听立刻恢复边栏，别把控件藏在透明界面里。
  }

  toggleBtn.addEventListener('click', () => { if (listening) stopListening(); else startListening(); });
  scanBtn.addEventListener('click', () => {
    if (sourceMode === 'loopback') { setStatus('系统声模式不用找声音（采的是扬声器全部输出）；点「系统声」按钮切回 VoiceMeeter 通道再找'); return; }
    scanDevices().catch(() => {});
  });
  clearBtn.addEventListener('click', () => { clearPartial(); linesEl.innerHTML = '<div class="empty">已清空</div>'; });
  $('close').addEventListener('click', () => { stopListening(); api.close?.(); });

  // 字号 / 行数 / 沉浸：改完立刻生效并落盘。
  fontSizeEl?.addEventListener('input', () => {
    capFont = clamp(fontSizeEl.value, 12, 34);
    localStorage.setItem('captionFontPx', String(capFont));
    applyFont();
  });
  maxLinesEl?.addEventListener('input', () => {
    maxLines = clamp(maxLinesEl.value, 3, 200);
    localStorage.setItem('captionMaxLines', String(maxLines));
    applyMaxLines();
    trimLines();
  });
  immersiveBtn?.addEventListener('click', () => {
    immersiveOn = !immersiveOn;
    localStorage.setItem('captionImmersive', immersiveOn ? 'on' : 'off');
    applyImmersiveBtn();
    // 刚点完按钮时鼠标就在窗口里，先排默认倒计时；用户接着打字/移动会 nudge 重置。
    // 不要在 800ms 后直接 fade——那样按钮会在用户眼前变透明，像「控件卡住」。
    if (immersiveOn) scheduleFade(); else cancelFade();
  });
  // 鼠标在窗口内任何活动都恢复边栏并重置倒计时；移出后重新排倒计时。
  document.addEventListener('mouseenter', nudgeFade);
  document.addEventListener('mousemove', nudgeFade);
  document.addEventListener('mouseleave', () => { if (immersiveOn && listening) scheduleFade(); });

  // 常驻引擎首次加载模型约 20s：开窗就预热，好了给个可见回执，别让人对着黑屏等。
  api.onAsrReady?.(() => { asrReady = true; renderStatus(); });
  api.onAsrPartial?.((text) => {
    if (streamReady && !mutedNow() && streamEpoch === partialEpoch) showPartial(text);
  });
  ensureStream();   // 开窗预热，别让队友第一句话等模型

  // 队友模式：主进程让字幕窗切采集总线（2026-12-01 反转后 B2 = 游戏声，TTS 走 AUX→B1 不进字幕）。
  // 这里自己枚举 + 按 label 认 B1/B2（本窗有麦克风授权，label 才看得到）。
  function findBusDevice(bus) {
    const re = String(bus) === 'B2' ? /out\s*b2|\bb2\b/i : /out\s*b1|\bb1\b/i;
    const inputs = [...deviceSel.options].map((o) => ({ deviceId: o.value, label: o.textContent }));
    return inputs.find((d) => re.test(d.label) && !/选一个|没找到/.test(d.label))?.deviceId || '';
  }
  let preBusDeviceId = '';   // 切去 B2 之前用户自己选的输入，队友模式关掉后还原到这里
  let busSeq = 0;            // 消息序号：丢弃过期异步结果，防「开→关→开的 B2 回调后到」把字幕卡在 B2
  api.onUseBus?.((bus) => {
    // loopback 模式采系统扬声器，不走 VoiceMeeter 总线：忽略改道指令，别把用户的选择改掉。
    if (sourceMode === 'loopback') return;
    const seq = ++busSeq;
    if (!bus) {
      // 队友模式关：还原到切换前的设备（空串也是「撤销改道」的信号）。
      // preBusDeviceId 为空说明没切过（标准版）或还没切成功——也强制回一次默认，别把字幕留在改道态。
      const restore = preBusDeviceId;
      preBusDeviceId = '';
      if (!restore && deviceId && !/\bb2\b|out\s*b2/i.test(deviceSel.selectedOptions[0]?.textContent || '')) return;
      refreshDevices().then(() => {
        if (seq !== busSeq) return;   // 期间又来了新指令，这次结果作废
        const id = restore && [...deviceSel.options].some((o) => o.value === restore)
          ? restore : (preferredFromList() || '');
        pickDevice(id);
        deviceSel.value = id;
        setStatus(id ? '队友模式已关 · 字幕输入已还原' : '队友模式已关 · 字幕回到默认输入');
      }).catch(() => {});
      return;
    }
    // 同步记住「切换前用户的选择」——不能放进 refreshDevices 的异步回调里，
    // 否则开→关连续到达时，关消息先看到空 preBusDeviceId 直接返回，随后 B2 回调又把设备切走。
    if (!preBusDeviceId) preBusDeviceId = deviceId;
    refreshDevices().then(() => {
      if (seq !== busSeq) return;   // 期间已收到撤销，别再把字幕切到 B2
      const id = findBusDevice(bus);
      if (!id) { setStatus(`队友模式：没找到 Voicemeeter Out ${bus}，确认 VoiceMeeter 在运行`); return; }
      pickDevice(id);
      deviceSel.value = id;
      setStatus(`队友模式 · 字幕改采 Out ${bus} · ${(deviceSel.selectedOptions[0]?.textContent || '').slice(0, 20)}${listening ? '，正在重启监听…' : ''}`);
    }).catch(() => {});
  });
  function preferredFromList() {
    const inputs = [...deviceSel.options].filter((o) => o.value && !/选一个|没找到|失败/.test(o.textContent));
    return (inputs.find((o) => isVm(o.textContent) && !/^(default|communications)/i.test(o.textContent)) || inputs[0])?.value || '';
  }

  // 静音 = 灵溪正在说话 或 队友模式整段暂停（任一成立就不转写）
  function applyMute() {
    const muted = ducked || teamPaused;
    // 开口瞬间丢半句；解除时也要丢——否则她说话期间喂进去的音频会并进下一句队友字幕。
    if (muted !== wasMuted) resetStream({ immediate: true });
    wasMuted = muted;
    vad.setMuted(muted);
    document.body.classList.toggle('ducked', muted);
    document.body.classList.toggle('paused', teamPaused);
    return muted;
  }
  // 主进程广播：她开始/结束说话。说话期间屏蔽，避免把她自己的声音转成字幕。
  api.onSpeak?.((on) => {
    ducked = !!on;
    const muted = applyMute();
    if (listening) setStatus(muted
      ? (teamPaused ? '队友模式 · 字幕已暂停（B1 给灵溪占用）' : '灵溪说话中 · 已屏蔽字幕（避免把她的话转进去）')
      : listeningStatus());
  });
  // 队友模式（标准版）：B1 被灵溪占用、又没 B2，整段暂停/恢复，别把她的话转成字幕。
  api.onPause?.((on) => {
    teamPaused = !!on;
    const muted = applyMute();
    if (listening) setStatus(muted
      ? (teamPaused ? '队友模式 · 字幕已暂停（B1 给灵溪占用）' : '灵溪说话中 · 已屏蔽字幕')
      : listeningStatus());
  });

  // 断句 → 排队 → 逐句转写。原来是「并发满 2 句直接 return」，
  // 队友连着说就会整句消失；现在按顺序排，宁可慢一点也别丢他的话。
  function onUtterance(frames, info) {
    if (!frames.length) return;
    if (streamReady) { commitStream(frames); return; }   // 真流式：partial 已在刷，这里只定稿
    if (pending.length >= MAX_PENDING) {
      pending.shift();
      addLine('〔字幕积压，丢掉最旧一句〕');
    }
    pending.push(frames);
    renderStatus();
    drain();
  }

  async function drain() {
    if (busy) return;
    busy = true;
    while (pending.length) {
      const frames = pending.shift();
      renderStatus();
      try {
        const audio = PW.toBase64(PW.encodeWav(frames));
        const r = await api.transcribeAudio?.(audio, 'wav');
        if (!r?.ok) throw new Error(r?.reason ?? '转写失败');
        const text = String(r.text ?? '').trim();
        if (text) addLine(text);
      } catch (err) {
        addLine(`〔转写失败：${String(err?.message ?? err)}〕`);
      }
      renderStatus();
    }
    busy = false;
  }

  window.addEventListener('beforeunload', () => { try { stopListening(); } catch { /* 忽略 */ } });
  applyFont();
  applyMaxLines();
  applyImmersiveBtn();
  refreshDevices();
  api.ready?.();
})();
