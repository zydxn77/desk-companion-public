// 菜单形态的「兜底值」—— 真正生效的值由中枢随快照下发（snapshot.menuMeta）
//
// 为什么要这一份：中枢没连上时盘还得能画（降级），所以壳里留一套默认。
// 想改瓣数/半径/每瓣上限：改中枢的 config（`menu` 段），不是改这里。
window.Taxonomy = {
  fallbackStyle: 'radial',
  fallbackItemsPerPetal: 10,
  fallbackLayout: { rIn: 118, rOut: 300 },
  fallbackNodes: null, // 星座/树用：中枢没下发坐标时留空，渲染器自己排
  fallbackPetals: [
    { id: 'online', label: '她在线吗', order: 10 },
    { id: 'voice', label: '语音', order: 20 },
    { id: 'memory', label: '记忆与用量', order: 30 },
    { id: 'game', label: '打游戏模式', order: 40 },
    { id: 'media', label: '表情与看图', order: 50 },
    { id: 'fix', label: '修一修', order: 60 },
    { id: 'self', label: '桌面与媒体', order: 70 },
    { id: 'more', label: '设置与工具', order: 80 },
  ],
};
