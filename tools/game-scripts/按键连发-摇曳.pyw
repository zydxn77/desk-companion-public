# -*- coding: utf-8 -*-
"""
键盘按键连发工具 - 按住连发模式

按住指定按键时，该按键按设定的间隔反复按下/释放。
- 默认间隔全键通用；每个键还能在下面单独设间隔（留空=用默认）
- 物理按键不拦截：照常送到游戏里（本工具只额外发连发/宏的按键）
- 方向连发（可选）：按住某个键（例如方向键）期间，替你不停地按另一个键
- F1 全局开关
- 设置会自动记住：直接写回本脚本里那段「内嵌设置」（2026-10-11 起），
  所以它旁边不再需要 settings.json —— 一个文件就够
- 这脚本会改写自己：只动那两行标记之间的内容，先写 .tmp 再替换，动手前还往
  %TEMP% 留一份副本。标记别删。打包成 exe 后改不了自己，才退回用旁边的 <同名>.settings.json

自测：python 按键连发-摇曳.pyw --selftest

（2026-10-02 修：F1 一次停止后失效 / 窗口有焦点时 F1 双触发 / 取消 UAC 静默退出 /
  非法键名静默失败 / F1 与方向键冲突提示 / 锁定键并入表格 / 新增每键间隔 / 加自测）
"""
import time
import queue
import threading
import traceback
import json
import os
import tkinter as tk
from tkinter import ttk, messagebox
import sys
import subprocess

F1_SCAN_CODE = 59  # F1 是开关热键；既当开关又当连发键会互相打架，启动时提示一下

# 方向键：keyboard 库发的这些键**没带 KEYEVENTF_EXTENDEDKEY**（见 _send_event），
# 在按扫描码读键的程序里会被认成小键盘 4/6/8/2 —— 所以别拿它们当「替你按」的那个键
DIRECTION_KEYS = {"left", "right", "up", "down"}

# ---------------------------------------------------------------------------
# 「?」弹窗里的说明（ 2026-10-15 界面改版：大段说明从界面上收进这里，平时不占地方）
# ---------------------------------------------------------------------------
HELP_KEYS = """要连发的键，用空格分隔（如 E Q SPACE）。

填好后点「点击使用」，按住这些键就会按间隔反复按下松开，松开就停。

物理按键不会被拦截：本工具只是额外多发一份，游戏照样收到你按的键。"""

HELP_INTERVAL = """每个键的默认连发间隔（秒）。

某个键想单独调速，就在下面「每键间隔」里给它填一行；留空 = 用这里的默认值。"""

HELP_ROWS = """给单个键单独设间隔（秒），留空 = 用上面的默认值。

这里列出的键 = 输入框里的键 + 锁定的键。改输入框或锁定，这里会自动跟着变。"""

HELP_LOCK = """「锁定这组」把输入框里当前这组键钉住：钉住之后，即使你把输入框改成别的东西，它仍然会连发；再点一次「解除锁定」取消。

锁定的键和输入框是【合并】关系——按住其中任意一个都会连发（不是组合键）。

「清空」= 把所有锁定的组一次清掉。"""

HELP_MACRO = """宏序列：按一下触发键，自动跑一串动作。

一行一套，写法：
    触发键 | 序列 [| 单次/循环] [| 默认毫秒]
例：right | right 50 alt 150 ctrl 50 | 单次

· 序列里「键 毫秒 键 毫秒」= 按住该键这么多毫秒，再换下一个；没写毫秒的键用「默认按住」。
· 没写方式的套看「全部按住循环」这个总开关；行内写了「| 单次」或「| 循环」，就以行内为准。
· 触发键按住不放只会跑一次；循环模式下松开触发键，会把这一轮跑完再停。
· 行首 # 是注释，空行跳过。
· 物理按键不被拦截，照常送达游戏。"""

HELP_COMBO = """方向连发：按住（或按一下）某个键，替你不停地按另一个键。

一行一套，写法：
    方向键 | 要连发的键 [| 间隔毫秒]
例：left | a 100        （按住左就不停打 a）

· 间隔两种写法都认：跟在键后面（left | a 100）或单开一段（left | a | 100）；不写就用默认连发间隔（每键间隔优先）。
· 单个数字是键不是间隔：left | 1 2 就是「键 1 和键 2」。
· 触发方式「按住才打」= 按住方向键就打、松开停；「按一下一直打」= 按一下就一直打（人停在原地），再按一下同一个方向停，按另一个方向就换过去。
· 别把方向键写到右边：库里发出来的方向键没带扩展位，会被按扫描码读键的程序当成小键盘。"""

HELP_MISC = """「最小化到托盘」需要 pystray 库；没装就点「安装依赖」，会尝试用 pip 装 keyboard 和 pystray。

设置会自动记住：直接写回本脚本里那段「内嵌设置」，所以它旁边不再需要 settings.json。

F1 是全局开关，窗口没焦点时也能开/关监听。"""


def settings_path():
    """设置文件放在脚本（或打包后的 exe）旁边"""
    if getattr(sys, "frozen", False):
        base = os.path.dirname(os.path.abspath(sys.executable))
        stem = os.path.splitext(os.path.basename(sys.executable))[0]
    else:
        base = os.path.dirname(os.path.abspath(__file__))
        stem = os.path.splitext(os.path.basename(__file__))[0]
    return os.path.join(base, stem + ".settings.json")


# ==== 内嵌设置 BEGIN ====
_EMBEDDED_SETTINGS = r"""
{
  "version": 1,
  "keys": "",
  "interval": "0.05",
  "key_intervals": {},
  "locked_keys": [],
  "macro_enabled": false,
  "macro_text": "",
  "macro_ms": "100",
  "macro_loop_all": false,
  "combo_enabled": false,
  "combo_text": "",
  "combo_latch": false
}
"""
# ==== 内嵌设置 END ====

_EMBED_BEGIN_LINE = "# ==== 内嵌设置 BEGIN ===="
_EMBED_END_LINE = "# ==== 内嵌设置 END ===="


def embedded_settings_source():
    """把脚本里那段内嵌设置解析成 dict（读不动就给 {}，不炸）"""
    try:
        return json.loads(_EMBEDDED_SETTINGS) if _EMBEDDED_SETTINGS.strip() else {}
    except Exception as e:
        print(f"内嵌设置读不动（忽略，用默认值）: {e}")
        return {}


def rewrite_embedded_settings(data, target=None):
    """把设置写回脚本里的内嵌块（本函数在改自己正在跑的那个文件，所以规矩要严）

      · 只替换两行标记之间的内容，其余源码一个字符也不碰（按 bytes 读写，不翻译换行）
      · 标记找不到或不止一处 —— 直接报错退出，绝不瞎写
      · 先写 .tmp 再 os.replace：写到一半断电也是旧文件
      · 动手前先往 TEMP 留一份副本，真写坏了还能捞
    target 只有自测会用；平时就是本脚本。
    返回 True=写了，False=内容和现有的一模一样，没动。
    """
    target = target or os.path.abspath(__file__)
    with open(target, "rb") as f:
        text = f.read().decode("utf-8")

    # 按「整行」认标记：不能拿子串去数 —— 下面定义标记常量的那两行源码里也有标记原文，
    # 一子串计数就永远算成 2 个（这个坑我踩过一次）
    lines = text.split("\n")
    begins = [i for i, ln in enumerate(lines) if ln.rstrip("\r") == _EMBED_BEGIN_LINE]
    ends = [i for i, ln in enumerate(lines) if ln.rstrip("\r") == _EMBED_END_LINE]
    if len(begins) != 1 or len(ends) != 1 or ends[0] < begins[0]:
        raise RuntimeError("内嵌设置的两行标记找不到或不止一处，没动文件")

    body = json.dumps(data, ensure_ascii=False, indent=2)
    if '"""' in body:
        # 宏文本里真写了三引号这种极端情况，退回单行字面量，保证语法不被缝坏
        literal = ["_EMBEDDED_SETTINGS = " + repr(body)]
    else:
        literal = ['_EMBEDDED_SETTINGS = r"""'] + body.split("\n") + ['"""']
    block = [_EMBED_BEGIN_LINE] + literal + [_EMBED_END_LINE]

    new_text = "\n".join(lines[:begins[0]] + block + lines[ends[0] + 1:])
    if new_text == text:
        return False

    backup = os.path.join(os.environ.get("TEMP", "."),
                          os.path.basename(target) + ".bak_last_settings")
    try:
        with open(backup, "wb") as f:
            f.write(text.encode("utf-8"))
    except Exception as e:
        print(f"（没能往 TEMP 留副本，继续写）: {e}")

    tmp = target + ".tmp"
    with open(tmp, "wb") as f:
        f.write(new_text.encode("utf-8"))
    try:
        os.replace(tmp, target)
    except Exception:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise

    globals()["_EMBEDDED_SETTINGS"] = body    # 同一进程里再读也要看到新值
    return True


def is_admin():
    """检查当前程序是否以管理员权限运行"""
    try:
        import ctypes
        return bool(ctypes.windll.shell32.IsUserAnAdmin())
    except Exception:
        return False


def run_as_admin():
    """
    以管理员权限重新运行自身。

    返回 True 表示新进程已成功拉起（当前进程可以退出）；
    返回 False 表示失败 **或用户取消了 UAC** —— 此时应当继续以普通权限运行，
    绝不能静默退出（.pyw 没有控制台，退出就等于“双击没反应”）。
    """
    try:
        import ctypes
        # 参数加引号，路径带空格也能用
        params = " ".join('"%s"' % a if " " in a else a for a in sys.argv)
        rc = ctypes.windll.shell32.ShellExecuteW(
            None, "runas", sys.executable, params, None, 1
        )
        # ShellExecuteW 成功时返回值 > 32；用户取消 UAC 会得到 5（拒绝访问）
        return int(rc) > 32
    except Exception as e:
        print(f"请求管理员权限失败: {e}")
        return False


