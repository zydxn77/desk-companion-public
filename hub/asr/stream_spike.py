# 流式 ASR 可行性 spike（③ P0 · 2026-11-28）
#
# 目的不是做一个能用的 ASR，是回答规划里那一个问题：
#   「真实混音下，首字延迟过不过 1 秒？CPU 占多少？——决定 ④ P2/P3 值不值得排。」
#
# 引擎：sherpa-onnx 1.13.8 + streaming zipformer zh 14M（int8，纯 CPU、纯本地）。
# 约定：stdout 只输出一行 JSON（Node 侧只解析最后一行），过程日志进 stderr。
#
#   python stream_spike.py --model-dir <dir> --wav <16k mono wav>
#       [--chunk-ms 320] [--threads 2] [--realtime] [--stress]
#
# 测量口径：
#   * first_token_ms：从「第一块开始喂」到「结果第一次非空」的墙钟时间。
#     不含模型加载（实际运行时模型是预加载的），含块间真实等待（--realtime）。
#   * decode_ms / rtf：纯解码耗时 / 音频时长。<1 表示跟得上实时。
#   * cpu_percent / rss_mb：进程级，模型加载完成后清零基准再测。
#   * --stress：后台起 numpy 矩阵乘线程，模拟「TTS + 游戏同时跑」的 CPU 压力。
import argparse
import json
import os
import sys
import threading
import time
import wave

import numpy as np
import psutil
import sherpa_onnx

SAMPLE_RATE = 16000


def read_wav16k(path: str) -> np.ndarray:
    with wave.open(path, "rb") as w:
        rate = w.getframerate()
        ch = w.getnchannels()
        width = w.getsampwidth()
        frames = w.readframes(w.getnframes())
    if width != 2:
        raise RuntimeError(f"只支持 16bit PCM，实际 {width * 8}bit")
    audio = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    if ch > 1:
        audio = audio.reshape(-1, ch).mean(axis=1)
    if rate != SAMPLE_RATE:
        n = int(len(audio) * SAMPLE_RATE / rate)
        audio = np.interp(np.linspace(0, len(audio), n, endpoint=False), np.arange(len(audio)), audio).astype(np.float32)
    return np.ascontiguousarray(audio)


