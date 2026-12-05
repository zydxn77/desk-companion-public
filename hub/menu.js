// 菜单的「容器」模型 —— 入口是积木，容器是格子
//
// 架构 §13.1：
//   - 适配器只声明**语义**（`petal` = 类别），绝不声明位置；
//   - **容器**（画在盘上的那一瓣）由配置决定，它声明 `accepts: [类别…]`；
//   - 一个类别可以被一个容器接走，也可以把两个类别并进同一个容器。
//
// 所以「换样式/换布局/重排入口」改的是配置，适配器一行不用动。
// 不配置 containers 时，退化成「一个类别 = 一个容器」—— 就是现在的八瓣。

export const DEFAULT_PETALS = [
  { id: 'online', label: '她在线吗', order: 10 },
  { id: 'voice', label: '语音', order: 20 },
  { id: 'memory', label: '记忆与用量', order: 30 },
  { id: 'game', label: '打游戏模式', order: 40 },
  { id: 'media', label: '表情与看图', order: 50 },
  { id: 'fix', label: '修一修', order: 60 },
  { id: 'self', label: '桌面与媒体', order: 70 },
  { id: 'more', label: '设置与工具', order: 80 },
];

export const DEFAULT_MENU = {
  style: 'radial',                       // 渲染器名字；壳实现了 radial / magic / rune（法阵）
  itemsPerPetal: 10,                      // 每个容器最多几项
  layout: { rIn: 118, rOut: 300 },       // 环的内外半径（CSS px）
  petals: DEFAULT_PETALS,
  containers: null,                      // 不给就按 petals 一一对应
};

const MAX_CONTAINERS = 24;
const MAX_ITEMS = 24;

function cleanLabel(v, fallback) {
  return typeof v === 'string' && v.trim() ? v.trim() : fallback;
}

// 容器：{ id, label, order, accepts:[类别…] }
// 兼容：没写 containers 时，`petals` 也可以（一个类别一个容器）；都没写就用默认八瓣。
function buildContainers(input) {
  const raw = Array.isArray(input?.containers) && input.containers.length
    ? input.containers
    : (Array.isArray(input?.petals) && input.petals.length
        ? input.petals.map((p) => ({ ...p, accepts: [p.id] }))
        : null);

  if (!raw) {
    return DEFAULT_PETALS.map((p) => ({ id: p.id, label: p.label, order: p.order, accepts: [p.id] }));
  }

  const seen = new Set();
  return raw
    .filter((c) => c && typeof c.id === 'string' && c.id.trim())
    .map((c, i) => {
      const accepts = (Array.isArray(c.accepts) ? c.accepts : [c.id])
        .filter((t) => typeof t === 'string' && t.trim())
        .map((t) => t.trim());
      return {
        id: c.id.trim(),
        label: cleanLabel(c.label, c.id.trim()),
        order: Number.isFinite(c.order) ? c.order : i * 10,
        accepts: accepts.length ? [...new Set(accepts)] : [c.id.trim()],
      };
    })
    .filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true)))
    .slice(0, MAX_CONTAINERS);
}

export function resolveMenu(input = {}) {
  const containers = buildContainers(input);

  // 瓣表兼容：容器本身就是「画出来的瓣」
  const petals = containers.map((c) => ({ id: c.id, label: c.label, order: c.order }));

  const itemsPerPetal = Number.isInteger(input?.itemsPerPetal)
    && input.itemsPerPetal > 0 && input.itemsPerPetal <= MAX_ITEMS
    ? input.itemsPerPetal
    : DEFAULT_MENU.itemsPerPetal;

  const rIn = Number.isFinite(input?.layout?.rIn) ? Math.max(20, input.layout.rIn) : DEFAULT_MENU.layout.rIn;
  const rOut = Number.isFinite(input?.layout?.rOut) ? Math.max(rIn + 20, input.layout.rOut) : DEFAULT_MENU.layout.rOut;

  // 预留：星座/树这类自由布局要坐标；没给就不下发，壳用模板。
  const nodes = Array.isArray(input?.layout?.nodes)
    ? input.layout.nodes
        .filter((n) => n && typeof n.petalId === 'string' && Number.isFinite(n.x) && Number.isFinite(n.y))
        .map((n) => ({ petalId: n.petalId, x: n.x, y: n.y }))
    : undefined;

  return {
    style: typeof input?.style === 'string' && input.style ? input.style : DEFAULT_MENU.style,
    itemsPerPetal,
    layout: nodes && nodes.length ? { rIn, rOut, nodes } : { rIn, rOut },
    petals,
    containers,
  };
}

// 兼容旧引用
export const PETALS = DEFAULT_PETALS;
export const PETAL_IDS = new Set(DEFAULT_PETALS.map((p) => p.id));
