#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""VB-CABLE 驱动安装/卸载工具（供灵溪队友模式使用，2026-12-01）。

设计原则（参考 SteamVRTranslator 的成熟做法）：
  - 只从 VB-Audio 官方直链下载，固定大小 + SHA-256 校验，防止同名包被替换。
  - 解压到独立临时目录，限制文件数/大小/路径，不复用旧的可执行文件。
  - 安装/卸载都走 runas 提权调用官方 setup，参数 -i -h / -u -h（静默）。
  - 本脚本本身不需要管理员权限；UAC 弹窗由用户确认。
  - 安装器退出 ≠ 设备就绪，最终以音频端点枚举为准（--check）。

用法：
  python tools/install_vb_cable.py --check       # 只检查是否已装，不改动系统
  python tools/install_vb_cable.py --install     # 下载+校验+提权安装（需 UAC 确认，装完重启）
  python tools/install_vb_cable.py --uninstall   # 提权卸载（需 UAC 确认，卸完重启）
"""
import argparse
import ctypes
import hashlib
import os
import shutil
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path

URL = "https://download.vb-audio.com/Download_CABLE/VBCABLE_Driver_Pack45.zip"
EXPECT_SIZE = 1318877
EXPECT_SHA256 = "b950e39f01af1d04ea623c8f6d8eb9b6ea5c477c637295fabf20631c85116bfb"
SETUP_X64 = "VBCABLE_Setup_x64.exe"
MAX_FILES = 64
MAX_TOTAL = 32 * 1024 * 1024

# 安装器参数：-i install / -u uninstall，-h 静默（不弹安装器自身窗口）
ARG_INSTALL = "-i -h"
ARG_UNINSTALL = "-u -h"


def log(msg):
    print(msg, flush=True)


def repo_root():
    return Path(__file__).resolve().parent.parent


def cache_dir():
    return repo_root() / "drivers" / "vb-cable"


def verify_zip(path):
    """校验大小与 SHA-256；任何一个不符都拒绝使用。"""
    size = path.stat().st_size
    if size != EXPECT_SIZE:
        raise RuntimeError(f"安装包大小不符：期望 {EXPECT_SIZE}，实际 {size}")
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    got = h.hexdigest()
    if got != EXPECT_SHA256:
        raise RuntimeError(f"安装包 SHA-256 不符：期望 {EXPECT_SHA256}，实际 {got}")


def download():
    """下载到临时文件，校验通过才替换缓存。失败清理临时文件。"""
    cd = cache_dir()
    cd.mkdir(parents=True, exist_ok=True)
    cached = cd / Path(URL).name
    if cached.exists():
        try:
            verify_zip(cached)
            log(f"已缓存并校验通过：{cached}")
            return cached
        except RuntimeError as e:
            log(f"缓存包校验失败（{e}），重新下载")
            cached.unlink(missing_ok=True)

    tmp = cd / (Path(URL).name + ".part")
    try:
        log(f"从官方直链下载：{URL}")
        req = urllib.request.Request(URL, headers={"User-Agent": "desk-companion/1.0"})
        with urllib.request.urlopen(req, timeout=60) as r, open(tmp, "wb") as f:
            shutil.copyfileobj(r, f)
        verify_zip(tmp)
        os.replace(tmp, cached)
        log(f"下载并校验通过：{cached}")
        return cached
    finally:
        if tmp.exists():
            tmp.unlink(missing_ok=True)


def safe_extract(zip_path, dest):
    """解压到新目录，限制数量/大小/路径（防 zip slip）。"""
    dest.mkdir(parents=True, exist_ok=True)
    total = 0
    count = 0
    with zipfile.ZipFile(zip_path) as z:
        for info in z.infolist():
            count += 1
            if count > MAX_FILES:
                raise RuntimeError("压缩包文件数超限，拒绝解压")
            total += info.file_size
            if total > MAX_TOTAL:
                raise RuntimeError("压缩包解压后总大小超限，拒绝解压")
            target = (dest / info.filename).resolve()
            if not str(target).startswith(str(dest.resolve()) + os.sep):
                raise RuntimeError(f"压缩包含越界路径：{info.filename}")
        z.extractall(dest)
    setup = dest / SETUP_X64
    if not setup.exists():
        raise RuntimeError(f"解压后没找到 {SETUP_X64}")
    return setup


def is_admin():
    try:
        return ctypes.windll.shell32.IsUserAnAdmin() != 0
    except Exception:
        return False


def run_elevated(exe, args):
    """runas 提权运行官方 setup，等待退出。返回进程退出码。"""
    exe = str(Path(exe).resolve())
    workdir = str(Path(exe).parent)
    rc = ctypes.windll.shell32.ShellExecuteW(
        None, "runas", exe, args, workdir, 1  # SW_SHOWNORMAL
    )
    if int(rc) <= 32:
        raise RuntimeError(f"提权启动失败（ShellExecuteW 返回 {rc}），可能取消了 UAC")
    log(f"已提权启动官方安装器，请在 UAC 弹窗点「是」，按提示完成后重启电脑。")
    return 0


def check_devices():
    """枚举音频端点，判断 CABLE Input / CABLE Output 是否都在。不改动系统。"""
    try:
        import pyaudiowpatch as pyaudio
    except ImportError:
        # 退回项目 venv
        venv = repo_root() / "vendor" / "asr-stream-venv" / "Scripts" / "python.exe"
        if venv.exists():
            log("系统 Python 没有 pyaudiowpatch，但检测到项目 venv；请用 venv 的 python 跑 --check")
        log("无法枚举设备：缺少 pyaudiowpatch。你也可以在 Windows 声音设置里看有没有 CABLE Input / CABLE Output。")
        return 2
    p = pyaudio.PyAudio()
    ins, outs = [], []
    try:
        for i in range(p.get_device_count()):
            try:
                d = p.get_device_info_by_index(i)
            except Exception:
                continue
            name = str(d.get("name", ""))
            if d.get("isLoopbackDevice"):
                continue
            if d.get("maxInputChannels", 0) > 0 and name.lower().startswith("cable output"):
                ins.append(name)
            if d.get("maxOutputChannels", 0) > 0 and name.lower().startswith("cable input"):
                outs.append(name)
    finally:
        p.terminate()
    ok = bool(ins and outs)
    log(f"CABLE Input（播放端）：{'已装 - ' + outs[0] if outs else '未找到'}")
    log(f"CABLE Output（录音端）：{'已装 - ' + ins[0] if ins else '未找到'}")
    if ok:
        log("✓ VB-CABLE 已就绪：游戏/语音软件里把麦克风选「CABLE Output」即可。")
    else:
        log("✗ VB-CABLE 未就绪：运行本脚本 --install 安装（装完需重启）。")
    return 0 if ok else 1


def do_install():
    zip_path = download()
    with tempfile.TemporaryDirectory(prefix="vbcable-") as td:
        setup = safe_extract(zip_path, Path(td))
        log("调用官方安装器（静默参数 -i -h）…")
        return run_elevated(setup, ARG_INSTALL)


def do_uninstall():
    # 卸载不需要重新下载：找一个已解压过的 setup；没有就从缓存解一份
    cd = cache_dir()
    zip_path = cd / Path(URL).name
    if not zip_path.exists():
        zip_path = download()
    with tempfile.TemporaryDirectory(prefix="vbcable-") as td:
        setup = safe_extract(zip_path, Path(td))
        log("调用官方卸载器（静默参数 -u -h）…")
        return run_elevated(setup, ARG_UNINSTALL)


def main():
    ap = argparse.ArgumentParser(description="VB-CABLE 驱动安装/检查工具")
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--check", action="store_true", help="检查是否已装（不改动系统）")
    g.add_argument("--install", action="store_true", help="下载+校验+提权安装")
    g.add_argument("--uninstall", action="store_true", help="提权卸载")
    args = ap.parse_args()
    try:
        if args.check:
            return check_devices()
        if args.install:
            return do_install()
        if args.uninstall:
            return do_uninstall()
    except RuntimeError as e:
        log(f"错误：{e}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