def start_stress(stop_evt: threading.Event) -> None:
    """模拟游戏 + TTS 同时在跑的 CPU 背景压力（可复现，不依赖真开游戏）。"""
    a = np.random.rand(256, 256).astype(np.float32)

    def loop() -> None:
        while not stop_evt.is_set():
            a @ a

    t = threading.Thread(target=loop, daemon=True)
    t.start()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model-dir", required=True)
    ap.add_argument("--wav", required=True)
    ap.add_argument("--chunk-ms", type=int, default=320)
    ap.add_argument("--threads", type=int, default=2)
    ap.add_argument("--realtime", action="store_true", help="按真实时间 sleep 模拟流式到达")
    ap.add_argument("--stress", action="store_true", help="加 CPU 背景压力")
    args = ap.parse_args()

    t_load0 = time.perf_counter()
    out = {"ok": False}
    stop_evt = threading.Event()
    try:
        d = args.model_dir
        int8 = {
            "encoder": os.path.join(d, "encoder-epoch-99-avg-1.int8.onnx"),
            "decoder": os.path.join(d, "decoder-epoch-99-avg-1.int8.onnx"),
            "joiner": os.path.join(d, "joiner-epoch-99-avg-1.int8.onnx"),
        }
        for k, p in int8.items():
            if not os.path.exists(p):
                raise RuntimeError(f"缺模型文件 {k}: {p}")
        recognizer = sherpa_onnx.OnlineRecognizer.from_transducer(
            tokens=os.path.join(d, "tokens.txt"),
            encoder=int8["encoder"], decoder=int8["decoder"], joiner=int8["joiner"],
            num_threads=int(args.threads),
            sample_rate=SAMPLE_RATE,
            feature_dim=80,
            enable_endpoint_detection=True,
            rule1_min_trailing_silence=2.4,
            rule2_min_trailing_silence=1.2,
            rule3_min_utterance_length=20,
        )
        load_ms = int((time.perf_counter() - t_load0) * 1000)

        proc = psutil.Process()
        proc.cpu_percent(None)  # 清零基准，只测识别这段
        audio = read_wav16k(args.wav)
        if len(audio) < SAMPLE_RATE // 2:
            raise RuntimeError("音频太短（<0.5s）")
        chunk = max(1, int(SAMPLE_RATE * int(args.chunk_ms) / 1000))
        stream = recognizer.create_stream()

        if args.stress:
            start_stress(stop_evt)

        first_token_ms = None
        text_stable_ms = None
        progress = []          # (毫秒, 当前累计文本) —— 用来算「文字何时达到最终版本」
        decode_total = 0.0
        duration = len(audio) / SAMPLE_RATE
        # 复核修（2026-11-28）：块起点计时会让最后一块提前 chunk 喂完
        # （例：6.98s 音频、chunk=320ms，末块起点 6720ms，比真实结束早 260ms）。
        # 于是「说完时文字已定稿、flush=0」是假象。现在按「块喂完时刻」对齐真实时间轴，
        # 并把「用户说完」严格定义为音频真实结束 audio_end_ms。
        audio_end_ms = int(duration * 1000)
        t0 = time.perf_counter()
        for i in range(0, len(audio), chunk):
            block = audio[i:i + chunk]
            block_ms = len(block) / SAMPLE_RATE
            if args.realtime:
                # 目标 = 这一块「喂完」的时刻；最后一块正好落在 audio_end_ms，不再提前。
                target_done = t0 + (i + len(block)) / SAMPLE_RATE
                delay = target_done - time.perf_counter()
                if delay > 0:
                    time.sleep(delay)
            c0 = time.perf_counter()
            stream.accept_waveform(SAMPLE_RATE, np.ascontiguousarray(block))
            while recognizer.is_ready(stream):
                recognizer.decode_stream(stream)
            decode_total += time.perf_counter() - c0
            cur = str(recognizer.get_result(stream) or "").strip()
            progress.append((int((time.perf_counter() - t0) * 1000), cur))
            if first_token_ms is None and cur:
                # sherpa-onnx 1.13 起 get_result 直接返回 str（旧版是有 .text 的对象）
                first_token_ms = int((time.perf_counter() - t0) * 1000)
        # 喂完必须收尾：transducer 要 input_finished() 后再 decode 才吐最终结果。
        t_flush0 = time.perf_counter()
        stream.input_finished()
        while recognizer.is_ready(stream):
            c0 = time.perf_counter()
            recognizer.decode_stream(stream)
            decode_total += time.perf_counter() - c0
        flush_work_ms = int((time.perf_counter() - t_flush0) * 1000)  # 收尾计算耗时
        if first_token_ms is None:
            r = recognizer.get_result(stream)
            if r and str(r).strip():
                first_token_ms = int((time.perf_counter() - t0) * 1000)
        total_ms = int((time.perf_counter() - t0) * 1000)
        cpu = proc.cpu_percent(None)
        rss = proc.memory_info().rss / 1024 / 1024

        final = recognizer.get_result(stream)
        text = str(final or "").strip()
        # 定稿时刻：优先看喂帧过程中文本何时达到最终版本；
        # 若最终文本只在 input_finished() 后才出现，定稿时刻 = 真实音频结束 + 收尾耗时。
        for ms, txt in progress:
            if txt and txt == text:
                text_stable_ms = ms
                break
        if text_stable_ms is None and text:
            text_stable_ms = audio_end_ms + flush_work_ms
        # 说完补齐 = 从「音频真实结束」到「文字定稿」，不是从提前喂完算起。
        flush_ms = max(0, (text_stable_ms or audio_end_ms) - audio_end_ms)
        out = {
            "ok": True,
            "engine": "sherpa-onnx",
            "model": "streaming-zipformer-zh-14M-int8",
            "text": text,
            "chunk_ms": int(args.chunk_ms),
            "threads": int(args.threads),
            "realtime": bool(args.realtime),
            "stress": bool(args.stress),
            "load_ms": load_ms,
            "first_token_ms": first_token_ms,
            "text_stable_ms": text_stable_ms,
            "audio_end_ms": audio_end_ms,
            "flush_ms": flush_ms,
            "flush_work_ms": flush_work_ms,
            "tail_latency_ms": flush_ms,
            "total_ms": total_ms,
            "decode_ms": int(decode_total * 1000),
            "audio_seconds": round(duration, 3),
            "rtf": round(decode_total / duration, 4),
            "cpu_percent": round(float(cpu), 1),
            "rss_mb": round(rss, 1),
        }
    except Exception as err:  # noqa: BLE001 —— 任何失败都要给 Node 一个可读 JSON
        out = {"ok": False, "error": f"{type(err).__name__}: {err}"}
        print(json.dumps(out, ensure_ascii=False), file=sys.stderr)
        return 1
    finally:
        stop_evt.set()

    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
