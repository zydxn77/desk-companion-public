#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""系统声音采集（WASAPI Loopback）—— 游戏语音字幕专用，2026-12-01。

为什么需要它：
  VoiceMeeter 的 Out B2 只能采到「进了 VM 的声音」。冒险岛这类直接走系统默认
  扬声器（Realtek）本地播放的游戏，声音根本不经过 VM，B2 永远是静音。
  取消 Realtek 的「允许应用程序独占控制」后，WASAPI loopback 能稳定采到
  默认输出正在播放的一切声音 —— 包括冒险岛语音。

为什么在 Python 侧采：
  Chromium 的 getUserMedia 枚举不到 [Loopback] 端点（只有 pyaudiowpatch 这类
  走 WASAPI 原生枚举的库看得到），所以浏览器侧拿不到这条线。这里采好 16k/mono
  Int16 PCM，按帧发到 stdout，主进程转发给字幕窗，VAD / partial / commit 链路
  和浏览器麦克风完全一致，字幕窗不用改识别逻辑。

行协议（stdout 只输出 JSON，一行一条）：
  出：{"t":"ready","device":"...","rate":48000,"channels":2,"outRate":16000}
      {"t":"pcm","audio":"<base64 Int16 16k mono>"}    每 ~256ms 一帧
      {"t":"error","error":"..."}                       采集中断（非致命，继续尝试）
      {"t":"fatal","error":"..."}                       起不来，直接结束
  入：{"cmd":"stop"}   或  stdin 关闭（父进程退出）→ 自行结束，不留孤儿。

边界：纯本机、音频不落盘、不出网；只采系统输出的环回，不碰麦克风。
"""
import argparse
import base64
import json
import sys
import threading

import numpy as np

TARGET_RATE = 16000
FRAME_MS = 256            # 和浏览器 AudioSource 的 4096@16k 一致，VAD 断句行为不变
FRAME_SAMPLES = TARGET_RATE * FRAME_MS // 1000   # 4096


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def resample_mono(x, src_rate, dst_rate):
    """把任意采样率的多声道 float 数组降/升采样成 16k mono。纯 numpy 线性插值。"""
    x = np.asarray(x)
    if x.ndim == 1:
        mono = x
    else:
        mono = x.mean(axis=1)          # 各声道平均成单声道
    n = len(mono)
    if n == 0:
        return np.zeros(0, dtype=np.float32)
    if src_rate == dst_rate:
        return np.ascontiguousarray(mono, dtype=np.float32)
    dst_n = max(1, int(round(n * dst_rate / float(src_rate))))
    src_idx = np.linspace(0, n - 1, dst_n, dtype=np.float64)
    out = np.interp(src_idx, np.arange(n, dtype=np.float64), mono.astype(np.float64))
    return np.ascontiguousarray(out, dtype=np.float32)


def to_pcm16_base64(samples):
    """float [-1,1] → Int16 little-endian → base64。"""
    x = np.clip(samples, -1.0, 1.0)
    pcm = np.where(x < 0, x * 32768, x * 32767).astype("<i2")
    return base64.b64encode(pcm.tobytes()).decode("ascii")


def pick_loopback_device(pa, want_index=None):
    """定位系统默认输出对应的 loopback 端点。找不到默认配对时退回第一个可用 loopback。"""
    if want_index is not None:
        for d in pa.get_loopback_device_info_generator():
            if int(d["index"]) == int(want_index):
                return d
        raise RuntimeError(f"找不到指定的 loopback 设备 index={want_index}")
    wasapi = pa.get_host_api_info_by_type(pyaudio.paWASAPI)
    default_out = pa.get_device_info_by_index(wasapi["defaultOutputDevice"])
    name = default_out["name"]
    for d in pa.get_loopback_device_info_generator():
        base = d["name"].replace(" [Loopback]", "")
        if name.startswith(base) or base.startswith(name[:12]):
            return d
    loops = list(pa.get_loopback_device_info_generator())
    if loops:
        return loops[0]
    raise RuntimeError("没有找到任何 WASAPI Loopback 端点")


def main():
    global pyaudio
    ap = argparse.ArgumentParser()
    ap.add_argument("--input-device", type=int, default=None,
                    help="指定 loopback 端点 index（默认自动匹配系统默认输出）")
    ap.add_argument("--rate", type=int, default=0, help="覆盖采集采样率（默认设备原生）")
    args = ap.parse_args()

    try:
        import pyaudiowpatch as _pa
    except Exception as err:  # noqa: BLE001
        emit({"t": "fatal", "error": f"缺 pyaudiowpatch: {type(err).__name__}: {err}"})
        return 1
    pyaudio = _pa

    try:
        pa = pyaudio.PyAudio()
        dev = pick_loopback_device(pa, args.input_device)
        rate = int(args.rate) or int(dev["defaultSampleRate"])
        channels = min(2, int(dev["maxInputChannels"])) or 2
        stream = pa.open(
            format=pyaudio.paInt16, channels=channels, rate=rate,
            input=True, input_device_index=int(dev["index"]),
            frames_per_buffer=max(1024, rate // 50),  # ~20ms 一块
        )
    except Exception as err:  # noqa: BLE001
        emit({"t": "fatal", "error": f"打开 loopback 失败（0x8889000A 多为独占未关）: {type(err).__name__}: {err}"})
        try: pa.terminate()
        except Exception: pass
        return 1

    emit({"t": "ready", "device": dev["name"], "index": int(dev["index"]),
          "rate": rate, "channels": channels, "outRate": TARGET_RATE})

    stopped = threading.Event()

    def watch_stdin():
        """父进程关 stdin 就停；显式 stop 命令也停。"""
        try:
            for line in sys.stdin:
                try:
                    req = json.loads(line.strip() or "{}")
                except Exception:
                    continue
                if str(req.get("cmd") or "") == "stop":
                    stopped.set()
                    break
        except Exception:
            pass
        stopped.set()

    t = threading.Thread(target=watch_stdin, daemon=True)
    t.start()

    # 攒够一帧再发：设备块大小不定，按采样数补齐 FRAME_SAMPLES 保证 VAD 帧长恒定。
    carry = np.zeros(0, dtype=np.float32)
    frames_out = 0
    try:
        while not stopped.is_set():
            try:
                raw = stream.read(max(1024, rate // 50), exception_on_overflow=False)
            except Exception as err:  # noqa: BLE001 —— 一塊读失败不致命
                emit({"t": "error", "error": f"{type(err).__name__}: {err}"})
                continue
            block = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
            if channels > 1 and block.size >= channels:
                block = block[: (block.size // channels) * channels].reshape(-1, channels)
            mono = resample_mono(block, rate, TARGET_RATE)
            if mono.size == 0:
                continue
            carry = np.concatenate([carry, mono]) if carry.size else mono
            while carry.size >= FRAME_SAMPLES:
                frame = carry[:FRAME_SAMPLES]
                carry = carry[FRAME_SAMPLES:]
                frames_out += 1
                emit({"t": "pcm", "audio": to_pcm16_base64(frame)})
    finally:
        try: stream.stop_stream(); stream.close()
        except Exception: pass
        try: pa.terminate()
        except Exception: pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
