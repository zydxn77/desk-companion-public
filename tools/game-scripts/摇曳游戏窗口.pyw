
# -*- coding: utf-8 -*-
# 摇曳灵溪制作
"""摇曳游戏窗口 v1.6.0（单文件 · 零依赖）

作者：摇曳灵溪

功能：
  · 下拉选窗口 / 刷新；也可把鼠标移到窗口上按热键
  · 「置顶且不激活」→ 浮在最上层，但点击、滚轮都不抢焦点
  · 「透明度」→ 20%~100%
  · **热键可自定义**：点一下热键框，直接按你想用的组合键（自动存盘）
  · 默认 Ctrl+Alt+T 置顶 / Ctrl+Alt+R 还原 / Ctrl+Alt+F8 全部还原
    （纯 F8 常被别的程序占用，实测 RegisterHotKey 返回 1409）
  · **截图预览（v1.5 新增）**：框选屏幕上一块区域，实时放大显示在边上。
    纯 GDI 实现，零依赖；预览窗点击不抢游戏焦点、且不会“自己截自己”。
  · **图片提醒（v1.6 新增）**：盯全屏，发现图片库里的图就语音报一句。
    默认关闭；同样不装库——截图走 GDI，PNG/GIF/PPM 用 tkinter 自带解码，
    语音用 Windows System.Speech。JPG 需要额外装 Pillow，没装会跳过并提示。

依赖：只要 Python 3（tkinter + ctypes 自带）。配置存在脚本旁边的 json。
打包：pyinstaller -F -w 摇曳游戏窗口.pyw
"""
import base64
import ctypes
import json
import os
import subprocess
import sys
import threading
import time
from ctypes import wintypes as W

import tkinter as tk
from tkinter import ttk, filedialog

user32 = ctypes.WinDLL("user32", use_last_error=True)
gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)

GWL_EXSTYLE = -20
WS_EX_TOPMOST = 0x00000008
WS_EX_LAYERED = 0x00080000
WS_EX_NOACTIVATE = 0x08000000
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_TRANSPARENT = 0x00000020            # 鼠标穿透：点击落到下层窗口
HWND_TOPMOST = W.HWND(-1)
HWND_NOTOPMOST = W.HWND(-2)
SWP_NOSIZE = 0x0001
SWP_NOMOVE = 0x0002
SWP_NOACTIVATE = 0x0010
SWP_NOOWNERZORDER = 0x0200
GA_ROOT = 2
LWA_ALPHA = 0x00000002
WM_HOTKEY = 0x0312

MOD_ALT, MOD_CONTROL, MOD_SHIFT = 0x0001, 0x0002, 0x0004

# ---- GDI / 截图相关 ----
SRCCOPY = 0x00CC0020
BI_RGB = 0
DIB_RGB_COLORS = 0
COLORONCOLOR = 3
WDA_EXCLUDEFROMCAPTURE = 0x00000011   # Win10 2004+，让窗口不出现在屏幕捕获里
SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN = 76, 77
SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN = 78, 79

BG, CARD, FG, DIM = "#F5F6F8", "#FFFFFF", "#1F2328", "#6B7280"
LINE, PURPLE, BLUE, GREEN, RED, GRAY, WHITE = (
    "#E2E5EA", "#7B3FA0", "#2E8FD8", "#2FA84F", "#E23B2E", "#9AA1AB",
    "#FFFFFF")
ORANGE = "#E08A1E"
PREVIEW_BORDER = 3        # 预览窗白色边框粗细（像素）
FONT = ("Microsoft YaHei UI", 9)
FONT_B = ("Microsoft YaHei UI", 9, "bold")
FONT_S = ("Microsoft YaHei UI", 8)

def app_dir():
    """应用所在目录：打包后是 exe 旁边，源码运行时是脚本旁边。

    PyInstaller 单文件模式下 __file__ 指向临时解压目录，配置/资源必须放
    exe 旁边才持久，所以这里统一走 sys.executable。
    """
    if getattr(sys, "frozen", False):
        return os.path.dirname(os.path.abspath(sys.executable))
    return os.path.dirname(os.path.abspath(__file__))


CFG = os.path.join(app_dir(), "摇曳游戏窗口.json")

ALERT_SOUND_NAME = "检测到目标出现.wav"


def default_alert_sound():
    """提醒音默认路径：脚本旁边优先，其次当前用户桌面（兼容 OneDrive 重定向）。"""
    local = os.path.join(app_dir(), ALERT_SOUND_NAME)
    if os.path.isfile(local):
        return local
    up = os.environ.get("USERPROFILE", "")
    for parts in (("OneDrive", "桌面"), ("OneDrive", "Desktop"),
                  ("桌面",), ("Desktop",)):
        p = os.path.join(up, *parts, ALERT_SOUND_NAME)
        if os.path.isfile(p):
            return p
    return local


# 图片提醒的默认参数（跟热键一起存在同一个 json 的 "image" 段里）
IMAGE_DEFAULTS = {
    "enabled": False,
    "dir": "",            # 空 = 脚本旁边的「图片库」
    "threshold": 0.86,
    "interval": 1.5,
    "cooldown": 5,
    "speech": "发现目标：{name}",
    "sound": default_alert_sound(),   # 命中时播这个 WAV；没有就回退到系统语音
    "capture": "window",               # screen=全屏 / window=选取的窗口（默认）
    "window_title": "",                # 图片提醒专属选取的窗口标题（启动按标题恢复）
}

_get = user32.GetWindowLongPtrW
_get.restype = ctypes.c_ssize_t
_get.argtypes = [W.HWND, ctypes.c_int]
_set = user32.SetWindowLongPtrW
_set.restype = ctypes.c_ssize_t
_set.argtypes = [W.HWND, ctypes.c_int, ctypes.c_ssize_t]
_setpos = user32.SetWindowPos
_setpos.argtypes = [W.HWND, W.HWND, ctypes.c_int, ctypes.c_int,
                    ctypes.c_int, ctypes.c_int, ctypes.c_uint]
user32.WindowFromPoint.restype = W.HWND
user32.WindowFromPoint.argtypes = [W.POINT]
user32.GetAncestor.restype = W.HWND
user32.GetAncestor.argtypes = [W.HWND, ctypes.c_uint]
user32.GetWindowTextW.argtypes = [W.HWND, ctypes.c_wchar_p, ctypes.c_int]
user32.IsWindowVisible.argtypes = [W.HWND]
user32.SetLayeredWindowAttributes.argtypes = [W.HWND, W.COLORREF,
                                              ctypes.c_ubyte, ctypes.c_uint]
user32.GetWindowRect.argtypes = [W.HWND, ctypes.POINTER(W.RECT)]
user32.GetClientRect.argtypes = [W.HWND, ctypes.POINTER(W.RECT)]
user32.GetSystemMetrics.argtypes = [ctypes.c_int]
user32.GetDC.restype = W.HDC
user32.GetDC.argtypes = [W.HWND]
user32.ReleaseDC.argtypes = [W.HWND, W.HDC]
user32.SetWindowDisplayAffinity.argtypes = [W.HWND, W.DWORD]
user32.ClientToScreen.restype = W.BOOL
user32.ClientToScreen.argtypes = [W.HWND, ctypes.POINTER(W.POINT)]
user32.PrintWindow.restype = W.BOOL
user32.PrintWindow.argtypes = [W.HWND, W.HDC, W.UINT]

gdi32.CreateCompatibleDC.restype = W.HDC
gdi32.CreateCompatibleDC.argtypes = [W.HDC]
gdi32.CreateCompatibleBitmap.restype = W.HBITMAP
gdi32.CreateCompatibleBitmap.argtypes = [W.HDC, ctypes.c_int, ctypes.c_int]
gdi32.SelectObject.restype = W.HGDIOBJ
gdi32.SelectObject.argtypes = [W.HDC, W.HGDIOBJ]
gdi32.DeleteObject.argtypes = [W.HGDIOBJ]
gdi32.DeleteDC.argtypes = [W.HDC]
gdi32.SetStretchBltMode.argtypes = [W.HDC, ctypes.c_int]
gdi32.StretchBlt.argtypes = [W.HDC, ctypes.c_int, ctypes.c_int,
                             ctypes.c_int, ctypes.c_int,
                             W.HDC, ctypes.c_int, ctypes.c_int,
                             ctypes.c_int, ctypes.c_int, W.DWORD]
gdi32.GetDIBits.argtypes = [W.HDC, W.HBITMAP, W.UINT, W.UINT,
                            ctypes.c_void_p, ctypes.c_void_p, W.UINT]
gdi32.BitBlt.argtypes = [W.HDC, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                         ctypes.c_int, W.HDC, ctypes.c_int, ctypes.c_int, W.DWORD]
gdi32.BitBlt.restype = W.BOOL

SAVED = {}      # hwnd -> {"ex": 原 exstyle, "rect": (x, y, w, h) 或 None}
TOUCHED = []    # 被本工具改过的窗口（一键还原遍历它）


# ---------------------------------------------------------------- 窗口
def exstyle(h):
    return int(_get(int(h), GWL_EXSTYLE) & 0xFFFFFFFF)


def set_exstyle(h, ex):
    _set(int(h), GWL_EXSTYLE, ctypes.c_ssize_t(ex))


def title_of(h):
    buf = ctypes.create_unicode_buffer(300)
    user32.GetWindowTextW(int(h), buf, 300)
    return buf.value or "(无标题)"


def window_under_cursor():
    pt = W.POINT()
    user32.GetCursorPos(ctypes.byref(pt))
    h = user32.WindowFromPoint(pt)
    return int(user32.GetAncestor(h, GA_ROOT) or h) if h else 0


def enum_windows(skip=()):
    out = []

    @ctypes.WINFUNCTYPE(W.BOOL, W.HWND, W.LPARAM)
    def cb(hwnd, _l):
        if hwnd in skip or not user32.IsWindowVisible(hwnd):
            return True
        t = title_of(hwnd)
        if t and t != "(无标题)":
            out.append((int(hwnd), t))
        return True

    user32.EnumWindows(cb, 0)
    out.sort(key=lambda x: x[1].lower())
    return out


def _rect_of(h):
    wr = W.RECT()
    if user32.GetWindowRect(int(h), ctypes.byref(wr)):
        return (wr.left, wr.top, wr.right - wr.left, wr.bottom - wr.top)
    return None


def _remember(h):
    """第一次动某个窗口时，把它的样式**和位置大小**一起存下来。"""
    h = int(h)
    if h not in SAVED:
        SAVED[h] = {"ex": exstyle(h), "rect": _rect_of(h)}
    if h not in TOUCHED:
        TOUCHED.append(h)


