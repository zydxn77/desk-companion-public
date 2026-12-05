// QQ 群策略：同一份规则同时约束 AstrBot 中转(openai.js) 与直连适配器(registry.js)。
//
// 配置位置：config/hub.json → qq.groupPolicy = { mode, groups }
//   mode = "all"   群里照常回（默认，跟以前一样）
//   mode = "allow" 只回 groups 里点名的群，其他群/判不出群号的都不理
//   mode = "deny"  所有群都不理（等于「群对话」总开关关掉）
// groups 是群号字符串数组；私聊、桌面、其他通道不归这里管。
//
// 注意：菜单里的「群对话」开关是总闸（data/settings.json），这里的是细粒度分流。
// 两个闸口是「与」关系：总闸关了，任何群都不回。

export function makeGroupPolicy(cfg = {}) {
  const rawMode = String(cfg?.mode ?? '').toLowerCase();
  const groups0 = Array.isArray(cfg?.groups) ? cfg.groups.map(String).filter(Boolean) : [];
  const mode = ['all', 'allow', 'deny'].includes(rawMode)
    ? rawMode
    : (groups0.length ? 'allow' : 'all');   // 没写 mode 时：配了群号就按白名单，没配就全放行
  const groups = new Set(groups0);

  return {
    mode,
    // 每次读都取当前快照；add 之后外部读到的也是最新名单。
    get groups() { return [...groups]; },
    // 2026-12-03：运行时只增不删地加一个群。白名单工具确认后调它，
    // 不用重启中枢就能放行；返回 false 表示本来就有、没改动。
    add(rawId) {
      const id = String(rawId ?? '').trim();
      if (!id || groups.has(id)) return false;
      groups.add(id);
      return true;
    },
    // 只判断群会话；非群会话一律放行，交给别的闸口管。
    allows(session) {
      const s = String(session ?? '');
      if (!s.startsWith('qq:group')) return true;
      if (mode === 'deny') return false;
      if (mode === 'allow') {
        const id = s.startsWith('qq:group:') ? s.slice('qq:group:'.length) : '';
        return !!id && groups.has(id);
      }
      return true;
    },
  };
}
