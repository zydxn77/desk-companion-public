# -*- coding: utf-8 -*-
"""GSV-TTS-Lite 常驻服务（灵溪 TTS 引擎，替换 GSVI api.py 的参考音克隆路线）

接口对齐 api.py@9881：
  GET  /api、GET /      健康检查（status<500 即活）
  POST /                JSON 请求体（refer_wav_path/prompt_text/prompt_language/
                        text/text_language/speed/top_k/top_p/temperature，
                        sample_steps、inp_refs 兼容接收但忽略），返回整段 wav（32kHz int16）
  POST /stream          同请求体，流式回帧：[4字节小端长度][int16LE PCM]…，长度 0 帧结束。
                        采样率固定 32000。首帧 ~0.2s 到，供桌面端分块起播（目标 A）。

启动：gsvlite-venv/Scripts/python.exe gsv-lite-server.py -a 127.0.0.1 -p 9882
权重：本机真 v2 底模对（5kh GPT + s2G2333k）。注意与旧 api.py 的 v1 架构底模音色不同源。
"""
import argparse
import base64
import collections
import io
import json
import logging
import os
import threading
import time
import traceback
import urllib.request
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
# 2026-12-05：服务端代码从 vendor/ 挪进 hub/tts-server/ 并纳入 Git；
# 权重/venv 仍留在 vendor/（纯运行时，不进 Git，网盘单独发）。所以模型路径要基于
# 项目根回退两级去找，不能再用 HERE。装机时 relocate 只重写绝对路径前缀，
# 这里用 __file__ 推导，对方装到任意盘符都能找到。
ROOT = os.path.dirname(os.path.dirname(HERE))
MODELS_DIR = os.path.join(ROOT, "vendor", "gsvlite-models")
# 2026-11-26：权重已复制到项目内，旧 GSVI 目录归档后不再依赖 J 盘。
# 2026-11-27：多音色。 voices.json 是单一数据源（底模 reference + 自训 lingxi-e10 …）。
# 2026-12-05 内存优化：不再启动时把 26 个音色（8 套 GPT + 8 套 SoVITS ≈ 2.27GB）全量加载。
# 只预载 DEFAULT_VOICE 一套（约 260MB），其余在请求带 voice 字段时按需加载。
# gsv_tts.TTS.infer_stream 自带「字典里没有就 load_*_model」的逻辑，所以按需加载是安全的；
# 本服务在 _ensure_voice 里同步跟踪已加载路径，避免重复加载。
# 回退老单权重行为：把 voices.json 里只留一项即可。
log = logging.getLogger("gsv-lite")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

VOICES_FILE = os.path.join(MODELS_DIR, "voices.json")
DEFAULT_VOICE = "reference"
# 2026-12-05：权重 LRU 上限。除默认音色（常驻）外，最多同时保留 N 套非默认权重；
# 超出就把最久没用的卸掉（库自带 unload_*_model + empty_cache）。0 = 关闭淘汰（旧行为）。
# 按「权重对(gpt,sovits)」计数而非音色 id：20 个 tangyuge-* 共用同一对权重，只算一套。
VOICE_LRU_MAX = max(0, int(os.environ.get("GSVLITE_VOICE_LRU_MAX", "2")))


def _load_voices():
    """读音色清单，返回 {id: {"gpt": 绝对路径, "sovits": 绝对路径, "label":…, "group":…}}。"""
    
    try:
        with open(VOICES_FILE, encoding="utf-8") as f:
            raw = json.load(f)
    except Exception as e:
        log.warning("音色清单读取失败，回退底模单权重：%s", e)
        return {DEFAULT_VOICE: {
            "gpt": os.path.join(MODELS_DIR, "gsv-v2final-pretrained", "s1bert25hz-5kh-longer-epoch=12-step=369668.ckpt"),
            "sovits": os.path.join(MODELS_DIR, "gsv-v2final-pretrained", "s2G2333k.pth"),
            "label": "参考音克隆", "group": "V2 · 底模克隆",
        }}
    out = {}
    for vid, v in raw.items():
        if vid.startswith("_"):
            continue
        if not isinstance(v, dict) or not v.get("gpt") or not v.get("sovits"):
            continue
        out[vid] = {
            "gpt": os.path.join(MODELS_DIR, str(v["gpt"]).replace("\\", "/")),
            "sovits": os.path.join(MODELS_DIR, str(v["sovits"]).replace("\\", "/")),
            "label": str(v.get("label") or vid),
            "group": str(v.get("group") or "V2"),
        }
    return out


VOICES = _load_voices()
_VOICES_MTIME = os.stat(VOICES_FILE).st_mtime_ns if os.path.isfile(VOICES_FILE) else 0