def pin(h):
    h = int(h)
    if not h:
        return False
    try:
        _remember(h)
        set_exstyle(h, exstyle(h) | WS_EX_NOACTIVATE | WS_EX_TOPMOST)
        if not (exstyle(h) & WS_EX_NOACTIVATE):
            rec = SAVED.pop(h, None)
            if rec:
                set_exstyle(h, rec["ex"])   # 回滚样式，rect 留着无害

            _setpos(h, HWND_TOPMOST, 0, 0, 0, 0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOOWNERZORDER)
            return False
        _setpos(h, HWND_TOPMOST, 0, 0, 0, 0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER)
        return True
    except Exception:
        return False


def set_alpha(h, percent):
    h = int(h)
    if not h:
        return False
    try:
        cur = exstyle(h)
        if percent >= 100:
            if cur & WS_EX_LAYERED:
                set_exstyle(h, cur & ~WS_EX_LAYERED)
            return True
        _remember(h)
        if not (cur & WS_EX_LAYERED):
            set_exstyle(h, cur | WS_EX_LAYERED)
        alpha = max(20, min(255, int(255 * percent / 100)))
        return bool(user32.SetLayeredWindowAttributes(h, 0, alpha, LWA_ALPHA))
    except Exception:
        return False


def restore(h):
    h = int(h)
    if not h:
        return False
    try:
        rec = SAVED.pop(h, None)
        base = (rec or {}).get("ex", exstyle(h))
        rect = (rec or {}).get("rect")
        set_exstyle(h, base & ~WS_EX_TOPMOST)
        if rect:                      # ← 尺寸/位置也还原（以前漏了这一步）
            x, y, w, hh = rect
            user32.SetWindowPos(h, 0, x, y, w, hh, 0x0004 | 0x0010)
        _setpos(h, HWND_NOTOPMOST, 0, 0, 0, 0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER)
        if h in TOUCHED:
            TOUCHED.remove(h)
        return True
    except Exception:
        return False


def frame_of(h):
    """(外框宽差, 外框高差) = 窗口尺寸 - 客户区尺寸。"""
    wr, cr = W.RECT(), W.RECT()
    if not user32.GetWindowRect(int(h), ctypes.byref(wr)):
        return 0, 0
    if not user32.GetClientRect(int(h), ctypes.byref(cr)):
        return 0, 0
    return ((wr.right - wr.left) - (cr.right - cr.left),
            (wr.bottom - wr.top) - (cr.bottom - cr.top))


def client_size(h):
    cr = W.RECT()
    if user32.GetClientRect(int(h), ctypes.byref(cr)):
        return cr.right - cr.left, cr.bottom - cr.top
    return 0, 0