class KeyFloodTool:
    """
    键盘按键连发工具
    按住指定按键时，该按键会快速重复按下和释放
    """

    # 宏那一套的「方式」写法：值 = 是否按住循环
    MACRO_MODE_WORDS = {
        "单次": False, "一次": False, "单": False, "once": False,
        "循环": True, "按住循环": True, "循环按住": True,
        "hold": True, "loop": True,
    }

    def __init__(self, keyboard_override=None, settings_target=None):
        """初始化连发工具（keyboard_override 只在自测里用，给个替身库）"""
        self.flood_keys = []        # 输入框里解析出来的连发键 [(显示名, 键名)]
        self.locked_keys = set()    # 锁定住的若干组键（每组是一个 tuple，键名为小写）
        self.is_flooding = False    # 是否处于监听状态
        self.flood_thread = None    # 连发线程
        self.interval = 0.05        # 默认连发间隔（秒）
        self.key_intervals = {}     # 每个键单独设的间隔（开始监听时结算）
        self.key_interval_str = {}  # 每行输入框里的原始文本（重建行时不能丢）
        self.active_token = None    # 当前正在连发的键
        self.active_scan = None     # 当前正在连发的键的 scan code
        self.flood_scan = {}        # scan code -> 键名（钩子回调靠它认键）
        self._key_hook_removers = []  # 键钩子的卸载函数
        self._hotkey_remover = None   # F1 热键的卸载函数
        self._row_order = []          # 当前表格里有哪些键
        self.row_vars = {}            # 键名 -> StringVar
        self.row_widgets = {}         # 键名 -> Spinbox
        self._rows_job = None
        self._macro_job = None        # 宏预览的延迟刷新
        self.macro_sets = []          # 解析出来的宏（纯 Python 数据）
        self._macro_runs = []         # 正在跑的宏
        self._macro_held = set()      # 当前被按住的那些触发键
        self._combo_job = None        # 方向连发预览的延迟刷新
        self.combo_sets = []          # 解析出来的「按住谁 → 替你按谁」（纯 Python 数据）
        self._combo_runs = []         # 正在跑的方向连发
        self._combo_held = set()      # 当前被按住的那些方向触发键
        self._combo_latch = False     # 触发方式（Tk 线程缓存的纯布尔，钩子线程只读它）
        self.minimized_to_tray = False
        self.tray_icon = None
        self._ui_queue = queue.Queue()
        self._save_job = None         # 设置落盘的延迟任务
        if getattr(sys, "frozen", False):
            # 打包成 exe 后改不了自己 → 退回用旁边的 json
            self._use_embedded_settings = False
            self._script_path = ""
        else:
            self._use_embedded_settings = True
            # settings_target 只有自测会传，把它指到一份脚本副本上，不碰真脚本
            self._script_path = os.path.abspath(settings_target or __file__)
        self._settings_file = settings_path()
        self.keyboard_lib = None
        self.use_win32 = False

        if keyboard_override is not None:
            self.keyboard_lib = keyboard_override
            print("使用自测替身库进行按键监听和模拟")
        else:
            try:
                import keyboard
                self.keyboard_lib = keyboard
                print("使用 keyboard 库进行按键监听和模拟")
            except ImportError:
                try:
                    import win32api
                    import win32con
                    self.win32api = win32api
                    self.win32con = win32con
                    self.use_win32 = True
                    print("使用 win32api 库进行按键模拟")
                except ImportError:
                    print("警告：未找到键盘控制库 (keyboard 或 pywin32)，按键功能可能受限")

        # 创建GUI窗口
        self.root = tk.Tk()
        self.root.title("键盘按键连发工具 - 按住连发模式")
        self.root.geometry("360x620")
        self.root.minsize(360, 300)

        self.setup_ui()
        self._load_settings()       # 开窗先恢复上次的设置
        self._toggle_macro_body()   # 宏卡片按恢复的开关收放
        self._toggle_combo_body()   # 方向连发卡片同理
        self._fit_height()
        if not is_admin():
            self.update_status("未以管理员运行（钩子可能收不到键）", "orange")
        self._ensure_hotkeys()
        self.root.after(50, self._pump)

    # ------------------------------------------------------------------ 热键

    def _ensure_hotkeys(self):
        """注册 F1 全局热键（幂等：已经注册过就不重复注册）"""
        if self.keyboard_lib is None or self._hotkey_remover is not None:
            return False
        try:
            # 回调是从 keyboard 库的线程里来的，不能直接碰 Tk，丢给主线程执行
            self._hotkey_remover = self.keyboard_lib.add_hotkey(
                "f1", lambda: self._post(self.toggle_listening)
            )
            return True
        except Exception as e:
            self.update_status(f"警告: F1 热键注册失败（{e}）", "orange")
            return False

    def _release_key_hooks(self):
        """只卸按键钩子，留着 F1（原来用 unhook_all，把 F1 一起清了，停一次就永久失效）"""
        for remove in self._key_hook_removers:
            try:
                remove()
            except Exception:
                pass
        self._key_hook_removers = []

    def _release_hooks(self):
        """卸掉全部钩子（关窗时用）"""
        self._release_key_hooks()
        if self._hotkey_remover is not None:
            try:
                self._hotkey_remover()
            except Exception:
                pass
            self._hotkey_remover = None

    def _post(self, fn):
        """从其它线程安全地把任务交回 Tk 主线程（Tkinter 不是线程安全的）"""
        self._ui_queue.put(fn)

    def _pump(self):
        """主线程定时把别的线程塞进来的任务跑掉"""
        while True:
            try:
                fn = self._ui_queue.get_nowait()
            except queue.Empty:
                break
            try:
                fn()
            except Exception:
                traceback.print_exc()
        self.root.after(50, self._pump)

    # -------------------------------------------------------------------- UI

    def setup_ui(self):
        """设置用户界面：紧凑两列（左边加粗标签、右边控件、细黑框），大段说明收进「?」"""
        # ---- 配色 / 字体（照参考图：白底细框、标签加粗、小字灰色）----
        self._white = "#ffffff"
        self._font_row = ("Microsoft YaHei", 9, "bold")
        self._font_txt = ("Microsoft YaHei", 9)
        self._font_small = ("Microsoft YaHei", 8)
        self._font_mono = ("Consolas", 9)
        self._link_color = "#1155cc"
        self.macro_expanded = False      # 宏卡片默认收起
        self.combo_expanded = False      # 方向连发默认收起

        # 外框 + 画布：内容比屏幕还高的时候才出滚动条
        outer = ttk.Frame(self.root)
        outer.grid(row=0, column=0, sticky=(tk.W, tk.E, tk.N, tk.S))
        outer.rowconfigure(0, weight=1)
        outer.columnconfigure(0, weight=1)
        self._outer = outer
        self._canvas = tk.Canvas(outer, bd=0, highlightthickness=0, width=360,
                                 bg="#f0f0f0")
        self._canvas.grid(row=0, column=0, sticky=(tk.W, tk.E, tk.N, tk.S))
        self._vsb = ttk.Scrollbar(outer, orient="vertical",
                                  command=self._canvas.yview)
        self._canvas.configure(yscrollcommand=self._vsb.set)
        self._scroll_needed = False

        main_frame = ttk.Frame(self._canvas, padding="8")
        self._content = main_frame
        self._canvas_window = self._canvas.create_window((0, 0), window=main_frame,
                                                        anchor="nw")
        main_frame.bind("<Configure>", self._on_content_configure)
        self._canvas.bind("<Configure>", self._on_canvas_configure)
        self.root.bind_all("<MouseWheel>", self._on_mousewheel)

        # ---- 按键库 / 状态 / 主按钮 ----
        _box, right = self._row_box(main_frame, "按键库")
        lib_status = ("keyboard" if self.keyboard_lib
                      else ("win32api" if self.use_win32 else "none"))
        self.lib_status_label = tk.Label(
            right, text=f"{lib_status}　　热键 F1", font=self._font_small,
            fg="#555555", bg=self._white
        )
        self.lib_status_label.pack(side=tk.LEFT)

        _box, right = self._row_box(main_frame, "状态")
        self.status_label = tk.Label(
            right, text="未开始", font=self._font_small, fg="red", bg=self._white,
            wraplength=196, justify=tk.LEFT, anchor="w"
        )
        self.status_label.pack(side=tk.LEFT)

        self.toggle_button = ttk.Button(main_frame, text="点击使用",
                                        command=self.toggle_listening)
        self.toggle_button.pack(fill=tk.X, pady=(0, 6))

        # ---- 要连发的键 ----
        _box, right = self._row_box(main_frame, "需要连发的键")
        self._help_button(right, HELP_KEYS).pack(side=tk.LEFT)
        self.keys_entry = ttk.Entry(right, width=16, font=self._font_txt)
        self.keys_entry.pack(side=tk.LEFT, padx=(4, 0))
        self.keys_entry.insert(0, "E Q")
        # 输入框一改就重建下面的表格（延迟 250ms，边打字边重建太抖）
        self.keys_entry.bind("<KeyRelease>", self._schedule_rows)
        self.keys_entry.bind("<FocusOut>", self._schedule_rows)

        # ---- 默认间隔 ----
        _box, right = self._row_box(main_frame, "默认间隔(秒)")
        self._help_button(right, HELP_INTERVAL).pack(side=tk.LEFT)
        self.interval_var = tk.StringVar(value="0.05")
        self.interval_spinbox = ttk.Spinbox(
            right, from_=0.01, to=2.0, increment=0.01, width=8,
            textvariable=self.interval_var
        )
        self.interval_spinbox.pack(side=tk.LEFT, padx=(4, 0))
        self.interval_var.trace_add("write", lambda *_a: self._schedule_save())

        # ---- 每个键单独设间隔（一个键一行，跟输入框/锁定联动）----
        _box, right = self._row_box(main_frame, "每键间隔(秒)")
        self._help_button(right, HELP_ROWS).pack(side=tk.LEFT)
        tk.Label(right, text="留空＝用默认", font=self._font_small, fg="#888888",
                 bg=self._white).pack(side=tk.LEFT, padx=(4, 0))
        self.rows_inner = tk.Frame(main_frame, bg=self._white)
        self.rows_inner.pack(fill=tk.X)
        self.rows_frame = self.rows_inner      # 老名字留着，免得别处引用断了

        # ---- 按键锁定 ----
        _box, right = self._row_box(main_frame, "按键锁定")
        self._help_button(right, HELP_LOCK).pack(side=tk.LEFT)
        self.lock_button = ttk.Button(right, text="锁定这组", command=self.toggle_key_lock)
        self.lock_button.pack(side=tk.LEFT, padx=(4, 0))
        self.clear_lock_button = ttk.Button(right, text="清空", command=self.clear_lock)
        self.clear_lock_button.pack(side=tk.LEFT, padx=(4, 0))

        self.locked_keys_label = tk.Label(
            main_frame, text="锁定的键: 无", font=self._font_small, fg="#888888",
            bg=self._white, anchor="w", wraplength=330, justify=tk.LEFT
        )
        self.locked_keys_label.pack(fill=tk.X, pady=(0, 2))
        self.lock_status_label = tk.Label(
            main_frame, text="锁定状态: 未锁定", font=self._font_small, fg="red",
            bg=self._white, anchor="w"
        )
        self.lock_status_label.pack(fill=tk.X, pady=(0, 5))

        # ---- 宏序列（默认收起：只留一行；点「展开」才出文本框）----
        self.macro_frame = tk.Frame(main_frame, bg=self._white)
        self.macro_frame.pack(fill=tk.X)

        _box, right = self._row_box(self.macro_frame, "宏序列")
        self.macro_expand_button = self._link(right, "展开", self._on_macro_expand_click)
        self.macro_expand_button.pack(side=tk.LEFT)
        self.macro_enabled_var = tk.BooleanVar(value=False)
        self.macro_check = ttk.Checkbutton(
            right, text="启用", variable=self.macro_enabled_var,
            command=self._on_macro_enabled_toggle
        )
        self.macro_check.pack(side=tk.LEFT, padx=(6, 0))
        self._help_button(right, HELP_MACRO).pack(side=tk.LEFT, padx=(6, 0))

        self.macro_preview_label = tk.Label(
            self.macro_frame, text="", font=self._font_small, fg="#888888",
            bg=self._white, anchor="w", wraplength=330, justify=tk.LEFT
        )
        self.macro_preview_label.pack(fill=tk.X, pady=(0, 5))

        self.macro_body = ttk.Frame(self.macro_frame)
        tk.Label(self.macro_body, text="每行一套：触发键 | 序列 [| 单次/循环] [| 默认毫秒]",
                 font=self._font_small, fg="#888888", bg="#f0f0f0",
                 anchor="w").pack(fill=tk.X)
        self.macro_text = tk.Text(self.macro_body, height=4, width=40, wrap="word",
                                  font=self._font_mono, undo=True)
        self.macro_text.pack(fill=tk.X, pady=(2, 4))
        self.macro_text.bind("<KeyRelease>", self._schedule_macro_preview)
        self.macro_text.bind("<FocusOut>", self._schedule_macro_preview)
        self._set_macro_text(
            "left | left 50 alt 150 ctrl 50\n"
            "right | right 50 alt 150 ctrl 50"
        )

        _box, right = self._row_box(self.macro_body, "默认按住(ms)")
        self.macro_ms_var = tk.StringVar(value="100")
        self.macro_ms_spin = ttk.Spinbox(
            right, from_=10, to=60000, increment=10, width=8,
            textvariable=self.macro_ms_var
        )
        self.macro_ms_spin.pack(side=tk.LEFT)
        self.macro_ms_var.trace_add("write", lambda *_a: self._schedule_macro_preview())

        _box, right = self._row_box(self.macro_body, "全部按住循环")
        self.macro_loop_all_var = tk.BooleanVar(value=True)
        self.macro_loop_all_check = ttk.Checkbutton(
            right, text="没写方式的套都循环", variable=self.macro_loop_all_var,
            command=self._on_macro_loop_toggle
        )
        self.macro_loop_all_check.pack(side=tk.LEFT)

        # ---- 方向连发（同样默认收起）----
        self.combo_frame = tk.Frame(main_frame, bg=self._white)
        self.combo_frame.pack(fill=tk.X)

        _box, right = self._row_box(self.combo_frame, "方向连发")
        self.combo_expand_button = self._link(right, "展开", self._on_combo_expand_click)
        self.combo_expand_button.pack(side=tk.LEFT)
        self.combo_enabled_var = tk.BooleanVar(value=True)
        self.combo_check = ttk.Checkbutton(
            right, text="启用", variable=self.combo_enabled_var,
            command=self._on_combo_enabled_toggle
        )
        self.combo_check.pack(side=tk.LEFT, padx=(6, 0))
        self._help_button(right, HELP_COMBO).pack(side=tk.LEFT, padx=(6, 0))

        self.combo_preview_label = tk.Label(
            self.combo_frame, text="", font=self._font_small, fg="#888888",
            bg=self._white, anchor="w", wraplength=330, justify=tk.LEFT
        )
        self.combo_preview_label.pack(fill=tk.X, pady=(0, 5))

        self.combo_body = ttk.Frame(self.combo_frame)
        tk.Label(self.combo_body, text="每行一套：方向键 | 要连发的键 [| 间隔毫秒]",
                 font=self._font_small, fg="#888888", bg="#f0f0f0",
                 anchor="w").pack(fill=tk.X)
        self.combo_text = tk.Text(self.combo_body, height=3, width=40, wrap="word",
                                  font=self._font_mono, undo=True)
        self.combo_text.pack(fill=tk.X, pady=(2, 4))
        self.combo_text.bind("<KeyRelease>", self._schedule_combo_preview)
        self.combo_text.bind("<FocusOut>", self._schedule_combo_preview)
        self._set_combo_text(
            "# left | a\n"
            "# right | a"
        )

        _box, right = self._row_box(self.combo_body, "触发方式")
        self.combo_latch_var = tk.BooleanVar(value=True)
        self.combo_mode_hold = ttk.Radiobutton(
            right, text="按住才打", value=False, variable=self.combo_latch_var,
            command=self._on_combo_mode_change
        )
        self.combo_mode_hold.pack(side=tk.LEFT)
        self.combo_mode_latch = ttk.Radiobutton(
            right, text="按一下一直打", value=True, variable=self.combo_latch_var,
            command=self._on_combo_mode_change
        )
        self.combo_mode_latch.pack(side=tk.LEFT, padx=(8, 0))

        # ---- 其它（托盘 / 依赖）----
        _box, right = self._row_box(main_frame, "其它")
        self._help_button(right, HELP_MISC).pack(side=tk.LEFT)
        self.tray_button = ttk.Button(right, text="最小化到托盘",
                                      command=self.minimize_to_tray)
        self.tray_button.pack(side=tk.LEFT, padx=(4, 0))
        self.install_deps_button = ttk.Button(right, text="安装依赖",
                                              command=self.install_dependencies)
        self.install_deps_button.pack(side=tk.LEFT, padx=(4, 0))

        main_frame.columnconfigure(0, weight=1)
        self.root.columnconfigure(0, weight=1)
        self.root.rowconfigure(0, weight=1)

        # 注意：这里【没有】再绑 Tk 的 F1 —— 全局热键和窗口内绑定会各触发一次，
        # 合起来等于“开了又关”，看起来就是按 F1 没反应。
        self.root.protocol("WM_DELETE_WINDOW", self.on_closing)

        self._refresh_key_rows(force=True)

    # ------------------------------------------------------- 紧凑行的零件（界面）

    def _row_box(self, parent, label):
        """一行带框的「标签 | 控件」（照参考图的样子）：返回 (框, 右侧装控件的框)"""
        box = tk.Frame(parent, bd=1, relief="solid", bg=self._white)
        box.pack(fill=tk.X, pady=(0, 5))
        tk.Label(box, text=label, font=self._font_row, bg=self._white,
                 width=14, anchor="w", padx=8, pady=4).pack(side=tk.LEFT)
        right = tk.Frame(box, bg=self._white)
        right.pack(side=tk.RIGHT, padx=6)
        return box, right

    def _link(self, parent, text, command):
        """蓝色小链接（参考图里「关闭 / 更多设置」那种）"""
        return tk.Button(parent, text=text, command=command, bd=0, relief="flat",
                         bg=self._white, fg=self._link_color,
                         activebackground=self._white, activeforeground="#0b3d91",
                         cursor="hand2", font=self._font_small, padx=4, pady=1)

    def _help_button(self, parent, text):
        """小「?」：点开才看说明，平时一点都不占地方"""
        return tk.Button(parent, text="?", command=lambda: self._show_help(text),
                         bd=0, relief="flat", bg=self._white, fg=self._link_color,
                         activebackground=self._white, activeforeground="#0b3d91",
                         cursor="hand2", font=self._font_row, padx=4, pady=0)

    def _show_help(self, text):
        """「?」按钮弹出来的说明窗"""
        try:
            messagebox.showinfo("说明", text, parent=self.root)
        except Exception as e:
            print(f"说明窗打不开: {e}")

    # ---------------------------------------------------- 滚动（内容超屏才有用）

    def _sync_scrollbar(self):
        """内容比屏幕高才把滚动条挂上去，平时不占地方"""
        if self._scroll_needed:
            self._vsb.grid(row=0, column=1, sticky=(tk.N, tk.S))
        else:
            self._vsb.grid_remove()

    def _on_content_configure(self, event=None):
        self._canvas.configure(scrollregion=self._canvas.bbox("all"))

    def _on_canvas_configure(self, event):
        """内容跟着画布宽度走（不然窄窗口里右边会被切掉）"""
        self._canvas.itemconfigure(self._canvas_window, width=event.width)

    def _on_mousewheel(self, event):
        """滚轮滚整页；多行文本框自己滚自己，不抢它的"""
        if not self._scroll_needed or isinstance(event.widget, (tk.Text, tk.Listbox)):
            return
        self._canvas.yview_scroll(-1 if event.delta > 0 else 1, "units")

    # ------------------------------------------------------------- 每键间隔表

    def all_tokens(self):
        """输入框里的键 + 锁定住的键，去重后按顺序返回（键名小写）"""
        valid, _invalid = self.parse_keys()
        tokens = [key for _display, key in valid]
        for group in sorted(self.locked_keys):
            for key in group:
                if key not in tokens:
                    tokens.append(key)
        return tokens

    def _refresh_key_rows(self, event=None, force=False):
        """重建“每个键一行间隔”的表格；键的集合没变就不动（免得抢走焦点）"""
        tokens = self.all_tokens()
        if not force and tokens == self._row_order:
            return
        self._row_order = list(tokens)

        for child in self.rows_inner.winfo_children():
            child.destroy()
        self.row_vars = {}
        self.row_widgets = {}

        if not tokens:
            tk.Label(self.rows_inner, text="（输入框里写了键名，这里就一个键一行）",
                     font=self._font_small, fg="#888888", bg=self._white,
                     anchor="w").pack(fill=tk.X, pady=(0, 5))
            return

        for token in tokens:
            _box, right = self._row_box(self.rows_inner, token.upper())
            var = tk.StringVar(value=self.key_interval_str.get(token, ""))
            self.row_vars[token] = var
            var.trace_add("write", lambda *_a, t=token: self._on_row_write(t))
            spin = ttk.Spinbox(
                right, from_=0.01, to=2.0, increment=0.01,
                width=8, textvariable=var
            )
            spin.pack(side=tk.LEFT)
            self.row_widgets[token] = spin

    def _on_row_write(self, token):
        """把这一行的原始文本记下来，重建表格时不会丢"""
        var = self.row_vars.get(token)
        if var is not None:
            self.key_interval_str[token] = var.get()
        self._schedule_save()

    def _schedule_rows(self, event=None):
        """延迟一点重建（边打字边重建太抖）"""
        if self._rows_job is not None:
            try:
                self.root.after_cancel(self._rows_job)
            except Exception:
                pass
        self._rows_job = self.root.after(250, self._do_scheduled_rows)
        self._schedule_save()

    def _do_scheduled_rows(self):
        self._rows_job = None
        self._refresh_key_rows()

    def _set_rows_enabled(self, enabled):
        state = "normal" if enabled else "disabled"
        for spin in self.row_widgets.values():
            try:
                spin.config(state=state)
            except Exception:
                pass

    def _set_running(self, running):
        """监听中把参数控件锁住，免得边跑边改出乱子"""
        state = "disabled" if running else "normal"
        for w in (self.keys_entry, self.interval_spinbox,
                  self.lock_button, self.clear_lock_button,
                  self.macro_check, self.macro_text, self.macro_ms_spin,
                  self.macro_loop_all_check, self.combo_check, self.combo_text,
                  self.combo_mode_hold, self.combo_mode_latch):
            try:
                w.config(state=state)
            except Exception:
                pass
        self._set_rows_enabled(not running)
        self.toggle_button.config(text="停止监听" if running else "点击使用")

    # ------------------------------------------------------------- 宏序列

    def _fit_height(self):
        """窗口宽度固定 360，高度贴合内容；内容比屏幕还高才挂滚动条"""
        try:
            self.root.update_idletasks()
            need = self._content.winfo_reqheight() + 12
            room = self.root.winfo_screenheight() - 90   # 别顶出屏幕，不然底部按钮点不到
            self._scroll_needed = need > room
            self._sync_scrollbar()
            self.root.geometry("360x%d" % min(need, room))
            self.root.update_idletasks()
            self._canvas.itemconfigure(self._canvas_window,
                                       width=self._canvas.winfo_width())
            self.root.update_idletasks()
        except Exception:
            pass

    def _on_macro_enabled_toggle(self):
        """「启用宏序列」勾选变了（收放由「展开」管，两件事分开）"""
        self._refresh_macro_preview()
        self._schedule_save()

    def _on_macro_expand_click(self):
        """点「展开 / 收起」"""
        self.macro_expanded = not self.macro_expanded
        self._toggle_macro_body()

    def _toggle_macro_body(self):
        """按展开状态收放宏卡片的内容（用 pack，别跟 grid 混用）"""
        if self.macro_expanded:
            self.macro_body.pack(fill=tk.X)
            self.macro_expand_button.config(text="收起")
        else:
            self.macro_body.pack_forget()
            self.macro_expand_button.config(text="展开")
        self._refresh_macro_preview()
        self._fit_height()

    def _on_macro_loop_toggle(self):
        """“全部按住循环”勾选变了"""
        self._refresh_macro_preview()
        self._schedule_save()

    def parse_macro_sets(self):
        """
        解析宏文本框（一行一套：「触发键 | 序列 [| 单次/循环] [| 默认毫秒]」）。

        返回 (sets, errors)。sets 是**纯 Python 数据** —— 触发键的回调跑在
        键盘钩子线程里，不能在那里碰 Tk，所以这里解析好、线程只读结果：
            [{"trigger": "left", "steps": [("left", 50), ...],
              "loop": False, "default_ms": 100}, ...]
        """
        sets = []
        errors = []
        try:
            default_all = self._clamp_ms(int(float(self.macro_ms_var.get())))
        except Exception:
            default_all = 100

        loop_default = bool(self.macro_loop_all_var.get())
        by_trigger = {}
        for lineno, raw in enumerate(self.macro_text.get("1.0", tk.END).splitlines(), 1):
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            parts = [p.strip() for p in line.replace("｜", "|").split("|")]
            if len(parts) < 2:
                errors.append(f"第{lineno}行少了「|」（要写成 触发键 | 序列）")
                continue

            trigger_raw, seq_raw = parts[0], parts[1]
            loop = loop_default
            default_ms = default_all
            for extra in parts[2:]:
                if not extra:
                    continue
                word = extra.lower()
                if word in self.MACRO_MODE_WORDS:
                    loop = self.MACRO_MODE_WORDS[word]
                elif extra.isdigit():
                    default_ms = self._clamp_ms(int(extra))
                else:
                    errors.append(
                        f"第{lineno}行的「{extra}」既不是方式（单次/循环）也不是毫秒"
                    )

            trigger = self.key_to_vk(trigger_raw) if trigger_raw else None
            if trigger is None:
                errors.append(
                    f"第{lineno}行的触发键 {trigger_raw.upper() or '(空)'} 不认识"
                )
                continue
            if trigger in by_trigger:
                errors.append(
                    f"触发键 {trigger.upper()} 重复了（第{by_trigger[trigger]}行和第{lineno}行）"
                )
                continue
            by_trigger[trigger] = lineno

            steps, seq_errors = self._parse_sequence(seq_raw, default_ms)
            for message in seq_errors:
                errors.append(f"第{lineno}行：{message}")
            if not steps:
                if not seq_errors:
                    errors.append(f"第{lineno}行的序列是空的")
                continue
            sets.append({"trigger": trigger, "steps": steps,
                         "loop": loop, "default_ms": default_ms})
        return sets, errors

    def _clamp_ms(self, value):
        """按住时长限在 10ms~60s"""
        return min(max(int(value), 10), 60000)

    def _parse_sequence(self, text, default_ms):
        """
        把「w 400 e」解析成 [(键名, 毫秒), ...]。

        纯数字给前一个键当按住时长；但只认“前一个键还没显式写过”的那种，
        不然想把数字键 1 写进序列时会被当成时长吃掉。
        """
        steps = []   # [键名, 毫秒, 毫秒是不是自己写的]
        errors = []
        for token in text.split():
            if token.isdigit() and steps and not steps[-1][2]:
                steps[-1][1] = self._clamp_ms(int(token))
                steps[-1][2] = True
                continue
            name = self.key_to_vk(token)
            if name is None:
                errors.append(f"序列里的 {token.upper()} 不认识")
                continue
            steps.append([name, default_ms, False])
        return [(name, ms) for name, ms, _explicit in steps], errors

    def _set_macro_text(self, text):
        """填/替换宏文本框的内容（初始值和自测都用它）"""
        self.macro_text.delete("1.0", tk.END)
        self.macro_text.insert("1.0", text)

    def _schedule_macro_preview(self, event=None):
        """宏设置改动后延迟刷新预览（边打字边刷太抖）"""
        if self._macro_job is not None:
            try:
                self.root.after_cancel(self._macro_job)
            except Exception:
                pass
        self._macro_job = self.root.after(200, self._do_scheduled_macro)
        self._schedule_save()

    def _do_scheduled_macro(self):
        self._macro_job = None
        self._refresh_macro_preview()

    def _macro_preview_lines(self):
        """算出宏预览：(完整多行文本, 颜色, 一行摘要)。收起时只显示摘要。"""
        sets, errors = self.parse_macro_sets()
        if errors:
            joined = "；".join(errors)
            return joined, "#cc0000", joined
        if not self.macro_enabled_var.get():
            return "未启用（原来的按住连发不受影响）", "#888888", "未启用"
        if not sets:
            return "一套都没写", "#cc0000", "一套都没写（展开填：触发键 | 序列）"
        lines = []
        all_warns = []
        for i, macro in enumerate(sets, 1):
            total = sum(ms for _name, ms in macro["steps"])
            chain = " → ".join(
                f"{j}.{name.upper()}({ms}ms)"
                for j, (name, ms) in enumerate(macro["steps"], 1)
            )
            mode = "循环" if macro["loop"] else "单次"
            line = f"{i}.{macro['trigger'].upper()} {mode}：{chain}｜共 {total}ms"
            warns = []
            if macro["trigger"] == "f1":
                warns.append("F1 是开关")
            if any(name == macro["trigger"] for name, _ms in macro["steps"]):
                warns.append("触发键也在序列里")
            if warns:
                all_warns.extend(warns)
                line += "\n   ⚠ " + "；".join(warns)
            lines.append(line)
        summary = f"已启用 {len(sets)} 套 ｜ " + "、".join(
            f"{m['trigger'].upper()}{'循环' if m['loop'] else '单次'}" for m in sets)
        if all_warns:
            summary += f"（⚠ {len(set(all_warns))} 条提醒，展开看）"
        return "\n".join(lines), ("#cc6600" if all_warns else "#006600"), summary

    def _refresh_macro_preview(self, event=None):
        """把每套宏画到预览上：收起时只给一行摘要，展开才铺开细节"""
        if not hasattr(self, "macro_preview_label"):
            return
        full, color, summary = self._macro_preview_lines()
        self.macro_preview_label.config(
            text=full if self.macro_expanded else summary, foreground=color)

    def on_macro_trigger(self, event, macro_set):
        """
        某个触发键的钩子：按一下跑那一套。
        按住不放会不断来“按下”事件，所以只认第一次，松开后才允许下一次。
        """
        trigger = macro_set["trigger"]
        if event.event_type == "down":
            if trigger not in self._macro_held:
                self._macro_held.add(trigger)
                self._start_macro(macro_set)
        else:
            self._macro_held.discard(trigger)
        return True

    def _start_macro(self, macro_set):
        """
        起一个线程跑这一套宏。

        已经在跑别的时：正在跑的是一次性的 → 让它跑完（免得动作做一半）；
        正在跑的是按住循环那套 → 它占着不放，让位给新按的。
        """
        if not self.is_flooding or not macro_set or not macro_set.get("steps"):
            return
        active = [run for run in self._macro_runs if not run["abort"]]
        if active:
            if not any(run["loop"] for run in active):
                self._post(lambda: self.update_status("宏还在跑，等它跑完再按", "orange"))
                return
            for run in active:
                run["abort"] = True

        run = {"abort": False, "loop": bool(macro_set["loop"]),
               "trigger": macro_set["trigger"], "thread": None}
        self._macro_runs.append(run)
        thread = threading.Thread(
            target=self.macro_worker, args=(list(macro_set["steps"]), run), daemon=True
        )
        run["thread"] = thread
        thread.start()

    def _macro_press(self, token):
        if self.keyboard_lib is not None:
            self.keyboard_lib.press(token)
        elif self.use_win32:
            vk = self._win32_vk(token)
            if vk is not None:
                self.win32api.keybd_event(vk, 0, 0, 0)

    def _macro_release(self, token):
        if self.keyboard_lib is not None:
            self.keyboard_lib.release(token)
        elif self.use_win32:
            vk = self._win32_vk(token)
            if vk is not None:
                self.win32api.keybd_event(vk, 0, self.win32con.KEYEVENTF_KEYUP, 0)

    def _macro_sleep(self, seconds, run):
        """可打断的等待：被抢占/停止监听/关窗时立刻退出；返回 False 表示被叫停"""
        deadline = time.time() + seconds
        while True:
            if run["abort"] or not self.is_flooding:
                return False
            remain = deadline - time.time()
            if remain <= 0:
                return True
            time.sleep(remain if remain < 0.01 else 0.01)

    def macro_worker(self, steps, run):
        """
        跑一套宏：按住 → 等 → 松开，按顺序走完。

        run["loop"]（按住时循环）就一轮接一轮地跑，直到触发键松开、被抢占或停止监听；
        松开触发键**不会截断当前这一步**，只在这一轮跑完后停下 —— 免得把
        一个“按住 400ms”撑到一半就掐掉。
        中止标记放在 run 里（而不是 self 上）：多个触发键可能交替抢占，
        用共享的一个标记会断错人。
        """
        if not steps:
            return
        name = run["trigger"].upper()
        held = None
        error = None
        aborted = False
        rounds = 0
        index = 0
        try:
            while True:
                for index, (token, ms) in enumerate(steps, 1):
                    if run["abort"] or not self.is_flooding:
                        aborted = True
                        break
                    self._macro_press(token)
                    held = token
                    if not self._macro_sleep(ms / 1000.0, run):
                        aborted = True
                        break
                    self._macro_release(token)
                    held = None
                rounds += 1
                if aborted or error is not None:
                    break
                if not run["loop"]:
                    break
                if (run["abort"] or not self.is_flooding
                        or run["trigger"] not in self._macro_held):
                    break
        except Exception as e:
            error = e
            print(f"宏执行出错: {e}")
        finally:
            if held is not None:
                # 中途被打断时手里还按着键，必须放开，不然游戏里那个键会一直按着
                try:
                    self._macro_release(held)
                except Exception:
                    pass
            try:
                self._macro_runs.remove(run)
            except ValueError:
                pass
            if error is not None:
                msg, color = f"宏 {name} 出错: {error}", "red"
            elif aborted:
                msg, color = f"宏 {name}: 中途停了（第 {index} 步）", "orange"
            elif run["loop"] and rounds > 1:
                msg, color = f"宏 {name}: 按住循环跑了 {rounds} 轮", "green"
            else:
                msg, color = f"宏 {name}: 跑完一轮（{len(steps)} 步）", "green"
            self._post(lambda m=msg, c=color: self.update_status(m, c))

    # ----------------------------------------------------------- 方向连发

    def _toggle_combo_body(self):
        """按展开状态收放方向连发卡片的内容（用 pack，别跟 grid 混用）"""
        if self.combo_expanded:
            self.combo_body.pack(fill=tk.X)
            self.combo_expand_button.config(text="收起")
        else:
            self.combo_body.pack_forget()
            self.combo_expand_button.config(text="展开")
        self._refresh_combo_preview()
        self._fit_height()

    def _on_combo_enabled_toggle(self):
        """「启用方向连发」勾选变了（收放由「展开」管）"""
        self._refresh_combo_preview()
        self._schedule_save()

    def _on_combo_expand_click(self):
        """点「展开 / 收起」"""
        self.combo_expanded = not self.combo_expanded
        self._toggle_combo_body()

    def _on_combo_mode_change(self):
        """触发方式改了（按住才打 / 按一下一直打）"""
        self._refresh_combo_preview()
        self._schedule_save()

    def parse_combo_sets(self):
        """
        解析方向连发文本框（一行一套：「方向键 | 要连发的键 [| 间隔毫秒]」）。

        返回 (sets, errors)，sets 是**纯 Python 数据** —— 方向键的回调跑在
        键盘钩子线程里，不能在那里碰 Tk：
            [{"trigger": "left", "keys": ["ctrl"], "interval": 0.08}, ...]
        interval 是 None 表示没写 → 用那个键自己的连发间隔（每键间隔优先，否则默认）。
        """
        sets = []
        errors = []
        seen = {}
        for lineno, raw in enumerate(self.combo_text.get("1.0", tk.END).splitlines(), 1):
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            parts = [p.strip() for p in line.replace("｜", "|").split("|")]
            if len(parts) < 2 or not parts[0] or not parts[1]:
                errors.append(f"第{lineno}行要写成 方向键 | 要连发的键 [| 间隔毫秒]")
                continue

            trigger = self.key_to_vk(parts[0])
            if trigger is None:
                errors.append(f"第{lineno}行的方向键 {parts[0].upper()} 不认识")
                continue
            if trigger in seen:
                errors.append(
                    f"方向键 {trigger.upper()} 重复了（第{seen[trigger]}行和第{lineno}行）")
                continue
            seen[trigger] = lineno

            keys = []
            tokens = parts[1].split()
            trailing_ms = None
            for idx, token in enumerate(tokens):
                # 间隔跟在键后面也认（left | a 100）—— 但只认多位数：
                # keyboard 库里没有 "100" 这种键名，而单个数字（1、2）真的是键，
                # 所以 `left | 1 2` 仍然是“键 1 和键 2”，不会被当成间隔吃掉
                if (idx == len(tokens) - 1 and len(token) > 1 and token.isdigit()
                        and self.key_to_vk(token) is None):
                    trailing_ms = self._clamp_ms(int(token))
                    continue
                name = self.key_to_vk(token)
                if name is None:
                    errors.append(f"第{lineno}行的连发键 {token.upper()} 不认识")
                    continue
                keys.append(name)
            if not keys:
                continue      # 错名已经报过了；一个都不剩就不成一套

            interval = (trailing_ms / 1000.0) if trailing_ms is not None else None
            for extra in parts[2:]:
                if not extra:
                    continue
                try:
                    interval = self._clamp_ms(int(float(extra))) / 1000.0
                except (ValueError, OverflowError):
                    errors.append(f"第{lineno}行的「{extra}」不是间隔毫秒数")
            sets.append({"trigger": trigger, "keys": keys, "interval": interval})
        return sets, errors

    def _set_combo_text(self, text):
        """填/替换方向连发文本框的内容（初始值和自测都用它）"""
        self.combo_text.delete("1.0", tk.END)
        self.combo_text.insert("1.0", text)

    def _schedule_combo_preview(self, event=None):
        """设置改动后延迟刷新预览（边打字边刷太抖）"""
        if self._combo_job is not None:
            try:
                self.root.after_cancel(self._combo_job)
            except Exception:
                pass
        self._combo_job = self.root.after(200, self._do_scheduled_combo)
        self._schedule_save()

    def _do_scheduled_combo(self):
        self._combo_job = None
        self._refresh_combo_preview()

    def _combo_preview_lines(self):
        """算出方向连发预览：(完整多行文本, 颜色, 一行摘要)"""
        sets, errors = self.parse_combo_sets()
        if errors:
            joined = "；".join(errors)
            return joined, "#cc0000", joined
        if not self.combo_enabled_var.get():
            return "未启用（方向键跟原来一样）", "#888888", "未启用"
        if not sets:
            return ("一套都没写（上面填：left | 你要连发的键）", "#cc6600",
                    "一套都没写（展开填：方向键 | 要连发的键）")

        # 宏开着与否都算上：写了同一把键，开了宏就会两边一起动，得先说一声
        macro_triggers = {m["trigger"] for m in self.macro_sets}
        macro_sets, _macro_errors = self.parse_macro_sets()
        macro_triggers |= {m["trigger"] for m in macro_sets}
        mode = "按一下锁住" if self.combo_latch_var.get() else "按住才跑"
        lines = []
        all_warns = []
        for i, combo in enumerate(sets, 1):
            keys = " ".join(k.upper() for k in combo["keys"])
            gap = (f"{combo['interval'] * 1000:.0f}ms" if combo["interval"]
                   else "默认间隔")
            line = f"{i}.{combo['trigger'].upper()} {mode} → 不停按 {keys}｜每轮 {gap}"
            warns = []
            if combo["trigger"] in macro_triggers:
                warns.append("和宏的触发键撞车了")
            for key in combo["keys"]:
                if key == combo["trigger"]:
                    warns.append("连发键就是触发键本身")
                elif key in DIRECTION_KEYS:
                    warns.append(f"{key.upper()} 是方向键，库发的可能被当成小键盘")
            if warns:
                all_warns.extend(dict.fromkeys(warns))
                line += "\n   ⚠ " + "；".join(dict.fromkeys(warns))
            lines.append(line)
        summary = "已启用 %d 套 ｜ " % len(sets) + "、".join(
            "%s→%s" % (c["trigger"].upper(), " ".join(k.upper() for k in c["keys"]))
            for c in sets)
        summary += " ｜ " + mode
        if all_warns:
            summary += "（⚠ 有提醒，展开看）"
        return "\n".join(lines), ("#cc6600" if all_warns else "#006600"), summary

    def _refresh_combo_preview(self, event=None):
        """收起时只给一行摘要，展开才铺开细节"""
        if not hasattr(self, "combo_preview_label"):
            return
        full, color, summary = self._combo_preview_lines()
        self.combo_preview_label.config(
            text=full if self.combo_expanded else summary, foreground=color)

    def on_combo_trigger(self, event, combo_set):
        """
        某个方向键的钩子。

        按住模式（_combo_latch=False）：按住 → 起一个线程替你不停按；松开 → 叫停它。
        锁住模式（_combo_latch=True）：按一下 → 一直按（手松开也继续，人就停在原地打）；
            再按一下同一个方向 → 停；按另一个方向 → 换过去（同一时间只锁一个方向）。

        两种模式下“按住不放”都会被系统重复发“按下”事件，所以只认第一次。
        _combo_latch 是 Tk 线程在开始监听时缓存的纯布尔 —— 这个回调跑在键盘钩子
        线程里，不能在这里读 Tk 变量。
        """
        trigger = combo_set["trigger"]
        if event.event_type != "down":
            self._combo_held.discard(trigger)
            if not self._combo_latch:
                self._stop_combo(trigger)
            return True
        if trigger in self._combo_held:
            return True      # 按住不放时系统重复发的“按下”，不算第二次按
        self._combo_held.add(trigger)

        if not self._combo_latch:
            self._start_combo(combo_set)
            return True
        # 锁住模式：同一个方向再按一下 = 停；否则换过去（旧的先停）
        if any(run["trigger"] == trigger and not run["abort"]
               for run in self._combo_runs):
            self._stop_combo(trigger)
        else:
            for run in list(self._combo_runs):
                run["abort"] = True
            self._start_combo(combo_set)
        return True

    def _start_combo(self, combo_set):
        """替这个方向键起一个连发线程（已经在跑的同一个方向不重复起）"""
        if not self.is_flooding or not combo_set or not combo_set.get("keys"):
            return
        for run in self._combo_runs:
            if run["trigger"] == combo_set["trigger"] and not run["abort"]:
                return
        run = {"abort": False, "trigger": combo_set["trigger"],
               "keys": list(combo_set["keys"]), "interval": combo_set["interval"],
               "thread": None}
        self._combo_runs.append(run)
        thread = threading.Thread(target=self.combo_worker, args=(run,), daemon=True)
        run["thread"] = thread
        thread.start()

    def _stop_combo(self, trigger):
        """松开方向键就叫停它那一份（不等线程，它自己会在下一小步退出）"""
        for run in self._combo_runs:
            if run["trigger"] == trigger:
                run["abort"] = True

    def _combo_sleep(self, seconds, run):
        """可打断的等待（与 _macro_sleep 同一把秤，但两条路各自留着，自测互不影响）"""
        deadline = time.time() + seconds
        while True:
            if run["abort"] or not self.is_flooding:
                return False
            remain = deadline - time.time()
            if remain <= 0:
                return True
            time.sleep(remain if remain < 0.01 else 0.01)

    def combo_worker(self, run):
        """
        方向连发线程：把这一套里的键挨个按一遍算一轮，歇一下再下一轮，
        直到方向键松开、停止监听或关窗。

        为什么是“按一下”而不是一直按住：方向键本身是你在按（物理键照送游戏），
        本工具只补另一把键的那份。
        """
        keys = run["keys"]
        try:
            while not run["abort"] and self.is_flooding:
                for key in keys:
                    if run["abort"] or not self.is_flooding:
                        break
                    delay = (self.interval_for(key) if run["interval"] is None
                             else run["interval"])
                    self.send_key_event(key)
                    if not self._combo_sleep(delay, run):
                        break
        except Exception as e:
            print(f"方向连发出错: {e}")
            self._post(lambda: self.update_status(f"方向连发出错: {e}", "red"))
        finally:
            try:
                self._combo_runs.remove(run)
            except ValueError:
                pass

    # --------------------------------------------------------------- 锁定

    def toggle_key_lock(self):
        """把输入框里当前的这组键钉住 / 解除钉住"""
        valid, invalid = self.parse_keys()
        if invalid:
            self.update_lock_status("错误: 无法识别的键名 " + " ".join(invalid), "red")
            return
        if not valid:
            self.update_lock_status("错误: 输入框里没有有效的按键", "red")
            return

        group = tuple(sorted({key for _display, key in valid}))
        if group in self.locked_keys:
            self.locked_keys.discard(group)
        else:
            self.locked_keys.add(group)
        self._refresh_lock_ui()
        self._refresh_key_rows(force=True)
        self._schedule_save()

    def clear_lock(self):
        """清空全部锁定（改过输入框之后，原来那组可能已经对不上，所以留个清空的口）"""
        self.locked_keys.clear()
        self._refresh_lock_ui()
        self._refresh_key_rows(force=True)
        self._schedule_save()

    def _refresh_lock_ui(self):
        n = len(self.locked_keys)
        self.lock_button.config(text="解除锁定" if n else "锁定这组")
        self.update_lock_status(
            f"已锁定 {n} 组" if n else "未锁定",
            "green" if n else "red"
        )
        if self.locked_keys:
            text = "锁定的键: " + ", ".join(
                "+".join(group).upper() for group in sorted(self.locked_keys)
            )
        else:
            text = "锁定的键: 无"
        self.locked_keys_label.config(text=text)

    def update_lock_status(self, text, color):
        """更新锁定状态标签"""
        self.lock_status_label.config(text=text, foreground=color)

    # --------------------------------------------------------------- 解析

    def parse_keys(self):
        """
        解析输入框里的按键。

        返回 (有效键列表 [(显示名, 键名)], 无效键名列表) ——
        无效的键名要报出来，不能像原来那样悄悄丢掉（那样表现为“点了没反应”）。
        """
        raw = self.keys_entry.get().strip().upper()
        if not raw:
            return [], []

        valid = []
        invalid = []
        seen = set()
        for token in raw.split():
            name = token.strip()
            if not name:
                continue
            key = self.key_to_vk(name)
            if key is None:
                invalid.append(name)
            elif key not in seen:
                seen.add(key)
                valid.append((name, key))
        return valid, invalid

    def key_to_vk(self, name):
        """
        校验并归一化键名：能识别返回小写键名，识别不了返回 None。

        原版在装了 keyboard 库时无条件 `return key.lower()`，等于不校验，
        于是“你好”“AA”这种也能混过去，到 hook_key 才抛异常 —— 而 .pyw 没控制台，
        异常被吞掉，用户看到的只是“点了没反应”。
        """
        n = (name or "").strip().lower()
        if not n:
            return None
        if self.keyboard_lib is not None:
            try:
                self.keyboard_lib.key_to_scan_codes(n)
            except Exception:
                return None
            return n
        if self.use_win32:
            return n if self._win32_vk(name) is not None else None
        return None

    def _win32_vk(self, key):
        """keyboard 库不可用时，把键名映射成 win32 虚拟键码（保留的降级路径）"""
        if not self.use_win32:
            return None
        key = str(key).strip().upper()
        if not key:
            return None

        special_keys = {
            'SPACE': self.win32con.VK_SPACE,
            'ENTER': self.win32con.VK_RETURN,
            'ESCAPE': self.win32con.VK_ESCAPE,
            'BACKSPACE': self.win32con.VK_BACK,
            'TAB': self.win32con.VK_TAB,
            'SHIFT': self.win32con.VK_SHIFT,
            'CONTROL': self.win32con.VK_CONTROL,
            'ALT': self.win32con.VK_MENU,
            'CAPSLOCK': self.win32con.VK_CAPITAL,
            'NUMLOCK': self.win32con.VK_NUMLOCK,
            'SCROLLLOCK': self.win32con.VK_SCROLL,
            'INSERT': self.win32con.VK_INSERT,
            'DELETE': self.win32con.VK_DELETE,
            'HOME': self.win32con.VK_HOME,
            'END': self.win32con.VK_END,
            'PAGEUP': self.win32con.VK_PRIOR,
            'PAGEDOWN': self.win32con.VK_NEXT,
            'UP': self.win32con.VK_UP,
            'DOWN': self.win32con.VK_DOWN,
            'LEFT': self.win32con.VK_LEFT,
            'RIGHT': self.win32con.VK_RIGHT,
        }
        if key in special_keys:
            return special_keys[key]
        if key.startswith('F') and key[1:].isdigit():
            num = int(key[1:])
            if 1 <= num <= 24:
                return self.win32con.VK_F1 + num - 1
        if len(key) == 1:
            return ord(key)
        return None

    # --------------------------------------------------------------- 连发

    def interval_for(self, token):
        """某个键的连发间隔：单独设过就用单独的，否则用默认值"""
        return self.key_intervals.get(token, self.interval)

    def on_key_event(self, event):
        """
        键事件回调（按下抬起共用一个 —— keyboard 的 hook_key 只收一个回调）。
        不再拦截物理按键：物理键照常送到游戏，本工具只是额外多送一份连发。
        """
        token = self.flood_scan.get(event.scan_code)
        if token is None:
            return True
        if event.event_type == "down":
            self._begin_flood(token, event.scan_code)
        else:
            self._end_flood(event.scan_code)
        return True

    def _begin_flood(self, token, scan_code):
        if not self.is_flooding:
            return
        self.active_token = token
        self.active_scan = scan_code
        if self.flood_thread is None:
            self.flood_thread = threading.Thread(target=self.flood_worker, daemon=True)
            self.flood_thread.start()

    def _end_flood(self, scan_code):
        if self.active_scan == scan_code:
            self.active_token = None
            self.active_scan = None

    def send_key_event(self, token):
        """发一次“按下+释放”"""
        try:
            if self.keyboard_lib is not None:
                self.keyboard_lib.press_and_release(token)
            elif self.use_win32:
                vk = self._win32_vk(token)
                if vk is None:
                    return
                self.win32api.keybd_event(vk, 0, 0, 0)  # 按下键
                time.sleep(0.01)
                self.win32api.keybd_event(vk, 0, self.win32con.KEYEVENTF_KEYUP, 0)  # 释放键
        except Exception as e:
            print(f"发送按键事件出错: {e}")

    def _sleep_until(self, deadline):
        """可被“松手”立刻打断的等待（否则间隔设 1 秒，松开后还要把这一下打完）"""
        while self.active_token is not None and self.is_flooding:
            remain = deadline - time.time()
            if remain <= 0:
                return
            time.sleep(remain if remain < 0.01 else 0.01)

    def flood_worker(self):
        """连发线程：按住期间反复发送，直到松手或被停止"""
        try:
            while self.active_token is not None and self.is_flooding:
                token = self.active_token
                # 安全网：万一“抬起”事件丢了（切窗口、事件被吞），别一直发下去
                if (self.active_scan is not None and self.keyboard_lib is not None
                        and not self.keyboard_lib.is_pressed(self.active_scan)):
                    break
                delay = self.interval_for(token)
                self.send_key_event(token)
                self._sleep_until(time.time() + delay)
        finally:
            self.flood_thread = None

    # ----------------------------------------------------------- 开始/停止

    def toggle_listening(self):
        """切换监听状态"""
        if not self.is_flooding:
            self.start_listening()
        else:
            self.stop_listening()

    def start_listening(self):
        """开始监听"""
        valid, invalid = self.parse_keys()
        if invalid:
            self.update_status("错误: 无法识别的键名 " + " ".join(invalid), "red")
            return

        tokens = self.all_tokens()
        if not tokens:
            self.update_status("错误: 没有有效的按键", "red")
            return

        if self.keyboard_lib is None:
            self.update_status("错误: 需要 keyboard 库才能监听按键", "red")
            return

        # 默认间隔
        try:
            interval = float(self.interval_var.get())
        except ValueError:
            self.update_status("错误: 默认间隔不是数字", "red")
            return
        self.interval = min(max(interval, 0.01), 5.0)
        self.interval_var.set(f"{self.interval:g}")

        # 每键间隔（留空=不覆盖）
        self.key_intervals = {}
        for token in tokens:
            raw = self.key_interval_str.get(token, "").strip()
            if not raw:
                continue
            try:
                value = float(raw)
            except ValueError:
                self.update_status(f"错误: {token.upper()} 的间隔不是数字", "red")
                return
            self.key_intervals[token] = min(max(value, 0.01), 5.0)

        # 键名 -> scan code（用 scan code 认键，别名/大小写/组合写法都不会漏）
        self.flood_keys = list(valid)
        self.flood_scan = {}
        try:
            for token in tokens:
                for scan_code in self.keyboard_lib.key_to_scan_codes(token):
                    self.flood_scan.setdefault(scan_code, token)
        except Exception as e:
            self.update_status(f"错误: 解析键名失败 {e}", "red")
            return

        # 注册键钩子（一个键一个；不再传 suppress ——
        # 物理按键照常送到游戏，以前是把“抬起回调”塞进第三个参数、
        # 把 suppress 顶成真，纯属误打误撞）
        self._release_key_hooks()
        try:
            for token in tokens:
                self._key_hook_removers.append(
                    self.keyboard_lib.hook_key(token, self.on_key_event)
                )
        except Exception as e:
            self._release_key_hooks()
            self.update_status(f"错误: 注册按键钩子失败 {e}", "red")
            return

        # 宏（可选）：不勾选/一套都没写 = 完全不影响原来的按住连发
        sets, macro_errors = self.parse_macro_sets()
        if self.macro_enabled_var.get():
            if macro_errors:
                self._release_key_hooks()
                self.update_status("错误: 宏序列 " + "；".join(macro_errors), "red")
                return
            if not sets:
                self._release_key_hooks()
                self.update_status("错误: 宏序列一套都没写", "red")
                return
            self._macro_runs.clear()
            self._macro_held.clear()
            for macro in sets:
                try:
                    # 把“哪一套”用闭包钉在回调上（每套一个触发键，各管各的）
                    self._key_hook_removers.append(
                        self.keyboard_lib.hook_key(
                            macro["trigger"],
                            lambda event, m=macro: self.on_macro_trigger(event, m)
                        )
                    )
                except Exception as e:
                    self._release_key_hooks()
                    self.update_status(f"错误: 注册触发键失败 {e}", "red")
                    return
            self.macro_sets = sets
        else:
            self.macro_sets = []

        # 方向连发（可选）：按住方向键就替你不停按另一个键
        combos, combo_errors = self.parse_combo_sets()
        if self.combo_enabled_var.get():
            if combo_errors:
                self._release_key_hooks()
                self.update_status("错误: 方向连发 " + "；".join(combo_errors), "red")
                return
            self._combo_runs.clear()
            self._combo_held.clear()
            # 触发方式缓存成纯布尔：钩子线程不能读 Tk 变量
            self._combo_latch = bool(self.combo_latch_var.get())
            for combo in combos:
                try:
                    self._key_hook_removers.append(
                        self.keyboard_lib.hook_key(
                            combo["trigger"],
                            lambda event, c=combo: self.on_combo_trigger(event, c)
                        )
                    )
                except Exception as e:
                    self._release_key_hooks()
                    self.update_status(f"错误: 注册方向键失败 {e}", "red")
                    return
            self.combo_sets = combos
        else:
            self.combo_sets = []

        self._ensure_hotkeys()
        self.is_flooding = True
        self._set_running(True)

        tip = f"状态: 监听中（{len(tokens)} 键）按住即连发"
        if self.macro_sets:
            tip += f"；宏 {len(self.macro_sets)} 套"
        if self.combo_sets:
            tip += f"；方向连发 {len(self.combo_sets)} 套"
        if any(scan == F1_SCAN_CODE for scan in self.flood_scan):
            tip += " ⚠ 含 F1，与开关热键冲突"
        self.update_status(tip, "green")

    def stop_listening(self):
        """停止监听（只卸按键钩子，F1 留着，随时能再开）"""
        self.is_flooding = False
        self.active_token = None
        self.active_scan = None
        for run in list(self._macro_runs):   # 正在跑的宏也要一起停
            run["abort"] = True
        self._macro_held.clear()
        for run in list(self._combo_runs):   # 方向连发也要一起停
            run["abort"] = True
        self._combo_held.clear()
        self._release_key_hooks()
        self._set_running(False)
        hotkey = "F1 仍可重新开始" if self._hotkey_remover is not None else "用按钮重新开始"
        self.update_status(f"状态: 已停止（{hotkey}）", "red")

    # --------------------------------------------------------------- 托盘

    def minimize_to_tray(self):
        """最小化到系统托盘"""
        if self.tray_icon is not None:
            self.update_status("已经最小化到托盘了", "blue")
            return
        try:
            import pystray
            from PIL import Image, ImageDraw

            def create_image():
                width = height = 64
                image = Image.new('RGB', (width, height), (255, 255, 255))
                dc = ImageDraw.Draw(image)
                dc.rectangle([0, 0, width, height], fill=(34, 139, 34))
                dc.text((10, 25), "KF", fill=(255, 255, 255))
                return image

            def on_quit(icon, item):
                self._post(self.on_closing)

            def on_restore(icon, item):
                self._post(self._restore_from_tray)

            def on_toggle_listen(icon, item):
                self._post(self.toggle_listening)

            menu = pystray.Menu(
                pystray.MenuItem("显示主窗口", on_restore),
                pystray.MenuItem("开启/关闭监听", on_toggle_listen),
                pystray.MenuItem("退出", on_quit)
            )

            self.tray_icon = pystray.Icon(
                "key_flood_tool", create_image(), "键盘按键连发工具", menu
            )
            self.root.withdraw()
            self.minimized_to_tray = True
            threading.Thread(target=self.tray_icon.run, daemon=True).start()
        except ImportError:
            # 没有 pystray 就退回普通最小化（点“安装依赖”可以装上）
            self.root.iconify()
            self.minimized_to_tray = True
            self.update_status("已最小化到任务栏（装 pystray 可进托盘）", "blue")

    def _restore_from_tray(self):
        if self.tray_icon is not None:
            try:
                self.tray_icon.stop()
            except Exception:
                pass
            self.tray_icon = None
        self.root.deiconify()
        self.minimized_to_tray = False

    # --------------------------------------------------------------- 依赖

    def install_dependencies(self):
        """安装依赖库"""
        def install():
            try:
                self.lib_status_label.config(text="正在安装…", foreground="orange")
                self.root.update()

                subprocess.check_call([sys.executable, "-m", "pip", "install", "keyboard"])
                try:
                    subprocess.check_call(
                        [sys.executable, "-m", "pip", "install", "pystray", "Pillow"]
                    )
                except Exception:
                    print("系统托盘库安装失败，将使用标准最小化")

                import keyboard
                self.keyboard_lib = keyboard
                self.use_win32 = False
                self.lib_status_label.config(text="keyboard（已装好）", foreground="blue")
                self._post(self._ensure_hotkeys)  # 原来没库，F1 没注册上，这里补一次
                self._post(lambda: self.update_status("依赖安装成功，请重新开始监听", "green"))
            except subprocess.CalledProcessError as e:
                self._post(lambda: self.update_status("依赖安装失败，请手动安装", "red"))
                print(f"安装失败: {e}")
            except Exception as e:
                self._post(lambda: self.update_status("依赖安装失败，请手动安装", "red"))
                print(f"错误: {e}")

        threading.Thread(target=install, daemon=True).start()

    # --------------------------------------------------------------- 杂项

    # ------------------------------------------------------------- 设置

    def _collect_settings(self):
        """把界面上要记住的东西收成一个 dict（纯数据，能直接 json 落盘）"""
        return {
            "version": 1,
            "keys": self.keys_entry.get(),
            "interval": self.interval_var.get(),
            "key_intervals": dict(self.key_interval_str),
            "locked_keys": [list(group) for group in sorted(self.locked_keys)],
            "macro_enabled": bool(self.macro_enabled_var.get()),
            "macro_text": self.macro_text.get("1.0", tk.END).strip("\n"),
            "macro_ms": self.macro_ms_var.get(),
            "macro_loop_all": bool(self.macro_loop_all_var.get()),
            "combo_enabled": bool(self.combo_enabled_var.get()),
            "combo_text": self.combo_text.get("1.0", tk.END).strip("\n"),
            "combo_latch": bool(self.combo_latch_var.get()),
        }

    def _apply_settings(self, data):
        """把 dict 填回界面（缺项或类型不对就跳过，不炸）"""
        if not isinstance(data, dict):
            return False
        try:
            if isinstance(data.get("keys"), str):
                self.keys_entry.delete(0, tk.END)
                self.keys_entry.insert(0, data["keys"])
            if isinstance(data.get("interval"), str):
                self.interval_var.set(data["interval"])
            raw_intervals = data.get("key_intervals")
            if isinstance(raw_intervals, dict):
                self.key_interval_str = {str(k): str(v) for k, v in raw_intervals.items()}
            raw_locked = data.get("locked_keys")
            if isinstance(raw_locked, list):
                self.locked_keys = {
                    tuple(str(k) for k in group)
                    for group in raw_locked if isinstance(group, list)
                }
            if isinstance(data.get("macro_text"), str):
                self._set_macro_text(data["macro_text"])
            if isinstance(data.get("combo_text"), str):
                self._set_combo_text(data["combo_text"])
            if isinstance(data.get("macro_ms"), str):
                self.macro_ms_var.set(data["macro_ms"])
            for flag, var in (("macro_enabled", self.macro_enabled_var),
                              ("macro_loop_all", self.macro_loop_all_var),
                              ("combo_enabled", self.combo_enabled_var),
                              ("combo_latch", self.combo_latch_var)):
                if isinstance(data.get(flag), bool):
                    var.set(data[flag])
        except Exception as e:
            print(f"恢复设置时出错: {e}")
            return False

        self._refresh_key_rows(force=True)
        self._refresh_lock_ui()
        self._refresh_macro_preview()
        self._refresh_combo_preview()
        return True

    def _load_settings(self):
        """启动时把上次的设置读回来（读不出来就用默认值）"""
        if self._use_embedded_settings:
            data = embedded_settings_source()
            if not data:
                return False
            ok = self._apply_settings(data)
            if ok:
                print("已恢复上次的设置（脚本内嵌，没有外部文件）")
            return ok
        # 打包成 exe 后改不了自己，那种情况下退回脚本旁边那个 json
        try:
            with open(self._settings_file, "r", encoding="utf-8") as f:
                data = json.load(f)
        except FileNotFoundError:
            return False
        except Exception as e:
            print(f"读取设置失败（忽略，用默认值）: {e}")
            return False
        ok = self._apply_settings(data)
        if ok:
            print(f"已恢复上次的设置: {self._settings_file}")
        return ok

    def _save_settings(self):
        """设置落盘（内嵌模式＝改写本脚本那段标记；都是先写临时文件再替换）"""
        data = self._collect_settings()
        if self._use_embedded_settings:
            try:
                rewrite_embedded_settings(data, target=self._script_path)
                return True
            except Exception as e:
                print(f"保存设置失败（本次改动只在内存里）: {e}")
                return False
        try:
            tmp = self._settings_file + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
            os.replace(tmp, self._settings_file)
            return True
        except Exception as e:
            print(f"保存设置失败: {e}")
            return False

    def _schedule_save(self, event=None):
        """改动后延迟落盘（边打字边写文件没必要）"""
        if self._save_job is not None:
            try:
                self.root.after_cancel(self._save_job)
            except Exception:
                pass
        self._save_job = self.root.after(800, self._do_scheduled_save)

    def _do_scheduled_save(self):
        self._save_job = None
        self._save_settings()

    def update_status(self, text, color):
        """更新状态标签（界面上那行已经写着「状态」，开头重复的就去掉）"""
        if text.startswith("状态: "):
            text = text[4:]
        self.status_label.config(text=text, foreground=color)

    def on_closing(self):
        """窗口关闭事件（走之前把设置落盘）"""
        self._save_settings()
        try:
            if self.tray_icon is not None:
                self.tray_icon.stop()
                self.tray_icon = None
        except Exception:
            pass
        self.stop_listening()
        self._release_hooks()
        self.root.quit()
        self.root.destroy()

    def run(self):
        """运行工具"""
        self.root.mainloop()


