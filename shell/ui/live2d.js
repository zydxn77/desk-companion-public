// 灵溪 Live2D 舞台 —— Pixi 6 + pixi-live2d-display(cubism4)
// 借鉴 EchoBot 的三层联动思路，但只做我们需要的四种：拖动/鼠标跟随/点击动作/口型+情绪。
(() => {
  'use strict';

  const MODEL_URL = '../live2d/hiyori/runtime/hiyori_pro_t11.model3.json';
  const api = window.live2d || {};
  const stage = document.getElementById('stage');
  const tip = document.getElementById('tip');
  const LIP_IDS = ['ParamMouthOpenY'];

  let app = null;
  let model = null;
  let speaking = false;
  let mouth = 0;
  let mood = '';
  let follow = true;
  let scale = 1;
  let pointer = { x: 0, y: 0 };

  function log(...a) { try { console.log('[live2d]', ...a); } catch {} }

  // —— Pixi 舞台 ——
  function initStage() {
    app = new PIXI.Application({
      width: Math.max(1, stage.clientWidth),
      height: Math.max(1, stage.clientHeight),
      backgroundAlpha: 0,
      antialias: true,
      autoDensity: true,
      resolution: Math.min(2, window.devicePixelRatio || 1),
    });
    stage.appendChild(app.view);
    app.ticker.add(onTick);
    window.addEventListener('resize', () => {
      app.renderer.resize(Math.max(1, stage.clientWidth), Math.max(1, stage.clientHeight));
      fitModel();
    });
  }

  function fitModel() {
    if (!model) return;
    const sw = app.screen.width, sh = app.screen.height;
    const mw = model.internalModel?.originalWidth || model.width || 1024;
    const mh = model.internalModel?.originalHeight || model.height || 1024;
    const base = Math.min(sw / mw, sh / mh) * 1.06;
    model.scale.set(base * scale);
    model.x = sw / 2;
    model.y = sh / 2 + (sh * 0.06) / 2;
  }

  async function loadModel() {
    try {
      model = await PIXI.live2d.Live2DModel.from(MODEL_URL, { autoInteract: false });
      app.stage.addChild(model);
      model.anchor.set(0.5, 0.5);
      model.interactive = true;
      model.cursor = 'grab';
      // 关掉自带的自动交互：我们自己控制视线与点击（EchoBot 同款做法）
      model.autoInteract = false;
      if (typeof model.unregisterInteraction === 'function') model.unregisterInteraction();

      bindDrag();
      bindTap();
      app.stage.eventMode = 'static';
      app.stage.hitArea = new PIXI.Rectangle(0, 0, app.screen.width, app.screen.height);
      app.stage.on('pointermove', (e) => { pointer = { x: e.global.x, y: e.global.y }; });
      app.stage.on('pointertap', (e) => { pointer = { x: e.global.x, y: e.global.y }; });

      // 口型：每帧把 mouth 写进 Cubism 参数（不依赖事件循环时序）
      const core = model.internalModel?.coreModel;
      if (core && typeof core.setParameterValueById === 'function') {
        model.internalModel.on('beforeModelUpdate', () => {
          for (const id of LIP_IDS) {
            try { core.setParameterValueById(id, mouth); } catch {}
          }
        });
        log('口型参数已挂:', LIP_IDS.join(','));
      }

      fitModel();
      api.ready?.();
      log('模型加载完成');
    } catch (err) {
      log('模型加载失败:', err?.message || err);
      tip.textContent = '模型没加载出来，检查 shell/live2d/hiyori';
      tip.classList.add('show');
    }
  }

  // —— 拖动窗口（不是拖动模型）——
  function bindDrag() {
    let dragging = false, last = null;
    model.on('pointerdown', (e) => {
      dragging = true;
      last = { x: e.data.global.x, y: e.data.global.y };
      model.cursor = 'grabbing';
    });
    const stop = () => { dragging = false; last = null; model.cursor = 'grab'; };
    app.stage.on('pointermove', (e) => {
      if (!dragging || !last) return;
      api.dragMove?.(e.global.x - last.x, e.global.y - last.y);
      last = { x: e.global.x, y: e.global.y };
    });
    app.stage.on('pointerup', stop);
    app.stage.on('pointerupoutside', stop);
  }

  function bindTap() {
    let downAt = 0;
    model.on('pointerdown', () => { downAt = Date.now(); });
    model.on('pointertap', () => {
      if (Date.now() - downAt > 400) return;   // 拖动不算点击
      try { model.motion('Tap', 0); } catch (e) { log('点击动作失败', e?.message); }
    });
  }

  // —— 三种联动 ——
  function onTick() {
    // 口型：说话时随一个慢正弦起伏，停了就收嘴
    if (speaking) {
      mouth = 0.35 + 0.3 * Math.abs(Math.sin(Date.now() / 90));
    } else if (mouth > 0) {
      mouth = Math.max(0, mouth - 0.12);
    }
    // 鼠标跟随：用 Cubism focusController，把指针换算成 [-1,1] 的焦点
    if (follow && model?.internalModel?.focusController) {
      const sw = app.screen.width, sh = app.screen.height;
      const fx = Math.max(-1, Math.min(1, (pointer.x / Math.max(1, sw)) * 2 - 1));
      const fy = Math.max(-1, Math.min(1, (pointer.y / Math.max(1, sh)) * 2 - 1));
      try { model.internalModel.focusController.focus(fx, -fy); } catch {}
    }
  }

  function applyMood(next) {
    mood = String(next || '');
    if (!model) return;
    // hiyori 内置表情：happy / sad 之类按模型实际 cdi3 里的名称挑；没有就退回动作
    const expr = mood === 'happy' ? 'joy' : (mood === 'sad' ? 'sad' : '');
    if (expr) {
      try {
        const names = model.internalModel?.motionManager?.define?.expressions?.map((e) => e.Name) || [];
        const hit = names.find((n) => n.toLowerCase().includes(expr));
        if (hit) { model.expression(hit); return; }
      } catch {}
    }
    // 没有对应表情就播一个 idle 动作示意
    try { model.motion('Idle', 0); } catch {}
  }

  // —— IPC 事件 ——
  api.onSpeak?.((on) => { speaking = !!on; if (!speaking) mouth = 0; });
  api.onMood?.((m) => applyMood(m));
  api.onReset?.(() => { scale = 1; fitModel(); });
  document.getElementById('close')?.addEventListener('click', () => api.close?.());

  // —— 启动 ——
  initStage();
  loadModel();
})();
