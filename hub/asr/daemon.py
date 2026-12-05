# 常驻 ASR（游戏语音字幕专用）—— 2026-11-29
#
# 为什么要有这个：`hub/asr/transcribe.py` 是「一句一个进程」，每句都要重新
# 加载 faster-whisper small（CPU int8），字幕场景下说完一句要等好几秒才出字。
# 这里把模型加载一次，之后走 stdin/stdout 的行协议，一句一行：
#
#   入： {"id": 1, "audio": "<base64>", "ext": "wav"}
#   出： {"t":"ready", ...}                      启动时一次
#       {"t":"result", "id":1, "ok":true, "text":"...", "ms":123}
#       {"t":"result", "id":2, "ok":false, "error":"..."}
#
# 信任边界与 transcribe.py 一致：纯本机、音频不落盘（临时文件用完即删）、
# 不出网（模型已在本地缓存）；stdin 关闭（父进程退出）时自行结束，不留孤儿进程。
# 串行处理：Node 侧队列保证同一时刻只有一个请求（CTranslate2 不做并发推理）。
import argparse
import base64
import json
import os
import shutil
import sys
import tempfile
import time
import wave

from transcribe import to_wav16k, read_wav_float


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def decode_audio(raw, ext, tmpdir):
    """写临时文件 → 16k/mono float32。返回 (audio, 额外要清理的目录)。

    字幕窗送来的本来就是 16k/mono/Int16 WAV（pcm-wav.js 编的），
    直接读，省掉一次 ffmpeg spawn；其它格式仍走 transcribe.py 的转码。
    """
    src = os.path.join(tmpdir, "clip." + (ext or "wav"))
    with open(src, "wb") as f:
        f.write(raw)
    if (ext or "wav").lower() in ("wav", "wave"):
        try:
            with wave.open(src, "rb") as w:
                if w.getnchannels() == 1 and w.getframerate() == 16000 and w.getsampwidth() == 2:
                    return read_wav_float(src), None
        except Exception:
            pass  # 不是标准 PCM WAV，交给 ffmpeg
    wav = to_wav16k(src)
    return read_wav_float(wav), os.path.dirname(wav)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="small")
    ap.add_argument("--language", default="zh")
    ap.add_argument("--device", default="cpu")
    ap.add_argument("--compute", default="int8")
    ap.add_argument("--beam", type=int, default=5)
    args = ap.parse_args()

    try:
        from faster_whisper import WhisperModel
        model = WhisperModel(args.model, device=args.device, compute_type=args.compute)
    except Exception as err:  # noqa: BLE001
        emit({"t": "fatal", "error": f"{type(err).__name__}: {err}"})
        return 1

    # 预热：CTranslate2 首次推理要初始化线程池/算子，别让第一句字幕替它买单。
    try:
        import numpy as np
        list(model.transcribe(np.zeros(16000, dtype=np.float32),
                              language=(args.language or None), beam_size=1,
                              vad_filter=False)[0])
    except Exception:
        pass
    emit({"t": "ready", "model": args.model, "device": args.device, "compute": args.compute})

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            emit({"t": "result", "id": None, "ok": False, "error": "请求不是合法 JSON"})
            continue
        rid = req.get("id")
        tmpdir = None
        extra = None
        try:
            b64 = str(req.get("audio") or "")
            if b64.startswith("data:"):
                b64 = b64.split(",", 1)[-1]
            raw = base64.b64decode(b64)
            if not raw:
                raise ValueError("音频是空的")
            tmpdir = tempfile.mkdtemp(prefix="lingxi-asrd-")
            audio, extra = decode_audio(raw, str(req.get("ext") or "wav"), tmpdir)
            t0 = time.time()
            segments, info = model.transcribe(
                audio,
                language=(args.language or None),
                beam_size=args.beam,
                vad_filter=True,
                condition_on_previous_text=False,
            )
            text = "".join(seg.text for seg in segments).strip()
            emit({
                "t": "result", "id": rid, "ok": True, "text": text,
                "language": str(getattr(info, "language", args.language or "")),
                "seconds": round(float(getattr(info, "duration", 0.0) or 0.0), 2),
                "ms": int((time.time() - t0) * 1000),
            })
        except Exception as err:  # noqa: BLE001 —— 单句失败不能拖死常驻进程
            emit({"t": "result", "id": rid, "ok": False, "error": f"{type(err).__name__}: {err}"})
        finally:
            if extra:
                shutil.rmtree(extra, ignore_errors=True)
            if tmpdir:
                shutil.rmtree(tmpdir, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