# ---------------------------------------------------------------- 离线自测

class _FakeKeyboard:
    """自测替身：只记录调用，不碰真实键盘钩子"""

    _TABLE = {
        "e": (18,), "q": (16,), "space": (57,),
        "up": (72,), "r": (19,), "f1": (59,),
        "w": (17,), "ctrl": (29,), "1": (2,), "2": (3,),
        "left": (75,), "right": (77,), "alt": (56,), "a": (30,),
    }

    def __init__(self):
        self.hooked = []    # (键名, suppress, 回调)
        self.hotkeys = []
        self.removed = []
        self.sent = []
        self.events = []    # 宏用的按下/释放流水
        self.pressed = set()

    def key_to_scan_codes(self, name):
        if name not in self._TABLE:
            raise ValueError("Key name %r is not mapped to any known key." % name)
        return self._TABLE[name]

    def hook_key(self, name, callback, suppress=False):
        self.hooked.append((name, suppress, callback))

        def remove():
            self.removed.append(name)
        return remove

    def add_hotkey(self, key, callback):
        self.hotkeys.append(key)

        def remove():
            self.removed.append("hotkey:" + key)
        return remove

    def is_pressed(self, key):
        return key in self.pressed

    def press_and_release(self, key):
        self.sent.append(key)

    def press(self, key):
        self.events.append(("press", key))

    def release(self, key):
        self.events.append(("release", key))


