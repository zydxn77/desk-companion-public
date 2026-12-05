# 真流式 ASR（游戏语音字幕专用）—— 2026-11-30
#
# 和 hub/asr/daemon.py 的区别：
#   * daemon.py（faster-whisper）：一句一个请求，静音断句后整段转写，准确但不流式；
#   * 本文件（sherpa-onnx streaming zipformer）：模型常驻，PCM 帧逐块喂进去，
#     喂的过程中就把当前识别文本作为 partial 吐出来，断句时 commit 定稿。
#
# 行协议（stdout 只输出 JSON，一行一条）：
#   入：{"cmd":"reset"}
#       {"cmd":"feed","audio":"<base64 Int16 PCM>"}
#       {"cmd":"commit","id":7}
#       {"cmd":"close"}
#   出：{"t":"ready",...}
#       {"t":"partial","text":"..."}                   喂帧过程中，文本有变化就发
#       {"t":"final","id":7,"ok":true,"text":"..."}    commit 的定稿
#       {"t":"fatal"|"error","error":"..."}
#
# 边界：纯本机、音频不落盘、不出网。stdin 关闭（父进程退出）自行结束，不留孤儿。
import argparse
import base64
import json
import os
import sys

import numpy as np
import sherpa_onnx

SAMPLE_RATE = 16000


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model-dir", required=True)
    ap.add_argument("--threads", type=int, default=2)
    args = ap.parse_args()

    d = args.model_dir
    int8 = {
        "encoder": os.path.join(d, "encoder-epoch-99-avg-1.int8.onnx"),
        "decoder": os.path.join(d, "decoder-epoch-99-avg-1.int8.onnx"),
        "joiner": os.path.join(d, "joiner-epoch-99-avg-1.int8.onnx"),
    }
    try:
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
    except Exception as err:  # noqa: BLE001 —— 模型起不来要给 Node 一个明确回执
        emit({"t": "fatal", "error": f"{type(err).__name__}: {err}"})
        return 1

    emit({"t": "ready", "model": "streaming-zipformer-zh-14M-int8", "sample_rate": SAMPLE_RATE})

    stream = recognizer.create_stream()
    last_text = ""
    has_audio = False

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            emit({"t": "error", "error": "请求不是合法 JSON"})
            continue
        cmd = str(req.get("cmd") or "")
        try:
            if cmd == "reset":
                stream = recognizer.create_stream()
                last_text = ""
                has_audio = False
                continue

            if cmd == "feed":
                raw = base64.b64decode(str(req.get("audio") or ""))
                if not raw:
                    continue
                audio = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
                if not audio.size:
                    continue
                has_audio = True
                stream.accept_waveform(SAMPLE_RATE, np.ascontiguousarray(audio))
                while recognizer.is_ready(stream):
                    recognizer.decode_stream(stream)
                cur = str(recognizer.get_result(stream) or "").strip()
                if cur and cur != last_text:
                    last_text = cur
                    emit({"t": "partial", "text": cur})
                continue

            if cmd == "commit":
                rid = req.get("id")
                if has_audio:
                    stream.input_finished()
                    while recognizer.is_ready(stream):
                        recognizer.decode_stream(stream)
                text = str(recognizer.get_result(stream) or "").strip() if has_audio else ""
                emit({"t": "final", "id": rid, "ok": True, "text": text})
                stream = recognizer.create_stream()
                last_text = ""
                has_audio = False
                continue

            if cmd == "close":
                break

            emit({"t": "error", "error": f"未知命令 {cmd}"})
        except Exception as err:  # noqa: BLE001 —— 一帧失败不能拖死常驻进程
            emit({"t": "error", "id": req.get("id"), "error": f"{type(err).__name__}: {err}"})
    return 0


if __name__ == "__main__":
    sys.exit(main())