def resize_client(h, cw, ch, center=False):
    """把**客户区**调到 cw×ch（自动补边框）；center=True 时摆到屏幕中间偏上。"""
    h = int(h)
    if not h or cw < 100 or ch < 100:
        return False
    try:
        _remember(h)          # 先记原始矩形，还原时才能回到改之前
        fw, fh = frame_of(h)
        w, hh = cw + fw, ch + fh
        if center:
            sw = user32.GetSystemMetrics(0)
            sh = user32.GetSystemMetrics(1)
            x, y = max(0, (sw - w) // 2), max(0, (sh - hh) // 3)
            user32.SetWindowPos(h, 0, x, y, w, hh, 0x0004 | 0x0010)
        else:
            # SWP_NOMOVE(0x2) | SWP_NOZORDER(0x4) | SWP_NOACTIVATE(0x10)
            # ⚠ 别写成 0x0007 —— 那含 SWP_NOSIZE(0x1)，等于"不要改大小"
            user32.SetWindowPos(h, 0, 0, 0, w, hh, 0x0016)
        return True
    except Exception:
        return False


def restore_all():
    return sum(1 for h in list(TOUCHED) if restore(h))


def _shade(c, k):
    try:
        f = lambda v: max(0, min(255, int(v * k)))
        return "#%02X%02X%02X" % (f(int(c[1:3], 16)), f(int(c[3:5], 16)),
                                  f(int(c[5:7], 16)))
    except Exception:
        return c


# ---------------------------------------------------------------- GDI 截图
class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [
        ("biSize", W.DWORD),
        ("biWidth", W.LONG),
        ("biHeight", W.LONG),
        ("biPlanes", W.WORD),
        ("biBitCount", W.WORD),
        ("biCompression", W.DWORD),
        ("biSizeImage", W.DWORD),
        ("biXPelsPerMeter", W.LONG),
        ("biYPelsPerMeter", W.LONG),
        ("biClrUsed", W.DWORD),
        ("biClrImportant", W.DWORD),
    ]


class BITMAPINFO(ctypes.Structure):
    _fields_ = [("bmiHeader", BITMAPINFOHEADER),
                ("bmiColors", W.DWORD * 3)]


class Grabber:
    """PrintWindow 抓**指定窗口**的完整画面（PW_RENDERFULLCONTENT，Win8.1+ 连 GPU
    合成的窗口也能抓到），再在内存里裁出用户框的那块、拉伸到目标尺寸。

    为什么不用屏幕 DC（StretchBlt）：预览窗盖住源区域时会抓到自己盖上去的画面 ——
    PrintWindow 直接问窗口要内容，跟谁压着谁无关。
    """

    def __init__(self):
        self.hdc_src = user32.GetDC(None)
        self.hdc_mem = gdi32.CreateCompatibleDC(self.hdc_src)
        gdi32.SetStretchBltMode(self.hdc_mem, COLORONCOLOR)
        self.hdc_win = gdi32.CreateCompatibleDC(self.hdc_src)
        self.win_bmp = None
        self.win_size = (0, 0)
        self.buf = None
        self.bmp = None
        self.size = (0, 0)

    PW_RENDERFULLCONTENT = 0x00000002

    def grab_window(self, hwnd, cx, cy, cw, ch, dw, dh):
        """抓 hwnd 的整个客户区，裁 (cx,cy,cw,ch)（客户区坐标），放大到 dw×dh。"""
        if not self.hdc_src or not self.hdc_mem or not hwnd:
            return None
        w, h = client_size(hwnd)
        if w <= 0 or h <= 0:
            return None
        # 窗口整幅位图：尺寸变了才重建
        if self.win_size != (w, h):
            if self.win_bmp:
                gdi32.DeleteObject(self.win_bmp)
                self.win_bmp = None
            self.win_bmp = gdi32.CreateCompatibleBitmap(self.hdc_src, w, h)
            if not self.win_bmp:
                self.win_size = (0, 0)
                return None
            gdi32.SelectObject(self.hdc_win, self.win_bmp)
            self.win_size = (w, h)
        if not user32.PrintWindow(hwnd, self.hdc_win, self.PW_RENDERFULLCONTENT):
            return None
        # 目标（放大后）位图：尺寸变了才重建
        dw, dh = max(1, dw), max(1, dh)
        if self.size != (dw, dh):
            if self.bmp:
                gdi32.DeleteObject(self.bmp)
                self.bmp = None
            self.bmp = gdi32.CreateCompatibleBitmap(self.hdc_src, dw, dh)
            if not self.bmp:
                self.size = (0, 0)
                return None
            gdi32.SelectObject(self.hdc_mem, self.bmp)
            self.size = (dw, dh)
            self.buf = ctypes.create_string_buffer(dw * dh * 4)
        # 从整幅里裁一块并拉伸：StretchBlt 的源坐标按 DWM 缩放前的物理像素算，
        # PrintWindow 给的是物理像素，client_size 也是 —— 一致，不用换算。
        if not gdi32.StretchBlt(self.hdc_mem, 0, 0, dw, dh,
                                self.hdc_win, cx, cy, cw, ch, SRCCOPY):
            return None
        bi = BITMAPINFO()
        bi.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
        bi.bmiHeader.biWidth = dw
        bi.bmiHeader.biHeight = -dh
        bi.bmiHeader.biPlanes = 1
        bi.bmiHeader.biBitCount = 32
        bi.bmiHeader.biCompression = BI_RGB
        if not gdi32.GetDIBits(self.hdc_mem, self.bmp, 0, dh,
                               self.buf, ctypes.byref(bi), DIB_RGB_COLORS):
            return None
        return self.buf.raw

    def close(self):
        try:
            for bmp in (self.bmp, self.win_bmp):
                if bmp:
                    gdi32.DeleteObject(bmp)
            self.bmp = self.win_bmp = None
            for hdc in (self.hdc_mem, self.hdc_win):
                if hdc:
                    gdi32.DeleteDC(hdc)
            self.hdc_mem = self.hdc_win = None
            if self.hdc_src:
                user32.ReleaseDC(None, self.hdc_src)
                self.hdc_src = None
        except Exception:
            pass


def bgra_to_ppm(raw, w, h):
    """BGRA 原始字节 → PPM(P6) 字节串，直接喂给 tk.PhotoImage。"""
    out = bytearray(w * h * 3)
    out[0::3] = raw[2::4]      # R
    out[1::3] = raw[1::4]      # G
    out[2::3] = raw[0::4]      # B
    return b"P6\n%d %d\n255\n" % (w, h) + bytes(out)


# ------------------------------------------------------- 图片提醒（零依赖）
# 截图用现成的 GDI；图片解码优先 tkinter 自带能力，JPG 可选 Pillow；
# 比对用纯 Python 粗到细归一化相关；语音走 Windows System.Speech。

IMAGE_EXTS = (".png", ".gif", ".ppm", ".pgm", ".bmp", ".jpg", ".jpeg")


def default_image_dir():
    return os.path.join(app_dir(), "图片库")


def _bgra_to_gray(raw):
    """BGRA 原始字节 → 灰度 bytes；numpy 可选加速，缺省纯 Python。"""
    try:
        import numpy as np
        px = np.frombuffer(raw, dtype=np.uint8).reshape(-1, 4)
        gray = ((px[:, 0].astype(np.uint16) * 29
                 + px[:, 1] * 150 + px[:, 2] * 77) >> 8).astype(np.uint8)
        return gray.tobytes()
    except ImportError:
        pass
    return bytes((b * 29 + g * 150 + r * 77) >> 8
                 for b, g, r in zip(raw[0::4], raw[1::4], raw[2::4]))


def grab_screen_gray():
    """整屏截图 → (宽, 高, 灰度bytes)。纯 GDI，不装任何库。"""
    x = user32.GetSystemMetrics(SM_XVIRTUALSCREEN)
    y = user32.GetSystemMetrics(SM_YVIRTUALSCREEN)
    w = user32.GetSystemMetrics(SM_CXVIRTUALSCREEN)
    h = user32.GetSystemMetrics(SM_CYVIRTUALSCREEN)
    if w <= 0 or h <= 0:
        x = y = 0
        w, h = user32.GetSystemMetrics(0), user32.GetSystemMetrics(1)

    hdc = memdc = bmp = old = None
    try:
        hdc = user32.GetDC(None)
        memdc = gdi32.CreateCompatibleDC(hdc)
        bmp = gdi32.CreateCompatibleBitmap(hdc, w, h)
        if not memdc or not bmp:
            return None
        old = gdi32.SelectObject(memdc, bmp)
        if not gdi32.BitBlt(memdc, 0, 0, w, h, hdc, x, y, SRCCOPY):
            return None
        bi = BITMAPINFO()
        bi.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
        bi.bmiHeader.biWidth = w
        bi.bmiHeader.biHeight = -h
        bi.bmiHeader.biPlanes = 1
        bi.bmiHeader.biBitCount = 32
        bi.bmiHeader.biCompression = BI_RGB
        buf = ctypes.create_string_buffer(w * h * 4)
        if not gdi32.GetDIBits(memdc, bmp, 0, h, buf, ctypes.byref(bi), DIB_RGB_COLORS):
            return None
        return w, h, _bgra_to_gray(buf.raw)
    except Exception:
        return None
    finally:
        if old is not None:
            try:
                gdi32.SelectObject(memdc, old)
            except Exception:
                pass
        if bmp is not None:
            gdi32.DeleteObject(bmp)
        if memdc is not None:
            gdi32.DeleteDC(memdc)
        if hdc is not None:
            user32.ReleaseDC(None, hdc)


def grab_window_gray(hwnd):
    """按窗口截图：PrintWindow 抓指定窗口的整个客户区 → (宽, 高, 灰度bytes)。

    跟 grab_screen_gray() 同格式，直接喂 match_template。用 PrintWindow 而非
    屏幕 DC，所以窗口被别的窗口盖住也能抓到内容。GDI 资源每次自建自销，
    后台线程调用安全（不复用预览窗 Grabber 的 DC）。窗口失效返回 None。
    """
    hwnd = int(hwnd or 0)
    if not hwnd or not user32.IsWindow(hwnd):
        return None
    w, h = client_size(hwnd)
    if w <= 0 or h <= 0:
        return None
    hdc = memdc = bmp = old = None
    try:
        hdc = user32.GetDC(None)
        memdc = gdi32.CreateCompatibleDC(hdc)
        bmp = gdi32.CreateCompatibleBitmap(hdc, w, h)
        if not memdc or not bmp:
            return None
        old = gdi32.SelectObject(memdc, bmp)
        # PW_RENDERFULLCONTENT=2：Win8.1+ 连 GPU 合成内容也能抓
        if not user32.PrintWindow(hwnd, memdc, 0x00000002):
            return None
        bi = BITMAPINFO()
        bi.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
        bi.bmiHeader.biWidth = w
        bi.bmiHeader.biHeight = -h
        bi.bmiHeader.biPlanes = 1
        bi.bmiHeader.biBitCount = 32
        bi.bmiHeader.biCompression = BI_RGB
        buf = ctypes.create_string_buffer(w * h * 4)
        if not gdi32.GetDIBits(memdc, bmp, 0, h, buf, ctypes.byref(bi),
                               DIB_RGB_COLORS):
            return None
        return w, h, _bgra_to_gray(buf.raw)
    except Exception:
        return None
    finally:
        if old is not None:
            try:
                gdi32.SelectObject(memdc, old)
            except Exception:
                pass
        if bmp is not None:
            gdi32.DeleteObject(bmp)
        if memdc is not None:
            gdi32.DeleteDC(memdc)
        if hdc is not None:
            user32.ReleaseDC(None, hdc)


def _resize_gray(w, h, data, nw, nh):
    """灰度图缩小（面积平均）。只在缩小时用。"""
    nw, nh = max(1, int(nw)), max(1, int(nh))
    if nw == w and nh == h:
        return data
    out = bytearray(nw * nh)
    for y in range(nh):
        y0, y1 = y * h // nh, max(y * h // nh + 1, (y + 1) * h // nh)
        for x in range(nw):
            x0, x1 = x * w // nw, max(x * w // nw + 1, (x + 1) * w // nw)
            total = 0
            for yy in range(y0, y1):
                base = yy * w
                for xx in range(x0, x1):
                    total += data[base + xx]
            out[y * nw + x] = total // ((y1 - y0) * (x1 - x0))
    return bytes(out)


def _gray_signature(w, h, data, limit=120):
    """均匀抽样像素做比对签名，避免整屏逐像素扫"""
    step = max(1, int((w * h / max(1, limit)) ** 0.5))
    coords = [(x, y) for y in range(0, h, step) for x in range(0, w, step)]
    if len(coords) > limit:
        coords = [coords[i * len(coords) // limit] for i in range(limit)]
    vals = [data[y * w + x] for x, y in coords]
    mean = sum(vals) / len(vals)
    norm = sum((v - mean) ** 2 for v in vals) ** 0.5
    return {
        "points": [(x, y, v - mean) for (x, y), v in zip(coords, vals)],
        "tsum": sum(v - mean for v in vals),
        "norm": norm,
    }


def _score_at(sdata, sw, x, y, sig):
    total = ssum = s2 = 0
    for dx, dy, tv in sig["points"]:
        v = sdata[(y + dy) * sw + x + dx]
        ssum += v
        s2 += v * v
        total += v * tv
    n = len(sig["points"])
    smean = ssum / n
    snorm2 = s2 - smean * ssum
    if snorm2 < 25 or sig["norm"] * sig["norm"] < 25:   # 纯色块不算特征
        return 0.0
    return max(0.0, min(1.0,
                        (total - smean * sig["tsum"]) / ((snorm2 ** 0.5) * sig["norm"])))


def match_template(screen, tpl, threshold=0.86):
    """全屏找模板：缩小粗扫 + 原图精修。纯 Python，无依赖。

    直接拿 2560×1440 逐点扫一张图要 7 秒；先缩到约 640 宽粗扫，
    再回原尺寸在几个候选点附近细看，能压到 0.3 秒左右。
    """
    sw, sh, sgray = screen
    tw, th = tpl["w"], tpl["h"]
    if tw > sw or th > sh or tpl["sig"]["norm"] < 5:
        return 0.0

    # 装了 OpenCV 就走标准匹配（可选加速）；零依赖时用下面的两级算法
    try:
        import cv2
        import numpy as np
        img = np.frombuffer(sgray, dtype=np.uint8).reshape(sh, sw)
        small = np.frombuffer(tpl["gray"], dtype=np.uint8).reshape(th, tw)
        res = cv2.matchTemplate(img, small, cv2.TM_CCOEFF_NORMED)
        return max(0.0, min(1.0, float(res.max())))
    except ImportError:
        pass
    except Exception as e:
        print("OpenCV 比对失败，改用内置算法:", e)

    factor = min(1.0, 320.0 / max(sw, sh))
    if factor < 1:
        cw, ch = max(tw, int(sw * factor)), max(th, int(sh * factor))
        cdata = _resize_gray(sw, sh, sgray, cw, ch)
        ctw, cth = max(6, int(tw * factor)), max(6, int(th * factor))
        cgray = _resize_gray(tw, th, tpl["gray"], ctw, cth)
        csig = _gray_signature(ctw, cth, cgray, limit=48)
    else:
        cw, ch, cdata = sw, sh, sgray
        ctw, cth, csig = tw, th, tpl["sig"]

    # 小格子各留一个最高分，避免候选全挤在一处
    cells = {}
    for y in range(0, ch - cth + 1):
        for x in range(0, cw - ctw + 1):
            score = _score_at(cdata, cw, x, y, csig)
            cell = (x // 64, y // 64)
            old = cells.get(cell)
            if old is None or score > old[0]:
                cells[cell] = (score, x, y)
    candidates = [c for c in cells.values() if c[0] >= threshold * 0.15]
    candidates.sort(reverse=True)
    if not candidates:
        return 0.0

    # 回原尺寸精修；缩了 4 倍就往上/下各扩 16 像素找
    radius = max(3, int(5 / factor))
    fine_step = max(1, radius // 8)
    best = 0.0
    for _s, cx, cy in candidates[:12]:
        fx, fy = int(cx / factor), int(cy / factor)
        for y in range(max(0, fy - radius), min(sh - th, fy + radius) + 1, fine_step):
            for x in range(max(0, fx - radius), min(sw - tw, fx + radius) + 1, fine_step):
                score = _score_at(sgray, sw, x, y, tpl["sig"])
                if score > best:
                    best = score
    return best


def load_templates(master, folder):
    """读图片库。PNG/GIF/PPM/PGM 用 tkinter；JPG/BMP 可选 Pillow。

    返回 (templates, skipped)：skipped 里是需要 Pillow 或读不动的文件名。
    必须在 Tk 主线程调用（PhotoImage 不是线程安全的）。
    """
    templates, skipped = [], []
    if not folder or not os.path.isdir(folder):
        return templates, skipped
    for root, _dirs, files in os.walk(folder):
        for name in sorted(files):
            if not name.lower().endswith(IMAGE_EXTS):
                continue
            path = os.path.join(root, name)
            w = h = 0
            gray = None
            if name.lower().endswith((".png", ".gif", ".ppm", ".pgm")):
                try:
                    im = tk.PhotoImage(master=master, file=path)
                    w, h = im.width(), im.height()
                    gray = bytearray(w * h)
                    for y in range(h):
                        for x in range(w):
                            r, g, b = im.get(x, y)[:3]
                            gray[y * w + x] = (r * 299 + g * 587 + b * 114) // 1000
                except Exception:
                    pass
            if gray is None:
                try:
                    from PIL import Image      # 可选：只在遇到 JPG/BMP 时才需要
                    with Image.open(path) as im:
                        im = im.convert("L")
                        w, h = im.size
                        gray = bytearray(im.tobytes())
                except Exception:
                    skipped.append(name)
                    continue
            if w < 4 or h < 4:
                skipped.append(name)
                continue
            templates.append({
                "name": os.path.splitext(name)[0],
                "path": path,
                "w": w,
                "h": h,
                "gray": bytes(gray),
                "sig": _gray_signature(w, h, bytes(gray)),
            })
    return templates, skipped


def speak_alert(text, voice=""):
    """Windows 自带语音，文本走 base64 传，避免引号/中文被 PowerShell 吃掉。"""
    text = str(text or "").strip()
    if not text:
        return False
    encoded = base64.b64encode(text.encode("utf-8")).decode("ascii")
    voice = str(voice or "").replace("'", "''")
    ps = (
        "$ErrorActionPreference='Stop'\n"
        "Add-Type -AssemblyName System.Speech\n"
        "$t=[System.Text.Encoding]::UTF8.GetString("
        f"[System.Convert]::FromBase64String('{encoded}'))\n"
        "$s=New-Object System.Speech.Synthesis.SpeechSynthesizer\n"
        "try {\n"
        f"  $v='{voice}'\n"
        "  if ($v) { $s.SelectVoice($v) }\n"
        "  $s.Speak($t)\n"
        "} finally { $s.Dispose() }\n"
    )
    try:
        r = subprocess.run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", ps],
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=20,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if r.returncode != 0:
            print("语音失败:", r.stderr.decode("utf-8", "replace")[:200])
            return False
        return True
    except Exception as e:
        print("语音失败:", e)
        return False


def resolve_alert_path(path):
    """提醒音路径解析：相对路径一律按脚本/ exe 所在目录找，方便整包拷给别人。"""
    path = str(path or "").strip().strip('"')
    if not path:
        return ""
    if os.path.isabs(path):
        return path
    return os.path.join(app_dir(), path)


def play_alert_wav(path):
    """播放提醒音 WAV：winsound 是 Python 自带模块，零依赖、异步不阻塞。

    成功返回 True；文件不存在或格式不被支持时返回 False（交给调用方回退语音）。
    """
    path = resolve_alert_path(path)
    if not path or not os.path.isfile(path):
        return False
    try:
        import winsound
        # SND_ASYNC 不卡线程；SND_NODEFAULT 避免找不到文件时系统乱播默认音
        winsound.PlaySound(path, winsound.SND_FILENAME
                           | winsound.SND_ASYNC | winsound.SND_NODEFAULT)
        return True
    except Exception as e:
        print("提醒音播放失败:", e)
        return False


# ---------------------------------------------------------------- 热键
VK_NAMED = {
    "F1": 0x70, "F2": 0x71, "F3": 0x72, "F4": 0x73, "F5": 0x74, "F6": 0x75,
    "F7": 0x76, "F8": 0x77, "F9": 0x78, "F10": 0x79, "F11": 0x7A, "F12": 0x7B,
    "Insert": 0x2D, "Delete": 0x2E, "Home": 0x24, "End": 0x23,
    "Prior": 0x21, "Next": 0x22, "Scroll_Lock": 0x91, "space": 0x20,
    "Escape": 0x1B, "Tab": 0x09,
}


def keysym_to_vk(ks):
    if ks in VK_NAMED:
        return VK_NAMED[ks]
    if len(ks) == 1:
        ch = ks.upper()
        if ch.isalpha() or ch.isdigit():
            return ord(ch)
    return 0


def hotkey_label(mods, vk):
    parts = []
    if mods & MOD_CONTROL:
        parts.append("Ctrl")
    if mods & MOD_ALT:
        parts.append("Alt")
    if mods & MOD_SHIFT:
        parts.append("Shift")
    name = {v: k for k, v in VK_NAMED.items()}.get(vk)
    if not name:
        name = chr(vk) if 32 <= vk < 128 else f"0x{vk:02X}"
    return "+".join(parts + [name])


class Btn(tk.Frame):
    def __init__(self, master, text, cmd, color=PURPLE, small=False):
        pad = (9, 4) if small else (16, 7)
        font = FONT_S if small else FONT_B
        super().__init__(master, bg=color, cursor="hand2", highlightthickness=0)
        self.cmd, self.color = cmd, color
        self.lbl = tk.Label(self, text=text, bg=color, fg="white", font=font,
                            padx=pad[0], pady=pad[1])
        self.lbl.pack()
        for w in (self, self.lbl):
            w.bind("<Button-1>", lambda e: self.cmd())
            w.bind("<Enter>", lambda e: self._tint(1.12))
            w.bind("<Leave>", lambda e: self._tint(1.0))

    def _tint(self, k):
        c = _shade(self.color, k)
        self.configure(bg=c)
        self.lbl.configure(bg=c)

    def set_text(self, t):
        self.lbl.configure(text=t)


class HotkeyBox(tk.Frame):
    """点一下 → 按组合键 → 立刻绑定。"""

    def __init__(self, master, on_set, mods, vk, width=14):
        super().__init__(master, bg="#F3F0F8", cursor="hand2",
                         highlightthickness=1, highlightbackground="#D8CFE6")
        self.on_set = on_set
        self.mods, self.vk = mods, vk
        self.recording = False
        self.lbl = tk.Label(self, text=hotkey_label(mods, vk), bg="#F3F0F8",
                            fg=PURPLE, font=FONT_B, width=width)
        self.lbl.pack(padx=4, pady=2)
        for w in (self, self.lbl):
            w.bind("<Button-1>", self._start)
        self.bind_all("<KeyPress>", self._capture, add="+")

    def _start(self, _e):
        self.recording = True
        self.lbl.configure(text="按组合键…", fg=RED)

    def _capture(self, ev):
        if not self.recording:
            return
        if ev.keysym in ("Control_L", "Control_R", "Alt_L", "Alt_R",
                         "Shift_L", "Shift_R"):
            return
        vk = keysym_to_vk(ev.keysym)
        if not vk:
            return
        st = int(ev.state)
        mods = 0
        if st & 0x0004:
            mods |= MOD_CONTROL
        if st & 0x20000:
            mods |= MOD_ALT
        if st & 0x0001:
            mods |= MOD_SHIFT
        self.recording = False
        ok, _msg = self.on_set(mods, vk)
        if ok:
            self.mods, self.vk = mods, vk
        self.lbl.configure(text=hotkey_label(self.mods, self.vk),
                           fg=PURPLE if ok else RED)
        return "break"

    def set_key(self, mods, vk):
        self.mods, self.vk = mods, vk
        self.lbl.configure(text=hotkey_label(mods, vk), fg=PURPLE)


# ---------------------------------------------------------------- 截图预览窗
class PreviewWindow:
    """一个置顶小窗，实时显示屏幕某块区域（可放大）。

    · 四周一圈白色边框，左上角标序号（1/2/3/4，按框选先后）
    · 框选完自动在屏幕正中弹出；多个预览按序号轻微错开，免得叠成一摞
    · 点它/拖它不抢焦点（WS_EX_NOACTIVATE）
    · 用 SetWindowDisplayAffinity 让它在屏幕捕获里“隐身”，避免自己截自己
    · 右键菜单：暂停 / 放大 / 重新框选 / 关闭
    """

    def __init__(self, app):
        self.app = app
        self.top = None
        self.label = None
        self.photo = None
        self.region = None          # {"hwnd", "cx", "cy", "w", "h"} 客户区坐标 + 源窗口
        self.index = 0          # 序号，由 App._new_preview() 按框选先后指派
        self.scale = 1          # 默认 1×（与界面「放大」下拉一致）
        self.fps = 10
        self.running = False
        self.grabber = Grabber()
        self._job = None
        self._drag = None
        self._placed = False
        self.click_through = False

    # -------- 构建 / 显示
    def _build(self):
        top = tk.Toplevel(self.app.root)
        top.withdraw()
        top.overrideredirect(True)
        top.attributes("-topmost", True)
        # 白底 + padx/pady 就是那圈白边；中间留黑底（截图没铺满时也不突兀）
        top.configure(bg=WHITE)
        self.top = top

        self.label = tk.Label(top, bd=0, bg="#111111", cursor="fleur")
        self.label.pack(fill="both", expand=True,
                        padx=PREVIEW_BORDER, pady=PREVIEW_BORDER)

        # 序号：压在白边左上角，白底紫字的小圆角标签
        self.num_lbl = tk.Label(top, text=str(self.index), bg=WHITE,
                                fg=PURPLE,
                                font=("Microsoft YaHei UI", 9, "bold"),
                                padx=4, pady=0)
        self.num_lbl.place(x=2, y=0)

        self.label.bind("<Button-1>", self._drag_start)
        self.label.bind("<B1-Motion>", self._drag_move)
        self.label.bind("<ButtonRelease-1>", self._drag_end)
        self.label.bind("<Button-3>", self._menu)
        self.label.bind("<Double-Button-1>", lambda e: self.toggle())
        self.num_lbl.bind("<Button-3>", self._menu)
        self.num_lbl.bind("<Double-Button-1>", lambda e: self.toggle())

        m = tk.Menu(top, tearoff=0)
        m.add_command(label="暂停 / 继续", command=self.toggle)
        m.add_separator()
        for s in (1, 2, 3, 4):
            m.add_command(label=f"放大 {s}×",
                          command=lambda s=s: self.set_scale(s))
        m.add_separator()
        m.add_command(label="重新框选", command=self.app.pick_region)
        m.add_command(label="关闭预览", command=self.hide)
        m.add_separator()
        self.menu_click_through = m.add_command(label="鼠标穿透：关",
                                                command=self.toggle_click_through)
        self.menu = m

        # 不抢焦点 + 不进 Alt+Tab + 屏幕捕获隐身
        top.update_idletasks()
        try:
            hwnd = int(user32.GetAncestor(top.winfo_id(), GA_ROOT)
                       or top.winfo_id())
            set_exstyle(hwnd, exstyle(hwnd) | WS_EX_NOACTIVATE
                        | WS_EX_TOOLWINDOW)
            user32.SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE)
            self.hwnd = hwnd
        except Exception:
            pass

    def set_region(self, region):
        self.region = region
        if self.top is None:
            self._build()
        else:
            self.num_lbl.configure(text=str(self.index))
        # 每次框选都重新居中弹出；set_scale 走 _apply_size 时不重置，位置不动
        self._placed = False
        self._apply_size()
        self.show()

    def _apply_size(self):
        """按截图缩放算窗尺寸；首次框选完居中弹出，后续只改大小不挪位。"""
        if not self.top or not self.region:
            return
        r = self.region
        w, h = r["w"], r["h"]
        dw, dh = w * self.scale, h * self.scale
        tw, th = dw + 2 * PREVIEW_BORDER, dh + 2 * PREVIEW_BORDER
        if not self._placed:
            sw = user32.GetSystemMetrics(0)
            sh = user32.GetSystemMetrics(1)
            # 屏幕正中；多预览按序号阶梯错开，免得几个窗完全叠在一起
            step = 28 * (self.index - 1)
            px = max(0, (sw - tw) // 2 + step)
            py = max(0, (sh - th) // 2 + step)
            self.top.geometry(f"{tw}x{th}+{px}+{py}")
            self._placed = True
        else:
            self.top.geometry(f"{tw}x{th}")

    def show(self):
        if not self.top:
            return
        self.top.deiconify()
        self.lift()
        self.start()

    def hide(self):
        self.stop()
        if self.top:
            self.top.withdraw()

    def lift(self):
        if not self.top:
            return
        try:
            self.top.lift()
            self.top.attributes("-topmost", True)
        except Exception:
            pass

    def destroy(self):
        self.stop()
        self.grabber.close()
        if self.top:
            try:
                self.top.destroy()
            except Exception:
                pass
            self.top = None

    # -------- 拖动 / 菜单
    def _drag_start(self, e):
        if not self.top:
            return
        self._drag = (e.x_root - self.top.winfo_x(),
                      e.y_root - self.top.winfo_y())

    def _drag_move(self, e):
        if not self._drag or not self.top:
            return
        dx, dy = self._drag
        self.top.geometry(f"+{e.x_root - dx}+{e.y_root - dy}")

    def _drag_end(self, _e):
        self._drag = None

    def _menu(self, e):
        try:
            self.menu.tk_popup(e.x_root, e.y_root)
        finally:
            self.menu.grab_release()

    # -------- 参数
    # -------- 穿透
    def set_click_through(self, on):
        """鼠标穿透：点击/滚轮全部落到下层窗口。开时加细边框提示。"""
        self.click_through = bool(on)
        try:
            if self.top:
                hwnd = int(getattr(self, 'hwnd', 0) or user32.GetAncestor(
                    self.top.winfo_id(), GA_ROOT))
                if hwnd:
                    ex = exstyle(hwnd)
                    ex = (ex | WS_EX_TRANSPARENT) if on else (ex & ~WS_EX_TRANSPARENT)
                    set_exstyle(hwnd, ex)
                    self.top.configure(
                        highlightthickness=2 if on else 0,
                        highlightbackground="#FFB300" if on else WHITE)
                    self.app._say(
                        f"预览穿透：{"开" if on else "关"}（开时点击落到下层）",
                        GREEN if on else DIM)
        except Exception:
            pass

    def toggle_click_through(self):
        self.set_click_through(not self.click_through)

    def set_scale(self, s):
        self.scale = max(1, min(8, int(s)))
        self._apply_size()
        self.app._say(f"预览放大 {self.scale}×", GREEN)

    def set_fps(self, fps):
        self.fps = max(1, min(60, int(fps)))
        if self.running:
            self.stop()
            self.start()

    # -------- 刷新循环
    def start(self):
        if self.running or not self.region or not self.top:
            return
        self.running = True
        self._tick()

    def stop(self):
        self.running = False
        if self._job and self.top:
            try:
                self.top.after_cancel(self._job)
            except Exception:
                pass
        self._job = None

    def toggle(self):
        if self.running:
            self.stop()
            self.app._say("预览已暂停", DIM)
        else:
            self.start()
            self.app._say("预览已继续", GREEN)

    def _tick(self):
        self._job = None
        if not self.running or not self.region or not self.top:
            return
        r = self.region
        hwnd = int(r["hwnd"])
        if not user32.IsWindow(hwnd) or not user32.IsWindowVisible(hwnd):
            self.app._say("源窗口没了，预览暂停", RED)
            self.stop()
            return
        raw = None
        try:
            raw = self.grabber.grab_window(hwnd, r["cx"], r["cy"], r["w"], r["h"],
                                           r["w"] * self.scale, r["h"] * self.scale)
        except Exception:
            pass
        if raw:
            try:
                ppm = bgra_to_ppm(raw, r["w"] * self.scale, r["h"] * self.scale)
                self.photo = tk.PhotoImage(data=ppm, master=self.top)
                self.label.configure(image=self.photo)
            except Exception:
                pass
        if self.running:
            self._job = self.top.after(max(10, int(1000 / self.fps)),
                                       self._tick)

class App:
    DEFAULTS = {"all": (MOD_CONTROL | MOD_ALT, 0x77)}
    def __init__(self, root):
        self.root = root
        root.title("摇曳游戏窗口")
        root.configure(bg=BG)
        root.resizable(False, False)
        root.attributes("-topmost", True)
        self.wins = []
        self.img_target = {"hwnd": 0}   # 主线程更新、后台 worker 只读的窗口句柄
        self.img_wins = []              # 图片提醒专属的窗口列表
        self.image_cfg = dict(IMAGE_DEFAULTS)
        self.cfg = self._load_cfg()
        self.cur = {}
        self.previews = []          # 多区域预览：每个 PreviewWindow 一块
        self.img_templates = []
        self.img_prev_seen = set()
        self.img_last_seen = {}
        self.img_stop = threading.Event()
        self.img_thread = None
        self.img_restart_job = None
        self.img_speak_lock = threading.Lock()
        self._closing = False

        wrap = tk.Frame(root, bg=BG, padx=14, pady=12)
        wrap.pack(fill="both", expand=True)

        head = tk.Frame(wrap, bg=BG)
        head.pack(fill="x")
        tk.Label(head, text="摇曳游戏窗口", bg=BG, fg=FG,
                 font=("Microsoft YaHei UI", 12, "bold")).pack(side="left")
        tk.Label(head, text="v1.5.0", bg=BG, fg=GRAY,
                 font=FONT_S).pack(side="left", padx=6)
        try:
            _adm = bool(ctypes.windll.shell32.IsUserAnAdmin())
        except Exception:
            _adm = False
        tk.Label(head, text="管理员" if _adm else "普通权限",
                 bg="#E8F5EC" if _adm else "#FDECEC",
                 fg=GREEN if _adm else RED, font=FONT_S,
                 padx=5, pady=1).pack(side="left", padx=2)

        card = tk.Frame(wrap, bg=CARD, highlightthickness=1,
                        highlightbackground=LINE)
        card.pack(fill="x", pady=(10, 0))
        r1 = tk.Frame(card, bg=CARD)
        r1.pack(fill="x", padx=10, pady=(9, 4))
        tk.Label(r1, text="窗口", bg=CARD, fg=DIM, font=FONT).pack(side="left")
        self.cb = ttk.Combobox(r1, width=24, state="readonly", font=FONT)
        self.cb.pack(side="left", padx=(6, 6))
        self.cb.bind("<<ComboboxSelected>>", self._on_window_change)
        Btn(r1, "刷新", self.refresh, color=BLUE, small=True).pack(side="left")

        r2 = tk.Frame(card, bg=CARD)
        r2.pack(fill="x", padx=10, pady=(2, 10))
        Btn(r2, "置顶且不激活", self.do_pin, color=PURPLE).pack(side="left")
        Btn(r2, "还原", self.do_restore, color=GRAY, small=True).pack(
            side="left", padx=(8, 0))
        Btn(r2, "全部还原", self.do_restore_all, color=RED, small=True).pack(
            side="left", padx=(8, 0))

        card2 = tk.Frame(wrap, bg=CARD, highlightthickness=1,
                         highlightbackground=LINE)
        card2.pack(fill="x", pady=(8, 0))
        r3 = tk.Frame(card2, bg=CARD)
        r3.pack(fill="x", padx=10, pady=(9, 0))
        tk.Label(r3, text="透明度", bg=CARD, fg=DIM, font=FONT).pack(side="left")
        self.lbl_alpha = tk.Label(r3, text="100%", bg=CARD, fg=PURPLE,
                                  font=FONT_B, width=5, anchor="e")
        self.lbl_alpha.pack(side="right")
        self.var_a = tk.IntVar(value=100)
        tk.Scale(card2, from_=20, to=100, orient="horizontal",
                 variable=self.var_a, showvalue=False, bg=CARD,
                 troughcolor="#E9ECF1", bd=0, highlightthickness=0,
                 sliderrelief="flat", activebackground=PURPLE, length=250,
                 command=self.on_alpha).pack(fill="x", padx=10, pady=(0, 8))

        card_sz = tk.Frame(wrap, bg=CARD, highlightthickness=1,
                          highlightbackground=LINE)
        card_sz.pack(fill="x", pady=(8, 0))
        r4 = tk.Frame(card_sz, bg=CARD)
        r4.pack(fill="x", padx=10, pady=(9, 4))
        tk.Label(r4, text="窗口大小", bg=CARD, fg=DIM, font=FONT).pack(side="left")
        self.e_cw = tk.Entry(r4, width=5, font=FONT, relief="flat",
                             bg="#F3F4F6", justify="center")
        self.e_cw.pack(side="left", padx=(8, 2))
        tk.Label(r4, text="×", bg=CARD, fg=DIM, font=FONT).pack(side="left")
        self.e_ch = tk.Entry(r4, width=5, font=FONT, relief="flat",
                             bg="#F3F4F6", justify="center")
        self.e_ch.pack(side="left", padx=2)
        Btn(r4, "取当前", self.take_size, color=BLUE, small=True).pack(
            side="left", padx=(8, 0))
        r5 = tk.Frame(card_sz, bg=CARD)
        r5.pack(fill="x", padx=10, pady=(0, 9))
        Btn(r5, "应用大小", self.do_resize, color=PURPLE, small=True).pack(side="left")
        Btn(r5, "应用并居中", self.do_resize_center, color=PURPLE,
            small=True).pack(side="left", padx=(6, 0))
        for pct in (50, 75):
            Btn(r5, f"{pct}%", lambda p=pct: self.scale_size(p), color=GRAY,
                small=True).pack(side="left", padx=(6, 0))

        # ---------------- 截图预览卡片（v1.5 新增） ----------------
        card_shot = tk.Frame(wrap, bg=CARD, highlightthickness=1,
                             highlightbackground=LINE)
        card_shot.pack(fill="x", pady=(8, 0))

        r6 = tk.Frame(card_shot, bg=CARD)
        r6.pack(fill="x", padx=10, pady=(9, 4))
        tk.Label(r6, text="截图预览", bg=CARD, fg=DIM,
                 font=FONT).pack(side="left")
        Btn(r6, "框选区域", self.pick_region, color=PURPLE,
            small=True).pack(side="left", padx=(8, 0))
        self.lbl_region = tk.Label(r6, text="未选择", bg=CARD, fg=GRAY,
                                   font=FONT_S)
        self.lbl_region.pack(side="left", padx=(8, 0))

        r7 = tk.Frame(card_shot, bg=CARD)
        r7.pack(fill="x", padx=10, pady=(0, 9))
        tk.Label(r7, text="放大", bg=CARD, fg=DIM,
                 font=FONT_S).pack(side="left")
        self.cb_scale = ttk.Combobox(r7, values=["1×", "2×", "3×", "4×"],
                                     width=4, state="readonly", font=FONT_S)
        self.cb_scale.current(0)     # 默认 1×
        self.cb_scale.pack(side="left", padx=(4, 10))
        self.cb_scale.bind("<<ComboboxSelected>>",
                           lambda e: self._set_preview_scale())

        tk.Label(r7, text="帧率", bg=CARD, fg=DIM,
                 font=FONT_S).pack(side="left")
        self.cb_fps = ttk.Combobox(r7, values=["5", "10", "15", "20", "30"],
                                   width=4, state="readonly", font=FONT_S)
        self.cb_fps.current(1)
        self.cb_fps.pack(side="left", padx=(4, 10))
        self.cb_fps.bind("<<ComboboxSelected>>",
                         lambda e: self._set_preview_fps())

        self.btn_pre = Btn(r7, "隐藏预览", self._toggle_preview,
                           color=GRAY, small=True)
        self.btn_pre.pack(side="left")
        Btn(r7, "全部关闭", self._close_all_previews, color=RED, small=True).pack(
            side="left", padx=(6, 0))

        # ---------------- 图片提醒卡片（v1.6 新增） ----------------
        card_img = tk.Frame(wrap, bg=CARD, highlightthickness=1,
                            highlightbackground=LINE)
        card_img.pack(fill="x", pady=(8, 0))

        r8 = tk.Frame(card_img, bg=CARD)
        r8.pack(fill="x", padx=10, pady=(9, 2))
        self.var_img_on = tk.BooleanVar(value=self.image_cfg["enabled"])
        tk.Checkbutton(r8, text="图片提醒", variable=self.var_img_on,
                       command=self.on_image_toggle, bg=CARD, fg=FG,
                       activebackground=CARD, selectcolor=WHITE,
                       font=FONT_B).pack(side="left")
        Btn(r8, "刷新库", self.refresh_image_templates,
            color=BLUE, small=True).pack(side="left", padx=(8, 0))
        Btn(r8, "试听", self.preview_image_speech,
            color=GRAY, small=True).pack(side="left", padx=(6, 0))

        self.lbl_img_status = tk.Label(card_img, text="未加载", bg=CARD,
                                       fg=GRAY, font=FONT_S, anchor="w")
        self.lbl_img_status.pack(fill="x", padx=10, pady=(0, 4))

        r9 = tk.Frame(card_img, bg=CARD)
        r9.pack(fill="x", padx=10, pady=(0, 3))
        tk.Label(r9, text="图片库", bg=CARD, fg=DIM, font=FONT_S,
                 width=6, anchor="w").pack(side="left")
        self.e_img_dir = tk.Entry(r9, font=FONT_S, relief="flat", bg="#F3F4F6")
        self.e_img_dir.insert(0, self.image_cfg["dir"])
        self.e_img_dir.pack(side="left", fill="x", expand=True, padx=(4, 4))
        Btn(r9, "选…", self.browse_image_dir, color=GRAY, small=True).pack(side="left")

        # 抓图范围：全屏 或 从列表选取的窗口（窗口被遮挡也能抓到）
        r_cap = tk.Frame(card_img, bg=CARD)
        r_cap.pack(fill="x", padx=10, pady=(0, 3))
        tk.Label(r_cap, text="抓图范围", bg=CARD, fg=DIM, font=FONT_S,
                 width=6, anchor="w").pack(side="left")
        self.cb_capture = ttk.Combobox(r_cap, values=["全屏", "选取窗口"],
                                       state="readonly", font=FONT_S, width=10)
        self.cb_capture.current(0 if self.image_cfg.get("capture", "screen") == "screen" else 1)
        self.cb_capture.pack(side="left")
        tk.Label(r_cap, text="（选「选取窗口」盯下面指定的窗口）", bg=CARD,
                 fg=GRAY, font=FONT_S).pack(side="left", padx=(6, 0))

        # 图片提醒专属的窗口选取下拉（独立于顶部置顶用的那个）
        r_capwin = tk.Frame(card_img, bg=CARD)
        r_capwin.pack(fill="x", padx=10, pady=(0, 3))
        tk.Label(r_capwin, text="盯窗口", bg=CARD, fg=DIM, font=FONT_S,
                 width=6, anchor="w").pack(side="left")
        self.cb_img_win = ttk.Combobox(r_capwin, state="readonly",
                                       font=FONT_S, width=22)
        self.cb_img_win.pack(side="left", padx=(4, 4))
        Btn(r_capwin, "刷新", self.refresh_img_windows,
            color=BLUE, small=True).pack(side="left")

        r10 = tk.Frame(card_img, bg=CARD)
        r10.pack(fill="x", padx=10, pady=(0, 3))
        for label, key, width in (("阈值", "threshold", 5),
                                  ("间隔秒", "interval", 5),
                                  ("冷却秒", "cooldown", 5)):
            tk.Label(r10, text=label, bg=CARD, fg=DIM, font=FONT_S).pack(side="left")
            ent = tk.Entry(r10, width=width, font=FONT_S, relief="flat",
                           bg="#F3F4F6", justify="center")
            ent.insert(0, str(self.image_cfg[key]))
            ent.pack(side="left", padx=(3, 10))
            setattr(self, f"e_img_{key}", ent)

        r11 = tk.Frame(card_img, bg=CARD)
        r11.pack(fill="x", padx=10, pady=(0, 3))
        tk.Label(r11, text="提醒语", bg=CARD, fg=DIM, font=FONT_S,
                 width=6, anchor="w").pack(side="left")
        self.e_img_speech = tk.Entry(r11, font=FONT_S, relief="flat",
                                     bg="#F3F4F6")
        self.e_img_speech.insert(0, self.image_cfg["speech"])
        self.e_img_speech.pack(side="left", fill="x", expand=True)

        # 提醒音：命中时优先播这个 WAV；留空则读上面的提醒语
        r_sound = tk.Frame(card_img, bg=CARD)
        r_sound.pack(fill="x", padx=10, pady=(0, 9))
        tk.Label(r_sound, text="提醒音", bg=CARD, fg=DIM, font=FONT_S,
                 width=6, anchor="w").pack(side="left")
        self.e_img_sound = tk.Entry(r_sound, font=FONT_S, relief="flat",
                                    bg="#F3F4F6")
        self.e_img_sound.insert(0, self.image_cfg.get("sound", ""))
        self.e_img_sound.pack(side="left", fill="x", expand=True, padx=(4, 4))
        Btn(r_sound, "选…", self.browse_alert_sound, color=GRAY,
            small=True).pack(side="left")

        for ent in (self.e_img_dir, self.e_img_threshold, self.e_img_interval,
                    self.e_img_cooldown, self.e_img_speech, self.e_img_sound):
            ent.bind("<FocusOut>", lambda e: self.on_image_setting_change())
        self.cb_capture.bind("<<ComboboxSelected>>",
                             lambda e: self.on_image_setting_change())
        self.cb_img_win.bind("<<ComboboxSelected>>",
                             lambda e: self._on_img_win_change())

        # ---------------- 热键卡片 ----------------
        card3 = tk.Frame(wrap, bg=CARD, highlightthickness=1,
                         highlightbackground=LINE)
        card3.pack(fill="x", pady=(8, 0))
        tk.Label(card3, text="一键还原热键（点框后按组合键即可改）", bg=CARD, fg=DIM,
                 font=FONT_S, anchor="w").pack(fill="x", padx=10, pady=(8, 2))
        hk = tk.Frame(card3, bg=CARD)
        hk.pack(fill="x", padx=10, pady=(0, 9))
        row = tk.Frame(hk, bg=CARD)
        row.pack(fill="x", pady=1)
        tk.Label(row, text="全部还原", bg=CARD, fg=DIM, font=FONT_S,
                 width=6, anchor="w").pack(side="left")
        mods, vk = self.cfg.get("all", self.DEFAULTS["all"])
        self.hk_all = HotkeyBox(row, self._make_setter("all"), mods, vk)
        self.hk_all.pack(side="left")
        self.lbl_key = tk.Label(row, text="○ 未按下", bg=CARD, fg=GRAY,
                                font=FONT_S)
        self.lbl_key.pack(side="left", padx=(8, 0))
        tk.Label(row, text="置顶/还原用按钮", bg=CARD, fg=GRAY,
                 font=FONT_S).pack(side="left", padx=6)
        self._register_all()

        self.status = tk.Label(wrap, text="就绪", bg=BG, fg=DIM, font=FONT_S,
                               anchor="w")
        self.status.pack(fill="x", pady=(8, 0))
        tk.Label(wrap, text="点它/滚它都不抢焦点 · 键盘永远给前台窗口",
                 bg=BG, fg=GRAY, font=("Microsoft YaHei UI", 7),
                 anchor="w").pack(fill="x")

        if getattr(self, "_pending", None):
            self._say(*self._pending)
        self._closing = False
        threading.Thread(target=self._hotkey_loop, daemon=True).start()
        self.refresh()
        self.refresh_img_windows()
        if self.image_cfg["enabled"]:
            root.after(200, self.start_image_watch)
        root.after(120, lambda: root.attributes("-topmost", False))

    # ------------------------------------------------------------ 热键
    def _load_cfg(self):
        try:
            with open(CFG, encoding="utf-8") as f:
                raw = json.load(f)
            out = {}
            for k, (m, v) in self.DEFAULTS.items():
                if isinstance(raw.get(k), list) and len(raw[k]) == 2:
                    out[k] = (int(raw[k][0]), int(raw[k][1]))
                else:
                    out[k] = (m, v)
            # 图片提醒（旧配置文件没有这一段就用默认值）
            im = raw.get("image")
            if isinstance(im, dict):
                for k, default in IMAGE_DEFAULTS.items():
                    v = im.get(k, default)
                    if isinstance(default, bool):
                        self.image_cfg[k] = bool(v)
                    elif isinstance(default, (int, float)):
                        try:
                            self.image_cfg[k] = type(default)(v)
                        except Exception:
                            pass
                    elif isinstance(v, str):
                        self.image_cfg[k] = v
            return out
        except Exception:
            return dict(self.DEFAULTS)

    def _save_cfg(self):
        try:
            data = {k: list(v) for k, v in self.cur.items()}
            data["image"] = dict(self.image_cfg)
            with open(CFG, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
        except Exception:
            pass

    # -------------------------------------------------------- 图片提醒
    def _image_dir(self):
        raw = self.image_cfg.get("dir", "")
        return os.path.abspath(os.path.expanduser(raw)) if raw else default_image_dir()

    def _sync_image_cfg(self):
        """界面 → 配置 dict，顺手落盘（数值非法就用旧值，不让 one 个输错把功能搞没）"""
        self.image_cfg["enabled"] = bool(self.var_img_on.get())
        self.image_cfg["dir"] = self.e_img_dir.get().strip()
        self.image_cfg["speech"] = self.e_img_speech.get().strip() or "发现目标：{name}"
        self.image_cfg["sound"] = self.e_img_sound.get().strip()
        self.image_cfg["capture"] = ("screen" if self.cb_capture.current() == 0
                                     else "window")
        for key, lo, hi in (("threshold", 0.5, 1.0),
                            ("interval", 0.3, 60.0),
                            ("cooldown", 0, 300)):
            try:
                v = float(getattr(self, f"e_img_{key}").get())
                self.image_cfg[key] = min(max(v, lo), hi)
            except Exception:
                pass
        self._save_cfg()

    def browse_image_dir(self):
        chosen = filedialog.askdirectory(title="选图片库文件夹",
                                         initialdir=self._image_dir())
        if chosen:
            self.e_img_dir.delete(0, tk.END)
            self.e_img_dir.insert(0, os.path.normpath(chosen))
            self.on_image_setting_change()

    def browse_alert_sound(self):
        chosen = filedialog.askopenfilename(
            title="选提醒音（WAV）",
            filetypes=[("WAV 音频", "*.wav"), ("所有文件", "*.*")],
            initialdir=os.path.dirname(self.e_img_sound.get()) or app_dir())
        if chosen:
            self.e_img_sound.delete(0, tk.END)
            self.e_img_sound.insert(0, os.path.normpath(chosen))
            self.on_image_setting_change()

    def refresh_image_templates(self):
        """必须在 Tk 主线程跑（PhotoImage 不是线程安全的）"""
        folder = self._image_dir()
        try:
            self.img_templates, skipped = load_templates(self.root, folder)
        except Exception as e:
            self.lbl_img_status.configure(text=f"图片库读失败: {e}", fg=RED)
            return
        n = len(self.img_templates)
        tip = f"图片库: {n} 张（{folder}）" if n else f"图片库: 0 张，把图片放进 {folder}"
        if skipped:
            tip += " ｜ 跳过 %d 张（JPG 需 Pillow）" % len(skipped)
        self.lbl_img_status.configure(text=tip, fg=GRAY if n else ORANGE)
        self.img_prev_seen.clear()

    def on_image_toggle(self):
        self._sync_image_cfg()
        if self.image_cfg["enabled"]:
            self.start_image_watch()
        else:
            self.stop_image_watch()
            self.lbl_img_status.configure(text="已关闭", fg=GRAY)

    def on_image_setting_change(self):
        self._sync_image_cfg()
        if self.img_restart_job is not None:
            try:
                self.root.after_cancel(self.img_restart_job)
            except Exception:
                pass
        self.img_restart_job = self.root.after(600, self._restart_image_watch)

    def _restart_image_watch(self):
        self.img_restart_job = None
        if self._closing:
            return
        if self.image_cfg["enabled"]:
            self.stop_image_watch()
            self.start_image_watch()

    def start_image_watch(self):
        if self.img_thread is not None and self.img_thread.is_alive():
            return
        folder = self._image_dir()
        try:
            os.makedirs(folder, exist_ok=True)
        except Exception as e:
            self.var_img_on.set(False)
            self.lbl_img_status.configure(text=f"图片库打不开: {e}", fg=RED)
            self._sync_image_cfg()
            return
        self.refresh_image_templates()
        self.img_stop = threading.Event()
        cfg = {
            "stop": self.img_stop,
            "threshold": float(self.image_cfg["threshold"]),
            "interval": float(self.image_cfg["interval"]),
            "cooldown": float(self.image_cfg["cooldown"]),
            "speech": self.image_cfg["speech"],
            "sound": self.image_cfg.get("sound", ""),
            "capture": self.image_cfg.get("capture", "screen"),
            "target": self.img_target,
        }
        self.img_thread = threading.Thread(target=self._image_worker,
                                           args=(cfg,), daemon=True,
                                           name="image-alert")
        self.img_thread.start()

    def stop_image_watch(self):
        self.img_stop.set()
        self.img_thread = None
        self.img_prev_seen.clear()

    def _image_worker(self, cfg):
        """后台看全屏。碰 Tk 一律 root.after 回主线程。"""
        stop = cfg["stop"]
        next_scan = 0.0
        while not stop.is_set():
            if stop.wait(0.2):
                return
            now = time.monotonic()
            if now < next_scan:
                continue
            next_scan = now + cfg["interval"]
            if cfg.get("capture") == "window":
                shot = grab_window_gray(cfg["target"]["hwnd"])
            else:
                shot = grab_screen_gray()
            if not shot:
                continue
            seen = set()
            for tpl in list(self.img_templates):
                if stop.is_set():
                    return
                score = match_template(shot, tpl, cfg["threshold"])
                if score < cfg["threshold"]:
                    continue
                seen.add(tpl["name"])
                if (tpl["name"] in self.img_prev_seen
                        or now - self.img_last_seen.get(tpl["name"], 0) < cfg["cooldown"]):
                    continue
                self.img_last_seen[tpl["name"]] = now
                text = cfg["speech"].replace("{name}", tpl["name"])
                self.root.after(0, lambda t=text, snd=cfg.get("sound", ""):
                                self._alert_async(t, snd))
                self.root.after(0, lambda n=tpl["name"], s=score:
                                self.lbl_img_status.configure(
                                    text=f"已发现: {n}（相似度 {s:.2f}）", fg=GREEN))
            self.img_prev_seen = seen

    def _alert_async(self, text, sound=""):
        """命中提醒：优先播 WAV，文件不在/读不了再回退到系统语音。"""
        def run():
            with self.img_speak_lock:
                if not (sound and play_alert_wav(sound)):
                    speak_alert(text)
        threading.Thread(target=run, daemon=True).start()

    def _speak_async(self, text):
        def run():
            with self.img_speak_lock:
                speak_alert(text)
        threading.Thread(target=run, daemon=True).start()

    def preview_image_speech(self):
        # 试听：既然设了提醒音，先播它，让用户听到真实提醒效果
        sound = self.e_img_sound.get().strip()
        if sound and os.path.isfile(resolve_alert_path(sound)):
            threading.Thread(target=lambda: play_alert_wav(sound),
                             daemon=True).start()
            return
        name = self.img_templates[0]["name"] if self.img_templates else "测试图片"
        text = (self.e_img_speech.get().strip() or "发现目标：{name}")
        self._speak_async(text.replace("{name}", name))

    def _register_all(self):
        """只存键位，不注册全局热键 —— WM_HOTKEY 那条腿从来不落地（Tk 不收
        线程消息），白占热键还制造 1409。触发只靠 _hotkey_loop 的轮询。"""
        self.cur["all"] = self.cfg.get("all", self.DEFAULTS["all"])
        self.hk_all.set_key(*self.cur["all"])
        self._save_cfg()


    def _make_setter(self, key):
        def _set(mods, vk):
            self.cur[key] = (mods, vk)
            self.cfg[key] = (mods, vk)
            box = getattr(self, f"hk_{key}", None)
            if box is not None:
                box.set_key(mods, vk)
            self._save_cfg()
            self._say(f"{hotkey_label(mods, vk)} 已绑定", GREEN)
            return True, ""
        return _set


    # ------------------------------------------------------------ 逻辑
    def refresh(self):
        me = int(user32.GetAncestor(self.root.winfo_id(), GA_ROOT)
                 or self.root.winfo_id())
        skip = {me}
        try:
            for pw in self.previews:
                if pw.top:
                    ph = int(user32.GetAncestor(pw.top.winfo_id(),
                                             GA_ROOT) or 0)
                    if ph:
                        skip.add(ph)
        except Exception:
            pass

        self.wins = list(enum_windows(skip=tuple(skip)))
        self.cb["values"] = [t[:32] for _h, t in self.wins]
        if self.wins:
            self.cb.current(0)
        self._say(f"共 {len(self.wins)} 个窗口")

    def target(self):
        i = self.cb.current()
        return self.wins[i][0] if 0 <= i < len(self.wins) else 0

    def _on_window_change(self, event=None):
        """顶部置顶用的窗口下拉切换——不影响图片提醒的目标窗口。"""
        pass

    def refresh_img_windows(self, restore_title=None):
        """刷新图片提醒专属的窗口列表，并按标题恢复选中。"""
        me = int(user32.GetAncestor(self.root.winfo_id(), GA_ROOT)
                 or self.root.winfo_id())
        skip = {me}
        try:
            for pw in self.previews:
                if pw.top:
                    ph = int(user32.GetAncestor(pw.top.winfo_id(),
                                             GA_ROOT) or 0)
                    if ph:
                        skip.add(ph)
        except Exception:
            pass
        wins = list(enum_windows(skip=tuple(skip)))
        self.img_wins = wins
        self.cb_img_win["values"] = [t[:40] for _h, t in wins]
        if restore_title is None:
            restore_title = self.image_cfg.get("window_title", "")
        idx = 0
        if restore_title:
            for i, (_h, t) in enumerate(wins):
                if t == restore_title:
                    idx = i
                    break
        if wins:
            self.cb_img_win.current(idx)
        self._sync_img_target()

    def _sync_img_target(self):
        """把专属下拉的选中窗口句柄写进共享容器，供后台 worker 读取。"""
        i = self.cb_img_win.current()
        if 0 <= i < len(getattr(self, "img_wins", [])):
            hwnd, title = self.img_wins[i]
        else:
            hwnd, title = 0, ""
        self.img_target["hwnd"] = hwnd
        return title

    def _on_img_win_change(self, event=None):
        """图片提醒窗口切换：更新目标句柄、存标题、重启观察线程。"""
        title = self._sync_img_target()
        self.image_cfg["window_title"] = title
        self._save_cfg()
        self.on_image_setting_change()

    # ---------------------------------------------------------- 截图预览
    def pick_region(self):
        """全屏半透明覆盖层，拖框选一块屏幕区域。"""
        root = self.root
        root.withdraw()
        top = tk.Toplevel(root)
        top.overrideredirect(True)
        top.attributes("-topmost", True)
        top.attributes("-alpha", 0.28)
        top.configure(bg="black")

        vx = user32.GetSystemMetrics(SM_XVIRTUALSCREEN)
        vy = user32.GetSystemMetrics(SM_YVIRTUALSCREEN)
        vw = user32.GetSystemMetrics(SM_CXVIRTUALSCREEN)
        vh = user32.GetSystemMetrics(SM_CYVIRTUALSCREEN)
        if vw <= 0 or vh <= 0:
            vx = vy = 0
            vw = user32.GetSystemMetrics(0)
            vh = user32.GetSystemMetrics(1)
        top.geometry(f"{vw}x{vh}{vx:+d}{vy:+d}")

        cv = tk.Canvas(top, bg="black", highlightthickness=0, cursor="crosshair")
        cv.pack(fill="both", expand=True)

        st = {"x0": 0, "y0": 0, "rid": None, "done": False}

        def on_press(e):
            st["x0"], st["y0"] = e.x, e.y
            if st["rid"]:
                cv.delete(st["rid"])
            st["rid"] = cv.create_rectangle(e.x, e.y, e.x, e.y,
                                            outline="#00E5FF", width=2)

        def on_drag(e):
            if st["rid"]:
                cv.coords(st["rid"], st["x0"], st["y0"], e.x, e.y)

        def on_release(e):
            if st["done"]:
                return
            st["done"] = True
            x0, y0 = st["x0"], st["y0"]
            x1, y1 = e.x, e.y
            x, y = min(x0, x1), min(y0, y1)
            w, h = abs(x1 - x0), abs(y1 - y0)
            _close()
            if w >= 24 and h >= 24:
                sx, sy = vx + x + w // 2, vy + y + h // 2     # 矩形中心
                pt = W.POINT(sx, sy)
                hwnd = user32.WindowFromPoint(pt)
                hwnd = int(user32.GetAncestor(hwnd, GA_ROOT) or hwnd) if hwnd else 0
                # 排除自己的主窗 / 预览窗（它们盖在选区上时中心点会点到）
                try:
                    main_h = int(user32.GetAncestor(root.winfo_id(), GA_ROOT) or 0)
                    if hwnd and hwnd == main_h:
                        hwnd = 0
                    for pw in self.previews:
                        if pw.top:
                            ph = int(user32.GetAncestor(pw.top.winfo_id(), GA_ROOT) or 0)
                            if hwnd == ph:
                                hwnd = 0
                except Exception:
                    pass
                if not hwnd:
                    self._say("那块区域下面没有别的窗口", RED)
                    return
                # 屏幕矩形 → 源窗口客户区坐标
                wr = W.RECT()
                if not user32.GetWindowRect(hwnd, ctypes.byref(wr)):
                    self._say("读不到源窗口位置", RED)
                    return
                cr = W.RECT()
                if not user32.GetClientRect(hwnd, ctypes.byref(cr)):
                    self._say("读不到源窗口客户区", RED)
                    return
                cpt = W.POINT(0, 0)
                user32.ClientToScreen(hwnd, ctypes.byref(cpt))
                cx = (vx + x) - cpt.x
                cy = (vy + y) - cpt.y
                cw_max, ch_max = cr.right - cr.left, cr.bottom - cr.top
                cx = max(0, min(cx, cw_max - 1))
                cy = max(0, min(cy, ch_max - 1))
                w2 = min(w, cw_max - cx)
                h2 = min(h, ch_max - cy)
                if w2 < 8 or h2 < 8:
                    self._say("选区几乎不在那个窗口里", RED)
                    return
                pw = self._new_preview()
                if pw:
                    pw.set_region({"hwnd": hwnd, "cx": cx, "cy": cy,
                                   "w": w2, "h": h2})
                self.lbl_region.configure(
                    text=f"{w2}×{h2} ← {title_of(hwnd)[:16]}")
                self.btn_pre.set_text("隐藏预览")
                self._say(f"预览 {title_of(hwnd)[:20]} 的 {w2}×{h2} 区域", GREEN)
            else:
                self._say("框太小，已取消", RED)
        def _close():
            try:
                top.destroy()
            except Exception:
                pass
            root.deiconify()
            self._raise_me()

        cv.bind("<Button-1>", on_press)
        cv.bind("<B1-Motion>", on_drag)
        cv.bind("<ButtonRelease-1>", on_release)
        top.bind("<Escape>", lambda e: (st.update(done=True), _close()))
        top.focus_force()
        cv.focus_set()
        self._say("拖鼠标框选要截的区域，Esc 取消", PURPLE)

    def _set_preview_scale(self):
        v = self.cb_scale.get() or "1×"
        try:
            s = int(v.replace("×", ""))
        except Exception:
            s = 1
        for pw in self.previews:
            pw.set_scale(s)

    def _set_preview_fps(self):
        try:
            fps = int(self.cb_fps.get())
        except Exception:
            fps = 10
        for pw in self.previews:
            pw.set_fps(fps)
        self._say(f"预览帧率 {fps} fps", DIM)

    # ---------------- 多预览实例 ----------------
    def _new_preview(self):
        """新开一个预览实例（上限 4 个，防满屏都是小窗）。"""
        if len(self.previews) >= 4:
            self._say("最多 4 个预览窗，先关一个", RED)
            return None
        pw = PreviewWindow(self)
        # 序号按框选先后发：补上已关掉的空位，始终从 1 开始连续
        used = {p.index for p in self.previews}
        i = 1
        while i in used:
            i += 1
        pw.index = i
        self.previews.append(pw)
        return pw

    def _close_preview(self, pw):
        try:
            pw.destroy()
        except Exception:
            pass
        if pw in self.previews:
            self.previews.remove(pw)

    def _close_all_previews(self):
        for pw in list(self.previews):
            self._close_preview(pw)
        self._say("预览全关了", DIM)

    def _prune_previews(self):
        """清掉已死（源窗口没了且自己停了）的实例。"""
        for pw in list(self.previews):
            try:
                if pw.top is None:
                    self.previews.remove(pw)
            except Exception:
                pass

    def _toggle_preview(self):
        self._prune_previews()
        if not self.previews:
            self._say("先点「框选区域」选一块", RED)
            return
        any_visible = any(pw.top and pw.top.state() != 'withdrawn' for pw in self.previews)
        if any_visible:
            for pw in self.previews:
                pw.hide()
            self.btn_pre.set_text("显示预览")
        else:
            for pw in self.previews:
                pw.show()
            self.btn_pre.set_text("隐藏预览")

    def _size_target(self):
        h = self.target()
        if not h:
            self._say("先在上面的下拉里选一个窗口", RED)
        return h

    def take_size(self):
        h = self._size_target()
        if not h:
            return
        cw, ch = client_size(h)
        for e, v in ((self.e_cw, cw), (self.e_ch, ch)):
            e.delete(0, "end")
            e.insert(0, str(v))
        self._say(f"当前客户区 {cw}×{ch}")

    def _read_size(self):
        try:
            cw = int(float(self.e_cw.get() or 0))
            ch = int(float(self.e_ch.get() or 0))
        except Exception:
            self._say("宽高要填数字", RED)
            return 0, 0
        if cw < 100 or ch < 100:
            self._say("太小了：宽高至少 100", RED)
            return 0, 0
        return cw, ch

    def do_resize(self, center=False):
        h = self._size_target()
        if not h:
            return
        cw, ch = self._read_size()
        if not cw:
            return
        if resize_client(h, cw, ch, center=center):
            self._say(f"已调整到 {cw}×{ch}" + ("（居中）" if center else ""), GREEN)
            self._raise_me()
        else:
            self._say("调整失败（权限不足？目标若以管理员运行，本工具也要管理员）", RED)

    def do_resize_center(self):
        self.do_resize(center=True)

    def scale_size(self, pct):
        h = self._size_target()
        if not h:
            return
        cw, ch = client_size(h)
        if not cw:
            self._say("读不到窗口尺寸", RED)
            return
        nw, nh = int(cw * pct / 100), int(ch * pct / 100)
        if resize_client(h, nw, nh, center=True):
            for e, v in ((self.e_cw, nw), (self.e_ch, nh)):
                e.delete(0, "end")
                e.insert(0, str(v))
            self._say(f"缩放到 {pct}%：{nw}×{nh}", GREEN)
            self._raise_me()
        else:
            self._say("缩放失败（权限？）", RED)

    def _key_state(self, on):
        try:
            self.lbl_key.configure(
                text="● 已按下" if on else "○ 未按下",
                fg=GREEN if on else GRAY)
        except Exception:
            pass

    def _raise_me(self):
        """把本窗口抬到最前（还原别的窗口之后，不然自己还压在下面）。"""
        try:
            self.root.lift()
            self.root.attributes("-topmost", True)
            self.root.after(220, lambda: self.root.attributes("-topmost", False))
        except Exception:
            pass

    def _say(self, text, color=DIM):
        st = getattr(self, "status", None)
        if st is None:
            self._pending = (text, color)     # status 还没建好，先记着
            return
        st.configure(text=text, fg=color)

    def do_pin(self):
        h = self.target() or window_under_cursor()
        if h and pin(h):
            self._say("已置顶且不激活：" + title_of(h)[:26], GREEN)
            self.on_alpha()
        for pw in self.previews:
            pw.lift()
        else:
            self._say("失败：目标若以管理员运行，本工具也要管理员", RED)

    def do_restore(self):
        h = self.target() or window_under_cursor()
        if h and restore(h):
            self.var_a.set(100)
            self.lbl_alpha.configure(text="100%")
            self._say("已还原：" + title_of(h)[:26], BLUE)
            self._raise_me()
        else:
            self._say("没找到可还原的窗口", RED)

    def do_restore_all(self):
        n = restore_all()
        self.var_a.set(100)
        self.lbl_alpha.configure(text="100%")
        self._say(f"已还原 {n} 个窗口" if n else "没有需要还原的窗口",
                  BLUE if n else DIM)
        self._raise_me()

    def on_alpha(self, _v=None):
        p = int(self.var_a.get())
        self.lbl_alpha.configure(text=f"{p}%")
        h = self.target() or window_under_cursor()
        if not h:
            return
        if set_alpha(h, p):
            self._say(f"透明度 {p}%" + ("（不透明）" if p >= 100 else ""))
        else:
            self._say("透明度设置失败（权限不足？）", RED)

    def _hotkey_loop(self):
        """轮询按键状态（比 RegisterHotKey 可靠：不怕被别人占用）。

        ⚠ 为什么不用 RegisterHotKey：实测注册成功也可能收不到 WM_HOTKEY，
          而且 1409（被占用）在很多人机器上是常态。GetAsyncKeyState 不受影响。
        """
        import time as _t
        down = False
        while not self._closing:
            mods, vk = self.cur.get("all", (0, 0))
            if vk:
                held = bool(user32.GetAsyncKeyState(vk) & 0x8000)
                # 修饰键必须同时按住
                ok = held
                if mods & MOD_CONTROL:
                    ok = ok and bool(user32.GetAsyncKeyState(0x11) & 0x8000)
                if mods & MOD_ALT:
                    ok = ok and bool(user32.GetAsyncKeyState(0x12) & 0x8000)
                if mods & MOD_SHIFT:
                    ok = ok and bool(user32.GetAsyncKeyState(0x10) & 0x8000)
                if ok and not down:                 # 按下沿触发一次
                    down = True
                    self.root.after(0, self._key_state, True)
                    self.root.after(0, self.do_restore_all)
                elif not ok and down:
                    down = False
                    self.root.after(0, self._key_state, False)
            _t.sleep(0.03)



    def close(self):
        self._closing = True
        self.stop_image_watch()
        if self.img_restart_job is not None:
            try:
                self.root.after_cancel(self.img_restart_job)
            except Exception:
                pass
        for pw in list(self.previews):
            try:
                pw.destroy()
            except Exception:
                pass
        n = restore_all()              # 退出前把动过的窗口都还回去
        if n:
            self._say(f"退出前已还原 {n} 个窗口")
        self.root.after(150, self.root.destroy)



def _ensure_admin():
    """没有管理员权限就弹 UAC 重启自己。

    为什么需要：冒险岛这类游戏常以管理员权限运行，低权限进程改不了它的窗口
    （SetWindowPos 返回 err=5），所以本工具必须同级。
    """
    try:
        if ctypes.windll.shell32.IsUserAnAdmin():
            return True
    except Exception:
        return True
    try:
        if getattr(sys, "frozen", False):
            # 打包后 sys.executable 就是 exe 自身，直接提权重启，别带脚本参数
            # （__file__ 此时指向临时解压目录，带它启动反而失败）
            exe = os.path.abspath(sys.executable)
            args = ""
        else:
            exe = sys.executable
            args = f'"{os.path.abspath(__file__)}"'
        rc = ctypes.windll.shell32.ShellExecuteW(None, "runas", exe, args, None, 1)
        return False if rc > 32 else True
    except Exception:
        return True


def main():
    if not _ensure_admin():
        return          # 已经拉起提权后的新实例，本实例退出
    root = tk.Tk()
    try:
        root.tk.call("tk", "scaling", 1.2)
    except Exception:
        pass
    app = App(root)
    root.protocol("WM_DELETE_WINDOW", app.close)
    root.update_idletasks()
    w = root.winfo_reqwidth()
    root.geometry(f"+{(root.winfo_screenwidth() - w) // 2}"
                  f"+{root.winfo_screenheight() // 8}")
    root.mainloop()


if __name__ == "__main__":
    main()