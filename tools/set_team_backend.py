#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""队友语音后端说明：cable（默认）/ vm（兼容）。

这个脚本不改动任何文件。切换是在灵溪里改一个 localStorage 键完成的：
  - 默认 cable：VB-CABLE 纯驱动，不拉起任何程序（推荐）
  - vm：老方案，需 VoiceMeeter，队友模式会按需拉起它

用法：
  python tools/set_team_backend.py          # 打印切换步骤
  python tools/set_team_backend.py cable    # 打印切到 cable 的步骤
  python tools/set_team_backend.py vm       # 打印切到 vm 的步骤
"""
import sys


STEPS = {
    "cable": [
        "切到 VB-CABLE（默认，纯驱动，不拉 VM）：",
        "  1. 若还没装驱动：python tools/install_vb_cable.py --install（UAC 点「是」，装完重启）",
        "  2. 重启后用 --check 确认设备就绪：python tools/install_vb_cable.py --check",
        "  3. 打开灵溪 → Ctrl+Shift+I → Console，执行：",
        "       localStorage.setItem('teamBackend', 'cable'); location.reload();",
        "  4. 点队友模式 → 应该直接就绪，不会拉起 VoiceMeeter",
        "  5. 游戏/语音软件里把麦克风选「CABLE Output」",
    ],
    "vm": [
        "切回 VoiceMeeter（老方案，队友模式会按需拉起 VM）：",
        "  1. 确认装了 VoiceMeeter（建议 Banana 版）",
        "  2. 打开灵溪 → Ctrl+Shift+I → Console，执行：",
        "       localStorage.setItem('teamBackend', 'vm'); location.reload();",
        "  3. 点队友模式 → 会自动拉起 VM 并配 B1 路由",
    ],
}


def main():
    args = sys.argv[1:]
    print("队友语音后端：cable（默认） / vm（兼容）\n")
    if not args:
        print("用法：python tools/set_team_backend.py cable | vm\n")
        print("\n".join(STEPS["cable"]))
        return 0
    want = args[0].strip().lower()
    if want not in STEPS:
        print("参数只能是 cable 或 vm")
        return 2
    print("\n".join(STEPS[want]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
