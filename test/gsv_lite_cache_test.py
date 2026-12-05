# -*- coding: utf-8 -*-
"""固定短句缓存纯函数单测（不需要加载模型）。运行：vendor/gsvlite-venv/Scripts/python.exe test/gsv_lite_cache_test.py"""
import base64
import importlib.util
import io
import json
import os
import sys
import tempfile
import threading
import wave

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SERVER = os.path.join(ROOT, "hub", "tts-server", "gsv-lite-server.py")
CALM = os.path.join(ROOT, "assets", "voices", "chun", "calm.wav")
SAD = os.path.join(ROOT, "assets", "voices", "chun", "sad.wav")
assert os.path.isfile(CALM) and os.path.isfile(SAD), "参考音不存在，跳过"

tmp = tempfile.mkdtemp(prefix="gsv-lite-cache-")
phrases_file = os.path.join(tmp, "phrases.json")
os.environ["GSVLITE_PHRASES_FILE"] = phrases_file
os.environ["GSVLITE_OVERLAP_LEN"] = "3"
os.environ["GSVLITE_REFS_B64"] = base64.b64encode(json.dumps({
    "calm": {"wav": CALM, "promptText": "黑花", "promptLanguage": "zh"},
    "sad": {"wav": SAD, "promptText": "总觉得", "promptLanguage": "zh"},
}).encode()).decode("utf-8")

spec = importlib.util.spec_from_file_location("gsv_lite_server", SERVER)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

passed = 0


def check(name, fn):
    global passed
    fn()
    passed += 1
    print("OK  " + name)


def test_empty():
    assert mod.phrase_requests() == []


def test_mood_expand():
    with open(phrases_file, "w", encoding="utf-8") as f:
        json.dump({"phrases": [
            {"text": "阿锦，我在。", "mood": "sad"},
            {"text": "你好", "refer_wav_path": CALM, "prompt_text": "黑花", "prompt_language": "zh"},
            {"mood": "sad"},  # 无 text，跳过
        ]}, f)
    reqs = mod.phrase_requests()
    assert len(reqs) == 2, reqs
    assert reqs[0]["refer_wav_path"] == SAD and reqs[0]["prompt_text"] == "总觉得"
    assert reqs[0]["text_language"] == "auto" and "mood" not in reqs[0]
    assert reqs[1]["refer_wav_path"] == CALM


def test_key():
    base = {"text": "阿锦，我在。", "refer_wav_path": SAD,
            "prompt_language": "zh", "text_language": "zh"}
    k1 = mod.phrase_key(base)
    assert k1 == mod.phrase_key({**base, "text_language": "中文"})  # 等价语言写法
    assert k1 != mod.phrase_key({**base, "refer_wav_path": CALM})   # 换音色必须换 key
    assert k1 != mod.phrase_key({**base, "text": "阿锦，我在"})     # 换文字必须换 key
    assert k1 != mod.phrase_key({**base, "overlapLen": 5})
    assert json.loads(k1)[-1] == 3


def test_hit_without_model():
    # 造一个最小 wav 当缓存内容，走 synth / synth_stream 的短路分支
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(32000)
        w.writeframes(b"\x01\x00" * 3200)
    wav = buf.getvalue()
    req = {"text": "阿锦，我在。", "refer_wav_path": SAD}
    engine = object.__new__(mod.Engine)
    engine._phrase_lock = threading.Lock()
    engine._phrase_cache = {mod.phrase_key(req): {"text": req["text"], "wav": wav,
                                                  "pcm": wav[44:], "sr": 32000}}
    engine._phrase_hits = 0
    assert engine.synth(req) == wav
    frames = []
    dur = engine.synth_stream(req, frames.append)
    assert len(frames) == 1 and frames[0] == wav[44:]
    assert abs(dur - 0.1) < 0.001
    assert engine._phrase_hits == 2


check("空配置返回空列表", test_empty)
check("mood 展开为参考音 / 完整请求透传", test_mood_expand)
check("缓存 key 含音色/语气/采样参数", test_key)
check("命中时不加载模型直接出音频", test_hit_without_model)
print(f"gsv_lite_cache: {passed}/4 通过")
