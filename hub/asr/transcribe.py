# 本机语音转文字（faster-whisper）—— V2 之后「感官」第 3 样
#
# 为什么单独一个脚本：faster-whisper 是 Python 生态，中枢是 Node。
# 约定：stdout 只输出一行 JSON（中枢只解析最后一行，别的都进 stderr）。
#
#   python transcribe.py --file <音频> [--model small] [--language zh] [--device cpu] [--compute int8]
#
# 输出：{"ok":true,"text":"...","language":"zh","seconds":1.2,"ms":840}
# 失败：{"ok":false,"error":"..."}（退出码 1）
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import wave


def to_wav16k(src: str) -> str:
    """用本机 ffmpeg 统一转成 16k 单声道 wav。

    为什么不直接用 faster-whisper 的 decode_audio：它走 PyAV，
    而当前 PyAV 19 的 av.open 不接受 metadata_errors，直接 TypeError
    （2026-11-15 实测）。ffmpeg 是本机现成的（9.0），转一道更稳。
    """
    ff = os.environ.get("ASR_FFMPEG") or shutil.which("ffmpeg") or "ffmpeg"
    out = os.path.join(tempfile.mkdtemp(prefix="lingxi-asr-wav-"), "audio.wav")
    r = subprocess.run(
        [ff, "-hide_banner", "-loglevel", "error", "-y", "-i", src,
         "-ar", "16000", "-ac", "1", "-f", "wav", out],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    if r.returncode != 0 or not os.path.exists(out):
        raise RuntimeError(f"ffmpeg 转码失败（退出码 {r.returncode}）：{(r.stderr or '').strip()[:200]}")
    return out


def read_wav_float(path: str):
    import numpy as np

    with wave.open(path, "rb") as w:
        assert w.getnchannels() == 1, "转码后应为单声道"
        frames = w.readframes(w.getnframes())
    audio = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    return audio


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--file", required=True)
    ap.add_argument("--model", default="small")
    ap.add_argument("--language", default="zh")
    ap.add_argument("--device", default="cpu")
    ap.add_argument("--compute", default="int8")
    ap.add_argument("--beam", type=int, default=5)
    args = ap.parse_args()

    t0 = time.time()
    wav_path = None
    try:
        from faster_whisper import WhisperModel

        wav_path = to_wav16k(args.file)
        audio = read_wav_float(wav_path)
        model = WhisperModel(args.model, device=args.device, compute_type=args.compute)
        segments, info = model.transcribe(
            audio,
            language=(args.language or None),
            beam_size=args.beam,
            vad_filter=True,
            condition_on_previous_text=False,
        )
        text = "".join(seg.text for seg in segments).strip()
        out = {
            "ok": True,
            "text": text,
            "language": str(getattr(info, "language", args.language or "")),
            "seconds": round(float(getattr(info, "duration", 0.0) or 0.0), 2),
            "ms": int((time.time() - t0) * 1000),
        }
        print(json.dumps(out, ensure_ascii=False))
        return 0
    except Exception as err:  # noqa: BLE001 —— 任何失败都要给中枢一个可读的 JSON
        print(json.dumps({"ok": False, "error": f"{type(err).__name__}: {err}"}, ensure_ascii=False))
        return 1
    finally:
        if wav_path:
            try:
                shutil.rmtree(os.path.dirname(wav_path), ignore_errors=True)
            except Exception:
                pass


if __name__ == "__main__":
    sys.exit(main())