def maybe_reload_voices():
    """2026-12-03：voices.json 的 mtime 变了就重载音色清单。

    不重启服务就能让新加的音色生效（壳「添加音色」写完 voices.json 后下一次合成即认）。
    幂等：mtime 没变返回 None；读取/解析失败返回 None 并保留旧清单继续服务。
    返回新清单字典（**尚未生效**）——调用方必须在锁内把新权重加载好再赋给 VOICES，
    否则会有「清单里已有、TTS 字典里还没加载」的窗口，请求撞上就报错。
    """
    global _VOICES_MTIME
    try:
        mtime = os.stat(VOICES_FILE).st_mtime_ns if os.path.isfile(VOICES_FILE) else 0
    except OSError:
        return None
    if mtime == _VOICES_MTIME:
        return None
    fresh = _load_voices()
    if not fresh:
        return None
    _VOICES_MTIME = mtime
    return fresh


# 兼容老引用：GPT_PATH/SOVITS_PATH 指向默认音色，别的地方万一还在用不会炸。
_DEFAULT = VOICES.get(DEFAULT_VOICE) or next(iter(VOICES.values()))
GPT_PATH = _DEFAULT["gpt"]
SOVITS_PATH = _DEFAULT["sovits"]

WARM_REF = os.path.join(ROOT, "assets", "voices", "chun", "calm.wav")
WARM_PROMPT = "黑花是植花身份的证明，这基本可以确认花女在黑海岸最后活动的日期"
WARM_TEXT = "你好，我是灵溪。"
# 固定短句缓存：改这个文件保存后自动热重载，不用重启服务（见 GSV-Lite切换说明.md）
PHRASES_FILE = os.environ.get("GSVLITE_PHRASES_FILE") or os.path.join(HERE, "gsv-lite-phrases.json")
# 相邻流块的重叠 token 数：2026-11-27 听感复核，3 有可感停顿/句尾回音，5 流畅无停顿（243 条真实台词 A/B），
# 故默认回到 5；保留环境变量/请求体覆盖。5→3 虽省 2 个 token 解码，但每块省下的时间不足以抵消块间断续感。
OVERLAP_LEN = int(os.environ.get("GSVLITE_OVERLAP_LEN", "5"))

LANG_MAP = {
    "中英混合": "auto", "中英混": "auto", "auto": "auto", "多语种": "auto",
    "中文": "zh", "zh": "zh", "英文": "en", "en": "en", "日文": "ja", "ja": "ja",
}


def map_lang(v, default="auto"):
    return LANG_MAP.get(str(v or "").strip(), default)


def mood_refs():
    """中枢把 references 按语气名传进来（GSVLITE_REFS_B64），固定句配置写 mood:'sad' 就能展开。"""
    raw = os.environ.get("GSVLITE_REFS_B64", "").strip()
    if not raw:
        return {}
    try:
        data = json.loads(base64.b64decode(raw).decode("utf-8"))
        if not isinstance(data, dict):
            return {}
        out = {}
        for mood, r in data.items():
            if not isinstance(r, dict):
                continue
            wav = str(r.get("wav") or r.get("refer_wav_path") or "").strip()
            if not wav or not os.path.isfile(wav):
                continue
            out[str(mood)] = {
                "refer_wav_path": wav,
                "prompt_text": str(r.get("promptText") or r.get("prompt_text") or WARM_PROMPT),
                "prompt_language": map_lang(r.get("promptLanguage") or r.get("prompt_language"), "zh"),
            }
        return out
    except Exception as e:
        log.warning("语气参考音环境变量解析失败：%s", e)
        return {}


def phrase_requests():
    """读固定短句配置。两种写法都支持：
      {"text":"阿锦，我在。", "mood":"sad"}                       —— mood 展开成中枢配的参考音
      {"text":"...", "refer_wav_path":"...", "prompt_text":"..."} —— 完整请求体，自己指定
    """
    try:
        if not os.path.isfile(PHRASES_FILE):
            return []
        with open(PHRASES_FILE, encoding="utf-8") as f:
            data = json.load(f)
    except Exception as e:
        log.warning("固定句配置读取失败（忽略）：%s", e)
        return []
    items = data.get("phrases") if isinstance(data, dict) else data
    if not isinstance(items, list):
        log.warning("固定句配置格式不对：需要 {\"phrases\": [...]} 或数组")
        return []
    refs = mood_refs()
    out = []
    for it in items:
        if not isinstance(it, dict):
            continue
        text = str(it.get("text") or "").strip()
        if not text:
            continue
        req = dict(it)
        req["text"] = text
        req.pop("mood", None)
        r = refs.get(str(it.get("mood") or "").strip())
        if r:
            for k, v in r.items():
                req.setdefault(k, v)
        req["text_language"] = map_lang(it.get("text_language"), "auto")
        if not req.get("refer_wav_path") or not os.path.isfile(str(req["refer_wav_path"])):
            log.warning("固定句「%s」没有可用参考音，跳过", text[:20])
            continue
        out.append(req)
    return out


_CACHE_FIELDS = ("text", "refer_wav_path", "prompt_text", "prompt_language", "text_language",
                 "speed", "top_k", "top_p", "temperature", "repetition_penalty", "overlapLen")


