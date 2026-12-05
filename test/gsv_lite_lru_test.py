# -*- coding: utf-8 -*-
"""音色权重 LRU 单测（假 TTS，不加载真实模型）。
运行：vendor/gsvlite-venv/Scripts/python.exe test/gsv_lite_lru_test.py
"""
import collections
import importlib.util
import os
import threading

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SERVER = os.path.join(ROOT, "hub", "tts-server", "gsv-lite-server.py")
os.environ["GSVLITE_VOICE_LRU_MAX"] = "2"

spec = importlib.util.spec_from_file_location("gsv_lite_server_lru", SERVER)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

passed = 0


def check(name, fn):
    global passed
    fn()
    passed += 1
    print("OK  " + name)


class FakeTTS:
    def __init__(self):
        self.gpt_models = {}
        self.sovits_models = {}
        self.spk_audio_cache = {}
        self.loaded_gpt = []
        self.loaded_sovits = []
        self.unloaded_gpt = []
        self.unloaded_sovits = []

    def load_gpt_model(self, p):
        self.gpt_models[p] = object()
        self.loaded_gpt.append(p)

    def load_sovits_model(self, p):
        self.sovits_models[p] = object()
        self.loaded_sovits.append(p)

    def unload_gpt_model(self, p):
        self.gpt_models.pop(p, None)
        self.unloaded_gpt.append(p)

    def unload_sovits_model(self, p):
        self.sovits_models.pop(p, None)
        for audio in self.spk_audio_cache.values():
            audio["ge"].pop(p, None)
        self.unloaded_sovits.append(p)

    def _empty_cache(self):
        pass


def make_engine(max_voices=2):
    mod.VOICE_LRU_MAX = max_voices
    engine = object.__new__(mod.Engine)
    engine.tts = FakeTTS()
    engine.gpt_paths = set()
    engine.sovits_paths = set()
    engine.lock = threading.Lock()
    engine._voice_lru = collections.OrderedDict()
    engine._pinned_paths = set()
    return engine


def pin(engine, gp, sp):
    engine._pinned_paths.add(gp)
    engine._pinned_paths.add(sp)
    engine._ensure_voice(gp, sp)


def test_pinned_never_evicted():
    e = make_engine(max_voices=1)
    pin(e, "base.ckpt", "base.pth")
    for i in range(3):
        e._ensure_voice(f"g{i}.ckpt", f"s{i}.pth")
    assert "base.ckpt" in e.tts.gpt_models, "底模 GPT 被卸载了"
    assert "base.pth" in e.tts.sovits_models, "底模 SoVITS 被卸载了"
    assert len(e._voice_lru) == 1, e._voice_lru


def test_lru_evicts_oldest():
    e = make_engine(max_voices=2)
    pin(e, "base.ckpt", "base.pth")
    e._ensure_voice("gA.ckpt", "sA.pth")
    e._ensure_voice("gB.ckpt", "sB.pth")
    e._ensure_voice("gC.ckpt", "sC.pth")
    assert "gA.ckpt" not in e.tts.gpt_models, "最久没用的 A 没被卸"
    assert "gB.ckpt" in e.tts.gpt_models and "gC.ckpt" in e.tts.gpt_models
    assert list(e._voice_lru.keys()) == [("gB.ckpt", "sB.pth"), ("gC.ckpt", "sC.pth")]


def test_touch_updates_recency():
    e = make_engine(max_voices=2)
    pin(e, "base.ckpt", "base.pth")
    e._ensure_voice("gA.ckpt", "sA.pth")
    e._ensure_voice("gB.ckpt", "sB.pth")
    e._ensure_voice("gA.ckpt", "sA.pth")   # A 重新用一次 → 变最新
    e._ensure_voice("gC.ckpt", "sC.pth")
    assert "gB.ckpt" not in e.tts.gpt_models, "B 才是最久没用的，应被卸"
    assert "gA.ckpt" in e.tts.gpt_models, "刚用过的 A 不该被卸"


def test_shared_weights_counted_once():
    e = make_engine(max_voices=1)
    pin(e, "base.ckpt", "base.pth")
    e._ensure_voice("shared.ckpt", "shared.pth")   # tangyuge 主音色
    e._ensure_voice("shared.ckpt", "shared.pth")   # tangyuge 场景音色，同一对权重
    assert len(e._voice_lru) == 1, "同一对权重被算成多套"
    assert e.tts.loaded_gpt.count("shared.ckpt") == 1, "共享权重被重复加载"
    e._ensure_voice("other.ckpt", "other.pth")
    assert "shared.ckpt" not in e.tts.gpt_models, "共享权重整套没被卸"


def test_partial_unload_on_shared_path():
    # 边界：同一 GPT 配不同 SoVITS。淘汰旧条目时 GPT 仍被新条目引用，只卸 SoVITS。
    e = make_engine(max_voices=1)
    pin(e, "base.ckpt", "base.pth")
    e._ensure_voice("gShared.ckpt", "sA.pth")
    e._ensure_voice("gShared.ckpt", "sB.pth")
    assert "gShared.ckpt" in e.tts.gpt_models, "还在用的 GPT 被误卸"
    assert "sA.pth" not in e.tts.sovits_models, "没人用的 sA 没被卸"
    assert "sB.pth" in e.tts.sovits_models


def test_zero_max_disables_eviction():
    e = make_engine(max_voices=0)
    pin(e, "base.ckpt", "base.pth")
    for i in range(5):
        e._ensure_voice(f"g{i}.ckpt", f"s{i}.pth")
    assert len(e._voice_lru) == 5
    assert e.tts.unloaded_gpt == [], "MAX=0 不该卸载"


def test_unload_calls_library_api():
    e = make_engine(max_voices=1)
    pin(e, "base.ckpt", "base.pth")
    e._ensure_voice("gA.ckpt", "sA.pth")
    e._ensure_voice("gB.ckpt", "sB.pth")
    assert e.tts.unloaded_gpt == ["gA.ckpt"]
    assert e.tts.unloaded_sovits == ["sA.pth"]
    assert "gA.ckpt" not in e.gpt_paths and "sA.pth" not in e.sovits_paths


check("底模权重常驻不淘汰", test_pinned_never_evicted)
check("超出上限卸掉最久没用的权重对", test_lru_evicts_oldest)
check("重新使用会刷新最近使用顺序", test_touch_updates_recency)
check("共享同一对权重的音色只算一套", test_shared_weights_counted_once)
check("GPT 还被引用时只卸没人用的 SoVITS", test_partial_unload_on_shared_path)
check("MAX=0 关闭淘汰退回旧行为", test_zero_max_disables_eviction)
check("淘汰走库的 unload API 并同步路径集合", test_unload_calls_library_api)
print(f"gsv_lite_lru: {passed}/7 通过")