class _FakeEvent:
    def __init__(self, event_type, scan_code):
        self.event_type = event_type
        self.scan_code = scan_code
        self.name = None


def run_selftest():
    """离线自测：用替身库跑关键路径，不注册真实钩子、不弹 UAC"""
    passed = []
    failed = []

    def check(name, cond, extra=""):
        (passed if cond else failed).append(name)
        tail = f"  {extra}" if extra else ""
        print(("  [PASS] " if cond else "  [FAIL] ") + name + tail)

    print("键盘连发工具 离线自测")
    fake = _FakeKeyboard()

    # 内嵌设置是要写回脚本的 —— 自测绡不能碰真脚本，先复制一份出来当靶子；
    # 顺手把副本里的设置清空：不甩掉上次存的那份，前面几条用例会被你的连发键/锁定键污染
    selftest_script = os.path.join(os.environ.get("TEMP", "."),
                                   "keyflood_selftest_script.pyw")
    with open(os.path.abspath(__file__), "rb") as src:
        with open(selftest_script, "wb") as dst:
            dst.write(src.read())
    rewrite_embedded_settings({}, target=selftest_script)

    app = KeyFloodTool(keyboard_override=fake, settings_target=selftest_script)
    app.root.withdraw()

    try:
        # 1-2 解析与校验
        app.keys_entry.delete(0, tk.END)
        app.keys_entry.insert(0, "q E Q")
        valid, invalid = app.parse_keys()
        check("1 解析按键：去重 + 大小写归一",
              [k for _d, k in valid] == ["q", "e"] and not invalid, valid)

        app.keys_entry.delete(0, tk.END)
        app.keys_entry.insert(0, "E 你好 AA")
        valid, invalid = app.parse_keys()
        check("2 非法键名被检出（原来会静默丢掉）",
              [k for _d, k in valid] == ["e"] and invalid == ["你好", "AA"], (valid, invalid))

        # 3 每键一行
        app.keys_entry.delete(0, tk.END)
        app.keys_entry.insert(0, "E Q SPACE")
        app._refresh_key_rows(force=True)
        check("3 每个键生成一行间隔",
              app._row_order == ["e", "q", "space"] and set(app.row_widgets) == {"e", "q", "space"},
              app._row_order)

        # 4-6 开始监听：每键间隔 / 钩子 / 热键
        app.row_vars["q"].set("0.5")
        app.interval_var.set("0.05")
        app.start_listening()
        check("4 每键间隔生效（q 用 0.5，e 用默认）",
              app.key_intervals.get("q") == 0.5
              and app.interval_for("q") == 0.5
              and app.interval_for("e") == 0.05, app.key_intervals)
        check("5 三个键都注册了钩子（且不拦截物理键）",
              [h[0] for h in fake.hooked] == ["e", "q", "space"]
              and not any(h[1] for h in fake.hooked), fake.hooked)
        check("6 F1 热键已注册", fake.hotkeys == ["f1"], fake.hotkeys)

        # 7-8 停止 → F1 必须还活着（回归①）
        app.stop_listening()
        check("7 停止时按键钩子已卸、F1 没被一起清掉",
              sorted(fake.removed) == ["e", "q", "space"] and "hotkey:f1" not in fake.removed,
              fake.removed)
        app.start_listening()
        check("8 停一次之后再开，F1 还在（原来这里就永久失效了）",
              fake.hotkeys == ["f1"] and app.is_flooding, fake.hotkeys + [app.is_flooding])

        # 9 连发一轮
        app.is_flooding = True
        app.flood_scan = {16: "q"}
        app.active_token = "q"
        app.active_scan = 16
        app.key_intervals = {"q": 0.0}
        fake.pressed.add(16)
        fake.sent.clear()

        def send_once(token):
            fake.sent.append(token)
            app.active_token = None   # 模拟“松手”

        fake.press_and_release = send_once
        app.flood_worker()
        check("9 连发循环：发一次后因松手停下",
              fake.sent == ["q"] and app.active_token is None, fake.sent)

        # 10 安全网
        app.active_token = "q"
        app.active_scan = 16
        fake.pressed.clear()
        fake.sent.clear()
        app.flood_worker()
        check("10 物理键已松开则不再发送", fake.sent == [], fake.sent)

        # 11 钩子回调的返回值（不再吞物理键）
        app.is_flooding = False
        app.active_token = None
        app.flood_scan = {16: "q"}
        down_result = app.on_key_event(_FakeEvent("down", 16))
        up_result = app.on_key_event(_FakeEvent("up", 16))
        trig_result = app.on_macro_trigger(
            _FakeEvent("up", 17),
            {"trigger": "w", "steps": [("w", 100)], "loop": False, "default_ms": 100})
        check("11 回调一律返回 True（不再拦截物理按键）",
              down_result is True and up_result is True and trig_result is True,
              (down_result, up_result, trig_result))
        app.active_token = None
        app.active_scan = None

        # 12-13 锁定（先停止监听：监听中输入框是禁用状态，程序性写入也会被丢掉）
        app.stop_listening()
        app.keys_entry.delete(0, tk.END)
        app.keys_entry.insert(0, "E")
        app._refresh_key_rows(force=True)
        app.toggle_key_lock()
        check("12 锁定的键并入连发列表", app.all_tokens() == ["e"] and len(app.locked_keys) == 1,
              (app.all_tokens(), sorted(app.locked_keys)))
        app.clear_lock()
        check("13 清空锁定", not app.locked_keys)

        # 14 换一个键，行跟着换
        app.keys_entry.config(state="normal")
        app.keys_entry.delete(0, tk.END)
        app.keys_entry.insert(0, "R")
        app._refresh_key_rows(force=True)
        check("14 表格随输入框重建", app._row_order == ["r"] and set(app.row_vars) == {"r"},
              app._row_order)

        # 15-16 UAC 的返回值判据（用替身挡住真实的 ShellExecuteW）
        import ctypes
        real_shell_execute = ctypes.windll.shell32.ShellExecuteW
        try:
            ctypes.windll.shell32.ShellExecuteW = lambda *a, **k: 5   # 用户点了“否”
            check("15 取消 UAC 时 run_as_admin 返回 False", run_as_admin() is False)
            ctypes.windll.shell32.ShellExecuteW = lambda *a, **k: 42  # 拉起成功
            check("16 提权成功时 run_as_admin 返回 True", run_as_admin() is True)
        finally:
            ctypes.windll.shell32.ShellExecuteW = real_shell_execute

        # 17 提权失败不该让进程静默退出
        real_is_admin = globals()["is_admin"]
        real_run_as_admin = globals()["run_as_admin"]
        try:
            globals()["is_admin"] = lambda: False
            globals()["run_as_admin"] = lambda: False
            check("17 取消 UAC 后不退出，继续以普通权限运行",
                  _elevate_if_needed() is False)
        finally:
            globals()["is_admin"] = real_is_admin
            globals()["run_as_admin"] = real_run_as_admin

        # 18 线程回调走队列（Tk 不能在别的线程里碰）
        got = []
        app._post(lambda: got.append(1))
        app._pump()
        check("18 跨线程任务在主线程里执行", got == [1], got)

        # 19-25 多套宏的解析（一行一套：「触发键 | 序列」）
        app.macro_ms_var.set("100")
        app.macro_loop_all_var.set(False)   # 先关掉全局开关，逐条单验行内方式
        app._set_macro_text("left | left 50 alt 150 ctrl 50\n"
                            "right | right 50 alt 150 ctrl 50")
        sets, errors = app.parse_macro_sets()
        check("19 一行一套：解析出 2 套，各自带触发键与序列",
              not errors
              and [s["trigger"] for s in sets] == ["left", "right"]
              and sets[0]["steps"] == [("left", 50), ("alt", 150), ("ctrl", 50)]
              and sets[1]["steps"] == [("right", 50), ("alt", 150), ("ctrl", 50)]
              and sets[0]["loop"] is False and sets[0]["default_ms"] == 100,
              (sets, errors))

        app._set_macro_text("right | right 50 | 循环 | 150")
        sets, errors = app.parse_macro_sets()
        check("20 每套自带方式与默认时长：「| 循环 | 150」",
              not errors and sets[0]["loop"] is True
              and sets[0]["default_ms"] == 150
              and sets[0]["steps"] == [("right", 50)], (sets, errors))

        app._set_macro_text("ctrl | 1 200")
        sets, errors = app.parse_macro_sets()
        check("21 数字键不被当成时长：1 200 → 数字键 1 按住 200ms",
              not errors and sets[0]["steps"] == [("1", 200)], (sets, errors))

        app._set_macro_text("ctrl | w 400 zz")
        sets, errors = app.parse_macro_sets()
        check("22 序列里的错键名会报出来（不是默默丢掉）",
              bool(errors) and "ZZ" in errors[0], errors)

        app._set_macro_text("ctrl w 400")
        sets, errors = app.parse_macro_sets()
        check("23 少了竖线会报出来",
              not sets and bool(errors) and "|" in errors[0], errors)

        app._set_macro_text("ctrl | w 400\nctrl | e 100")
        sets, errors = app.parse_macro_sets()
        check("24 触发键重复会报出来",
              len(sets) == 1 and any("重复" in e for e in errors), errors)

        app._set_macro_text("# 注释\n\nctrl | w 400\n   ")
        sets, errors = app.parse_macro_sets()
        check("25 注释行与空行不算一套",
              len(sets) == 1 and not errors, (sets, errors))

        # 26-27 宏跑一轮 / 中途停下要放开手
        fake.events.clear()
        sleeps = []
        app.is_flooding = True
        run = {"abort": False, "loop": False, "trigger": "w", "thread": None}
        app._macro_sleep = lambda seconds, r: (sleeps.append(round(seconds, 3)), True)[1]
        app.macro_worker([("w", 400), ("e", 100)], run)
        check("26 宏按顺序跑：按住w→松开w→按住e→松开e，时长也对",
              fake.events == [("press", "w"), ("release", "w"),
                              ("press", "e"), ("release", "e")]
              and sleeps == [0.4, 0.1], (fake.events, sleeps))

        fake.events.clear()
        counter = {"n": 0}

        def abort_on_second_wait(seconds, r):
            counter["n"] += 1
            return counter["n"] != 2      # 第二次等的时候叫停

        app._macro_sleep = abort_on_second_wait
        run = {"abort": False, "loop": False, "trigger": "w", "thread": None}
        app.macro_worker([("w", 400), ("e", 100)], run)
        check("27 中途被叫停时，手里按住的键会被放开（不会卡住按键）",
              fake.events == [("press", "w"), ("release", "w"),
                              ("press", "e"), ("release", "e")], fake.events)

        # 28-29 按住时循环
        fake.events.clear()
        app.is_flooding = True
        app._macro_held = {"w"}
        counter = {"n": 0}

        def release_on_third_wait(seconds, r):
            counter["n"] += 1
            if counter["n"] == 3:      # 跑了三步之后松手
                app._macro_held.discard("w")
            return True

        app._macro_sleep = release_on_third_wait
        run = {"abort": False, "loop": True, "trigger": "w", "thread": None}
        app.macro_worker([("w", 100)], run)
        check("28 按住时循环：一轮接一轮地跑，松手后这一轮跑完就停",
              len(fake.events) == 6 and counter["n"] == 3, (fake.events, counter["n"]))

        fake.events.clear()
        app._macro_held = set()             # 已经松开了
        app._macro_sleep = lambda seconds, r: True
        run = {"abort": False, "loop": True, "trigger": "w", "thread": None}
        app.macro_worker([("w", 100), ("e", 100)], run)
        check("29 按住循环模式下，已经松手就不再开新一轮",
              fake.events == [("press", "w"), ("release", "w"),
                              ("press", "e"), ("release", "e")], fake.events)

        # 30 触发键：按一下跑一次，按住不放不连跑
        started = []
        real_start_macro = app._start_macro
        app._start_macro = lambda macro_set: started.append(macro_set["trigger"])
        app._macro_held = set()
        macro = {"trigger": "left", "steps": [("left", 50)],
                 "loop": False, "default_ms": 100}
        app.on_macro_trigger(_FakeEvent("down", 75), macro)
        app.on_macro_trigger(_FakeEvent("down", 75), macro)   # 按住不放，系统重复事件
        app.on_macro_trigger(_FakeEvent("up", 75), macro)
        app.on_macro_trigger(_FakeEvent("down", 75), macro)
        check("30 触发键按一下跑一次：按住不放不会连跑",
              started == ["left", "left"], started)
        app._start_macro = real_start_macro

        # 31-32 同时按另一套时的规矩
        real_macro_worker = app.macro_worker
        app.is_flooding = True
        seen = []
        app.macro_worker = lambda steps, r: seen.append(r["trigger"])

        running = {"abort": False, "loop": False, "trigger": "left", "thread": None}
        app._macro_runs = [running]
        app._start_macro({"trigger": "right", "steps": [("e", 100)],
                          "loop": False, "default_ms": 100})
        check("31 单次宏在跑时，再按别的触发键不打断它（那次被忽略）",
              seen == [] and app._macro_runs == [running]
              and running["abort"] is False, (seen, app._macro_runs))

        app._macro_runs = [{"abort": False, "loop": True,
                            "trigger": "left", "thread": None}]
        seen.clear()
        app._start_macro({"trigger": "right", "steps": [("e", 100)],
                          "loop": False, "default_ms": 100})
        check("32 循环宏占着不放时，新触发键会抢占它",
              seen == ["right"] and len(app._macro_runs) == 2
              and app._macro_runs[0]["abort"] is True, (seen, app._macro_runs))
        app.macro_worker = real_macro_worker
        app._macro_runs = []

        # 33-34 接线与预览
        if app.is_flooding:
            app.stop_listening()
        app.keys_entry.config(state="normal")
        app.keys_entry.delete(0, tk.END)
        app.keys_entry.insert(0, "E")
        app._set_macro_text("left | left 50 alt 150 ctrl 50\n"
                            "right | right 50 alt 150 ctrl 50")
        app.macro_ms_var.set("100")
        app.macro_loop_all_var.set(False)
        app.macro_enabled_var.set(True)
        fake.hooked.clear()
        app.start_listening()
        check("33 开了宏：两套触发键和连发键都注册进钩子（都不拦截物理键）",
              [h[0] for h in fake.hooked] == ["e", "left", "right"]
              and [s["trigger"] for s in app.macro_sets] == ["left", "right"]
              and not any(h[1] for h in fake.hooked),
              (fake.hooked, [s["trigger"] for s in app.macro_sets]))
        app.macro_expanded = True      # 展开才看得到逐套细节
        app._refresh_macro_preview()
        preview = app.macro_preview_label.cget("text")
        check("34 预览每套一行：触发键/方式/步骤/总时长",
              "1.LEFT 单次" in preview and "2.RIGHT 单次" in preview
              and preview.count("共 250ms") == 2, preview)
        app.stop_listening()
        app.macro_enabled_var.set(False)

        # 35-36 全局开关「全部按住循环」
        app.macro_loop_all_var.set(True)
        app._set_macro_text("right | right 50")
        sets, errors = app.parse_macro_sets()
        check("35 全局开关开着：没写方式的套按循环跑",
              not errors and sets[0]["loop"] is True, (sets, errors))

        app._set_macro_text("right | right 50 | 单次")
        sets, errors = app.parse_macro_sets()
        check("36 行内写了「| 单次」时，以行内为准（盖过全局开关）",
              not errors and sets[0]["loop"] is False, (sets, errors))

        # 37 端到端：按住触发键真的一轮轮跑，松开后停（真线程、真 sleep）
        try:
            del app._macro_sleep        # 恢复真实实现（前面几条把它换成了替身）
        except AttributeError:
            pass
        app.macro_loop_all_var.set(True)
        app._set_macro_text("w | w 10")
        app.macro_ms_var.set("100")
        app.macro_enabled_var.set(True)
        if app.is_flooding:
            app.stop_listening()
        app.keys_entry.config(state="normal")
        app.keys_entry.delete(0, tk.END)
        app.keys_entry.insert(0, "E")
        app.start_listening()
        fake.events.clear()
        macro = app.macro_sets[0]
        app.on_macro_trigger(_FakeEvent("down", 17), macro)    # 按住
        time.sleep(0.15)
        app.on_macro_trigger(_FakeEvent("up", 17), macro)      # 松开
        time.sleep(0.06)
        presses = sum(1 for ev in fake.events if ev == ("press", "w"))
        check("37 端到端：按住触发键会一轮轮跑，松开后停下来",
              presses >= 2 and app._macro_runs == [], (presses, fake.events[:6]))
        app.stop_listening()
        app.macro_enabled_var.set(False)

        # 38-43 设置内嵌回脚本（写的是 TEMP 里那份副本，真脚本一个字节都没碰）
        app.keys_entry.config(state="normal")
        app.keys_entry.delete(0, tk.END)
        app.keys_entry.insert(0, "R")
        app.interval_var.set("0.08")
        app._set_macro_text("w | w 60 | 单次")
        app.macro_ms_var.set("120")
        app.macro_loop_all_var.set(False)
        app.macro_enabled_var.set(True)
        app.combo_enabled_var.set(True)
        app._set_combo_text("left | ctrl | 40")
        app.combo_latch_var.set(False)
        app.locked_keys = {("r",)}
        saved = app._save_settings()

        # 真落进文件了没 —— 重新 import 那份副本，看它自己的 _EMBEDDED_SETTINGS
        import importlib.machinery
        import importlib.util
        _loader = importlib.machinery.SourceFileLoader("keyflood_selftest_copy",
                                                       selftest_script)
        _spec = importlib.util.spec_from_file_location(
            "keyflood_selftest_copy", selftest_script, loader=_loader)
        copy_mod = importlib.util.module_from_spec(_spec)
        _spec.loader.exec_module(copy_mod)
        on_disk = copy_mod.embedded_settings_source()
        check("38 设置写回脚本内嵌块：输入框/间隔/宏文本/锁定都在",
              saved and on_disk.get("keys") == "R"
              and on_disk.get("interval") == "0.08"
              and on_disk.get("macro_text") == "w | w 60 | 单次"
              and on_disk.get("locked_keys") == [["r"]]
              and on_disk.get("macro_loop_all") is False
              and on_disk.get("combo_text") == "left | ctrl | 40"
              and on_disk.get("combo_enabled") is True
              and on_disk.get("combo_latch") is False,
              on_disk)

        try:
            import py_compile
            py_compile.compile(selftest_script, cfile=selftest_script + ".pyc",
                               doraise=True)
            compiles = True
        except Exception as e:
            compiles = False
            print(f"       编译失败: {e}")
        check("39 改完自己之后仍是合法 Python（没把自己写坏）", compiles)

        m1 = os.stat(selftest_script).st_mtime_ns
        again = app._save_settings()
        m2 = os.stat(selftest_script).st_mtime_ns
        check("40 没改动就不重写（不白碰文件）", again is True and m1 == m2, (m1, m2))

        # 把界面改成别的东西，再读回上次的设置
        app.keys_entry.delete(0, tk.END)
        app.keys_entry.insert(0, "E")
        app.interval_var.set("0.05")
        app._set_macro_text("")
        app.macro_ms_var.set("100")
        app.macro_loop_all_var.set(True)
        app.macro_enabled_var.set(False)
        app.combo_enabled_var.set(False)
        app.combo_latch_var.set(True)
        app._set_combo_text("")
        app.locked_keys = set()
        restored = app._load_settings()
        check("41 重开先恢复：输入框/每键间隔/宏文本/开关都回来了",
              restored and app.keys_entry.get() == "R"
              and app.interval_var.get() == "0.08"
              and app.macro_text.get("1.0", tk.END).strip() == "w | w 60 | 单次"
              and app.macro_ms_var.get() == "120"
              and app.macro_loop_all_var.get() is False
              and app.macro_enabled_var.get() is True
              and app.combo_text.get("1.0", tk.END).strip() == "left | ctrl | 40"
              and app.combo_enabled_var.get() is True
              and app.combo_latch_var.get() is False
              and app.locked_keys == {("r",)},
              (app.keys_entry.get(), app.interval_var.get(), app.locked_keys))

        # 42 内嵌块坏掉 —— 当没设置，别炸
        keep_embed = _EMBEDDED_SETTINGS
        globals()["_EMBEDDED_SETTINGS"] = "{ 这不是 json"
        got = embedded_settings_source()
        before = app.keys_entry.get()
        broken = app._load_settings()
        check("42 内嵌块坏了不会炸（拿默认值继续跑）",
              got == {} and broken is False and app.keys_entry.get() == before)
        globals()["_EMBEDDED_SETTINGS"] = keep_embed

        # 43 标记被删掉 —— 拒绝写，文件原样不动
        no_marker = os.path.join(os.environ.get("TEMP", "."),
                                 "keyflood_selftest_nomarker.pyw")
        with open(selftest_script, "rb") as f:
            body_txt = f.read().decode("utf-8")
        with open(no_marker, "wb") as f:
            f.write(body_txt.replace(_EMBED_BEGIN_LINE, "# 标记被我删了", 1)
                    .encode("utf-8"))
        with open(no_marker, "rb") as f:
            untouched = f.read()
        refused = False
        try:
            rewrite_embedded_settings({"keys": "x"}, target=no_marker)
        except Exception:
            refused = True
        with open(no_marker, "rb") as f:
            still_same = (f.read() == untouched)
        check("43 标记没了就拒绝写、文件原样不动", refused and still_same)

        # 44-53 方向连发（按住方向键就替你不停按另一个键）
        app.locked_keys = set()      # 设置那几条把 r 锁上了，后面数钩子个数会被它捣乱
        app._refresh_lock_ui()
        app.macro_enabled_var.set(False)
        app.combo_enabled_var.set(True)
        app._set_combo_text("left | a | 80\n"
                            "right | ctrl\n"
                            "# 注释行\n"
                            "\n"
                            "up | alt | 500")
        sets, errors = app.parse_combo_sets()
        check("44 方向连发：一行一套，解析出按住谁/替你按谁/每轮间隔",
              not errors and len(sets) == 3
              and [s["trigger"] for s in sets] == ["left", "right", "up"]
              and sets[0]["keys"] == ["a"] and sets[0]["interval"] == 0.08
              and sets[1]["keys"] == ["ctrl"] and sets[1]["interval"] is None
              and sets[2]["interval"] == 0.5, (sets, errors))

        app._set_combo_text("left | a ctrl")
        sets, errors = app.parse_combo_sets()
        check("45 一行可以带多个连发键（一轮里轮流按）",
              not errors and sets[0]["keys"] == ["a", "ctrl"], (sets, errors))

        app._set_combo_text("left | zz")
        s1, e1 = app.parse_combo_sets()
        app._set_combo_text("left a")
        s2, e2 = app.parse_combo_sets()
        app._set_combo_text("left | a\nleft | ctrl")
        s3, e3 = app.parse_combo_sets()
        check("46 写错的地方都会报出来（错键名/少竖线/方向键重复/间隔写错位）",
              not s1 and "ZZ" in e1[0] and not s2 and "|" in e2[0]
              and len(s3) == 1 and any("重复" in x for x in e3), (e1, e2, e3))

        app._set_combo_text("left | a 80")
        s4, e4 = app.parse_combo_sets()
        check("46b 间隔跟在键后面也认（多位数）",
              not e4 and s4[0]["keys"] == ["a"] and s4[0]["interval"] == 0.08, (s4, e4))

        app._set_combo_text("left | 1 2")
        s5, e5 = app.parse_combo_sets()
        check("46c 但单个数字是键不是间隔：left | 1 2 = 键 1 和键 2",
              not e5 and s5[0]["keys"] == ["1", "2"] and s5[0]["interval"] is None,
              (s5, e5))

        app.macro_enabled_var.set(True)
        app._set_macro_text("left | a 50")
        app._set_combo_text("left | ctrl | 20\nright | left")
        app.combo_expanded = True      # 展开才看得到逐套细节
        app.combo_latch_var.set(False)
        app._refresh_combo_preview()
        preview = app.combo_preview_label.cget("text")
        app.combo_latch_var.set(True)
        app._refresh_combo_preview()
        preview_latch = app.combo_preview_label.cget("text")
        check("47 预览看得出组合/间隔/触发方式，并提醒撞车/拿方向键当连发键",
              "1.LEFT 按住才跑 → 不停按 CTRL｜每轮 20ms" in preview
              and "1.LEFT 按一下锁住 → 不停按 CTRL" in preview_latch
              and "和宏的触发键撞车" in preview and "小键盘" in preview, preview)
        app.macro_enabled_var.set(False)
        app._set_macro_text("")

        started = []
        real_start_combo = app._start_combo
        app._start_combo = lambda c: started.append(c["trigger"])
        app._combo_latch = False        # 先验按住模式
        app._combo_held = set()
        combo = {"trigger": "left", "keys": ["ctrl"], "interval": None}
        app.on_combo_trigger(_FakeEvent("down", 75), combo)
        app.on_combo_trigger(_FakeEvent("down", 75), combo)   # 系统重发的“按下”
        app.on_combo_trigger(_FakeEvent("up", 75), combo)
        app.on_combo_trigger(_FakeEvent("down", 75), combo)
        check("48 方向键按住不放只起一次，松开后再按才开新的",
              started == ["left", "left"], started)
        app._start_combo = real_start_combo

        fake.press_and_release = lambda key: fake.sent.append(key)   # 第 9 条换过它
        app.combo_enabled_var.set(True)
        app.combo_latch_var.set(False)      # 按住模式
        app._set_combo_text("left | ctrl | 20")
        if app.is_flooding:
            app.stop_listening()
        app.keys_entry.config(state="normal")
        app.keys_entry.delete(0, tk.END)
        app.keys_entry.insert(0, "E")
        app.start_listening()
        fake.sent.clear()
        combo = app.combo_sets[0]
        app.on_combo_trigger(_FakeEvent("down", 75), combo)      # 按住方向键
        time.sleep(0.15)
        app.on_combo_trigger(_FakeEvent("up", 75), combo)        # 松开
        time.sleep(0.08)
        taps = [k for k in fake.sent if k == "ctrl"]
        check("49 端到端：按住方向键就一直替你按，松开就停（真线程真等待）",
              len(taps) >= 3 and app._combo_runs == [], (len(taps), fake.sent[:8]))

        app.stop_listening()
        app.combo_enabled_var.set(False)
        fake.hooked.clear()
        app.start_listening()
        check("50 没勾选方向连发：只注册连发键的钩子",
              [h[0] for h in fake.hooked] == ["e"] and app.combo_sets == [], fake.hooked)

        app.stop_listening()
        app.combo_enabled_var.set(True)
        app._set_combo_text("left | ctrl | 20\nright | a")
        fake.hooked.clear()
        app.start_listening()
        check("51 勾了就注册：连发键 + 两个方向触发键，且都不拦截物理键",
              [h[0] for h in fake.hooked] == ["e", "left", "right"]
              and [s["trigger"] for s in app.combo_sets] == ["left", "right"]
              and not any(h[1] for h in fake.hooked),
              (fake.hooked, [s["trigger"] for s in app.combo_sets]))

        run = {"abort": False, "trigger": "left", "keys": ["ctrl"],
               "interval": 1.0, "thread": None}
        app._combo_runs = [run]
        app._combo_held = {"left"}
        app.stop_listening()
        check("52 停止监听时，正在跑的方向连发一起停",
              run["abort"] is True and app._combo_held == set(), (run, app._combo_held))

        app._set_combo_text("left | ctrl\nright | ctrl | 200")
        sets, errors = app.parse_combo_sets()
        check("53 不写间隔就是 None（运行时用那个键自己的间隔）；写了就听写的",
              not errors and sets[0]["interval"] is None and sets[1]["interval"] == 0.2,
              (sets, errors))

        # 54-57 锁住模式（他真正要的：按一下方向键就停在原地一直打）
        real_worker = app.combo_worker
        started = []
        app.combo_worker = lambda run: started.append(run["trigger"])
        app._combo_latch = True
        app.is_flooding = True
        app._combo_held = set()
        app._combo_runs = []
        combo_l = {"trigger": "left", "keys": ["a"], "interval": None}
        app.on_combo_trigger(_FakeEvent("down", 75), combo_l)
        check("54 锁住模式：按一下就开始打（手还没松）",
              started == ["left"] and len(app._combo_runs) == 1
              and app._combo_held == {"left"},
              (started, app._combo_runs, app._combo_held))

        app.on_combo_trigger(_FakeEvent("down", 75), combo_l)   # 系统重发的“按下”
        check("54b 按住不放不会重复切换",
              started == ["left"] and len(app._combo_runs) == 1,
              (started, app._combo_runs))

        app.on_combo_trigger(_FakeEvent("up", 75), combo_l)
        check("55 锁住模式：松开手也继续打（人就站在原处）",
              len(app._combo_runs) == 1 and app._combo_runs[0]["abort"] is False
              and app._combo_held == set(), (app._combo_runs, app._combo_held))

        app.on_combo_trigger(_FakeEvent("down", 75), combo_l)
        app.on_combo_trigger(_FakeEvent("up", 75), combo_l)
        check("56 锁住模式：再按一下同一个方向就停",
              app._combo_runs[0]["abort"] is True and started == ["left"],
              (started, app._combo_runs))

        app._combo_runs = [{"abort": False, "trigger": "left", "keys": ["a"],
                            "interval": None, "thread": None}]
        app._combo_held = set()
        combo_r = {"trigger": "right", "keys": ["a"], "interval": None}
        app.on_combo_trigger(_FakeEvent("down", 85), combo_r)
        app.on_combo_trigger(_FakeEvent("up", 85), combo_r)
        check("57 锁住模式：按另一个方向就换过去（旧的先停、同时只锁一个）",
              len(app._combo_runs) == 2 and app._combo_runs[0]["abort"] is True
              and app._combo_runs[1]["trigger"] == "right"
              and app._combo_runs[1]["abort"] is False
              and started == ["left", "right"], (started, app._combo_runs))

        app.combo_worker = real_worker
        app._combo_runs = []
        app._combo_held = set()

        # 58-59 锁住模式的端到端（真线程）
        app.combo_latch_var.set(True)
        app._set_combo_text("left | ctrl | 20")
        if app.is_flooding:
            app.stop_listening()
        app.keys_entry.config(state="normal")
        app.keys_entry.delete(0, tk.END)
        app.keys_entry.insert(0, "E")
        app.start_listening()
        fake.sent.clear()
        combo = app.combo_sets[0]
        app.on_combo_trigger(_FakeEvent("down", 75), combo)
        app.on_combo_trigger(_FakeEvent("up", 75), combo)        # 松手
        time.sleep(0.12)
        mid = len([k for k in fake.sent if k == "ctrl"])
        check("58 锁住模式端到端：手指松开之后还在不停打",
              mid >= 3 and len(app._combo_runs) == 1, (mid, app._combo_runs))
        app.on_combo_trigger(_FakeEvent("down", 75), combo)      # 再按一下 → 停
        app.on_combo_trigger(_FakeEvent("up", 75), combo)
        time.sleep(0.08)
        after = len([k for k in fake.sent if k == "ctrl"])
        check("59 锁住模式端到端：再按一下就停",
              app._combo_runs == [] and after - mid <= 2, (mid, after, app._combo_runs))
        app.stop_listening()

        # 60-64 界面改版：说明收进「?」、宏/方向连发默认收起、窗口固定 360 宽
        app.macro_expanded = False
        app.combo_expanded = False
        app.macro_enabled_var.set(True)
        app._set_macro_text("left | left 50 alt 150 | 单次")
        app._refresh_macro_preview()
        collapsed = app.macro_preview_label.cget("text")
        check("60 宏收起时预览只有一行摘要（不再铺一屏）",
              "\n" not in collapsed and "已启用 1 套" in collapsed
              and "LEFT" in collapsed, collapsed)

        app._on_macro_expand_click()
        check("61 「展开」点一下：正文挂回窗口、按钮文字变「收起」",
              app.macro_expanded is True
              and app.macro_body.winfo_manager() == "pack"
              and app.macro_expand_button.cget("text") == "收起",
              (app.macro_expanded, app.macro_body.winfo_manager()))
        app._on_macro_expand_click()
        check("61b 再点一下就收回（这也是默认状态）",
              app.macro_expanded is False
              and app.macro_body.winfo_manager() == ""
              and app.macro_expand_button.cget("text") == "展开",
              (app.macro_expanded, app.macro_body.winfo_manager()))

        app.combo_enabled_var.set(True)
        app._set_combo_text("left | ctrl | 20")
        app._refresh_combo_preview()
        collapsed = app.combo_preview_label.cget("text")
        check("62 方向连发收起时也只有一行摘要",
              "\n" not in collapsed and "LEFT→CTRL" in collapsed
              and "按一下锁住" in collapsed, collapsed)

        app._fit_height()
        geo = app.root.geometry()
        check("63 窗口宽度固定 360（高度贴合内容）", geo.startswith("360x"), geo)

        check("64 每张卡片的说明都改到「?」弹窗里了",
              all(hasattr(app, n) for n in ("_help_button", "_show_help",
                                            "_row_box", "_link"))
              and HELP_MACRO.startswith("宏序列") and "触发键 | 序列" in HELP_MACRO
              and "方向连发" in HELP_COMBO and "pystray" in HELP_MISC,
              (HELP_KEYS[:8], HELP_COMBO[:8]))

        for p in (selftest_script, selftest_script + ".tmp", selftest_script + ".pyc",
                  no_marker):
            try:
                os.remove(p)
            except OSError:
                pass
    finally:
        try:
            app._release_hooks()
            app.root.destroy()
        except Exception:
            traceback.print_exc()

    total = len(passed) + len(failed)
    print()
    print(f"通过 {len(passed)} / {total}")
    if failed:
        print("失败项:")
        for name in failed:
            print("  - " + name)
        return 1
    return 0


def _elevate_if_needed():
    """
    需要管理员就重新拉起自己。

    返回 True = 新进程已经起来了，当前进程可以退出；
    返回 False = 本来就是管理员，或者用户取消了 UAC —— 都要继续跑下去。
    """
    if is_admin():
        return False
    print("正在请求管理员权限...")
    if run_as_admin():
        return True
    print("已取消 UAC：继续以普通权限运行（键盘钩子可能收不到按键）。")
    return False


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)

    if "--selftest" in argv:
        return run_selftest()

    if _elevate_if_needed():
        return 0

    print("正在启动键盘按键连发工具 - 按住连发模式...")
    print("-" * 60)
    print("使用说明:")
    print("1. 在界面里填需要连发的按键，空格分隔 (如: E Q SPACE)")
    print("2. 要单独调速的键，在中间那一行里填秒数（留空=用默认）")
    print("3. 点“点击使用”，按住设置的键即连发，松开即停")
    print("4. F1 可快速开启/关闭监听；“锁定”能钉住一组键")
    print("5. 可点击“最小化到托盘”把程序收进系统托盘")
    print("-" * 60)

    tool = KeyFloodTool()
    tool.run()
    return 0


if __name__ == "__main__":
    sys.exit(main())