def phrase_key(req):
    """缓存 key 必须包含所有影响音频的参数，否则换语气/音色会念错缓存。"""
    norm = {
        "text": str(req.get("text") or "").strip(),
        "refer_wav_path": str(req.get("refer_wav_path") or WARM_REF),
        "prompt_text": str(req.get("prompt_text") or WARM_PROMPT),
        "prompt_language": map_lang(req.get("prompt_language"), "zh"),
        "text_language": map_lang(req.get("text_language"), "auto"),
        "speed": float(req.get("speed", 1.0)),
        "top_k": int(req.get("top_k", 20)),
        "top_p": float(req.get("top_p", 1.0)),
        "temperature": float(req.get("temperature", 0.6)),
        "repetition_penalty": float(req.get("repetition_penalty", 1.35)),
        "overlapLen": int(req.get("overlapLen") or OVERLAP_LEN),
    }
    return json.dumps([norm[k] for k in _CACHE_FIELDS], ensure_ascii=False)


def warm_requests():
    """中枢拉起服务时用 GSVLITE_WARM_REFS_B64 把全部语气参考音传进来。

    之前只预热 calm + 整段路线，实际说话按语气选 happy/sad 时两条缓存都没命中，
    首次 /stream 冷启动 1.8s。这里把三档都预热，而且**走 /stream 同一条代码路径**。
    """
    raw = os.environ.get("GSVLITE_WARM_REFS_B64", "").strip()
    if raw:
        try:
            items = json.loads(base64.b64decode(raw).decode("utf-8"))
            out = []
            for r in items or []:
                if not isinstance(r, dict):
                    continue
                wav = str(r.get("wav") or r.get("refer_wav_path") or "").strip()
                if not wav or not os.path.isfile(wav):
                    continue
                out.append({
                    "refer_wav_path": wav,
                    "prompt_text": str(r.get("promptText") or r.get("prompt_text") or WARM_PROMPT),
                    "prompt_language": map_lang(r.get("promptLanguage") or r.get("prompt_language"), "zh"),
                })
            if out:
                return out
        except Exception as e:
            log.warning("预热参考音环境变量解析失败，退回默认：%s", e)
    if os.path.isfile(WARM_REF):
        return [{"refer_wav_path": WARM_REF, "prompt_text": WARM_PROMPT, "prompt_language": "zh"}]
    return []


