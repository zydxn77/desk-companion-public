// 图标裁剪：固定 300×300 取景框 + 图自由变换（平移 / 缩放 / 旋转 / 翻转）
// 导出 512×512 透明 PNG；圆形是真裁（arc + clip），不是盖个圆环。

const canvas = document.getElementById('crop');
const ctx = canvas.getContext('2d');
const frame = document.getElementById('frame');
const zoom = document.getElementById('zoom');
const rot = document.getElementById('rot');

const SIZE = 300;      // 取景框边长（画布也是 300）
const OUT = 512;       // 导出边长

let img = null;
let shape = 'round';   // round | square
let scale = 1;         // 用户缩放（相对「铺满取景框」）
let angle = 0;         // 度
let flipH = false;
let flipV = false;
let ox = 0;            // 平移（取景框坐标）
let oy = 0;
let baseScale = 1;     // 让图刚好铺满取景框的比例

const api = window.cropApi ?? {
  getImage: async () => ({ ok: false }),
  save: async () => ({ ok: false }),
  cancel: () => {},
};

function draw() {
  ctx.clearRect(0, 0, SIZE, SIZE);
  if (!img) return;
  ctx.save();
  ctx.translate(SIZE / 2 + ox, SIZE / 2 + oy);
  ctx.rotate((angle * Math.PI) / 180);
  ctx.scale((flipH ? -1 : 1) * baseScale * scale, (flipV ? -1 : 1) * baseScale * scale);
  ctx.drawImage(img, -img.width / 2, -img.height / 2);
  ctx.restore();
}

function applyShape() {
  frame.className = shape === 'round' ? 'round' : '';
  document.getElementById('shape').textContent = shape === 'round' ? '形状：圆' : '形状：方';
}

function reset() {
  scale = 1; angle = 0; flipH = false; flipV = false; ox = 0; oy = 0;
  zoom.value = '100';
  rot.value = '0';
  draw();
}

// —— 载入 ——
(async () => {
  const r = await api.getImage();
  if (!r?.ok) return;
  img = new Image();
  img.onload = () => {
    baseScale = Math.min(SIZE / img.width, SIZE / img.height);
    draw();
  };
  img.src = r.dataUrl;
})();

// —— 交互：拖动平移 ——
let dragging = false;
let last = null;
canvas.addEventListener('pointerdown', (e) => {
  dragging = true;
  last = { x: e.offsetX, y: e.offsetY };
  canvas.setPointerCapture?.(e.pointerId);
});
canvas.addEventListener('pointermove', (e) => {
  if (!dragging || !last) return;
  ox += e.offsetX - last.x;
  oy += e.offsetY - last.y;
  last = { x: e.offsetX, y: e.offsetY };
  draw();
});
canvas.addEventListener('pointerup', () => { dragging = false; last = null; });
canvas.addEventListener('pointercancel', () => { dragging = false; last = null; });

// —— 滚轮缩放 ——
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  scale = Math.min(4, Math.max(0.2, scale * (e.deltaY < 0 ? 1.08 : 0.93)));
  zoom.value = String(Math.round(scale * 100));
  draw();
}, { passive: false });

zoom.addEventListener('input', () => { scale = Number(zoom.value) / 100; draw(); });
rot.addEventListener('input', () => { angle = Number(rot.value); draw(); });

document.getElementById('shape').addEventListener('click', () => {
  shape = shape === 'round' ? 'square' : 'round';
  applyShape();
});
document.getElementById('flipH').addEventListener('click', () => { flipH = !flipH; draw(); });
document.getElementById('flipV').addEventListener('click', () => { flipV = !flipV; draw(); });
document.getElementById('rotL').addEventListener('click', () => { angle = Math.max(-180, angle - 15); rot.value = String(angle); draw(); });
document.getElementById('rotR').addEventListener('click', () => { angle = Math.min(180, angle + 15); rot.value = String(angle); draw(); });
document.getElementById('reset').addEventListener('click', reset);
document.getElementById('cancel').addEventListener('click', () => api.cancel());

// —— 导出：512×512 透明 PNG，圆是真裁 ——
document.getElementById('save').addEventListener('click', async () => {
  if (!img) return;
  const out = document.createElement('canvas');
  out.width = OUT;
  out.height = OUT;
  const g = out.getContext('2d');
  const k = OUT / SIZE;
  g.save();
  if (shape === 'round') {
    g.beginPath();
    g.arc(OUT / 2, OUT / 2, OUT / 2, 0, Math.PI * 2);
    g.clip();
  }
  g.translate(OUT / 2 + ox * k, OUT / 2 + oy * k);
  g.rotate((angle * Math.PI) / 180);
  g.scale((flipH ? -1 : 1) * baseScale * scale * k, (flipV ? -1 : 1) * baseScale * scale * k);
  g.drawImage(img, -img.width / 2, -img.height / 2);
  g.restore();
  const dataUrl = out.toDataURL('image/png');
  const r = await api.save({ dataUrl, shape });
  if (!r?.ok) alert(`没存下来：${r?.reason ?? '未知原因'}`);
});

applyShape();

// 键盘：Esc 取消、Enter 用这张
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') api.cancel();
  if (e.key === 'Enter') document.getElementById('save').click();
});