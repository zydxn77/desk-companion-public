// 工具闸门 —— 全局档位 + 统一路径越界（2026-11-24）
//
// 借鉴 SHOREKEEPER 的三档权限，但贴合灵溪已有的结构：
//   view      只读 —— 所有写/改/synth 落盘工具拒绝，读放行；
//   workspace 工作区（默认，兼容现状）—— 读写只在 files 的根内，写仍需 codeSession 任务授权；
//   machine   整机（= full）—— 绝对路径放行，但禁区（.git/private/node_modules/.aoci）仍拦。
//
// 设计要点：
//   1. **档位只有一个真相源**：直接读 filesMode（data/files-mode.json），不另存一份；
//      view 是新增档，filesMode 已支持字符串存储，这里把值域扩到 view。
//   2. **路径判定只有一份实现**：委托调用方注入的 resolveIn（hub/core/files 的 realpath 双判），
//      本模块不自己写 isPathInside，避免出现两套可能跑偏的路径逻辑。
//   3. **不接管 danger**：danger 是「危险动作逐次确认」，档位是「基线能不能做」，两者正交。
//      guard 只吐 allow / deny，需要确认的动作仍走 ActionManager 原有的 confirming 链。
//   4. **fail-closed**：参数形状不对（字段名认识但值不合法）一律 deny，并给出 Err 码。

export const TOOL_MODES = Object.freeze(['view', 'workspace', 'machine']);
export const DEFAULT_TOOL_MODE = 'workspace';

// 哪些工具带路径、字段在哪、是读还是写。
// 只登记「真正落盘/改盘」的工具；URL / 固定 data 路径 / 只观察的类不进这张表（它们有各自的闸）。
// field 是参数名（位置参数第 0 个统一叫 path），access: 'r' | 'w'。
export const PATH_FIELDS = Object.freeze({
  file_list: [{ field: 0, name: 'path', access: 'r' }],
  file_read: [{ field: 0, name: 'path', access: 'r' }],
  file_grep: [{ field: 1, name: 'path', access: 'r' }],
  file_write: [{ field: 0, name: 'path', access: 'w' }],
  file_edit: [{ field: 0, name: 'path', access: 'w' }],
});

const ERR = Object.freeze({
  VIEW_WRITE: 'MODE_VIEW_READONLY',
  ESCAPE: 'PATH_ESCAPE',
  BAD_PATH: 'BAD_PATH',
  UNKNOWN_MODE: 'UNKNOWN_MODE',
});

function verdict(ok, code, reason, extra = {}) {
  return { decision: ok ? 'allow' : 'deny', code: code ?? null, reason: reason ?? '', ...extra };
}

/**
 * createToolGuard
 * @param {object} o
 * @param {() => string} o.getMode 读当前档位（就是 filesMode.get()）
 * @param {(p:string, opts?:{forWrite?:boolean}) => {abs:string,root:object}} o.resolveIn
 *        文件沙箱的解析函数，自带前缀 + realpath 双判 + 禁区判定，抛错带 code=ESCAPE/DENIED/BAD_PATH
 * @param {(field:string, raw:any) => string} [o.pathOf] 从 args 里取路径的钩子（默认按 PATH_FIELDS 的 field 下标）
 */
export function createToolGuard({ getMode, resolveIn, pathOf = null } = {}) {
  const modeOf = () => {
    const m = String(getMode?.() ?? DEFAULT_TOOL_MODE);
    return TOOL_MODES.includes(m) ? m : DEFAULT_TOOL_MODE;
  };

  // 只判定，不执行。返回 { decision:'allow'|'deny', code, reason, paths:[...] }
  function check({ toolId, args = [] } = {}) {
    const mode = modeOf();
    const fields = PATH_FIELDS[toolId] ?? [];
    // 两种入参形状都要认：位置参数数组 [p0,p1]，以及 JSON 对象 {path,text}。
    // 对象优先按字段名取（契约里的 name），数组按下标取（field）。
    const isObj = args && !Array.isArray(args) && typeof args === 'object';
    const a = Array.isArray(args) ? args : (args == null ? [] : [args]);
    const paths = [];

    for (const f of fields) {
      const raw = pathOf
        ? pathOf(f.name, isObj ? args[f.name] : a[f.field])
        : (isObj ? args[f.name] : a[f.field]);
      const text = String(raw ?? '').trim();
      // 空路径交给下游契约校验去拦（这里不重复报错），避免把「缺参」错判成越界
      if (!text) continue;

      // view 档：任何写操作直接拒，不看路径在哪
      if (mode === 'view' && f.access === 'w') {
        return verdict(false, ERR.VIEW_WRITE, '只读模式：这个动作会改东西，先切到工作区或整机权限', { mode, paths });
      }

      try {
        const r = resolveIn(text, { forWrite: f.access === 'w' });
        paths.push({ field: f.name, access: f.access, abs: r.abs, root: r.root?.name ?? 'machine' });
      } catch (err) {
        const code = String(err?.code ?? 'BAD_PATH');
        return verdict(false, code === 'ESCAPE' || code === 'DENIED' ? ERR.ESCAPE : ERR.BAD_PATH, err?.message ?? '路径不合法', { mode, paths });
      }
    }
    return verdict(true, null, '', { mode, paths });
  }

  return {
    check,
    mode: modeOf,
    modes: () => [...TOOL_MODES],
  };
}

export { ERR as GUARD_ERRORS };