class Engine:
    def __init__(self):
        import torch
        from gsv_tts import TTS

        self.torch = torch
        t0 = time.perf_counter()
        # 2026-12-05：device 自动检测。有 N 卡走 cuda+float16（原行为）；没有则回退 cpu。
        # TTS.__init__ 见 device 是 cpu 时会自己强制 float32 并清掉 CUDA graph 缓存，
        # 所以这里 dtype 也要跟着切，不能继续传 float16（CPU 上会报错）。
        _use_cuda = bool(torch.cuda.is_available())
        _device = "cuda" if _use_cuda else "cpu"
        _dtype = "float16" if _use_cuda else "float32"
        # EFFICIENT_ATTENTION 是 Windows CUDA wheel 的实测可用后端；CPU 下该后端不可用，
        # 交给库自己的 choose_attention_backend() 选 MATH，别强行覆盖。
        if _use_cuda:
            import gsv_tts.Config as _cfg
            import gsv_tts.GPT_SoVITS.GPT.t2s_model as _t2s
            from torch.nn.attention import SDPBackend as _SB
            _cfg.SDPBACKEND = _SB.EFFICIENT_ATTENTION
            _t2s.SDPBACKEND = _SB.EFFICIENT_ATTENTION
        log.info("推理设备：%s / dtype=%s（cuda 检测=%s）", _device, _dtype, _use_cuda)
        self.tts = TTS(models_dir=MODELS_DIR, use_bert=True, device=_device, dtype=_dtype)
        # 2026-12-05：只预载默认音色一套，其余按需加载（见文件头注释）。
        # infer_stream 用 gpt_model/sovits_model 路径 key 选；没加载时库里会自动 load。
        self.gpt_paths = set()
        self.sovits_paths = set()
        self.lock = threading.Lock()
        # 2026-12-05：权重级 LRU。key=(gpt路径, sovits路径)，OrderedDict 顺序即使用顺序（末尾最新）。
        # 按权重对而非音色 id：tangyuge-* 等 20 个音色共用同一对权重，按 id 会误卸别人在用的。
        self._voice_lru = collections.OrderedDict()
        self._pinned_paths = set()   # 默认音色权重路径（含共用者），常驻不参与淘汰
        default = VOICES.get(DEFAULT_VOICE) or next(iter(VOICES.values()))
        self._pinned_paths.add(default["gpt"])
        self._pinned_paths.add(default["sovits"])
        self._ensure_voice(default["gpt"], default["sovits"])
        log.info("默认音色[%s] 权重就位（常驻）；其余最多 %d 套权重，LRU 淘汰", DEFAULT_VOICE, VOICE_LRU_MAX)
        self._spk_cached = set()
        self._prompt_cached = set()
        self._phrase_lock = threading.Lock()
        self._phrase_cache = {}
        self._phrase_mtime = None
        self._phrase_hits = 0
        log.info("模型加载完成 %.2fs", time.perf_counter() - t0)

    @staticmethod
    def _voice_paths(req):
        """按请求 voice 字段选权重路径；未知 id 回默认音色，不抛错。"""
        vid = str(req.get("voice") or DEFAULT_VOICE).strip()
        v = VOICES.get(vid) or VOICES.get(DEFAULT_VOICE) or next(iter(VOICES.values()))
        return v["gpt"], v["sovits"]

    def _ensure_voice(self, gp, sp):
        """按需加载一套音色权重并维护 LRU（调用方持 self.lock，或在 __init__ 单线程阶段）。

        TTS.infer_stream 自己也会检查并加载缺失权重，这里显式做一遍是为了
        同步维护 gpt_paths/sovits_paths，避免热重载与首次合成并发时重复加载。
        2026-12-05：超出 VOICE_LRU_MAX 时卸掉最久没用的非底模权重（库自带 unload_*）。
        """
        if gp not in self.gpt_paths:
            self.tts.load_gpt_model(gp)
            self.gpt_paths.add(gp)
            log.info("按需加载 GPT 权重 %s", os.path.basename(gp))
        if sp not in self.sovits_paths:
            self.tts.load_sovits_model(sp)
            self.sovits_paths.add(sp)
            log.info("按需加载 SoVITS 权重 %s", os.path.basename(sp))
        # 底模（以及任何共用底模路径的音色）常驻，不进 LRU、不参与淘汰
        if gp in self._pinned_paths or sp in self._pinned_paths:
            return
        key = (gp, sp)
        self._voice_lru[key] = True
        self._voice_lru.move_to_end(key)   # 刚用过 → 移到末尾（最新）
        self._evict_voice_lru()

    def _path_referenced(self, path, is_gpt):
        """淘汰某项权重前，确认没有别的 LRU 条目还在用它（同一 GPT 配不同 SoVITS 的边界）。"""
        for g, s in self._voice_lru:
            if (g if is_gpt else s) == path:
                return True
        return False

    def _evict_voice_lru(self):
        """锁内调用：把 LRU 里最久没用的权重对卸掉，直到不超过 VOICE_LRU_MAX。"""
        if VOICE_LRU_MAX <= 0:
            return
        while len(self._voice_lru) > VOICE_LRU_MAX:
            (gp, sp), _ = self._voice_lru.popitem(last=False)   # 最久没用
            # popitem 后本条目已不在 LRU 里，剩下的引用都来自「仍在用」的音色
            unload_gp = gp not in self._pinned_paths and not self._path_referenced(gp, True)
            unload_sp = sp not in self._pinned_paths and not self._path_referenced(sp, False)
            if unload_gp:
                self.tts.unload_gpt_model(gp)
                self.gpt_paths.discard(gp)
            if unload_sp:
                self.tts.unload_sovits_model(sp)
                self.sovits_paths.discard(sp)
            if unload_gp or unload_sp:
                log.info("LRU 卸载音色权重：GPT=%s SoVITS=%s（保留 %d 套）",
                         os.path.basename(gp) if unload_gp else "共用中",
                         os.path.basename(sp) if unload_sp else "共用中",
                         len(self._voice_lru))

    def _ensure_cache(self, ref_wav, prompt_text, prompt_lang):
        if ref_wav not in self._spk_cached:
            self.tts.cache_spk_audio(ref_wav)
            self._spk_cached.add(ref_wav)
        key = (ref_wav, prompt_text, prompt_lang)
        if key not in self._prompt_cached:
            self.tts.cache_prompt_audio(ref_wav, prompt_text, prompt_lang)
            self._prompt_cached.add(key)

    def _ensure_voices_loaded(self):
        """2026-12-03：voices.json 热重载后刷新清单。

        2026-12-05：不再在这里预加载所有新音色权重（26 套 ≈ 2.27GB 常驻）。
        _ensure_voice 会在真正用到某音色时加载，加载失败由 TTS.infer_stream 抛给合成请求。
        """
        global VOICES
        fresh = maybe_reload_voices()
        if fresh is None:
            return
        with self.lock:
            VOICES = fresh
            log.info("音色清单已热重载：%d 项（%s，权重按需加载）", len(VOICES), ", ".join(VOICES))

    def _clips(self, req, stats):
        """锁内逐块yield (float32音频, sr)；stats 记录首块耗时/总采样数。熔断同整段路线。"""
        import numpy as np
        self._ensure_voices_loaded()
        text = str(req.get("text") or "").strip()
        if not text:
            raise ValueError("text 为空")
        ref_wav = req.get("refer_wav_path") or WARM_REF
        if not os.path.isfile(ref_wav):
            raise ValueError(f"参考音频不存在: {ref_wav}")
        prompt_text = str(req.get("prompt_text") or WARM_PROMPT)
        prompt_lang = map_lang(req.get("prompt_language"), "zh")
        text_lang = map_lang(req.get("text_language"), "auto")
        speed = float(req.get("speed", 1.0))
        # 2026-11-27 听感实测（两全方案）：首块快开口 + 后续少切块。
        # 首块 12 token ≈ 130ms 开口（用户的 130ms 基准）；后续每块 50 token，
        # 18 字句只切 2 块仅 1 个衔接点，句中流畅。库 t2s_model.py 已加 first_chunk_tokens
        # 支持首块独立边界。旧「统一 50」首帧 290ms 太慢，「12/25」句顿，均废弃。
        # 请求体 streamChunkTokens / firstChunkTokens 可覆盖，方便实测。
        stream_chunk = int(req.get("streamChunkTokens") or 0)
        if stream_chunk <= 0:
            stream_chunk = 50
        stream_chunk = max(6, min(100, stream_chunk))
        first_chunk_tokens = int(req.get("firstChunkTokens") or 0)
        if first_chunk_tokens <= 0:
            first_chunk_tokens = 12
        first_chunk_tokens = max(6, min(100, first_chunk_tokens))
        top_k = int(req.get("top_k", 20))
        # 实测：真 v2 底模上 top_p=0.6（旧 v1 时代参数）致 happy 参考音失控；
        # top_p=1.0（Lite 官方默认）三档参考音 7/7 稳定。请求体显式传值仍可覆盖。
        top_p = float(req.get("top_p", 1.0))
        temperature = float(req.get("temperature", 0.6))
        # 实测：真 v2 底模上 rp=1.0 严重失控（静音拖尾/复读），rp=1.35 稳定；保留 Lite 默认
        repetition_penalty = float(req.get("repetition_penalty", 1.35))
        gpt_model, sovits_model = self._voice_paths(req)

        with self.lock:
            self._ensure_voice(gpt_model, sovits_model)  # 2026-12-05：非默认音色首次用到才加载
            self._ensure_cache(ref_wav, prompt_text, prompt_lang)
            t0 = time.perf_counter()
            sr = 32000
            n_samples = 0
            # 熔断：中文约 4-5 字/秒，留足余量；防 AR 不收敛时无限生成
            max_samples = int((len(text) / 3.0 + 6.0) * sr)
            for clip in self.tts.infer_stream(
                spk_audio_path=ref_wav,
                prompt_audio_path=ref_wav,
                prompt_audio_text=prompt_text,
                text=text,
                text_language=text_lang,
                prompt_language=prompt_lang,
                stream_mode="token",
                stream_chunk=stream_chunk,
                first_chunk_tokens=first_chunk_tokens,
                overlap_len=max(1, min(20, int(req.get("overlapLen") or OVERLAP_LEN))),
                boost_first_chunk=True,
                top_k=top_k, top_p=top_p, temperature=temperature,
                repetition_penalty=repetition_penalty,
                speed=speed,
                gpt_model=gpt_model,
                sovits_model=sovits_model,
                is_cut_text=False,
                debug=False,
            ):
                if stats.get("first_t") is None:
                    stats["first_t"] = time.perf_counter() - t0
                sr = clip.samplerate
                n_samples += len(clip.audio_data)
                stats["n_samples"] = n_samples
                stats["sr"] = sr
                yield clip.audio_data, sr
                if n_samples > max_samples:
                    log.warning("触发超长熔断：%d字 已生成 %.1fs", len(text), n_samples / sr)
                    break
            stats["total"] = time.perf_counter() - t0

    @staticmethod
    def _voiced(audio, sr):
        import numpy as np
        frame = int(0.05 * sr)
        n = len(audio) // frame * frame
        if n == 0:
            return bool(len(audio)) and float(np.sqrt(np.mean(audio ** 2))) > 0.005
        rms = np.sqrt(np.mean(audio[:n].reshape(-1, frame) ** 2, axis=1))
        return bool(np.any(rms > 0.005))

    @staticmethod
    def _trim_tail(audio, sr):
        """尾部静音裁剪：AR 偶发在正文后继续输出静音 token，裁掉只留 0.15s 收尾"""
        import numpy as np
        frame = int(0.05 * sr)
        n = len(audio) // frame * frame
        if n == 0:
            return audio
        rms = np.sqrt(np.mean(audio[:n].reshape(-1, frame) ** 2, axis=1))
        voiced = np.where(rms > 0.005)[0]
        if len(voiced):
            end = min(len(audio), (int(voiced[-1]) + 1) * frame + int(0.15 * sr))
            if end < len(audio):
                log.info("裁剪尾部静音 %.2fs", (len(audio) - end) / sr)
                return audio[:end]
        return audio

    def _phrase_hit(self, req):
        with self._phrase_lock:
            hit = self._phrase_cache.get(phrase_key(req))
            if hit:
                self._phrase_hits += 1
            return hit

    def build_phrase_cache(self):
        """预生成固定短句：走完整 synth（含裁尾/早停重试），整段 wav + PCM 都常驻内存。
        命中时 / 直接回 wav，/stream 只写一帧，不进 AR，接近 0ms 开口。"""
        reqs = phrase_requests()
        built = {}
        for req in reqs:
            t0 = time.perf_counter()
            try:
                # 重建时必须真跑一次，不能命中上一版缓存
                wav = self.synth({**req, "_skipPhraseCache": True})
                with wave.open(io.BytesIO(wav), "rb") as w:
                    sr = w.getframerate()
                    pcm = w.readframes(w.getnframes())
                built[phrase_key(req)] = {
                    "text": req["text"], "wav": wav, "pcm": pcm, "sr": sr,
                }
                log.info("固定句缓存「%s」完成 %.2fs（%.2fs 音频）",
                         req["text"][:20], time.perf_counter() - t0, len(pcm) / 2 / sr)
            except Exception:
                log.warning("固定句「%s」预生成失败（跳过）：\n%s",
                            req["text"][:20], traceback.format_exc())
        with self._phrase_lock:
            self._phrase_cache = built
        log.info("固定句缓存就绪 %d/%d 条", len(built), len(reqs))
        return len(built)

    def maybe_reload_phrases(self):
        """配置文件的 mtime 变了就后台重建，旧缓存继续服务到新缓存就绪。"""
        try:
            mtime = os.stat(PHRASES_FILE).st_mtime_ns if os.path.isfile(PHRASES_FILE) else 0
        except OSError:
            return
        with self._phrase_lock:
            if self._phrase_mtime is None:
                self._phrase_mtime = mtime
                return
            if self._phrase_mtime == mtime:
                return
            self._phrase_mtime = mtime
        threading.Thread(target=self._reload_phrases, name="phrase-reload", daemon=True).start()

    def _reload_phrases(self):
        try:
            self.build_phrase_cache()
        except Exception:
            log.warning("固定句缓存热重载失败：\n%s", traceback.format_exc())

    def synth(self, req):
        import numpy as np
        hit = None if req.get("_skipPhraseCache") else self._phrase_hit(req)
        if hit:
            log.info("固定句缓存命中「%s」", hit["text"][:20])
            return hit["wav"]
        text = str(req.get("text") or "").strip()
        stats = {}
        chunks = [a for a, _ in self._clips(req, stats)]
        sr = stats.get("sr", 32000)
        audio = np.concatenate(chunks) if chunks else np.zeros(0, dtype="float32")
        audio = self._trim_tail(audio, sr)
        # 早停防护：参考音语速约 4.4 字/秒，低于 字数/8 秒（留 45% 余量）视为读不完整，重试一次
        min_samples = int(len(text) / 8.0 * sr)
        if len(audio) < min_samples and not req.get("_retried"):
            log.warning("疑似早停：%d字 仅 %.2fs，重试", len(text), len(audio) / sr)
            req2 = dict(req)
            req2["_retried"] = True
            return self.synth(req2)
        pcm = (np.clip(audio, -1.0, 1.0) * 32767).astype("<i2")
        buf = io.BytesIO()
        with wave.open(buf, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(sr)
            w.writeframes(pcm.tobytes())
        log.info("synth %d字 ttft=%.3fs total=%.3fs audio=%.2fs",
                 len(text), stats.get("first_t") or -1, stats.get("total") or -1, len(audio) / sr)
        return buf.getvalue()

    def synth_stream(self, req, write_frame):
        """流式：边生成边写帧。尾静音裁剪切等价整段路线——纯静音块先扣住不发，
        等到后面又出现人声（说明是句内停顿）才放行；结尾扣住的部分统一裁尾后发。
        人声块按「积压 >1.5s 音频」放行（RTF≈0.1，折合墙钟 ~0.15s，不伤首帧）。
        早停重试在流式路线不可用（已发出的帧收不回），top_p=1.0 下实测稳定，仅告警。"""
        import numpy as np
        hit = self._phrase_hit(req)
        if hit:
            write_frame(hit["pcm"])
            log.info("固定句缓存命中（流式，1 帧）「%s」", hit["text"][:20])
            return len(hit["pcm"]) / 2 / hit["sr"]
        text = str(req.get("text") or "").strip()
        stats = {}
        sr = 32000
        hold = int(1.5 * sr)
        pending = []
        pending_n = 0
        sent_n = 0

        def flush(arr):
            nonlocal sent_n
            if not len(arr):
                return
            pcm = (np.clip(arr, -1.0, 1.0) * 32767).astype("<i2")
            write_frame(pcm.tobytes())
            sent_n += len(arr)

        for arr, sr in self._clips(req, stats):
            hold = int(1.5 * sr)
            # 2026-12-04 修「只说后半句」：首块偶发是静音/近静音（实测 10 次里 3 次 rms≈0）。
            # 原来首块无条件放行 → 静音首块先闪过、真正的人声落在第二块，听感像丢了前半句。
            # 改成：首块有人声照旧立刻放行（开口感 0.16s 不变）；首块静音则直接丢弃 ——
            # 它本来就没有内容，丢掉不丢字，下一块的人声补上首帧，听感就是完整的。
            if sent_n == 0 and not pending:
                if self._voiced(arr, sr):
                    flush(arr)
                else:
                    log.info("丢弃静音首块 %.2fs（首帧改为下一块人声）", len(arr) / sr)
                continue
            pending.append(arr)
            pending_n += len(arr)
            while pending_n > hold and pending:
                front_voiced = self._voiced(pending[0], sr)
                later_voiced = any(self._voiced(a, sr) for a in pending[1:])
                if not (front_voiced or later_voiced):
                    break  # 尾部静音嫌疑：扣住等结尾裁
                arr0 = pending.pop(0)
                pending_n -= len(arr0)
                flush(arr0)
        # 结尾：扣住的部分裁尾后一次发完
        if pending:
            tail = self._trim_tail(np.concatenate(pending), sr)
            flush(tail)
        total_audio = sent_n / sr
        min_samples = int(len(text) / 8.0 * sr)
        if sent_n < min_samples:
            log.warning("流式疑似早停：%d字 仅 %.2fs（流式不重试）", len(text), total_audio)
        log.info("stream %d字 ttft=%.3fs total=%.3fs audio=%.2fs",
                 len(text), stats.get("first_t") or -1, stats.get("total") or -1, total_audio)
        return total_audio

    def warm(self):
        """把每档参考音都走一遍 /stream 的完整链路（缓存 + AR + SoVITS + 帧写出）。

        整段 synth() 预热不够：happy/sad 的 spk/prompt 缓存、流式 token 分块、
        SoVITS 的 CUDA Graph bucket 都是首次用到才热。实测冷请求 ttft 1.8s，
        预热后同请求 0.16s。
        """
        refs = warm_requests()
        if not refs:
            log.info("没有可预热的参考音，跳过")
            return
        ok = 0
        for i, ref in enumerate(refs, 1):
            t0 = time.perf_counter()
            frames = [0]

            def sink(_pcm):
                frames[0] += 1

            try:
                self.synth_stream({
                    **ref,
                    "text": WARM_TEXT,
                    "text_language": "zh",
                }, sink)
                ok += 1
                log.info("预热 %d/%d %s 完成 %.2fs（%d 帧）",
                         i, len(refs), os.path.basename(ref["refer_wav_path"]),
                         time.perf_counter() - t0, frames[0])
            except Exception:
                log.warning("预热 %d/%d 失败（不影响后续请求）:\n%s",
                            i, len(refs), traceback.format_exc())
        log.info("预热完成 %d/%d 档参考音（含 /stream 路径）", ok, len(refs))


ENGINE = None
READY = False   # HTTP 自预热跑完才对外报就绪，避免中枢在冷态就把第一句送进来


class Handler(BaseHTTPRequestHandler):
    # HTTP/1.1 + Content-Length：健康探测走 keep-alive，省掉每 8s 一次 TCP 握手
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        log.info("%s %s", self.address_string(), fmt % args)

    def _send(self, code, body, ctype="application/json; charset=utf-8"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/voices":
            body = json.dumps({
                "default": DEFAULT_VOICE,
                "voices": [{"id": k, "label": v["label"], "group": v["group"]} for k, v in VOICES.items()],
            }, ensure_ascii=False).encode()
            self._send(200, body)
            return
        if self.path in ("/api", "/", "/health", "/cache"):
            if ENGINE is not None:
                ENGINE.maybe_reload_phrases()
            if self.path == "/cache":
                if ENGINE is None:
                    self._send(200, json.dumps({"file": PHRASES_FILE, "count": 0,
                                                "hits": 0, "items": []}, ensure_ascii=False).encode())
                    return
                with ENGINE._phrase_lock:
                    items = [{"text": v["text"], "ms": round(len(v["pcm"]) / 2 / v["sr"] * 1000)}
                             for v in ENGINE._phrase_cache.values()]
                    hits = ENGINE._phrase_hits
                self._send(200, json.dumps({"file": PHRASES_FILE, "count": len(items),
                                            "hits": hits, "items": items}, ensure_ascii=False).encode())
                return
            body = json.dumps({
                "engine": "gsv-tts-lite", "ready": READY,
                "warming": ENGINE is not None and not READY,
            }).encode()
            # 503 让中枢的 ensure() 继续等，而不是在冷态放出第一句
            self._send(200 if READY else 503, body)
        else:
            self._send(404, b'{"error":"not found"}')

    def do_POST(self):
        path = self.path.split("?")[0]
        if path not in ("/", "/stream", "/cache/reload"):
            self._send(404, b'{"error":"not found"}')
            return
        try:
            n = int(self.headers.get("Content-Length", 0))
            raw = self.rfile.read(n) if n else b"{}"
            req = json.loads(raw.decode("utf-8")) if raw.strip() else {}
        except Exception as e:
            self._send(400, json.dumps({"error": f"bad json: {e}"}).encode())
            return
        if ENGINE is None:
            self._send(503, b'{"error":"engine loading"}')
            return
        ENGINE.maybe_reload_phrases()
        if path == "/cache/reload":
            # 同步重建：调用方拿到响应时缓存已生效（合成几秒，别频繁点）
            count = ENGINE.build_phrase_cache()
            self._send(200, json.dumps({"ok": True, "count": count}, ensure_ascii=False).encode())
            return
        if path == "/stream":
            self._stream(req)
            return
        try:
            wav = ENGINE.synth(req)
            self._send(200, wav, "audio/wav")
        except ValueError as e:
            self._send(400, json.dumps({"error": str(e)}, ensure_ascii=False).encode())
        except Exception as e:
            log.error("synth 失败:\n%s", traceback.format_exc())
            self._send(500, json.dumps({"error": str(e)}, ensure_ascii=False).encode())

    def _stream(self, req):
        """帧协议：[4字节小端PCM长度][int16LE PCM]…，长度0帧=结束。32kHz 单声道。
        出错/客户端断开：补 0 帧收口（写不进就算了），桌面端按已收帧播放。"""
        import struct
        text = str(req.get("text") or "").strip()
        ref = req.get("refer_wav_path") or WARM_REF
        if not text:
            self._send(400, json.dumps({"error": "text 为空"}, ensure_ascii=False).encode())
            return
        if not os.path.isfile(ref):
            self._send(400, json.dumps({"error": f"参考音频不存在: {ref}"}, ensure_ascii=False).encode())
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Cache-Control", "no-store")
        # 帧流没有 Content-Length，HTTP/1.1 下必须显式关连接，客户端才知道流结束了
        self.send_header("Connection", "close")
        self.close_connection = True
        self.end_headers()

        def frame(pcm):
            self.wfile.write(struct.pack("<I", len(pcm)) + pcm)
            # 不 flush 会被 HTTP 层缓冲攒着，客户端首帧照样要等（实测拖 1s+）
            self.wfile.flush()

        try:
            ENGINE.synth_stream(req, frame)
        except Exception:
            log.error("stream 失败:\n%s", traceback.format_exc())
        try:
            self.wfile.write(struct.pack("<I", 0))
        except Exception:
            pass  # 客户端已断开


def main():
    global ENGINE, READY
    ap = argparse.ArgumentParser()
    ap.add_argument("-a", "--host", default="127.0.0.1")
    ap.add_argument("-p", "--port", type=int, default=9882)
    ap.add_argument("-d", "--device", default="cuda")  # 兼容旧参数模板，忽略
    ap.add_argument("--no-warm", action="store_true")
    ap.add_argument("--no-http-warm", action="store_true")
    args = ap.parse_args()

    ENGINE = Engine()
    if not args.no_warm:
        ENGINE.warm()
    # 固定句预生成放在三档预热之后：此时 spk/prompt 缓存和 CUDA Graph 都已热，
    # 预生成的音频质量与运行时一致。之后改配置文件会自动热重载。
    try:
        ENGINE._phrase_mtime = os.stat(PHRASES_FILE).st_mtime_ns if os.path.isfile(PHRASES_FILE) else 0
        ENGINE.build_phrase_cache()
    except Exception:
        log.warning("固定句缓存初始化失败（不影响普通合成）：\n%s", traceback.format_exc())

    class LiteServer(ThreadingHTTPServer):
        daemon_threads = True
        # Nagle 会把响应头和小首帧攒成一个包，白等一个 ACK（Windows 上常见 ~40ms）
        disable_nagle_algorithm = True

    srv = LiteServer((args.host, args.port), Handler)

    def http_warm():
        """自请求一次 /stream，把 socket/handler/帧写出也热起来再报就绪。"""
        global READY
        t0 = time.perf_counter()
        try:
            req = urllib.request.Request(
                f"http://127.0.0.1:{args.port}/stream",
                data=json.dumps({
                    "text": WARM_TEXT,
                    "refer_wav_path": WARM_REF,
                    "prompt_text": WARM_PROMPT,
                    "prompt_language": "zh",
                    "text_language": "zh",
                }).encode("utf-8"),
                headers={"Content-Type": "application/json; charset=utf-8"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=120) as r:
                r.read()
            log.info("HTTP /stream 预热完成 %.2fs", time.perf_counter() - t0)
        except Exception:
            log.warning("HTTP 预热失败（不影响后续请求）:\n%s", traceback.format_exc())
        finally:
            READY = True

    if args.no_http_warm:
        READY = True
    else:
        threading.Thread(target=http_warm, name="http-warm", daemon=True).start()
    log.info("listening on http://%s:%d", args.host, args.port)
    srv.serve_forever()


if __name__ == "__main__":
    main()