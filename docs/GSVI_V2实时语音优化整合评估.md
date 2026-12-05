# GSVI V2 实时语音优化整合评估

> 用途：汇总本机实测、源码核查与五轮外部 AI 意见的验证结论，供继续讨论 Optimization 方案。
> 时间：2026-11-26　环境：Windows，NVIDIA **RTX 4070（12GB）**，PyTorch 2.0.0+cu118 / Python 3.9.13；实测空闲显存约 **8.7–10.8GB**。
>
> **⚠️ 前提性纠错（第五轮核查）**：原稿多处写"约 1.2GB 可用显存"是**误读**——用户原话"我那个 1.2G 显存的实时语音"指的是 **GSVI 服务自身占用约 1.2GB**，不是显卡只有 1.2GB 可用。`nvidia-smi` 实测：总 12282 MiB、已用 3325 MiB、空闲 8688 MiB。因此下文所有基于"显存吃紧"的排除（图捕获、并行模型、TensorRT、ONNX、投机解码）**全部失效，须重新评估**。涉及处已逐条标注。
>
> **目录与版本说明**：安装包目录 `J:/gsvi游戏语音/GSVI`（原名 `GSVI_V4`，因易与模型版本混淆已改名），里面同时装着 v2/v3/v4 三套权重（`GPT_weights_v2`、`GPT_weights_v4`、`models/v2`、`models/v4` 等）。本文档评估的 **V2** 指 `api.py@9881` 这条服务，它加载的是 V2 权重（`hps.model.version = "v2"`）。真正的 V4 是另一条服务 `gsvi.py@9880`（接口 `version: str = "v4"`，走 `models/v4`），**本文档不涉及它**。
> 性质：合并最终版。已修正过程稿六处错误：token 统计口径、lightning module 判断、KV 累计复制量、cat 调用次数、本机 token 级流式入口（不存在）、**"1.2GB 可用显存"前提（实为 GSVI 服务占用；显卡 RTX 4070 12GB、空闲 8.7GB+）**。含五轮意见核查、首块延迟链路、Profiler 操作法与换后端路线。

---

## 一、背景与目标

桌面应用「桌面灵溪」用 GSVI 作实时语音引擎，有两条路线：

| 路线 | 服务 | 音色来源 | 实测整句耗时（72 字中文） |
|---|---|---|---|
| V2 参考音克隆 | `api.py@9881` | 外部参考 wav + 逐字稿，零样本克隆 | 4.4–6.7s（稳定态约 4.5s） |
| V4 模型音色 | `gsvi.py@9880` | 训练好的 V4 角色权重 | 18–25s |

优化目标：降低**首句延迟**（发文字到出声），限定 V2，不改 V4。评价时应以「首块音频到桌面并开始播放」为准，而非整句完成耗时。

三个明确的优化目标（第三轮意见补充；速度与质量一起考核）：

- **目标 A · 更快开口** —— 从用户提交文字到第一块声音真正开始播放的延迟下降。
- **目标 B · 更快说完** —— 整句耗时下降，但不牺牲语速、完整度和音色自然度。
- **目标 C · 不损失人格表现** —— 保留灵溪现有参考音色、情绪表达和断句习惯。

> 不要把速度优化和音质优化分开考核：一个更快但变得机械、失去情绪表现的模型不适合桌面灵溪。

---

## 二、本机实测：V2 耗时分解

方法：临时打开 `api.py:896` 现成但被注释的分段计时日志，发 3 次相同请求，测后**已恢复原文件**。

```
t0 → t1   文本前端（分词 + BERT）        0.28s（冷态首次 1.357s）
t1 → t2   CN HuBERT 参考音 SSL 特征      0.07s（冷态首次 0.944s）
t2 → t3   GPT 自回归生成 semantic token  3.75–4.48s  ← 绝对大头，占整句约 87%
t3 → t4   CFM 采样 + 声码器              0.24s（sample_steps=32）
```

整句实测：7.66s（首次含冷启动）/ 4.53s / 4.35s。

**结论先行（按第三轮意见收紧表述）**：GPT 自回归解码是**主要耗时阶段**（3.8–4.5s，占整句约 87%），这一点由分段计时实测确认；但阶段内部究竟是 GPU 矩阵运算、kernel launch、KV cache 复制还是 Python 调度，**尚无算子级 Profiling 证据**。原稿"全部花在 GPU 矩阵运算上"是过度断言，已改为"GPU 计算可能是核心瓶颈，待 Profiler 拆分"。这一条决定了 Torch Profiler 必须提到 P0。

---

## 三、源码核查事实（本机版本）

### 3.1 解码循环（`GPT_SoVITS/AR/models/t2s_model.py:701`）

```python
for idx in range(1500):
    xy_dec, k_cache, v_cache = self.t2s_transformer.decode_next_token(...)
    logits = self.ar_predict_layer(xy_dec[:, -1])
    samples = sample(logits, y, top_k=..., top_p=..., temperature=...)[0]   # 选 token
    y = torch.concat([y, samples], dim=1)                                    # 记住结果
    tokens = torch.argmax(logits, dim=-1)
    if (self.EOS in samples[:, 0]) or (self.EOS in tokens):                   # 查"说完了吗"
        removed = torch.where(l == True)[0].tolist()   # GPU→CPU 同步
        ...
```

### 3.2 采样已经是"无同步"实现（`utils.py:192`）

```python
def sample(logits, previous_tokens=None, **sampling_kwargs):
    probs = logits_to_probs(logits=logits, previous_tokens=previous_tokens, **sampling_kwargs)
    idx_next = multinomial_sample_one_no_sync(probs)   # Gumbel-max，全程 GPU
    return idx_next, probs
```

**所以"把选编码放到显存里做"这项优化空间为零——代码已经这么做了。**

### 3.3 真正的 CPU↔GPU 同步点

只有 EOS 判断：`self.EOS in samples`、`self.EOS in tokens` 触发 GPU→CPU，`.tolist()` 又一次。每步 2–3 次。batch 恒为 1（`api.py` 用 `unsqueeze(0)`）。

### 3.4 KV cache 每步动态拼接（第一轮评估遗漏，第二轮意见指出）

`t2s_model.py:184-185`：

```python
k_cache = torch.cat([k_cache, k], dim=1)
v_cache = torch.cat([v_cache, v], dim=1)
```

`T2STransformer` 有 12 层，每层每步 K、V 各一次 `torch.cat`。按本机形状精算（batch=1，head=8，head_dim=64，FP16 2 字节，hidden_dim=512）：

```
每 token 的 K+V 数据 = 12 层 × 2(K/V) × 8 头 × 64 维 × 2 字节 = 24 KiB
静态 KV cache（max_len=500）  = 24 KiB × 500  = 11.72 MiB
静态 KV cache（max_len=1500） = 24 KiB × 1500 = 35.16 MiB
```

**原稿两处数字有误，已修正**（第三轮意见指出）：

| 项目 | 原稿（错） | 修正后 |
|---|---|---|
| 100 步累计复制量 | 约 240MB | **约 653 MiB**（prompt 229 + 生成 100 步，每步复制到当前总长；prompt 189 时约 559 MiB） |
| `torch.cat` 调用次数 | 约 1200 次 | **2400 次**（12 层 × K/V 2 次 × 100 步；PyTorch 张量分配次数≠底层 CUDA 显存分配次数） |

**关键澄清**：静态缓存只吃 11.72 MiB（500 token），预分配**不会**吃掉大量显存。但 5%–15% 的收益仍是**待验证预期，不是已证实结论**，须做静态化前后对照（耗时 / 显存峰值 / 音质）。它不减 attention 本身的计算量。

### 3.5 本机已启用的优化（不必重复做）

| 项目 | 状态 | 依据 |
|---|---|---|
| SDPA 注意力 | 已启用 | `decode_next_token` 默认 `torch_sdpa=True`，走 `F.scaled_dot_product_attention` |
| FP16 | 已启用 | `config.py:9` 环境变量 `is_half` 默认 `"True"`，t2s/vq/bigvgan/bert/ssl 全部 `.half()` |
| 推理上下文 | 大部分 | 全链路 `torch.no_grad()`；`torch.inference_mode()` 仅 CFM 段（`api.py:871`） |
| 启动预热 / 权重常驻 | 已做 | 桌面灵溪侧 `idleMs=0`、启动时异步 warm |
| 文本分段 | 已做 | 桌面灵溪侧 80 字一段 |

### 3.6 模型参数

```
num_layers 12 / hidden_dim 512 / num_head 8 / vocab_size 1025 / EOS 1024
batch = 1 / GSVI V2 服务占用约 1.2GB（**不是显卡总显存**；显卡 RTX 4070 12GB，实测空闲 8.7–10.8GB）
```

### 3.7 Token 统计口径（修正记录）

日志格式 `T2S Decoding EOS [prefix_len -> y.shape[1]]`，右值是**含 prompt 的总长**，实际生成量 = 右值 − 左值：

- 历史样本 `[229 -> 244]`、`[229 -> 378]` → 生成 15 / 149
- 本次 profiling `[189 -> 483]`、`[189 -> 447]` → 生成 **294 / 258**（偏长，对应 4.35–4.48s）

`early_stop_num = hz * max_sec = 50 * max_sec`，上限约 250–500 token，通常靠 EOS 自然停止。

### 3.8 lightning module 不是加速入口（修正记录）

`t2s_lightning_module.py:82-83` 的 `validation_step` 直接 `return`，推理实际在其内部的 `Text2SemanticDecoder`。**换用 Lightning Module 不会减少解码步数**；要查的是有没有与 V2 权重兼容的蒸馏模型。

---

## 四、五轮外部意见的核查结论

### 4.1 第一轮意见：CUDA Graph + device 侧采样 + 4 步查一次 EOS

| 主张 | 核查结论 | 预期收益 |
|---|---|---|
| 预录流程 / CUDA Graph | 打得到，但 shape 每步变（y 增长、mask `F.pad`、KV 动态拼接）、Python 控制流多。~~1.2GB 显存吃紧~~ **该理由已作废：显卡 12GB、空闲 8.7GB+**；剩下只有 shape/控制流障碍 | 小，但**不能再以显存为由排除**（第五轮纠正） |
| 在显存里选编码 | **已实现**（`multinomial_sample_one_no_sync`） | 0 |
| 4 步查一次 EOS | 同步只占 0.1%–1%（累计 3–45ms），还要承担尾部多生成 token 的风险 | 接近 0，甚至为负 |

**综合判断：打错靶子。** 这套优化针对 CPU↔GPU 往返，而 V2 的 3.8–4.5s 花在 GPU 矩阵运算上。合计收益很可能 <5%。

### 4.2 第二轮意见：KV cache 预分配 + Attention + 缓存 + 流式

| 主张 | 核查结论 | 判定 |
|---|---|---|
| KV cache 改预分配 | `torch.cat` 属实，12 层 × 每步复制；原理成立 | ✅ 值得做，预期 5%–15% |
| 每步 `F.pad` 扩 mask | `t2s_model.py:709-712` 属实 | ✅ 属实 |
| 切 SDPA | 本机已启用，且有 padding mask，不能简单传 None | ⚠️ 已是现状 |
| `inference_mode` 检查 | 主要在 `no_grad`；仅 CFM 用 `inference_mode` | ⚠️ 可评估扩展到 GPT 段 |
| FP16 检查 | 已全链路启用 | ⚠️ 已是现状 |
| 参考音频 SSL 特征缓存 | 冷态 0.94s → 热态 0.07s | ✅ 低风险，主要省冷启动 |
| 缩短参考音频 prompt（229 token） | 能减 prefill 与每步上下文读取 | ✅ 值得实验，必须试听音色 |
| token 级流式 chunk | **已核：`infer_panel()` 直接转 `infer_panel_naive()`；本机 V2 无 token 级 chunk 入口**（第四轮纠正） | ❌ 本机不适用 |
| Lightning Module = 加速模型 | 错，是训练封装 | ✅ 该意见纠正正确 |
| 不用 top_p/temperature 强迫 EOS | 改变生成分布、损害自然度 | ✅ 同意 |
| 1.2GB 显存下别上图捕获/并行模型 | **前提作废**：GSVI 占 1.2GB ≠ 显卡只有 1.2GB；本机 12GB、空闲 8.7GB+ | ❌ 纠正，重新评估 |

### 4.3 第三轮意见：修正数字 + Profiler 提 P0 + 首块延迟独立立项

| 主张 | 核查结论 | 判定 |
|---|---|---|
| 静态 KV cache 只有约 11.72 MiB（500 token）/ 35.16 MiB（1500） | 按本机形状精算完全一致（3.4 节） | ✅ 已核算，显存不是障碍 |
| 累计复制约 655 MiB、2400 次 `cat`，不是 240MB/1200 次 | 精算 559–653 MiB / 2400 次；原稿两处数字确实错了 | ✅ 已修正原稿 |
| 不能断言 3.8–4.5s 全是 GPU 矩阵运算，缺算子级 Profiling | 成立。分段计时只给阶段总量，未拆 kernel / launch / 复制 / 调度 | ✅ 表述已收紧，Profiler 提 P0 |
| 首块语音流式输出应独立立项，记录 6 段时间戳 | 成立。80 字分段 + 预热只保证"有分段/有热模型"，不证明首块更早到耳朵 | ✅ 新增独立优化项（第五节） |
| 双层缓存：Reference Cache（跨请求）+ Inference Cache（单次任务内 KV） | 前者即 SSL 特征缓存；后者就是 KV 静态化，须明确**不可跨请求复用** | ✅ 采纳，作为缓存设计框架 |
| 调整优先级：Profiler 与 KV 静态化并列 P0，SSL/prompt/chunk 降 P1 | 合理——先用数据验证假设，再堆叠优化 | ✅ 已重排（第五节） |
| 三目标 A/B/C：更快开口 / 更快说完 / 不损失人格表现 | 采纳，且速度不与音质分开考核 | ✅ 已写入第一节 |

### 4.4 第四轮意见：参考实现 + Profiler 操作法 + 本机流式/蒸馏纠正

| 主张 | 本地核查结论 | 判定 |
|---|---|---|
| 静态 KV cache 有社区参考实现（Amadeus `T2STransformerWithStaticCache` 带数值等价测试；Aqua-TTS `scatter_` 原地写、支持 v2/v2ProPlus） | 外部项目，本机未安装；但接口思路可用作蓝本。**是否数值等价必须自己跑一次 `assert_close`** | ✅ 采纳为参考，不作本地既成事实 |
| `infer_panel()` 与 naive/batched 是并列方法，`infer_panel_naive_batched()` 是流式入口，带 `stream_mode` / `fixed_length_chunk` | **本机不成立**。实测：`infer_panel()` 直接 `return infer_panel_naive(...)`；`infer_panel_naive_batched()` 只是逐样本循环包装，签名无流式参数；全库搜不到 `stream_mode` / `fixed_length_chunk` / `min_chunk_length` | ❌ 纠正：该结论来自其他版本，非本机 V2 |
| 改为调 `infer_panel_naive_batched()` 开 token 级 chunk，首块 0.4–0.8s | 本机无此入口；本机流式在 `api.py -sm normal`（HTTP 分块 + `-cp` 按标点切句），粒度是**句子**不是 token | ❌ 本机路径不同，见第五节 |
| Profiler 法：CUDA Event 锚定纯 decode 窗口 + trace 只抓 20–30 步 + 微基准隔离 `cat`；看 `aten::cat` 的 CUDA vs CPU 时间、GPU idle gap、SDPA 占比 | 方法论正确，且与"段内构成未知"的缺口吻合 | ✅ 采纳为 6.1 节操作法 |
| 没有与 `GPT_weights_v2` 兼容的公开蒸馏 AR 模型；加速来自执行策略而非减步数 | 本机权重目录仅 `GPT_weights` / `_v2` / `_v3` / `_v4`，无蒸馏 ckpt；与判断一致 | ✅ 采纳，蒸馏从 P2 降为研究项 |
| P0 顺序：先 Profiler（半天）再决定是否动 KV 静态化，由数据排序 | 合理——静态化收益取决于 `cat` 在 3.8s 中占比（5% 还是 40%） | ✅ 采纳，顺序微调 |
| `inference_mode` 在 profiler 阶段顺手验证 | 改动成本极低，可同轮对照 | ✅ 采纳 |

### 4.5 第五轮意见：换后端路线 + 显存前提纠错（本轮最重要）

**先纠正我自己的错误**：原稿从头到尾写的"约 1.2GB 可用显存"是把你那句"1.2G 显存的实时语音"理解反了——你说的是 **GSVI 服务本身占 1.2G**，不是显卡只有 1.2G。实测 `nvidia-smi`：RTX 4070 12GB（12282 MiB），当前已用 3325 MiB、空闲 **8688 MiB**；torch 2.0.0+cu118 / Python 3.9.13。因此"显存吃紧所以不能做 X"这一整类判断全部作废（已在相关处逐条标注）。

外部项目核查（联网核实，非仅凭转述）：

| 项目 | 核实结果 | 与本机的关系 |
|---|---|---|
| **GSV-TTS-Lite** | 真实：`github.com/chinokikiss/GSV-TTS-Lite`，PyPI `gsv-tts-lite` 0.4.7（2026-07-12），MIT，Python≥3.10。官方数据（RTX 3050 Laptop）：TTFT 436ms → 133ms（FlashAttn on）/150ms（off），RTF 0.381→0.108/0.125，显存 1.6GB→0.8GB。技术：CUDA Graph + Nested KV Cache + Continuous Batching，`infer_stream(stream_chunk=25, overlap_len=5)` 是**真 token 级流式** | **支持 V2/V2Pro/V2ProPlus**，有 `load_gpt_model(path)` / `load_sovits_model(path)` 可加载 .ckpt/.pth；本机预训练底模在 `GPT_SoVITS/pretrained_models/`。但本机 Python 3.9.13 **低于要求的 3.10**，需独立 venv（同 Genie 的做法） |
| **GPT-SoVITS minimal_inference** | 真实：`M3chD09/GPT-SoVITS_minimal_inference`（另有 `GPT-SoVITS-Devel` fork 与 C++ SDK）。官方数据（RTX 2080Ti 22G）：首 token 5.417s→ONNX Stream **1.000s**，RTF 0.5229→0.3100，TensorRT RTF 0.2096；显存 2.8–4.8GB。把手艺拆成 GPTEncoder（一次性）+ GPTStep（O(1) 单步、Top-K 下沉进 ONNX 图）+ IOBinding 零拷贝 | 需先用 `export_onnx.py` 从 ckpt/pth **导出 ONNX**；示例用 v2ProPlus 权重。显存数字是 22G 卡上的，**本机 12GB 需实测**，不能再拿"1.2GB"当约束 |
| **Aqua-TTS 吞吐参照** | 静态 KV + SDPA 461–504 it/s，换 FA2 619–739 it/s（外部数据） | 说明静态化本身不产生数量级跃升；RTX 4070 可尝试 FA2（Windows 有预编译 wheel） |

**第五轮核心判断（采纳）**：`torch.cat` 的消除不是首块延迟的主要杠杆；真正压缩 `T6−T0` 的是**流式粒度**（token/子句级 vs 句子级）和**执行图后端**（Python 调度开销）。GSV-TTS-Lite 直接提供了 token 级 `infer_stream`，而本机 `api.py` 只有句子级 `-sm normal`——这解释了为什么首块慢。

**本机权重现状（我核查的，需你确认）**：`GPT_weights_v2/` `SoVITS_weights_v2/` 等目录**都是空的**；本机只有 `GPT_SoVITS/pretrained_models/` 下的预训练底模（`s1bert25hz-2kh-longer-...ckpt` + `s2G488k.pth` 等）和 `models/v4/` 的角色权重。也就是说你现在走的是**预训练底模 + 外部参考音**，并没有自训 V2 ckpt。换后端时"加载你的 V2 权重"实际是加载这些底模文件——音色能否保持必须实测比对。

### 4.6 五轮意见合并后的收敛结论

1. **CUDA Graph 暂不做（理由已换）** —— 前四轮以"1.2GB 显存吃紧"为由排除，该前提**第五轮证实是误读**（显卡 12GB、空闲 8.7GB+）。现在不做的理由只剩：shape 每步变 + Python 控制流多，且应先由 Profiler 证明它是主瓶颈。显存不再是障碍。
2. **P0 顺序：先 Profiler 再定 KV 静态化优先级** —— 若 `aten::cat` 相关 CPU 占比 <5%，静态化让位于流式首块实验；若 15%+，静态化维持 P0 首位。参考实现已存在，"能不能改"的风险消除，剩下由数据排序。
3. **收益数字仅为待验证预期** —— 5%–15% 不得写成已证实；静态缓存显存代价（11.72 MiB）已核算，不是障碍。
4. **SDPA、FP16 已是现状**，不用重复投入。
5. **首块延迟独立立项** —— 用 6 段时间戳（文本到达 → 前端 → 首 token → 首块 PCM → 到达桌面 → 开始播放）作为体验指标。
6. **缓存分两层** —— Reference Cache 跨请求（按参考音 hash 失效、限容量）；Inference Cache 仅单次任务内，不可跨文本复用。
7. **缩短参考音 prompt**有实验价值，但必须试听。
8. **lightning module 与 token 口径两处错误已修正**；原稿 KV 复制量与调用次数两处数字也已修正。
9. **12 层 attention over 长上下文仍是大头候选**；KV cache 静态化不减这部分计算量。但第四轮核实：**本机无 V2 兼容蒸馏权重**，公开社区里也没找到；加速只能靠"减少每步执行开销 + 更早出首块"。若 Profiler 确认 attention 矩阵运算主导，整句完成时间的下限就是 AR 步数 × 每步成本，须诚实写入基线，不要把蒸馏列为近期可执行项。V2ProPlus 是不同检查点系列，不是 V2 的蒸馏替代，需独立验证。

---

## 五、实时语音链路：首块延迟独立优化项

第三轮意见将此项从"整句耗时优化"中拆出，理由是：80 字文本分段、模型常驻、启动预热**不能直接证明首个音频块提前播放**。链路与时间戳：

| # | 阶段 | 记录时间点 |
|---|---|---|
| 1 | 文本到达 | 用户提交文字 `T0` |
| 2 | 文本前端 | 分词 + BERT 完成 `T1` |
| 3 | Semantic Token 生成 | **首个 token** `T2`；EOS `T3` |
| 4 | 首块音频合成 | CFM + 声码器出首块 PCM `T4` |
| 5 | PCM 传输 | 首块到达桌面端 `T5` |
| 6 | 开始播放 | 用户真正听见声音 `T6` |

关键区分：**首个 Semantic Token 时间**、**首块 PCM 生成完成**、**首块 PCM 到达桌面**、**首块开始播放**——四个指标可能差距很大，优化手段不同（前者属模型层，后两者属传输/播放链路）。目标 A（更快开口）以 `T6 − T0` 为准，不能以整句耗时代替。

当前已确认的链路事实：桌面灵溪侧文本分段 80 字、权重常驻 `idleMs=0`、启动异步预热；CFM 段 0.24s、前端 0.28s、HuBERT 0.07s（热态），GPT 段 3.75–4.48s。**首块 PCM 的 `T4/T5/T6` 尚未测量**——这是基线阶段必须补的第一项数据。

### 本机的流式入口（第四轮核查纠正）

外部意见建议改调 `infer_panel_naive_batched()` 开 `stream_mode` / `fixed_length_chunk`，**本机 V2 不支持**。逐行核查结果：

```
infer_panel()            (920) → 直接 return infer_panel_naive(...)
infer_panel_naive()      (814) → 实际解码循环，无流式参数
infer_panel_naive_batched() (781) → 只是逐样本 for 循环包装，签名无 stream_mode/chunk
infer_panel_batch_infer()  (583) → prompts=None 时 fallback 到 naive_batched
全库 stream_mode / fixed_length_chunk / min_chunk_length：t2s_model.py 中 0 处
```

本机真正可用的流式在 **HTTP 层**：`api.py -sm normal` 开启流式返回，`-cp` 按标点切句，逐句合成后 `yield audio_chunk`（`api.py:897-901`）；默认 `-sm close` 整段返回 wav。这是**句子级**流式，粒度由桌面灵溪侧 80 字分段决定，不是 token 级 chunk。因此第三轮提的"token chunk 16/24/32 实验"在本机版本需先做接口适配才能验证，不能直接测。

### 缓存设计：两层分开

| 层 | 缓存内容 | 生命周期 | 失效条件 |
|---|---|---|---|
| 第一层 Reference Cache | 参考音频 SSL 特征、参考音相关特征 | 跨请求 | 音频 hash 变化、prompt_text / language 变化；限制数量防显存增长 |
| 第二层 Inference Cache | 单次合成任务内的 KV Cache（静态化后） | **仅本次请求** | 请求结束即释放；**不可跨文本复用** |

多角色场景下，第一层可按角色独立持有；第二层每个生成任务独立创建，避免生成结果被污染。

---

## 六、优化路线（按优先级，第五轮重排：新增换后端路线）

| 优先级 | 工作 | 原因 |
|---|---|---|
| **P0-①** | Torch Profiler 算子级分析 | **先做，半天内**；目的从"决定静态化值不值得"升级为"确认 3.8s 中 CPU 调度/图开销 vs attention 计算各占多少" |
| **P0-②** | **GSV-TTS-Lite / minimal_inference 后端兼容性验证** | **第五轮新增**。不换权重、只换执行路径；官方 TTFT 133ms / ONNX Stream 1.0s 直接对齐目标 A。加载本机预训练 V2 底模 + 同一参考音，记录 TTFT / RTF / 显存 / 试听音色。对首块延迟杠杆最大 |
| **P0-③** | KV cache 静态化 | 参考实现已存在；若 Profiler 显示 `cat` 占比 ≥15% 维持 P0，<5% 降为 P1 组合项（与 `inference_mode` 一起做） |
| P0 | Attention mask 预分配 | 减少动态分配 |
| P1 | Reference SSL Cache | 减少重复计算，主要省冷启动 |
| P1 | Prompt 长度实验 | 缩短上下文 |
| P1 | 句子级流式（`-sm normal`）+ 桌面端分块播放配套 | 本机原生唯一流式路径；**首块能否立刻播取决于桌面端有无分块缓冲**，这项不低于 token chunk 适配 |
| P2 | `inference_mode` 检查 | Profiler 阶段顺手验证，改造成本极低 |
| P2 | CUDA Graph / TensorRT / ONNX（重评） | ~~显存不足排除~~ **前提已作废**：显卡 12GB、空闲 8.7GB+。按 Profiler 结果决定，不再预先排除 |
| P3 | 蒸馏 / 少步模型（研究） | 本机无 V2 兼容蒸馏权重，社区也未找到；不作为近期可执行项 |

### 6.1 Profiler 操作法（第四轮采纳）

原则：**CUDA Event 测数值，Profiler 看结构，两者分开解读**，不要拿 profiler 的 wall time 当 decode 耗时。

1. **锚定纯 decode 窗口**：在 `for idx in range(1500)` 内、进入稳定生成阶段后插 `torch.cuda.Event`，避开 profiler 自身开销污染。
2. **只抓 20–30 个 decode step**：`torch.profiler.profile(activities=[CPU, CUDA], record_shapes=True)`，导出 chrome trace，重点看：
   - `aten::cat` 的 **Self CUDA time** vs **CPU total time** —— CUDA 时间小但 CPU 调用多，说明瓶颈在 launch/调度；
   - **GPU 时间线 idle gap** —— 每步间明显空白说明 CPU 同步阻塞，不是算力不够；
   - `aten::scaled_dot_product_attention` 占比 —— 12 层 attention 的直接读数。
3. **微基准隔离 `cat`**：同形状下连续 100 次 `torch.cat` vs 100 次原地切片写入，CUDA Event 计时，差值即静态化的收益上限。
4. **数值等价必做**：改完后用 `torch.testing.assert_close(actual, expected, rtol=1e-5, atol=1e-5)` 比对静态与动态 cache 输出，并验证 masked future values 不改变结果（参考 Amadeus 的测试做法）。

背景判断：每 token 25–30ms 落在"GPU 真正执行可能不到一半"的区间；653 MiB 复制在 3.8s 中占 5% 还是 40%，决定了静态化是锦上添花还是核心杠杆。

### 阶段组织

**第一阶段：可信基线（P0）**
- 统一 token 统计口径（已修正）；记录 prefill / decode 分段耗时（已有数据）
- **补齐首块链路 T0–T6 时间戳**（目前 `T4/T5/T6` 完全没测）
- `torch.profiler` 单独量算子级耗时（独立于正常推理跑，避免把分析开销当真实开销）；若显示 CPU 侧占比高（外部资料有 85% 的案例）、GPU 大量 Free，则换后端优先级进一步升高
- **并行启动 P0-② 后端兼容性验证**（不必等 Profiler 或 KV 改完）：独立 venv 装 `gsv-tts-lite==0.4.7`（Python≥3.10，本机 3.9 不满足），`load_gpt_model` / `load_sovits_model` 指向本机预训练底模，`infer_stream(stream_chunk=25, overlap_len=5)` 跑同一段文本与参考音
- 每种方案用相同文本/参考音/采样参数，至少多轮，记录 P50 / P90，不只比最好一次；**必须试听音色是否保持**

**第二阶段：推理路径优化（P0–P1）**
- KV cache 预分配 + Attention mask 预分配（P0；**静态化前后对照：耗时 / 显存峰值 / 音质**）
- Reference SSL Cache（P1，按 3.10 双层缓存框架的 Reference 层实现）
- 评估 `inference_mode` 扩展到 GPT 段（P2）

**第三阶段：实时体验优化（P1）**
- 缩短参考音频 prompt（完整 / 4s / 3s 对照，逐档试听音色与情绪）
- **先验证本机 `-sm normal` 句子级流式**（配 `-cp` 切句），测 `T4/T5/T6`；不必等全部基线测完才启动
- token 级 semantic chunk（16/24/32）需先做接口适配，暂列研究项
- 检查文本断句与 PCM 到桌面播放链路（`T5/T6`）

**第四阶段：模型级优化（P3，研究）**
- 本机无 V2 兼容蒸馏权重；V2ProPlus 是不同检查点系列，需独立验证显存与音色，不能当"加速 V2"方案
- 量化方案；最后再评估 CUDA Graph

不建议：用 `top_p` / `temperature` 强迫 EOS 提前（改变生成分布、损害自然度）。~~投机解码（batch=1、1.2GB 显存不适合）~~、~~为理论吞吐上图捕获或并行/辅助模型~~ —— 这两条的**显存理由已作废**（显卡 12GB、空闲 8.7GB+），改为"先由 Profiler 判断，不预先排除"。

---

## 七、给下一轮讨论的具体问题

1. **KV cache 静态预分配在 `@torch.jit.script` 装饰的 `T2STransformer` 上具体怎么改？** 动态 shape 的缓存切片能否通过 TorchScript 编译？
2. **FP16 + SDPA 已启用时，KV cache 的 `torch.cat` 实测开销有多大？** 如何用 `torch.profiler` 单独量出来而不混入其他开销？
3. ~~**`infer_panel()` 走 naive 还是 batched 分支？**~~ **已核：直接转 `infer_panel_naive()`（920→814）；`naive_batched` 只是逐样本循环包装，本机无 token chunk 参数。** 转为新问题：本机 `-sm normal` 句子级流式（配 `-cp`）能否满足目标 A？桌面端播放链路是否已有分块缓冲？
4. ~~**batch=1、max_len=500、12 层时，预分配 KV cache 吃多少显存？**~~ **已算清：11.72 MiB（500）/ 35.16 MiB（1500），不是 OOM 风险。** 转为新问题：`torch.jit.script` 下用预分配 + 切片写入替代 `torch.cat`，能否保持数值等价？
5. ~~**有没有与 V2 权重兼容的蒸馏 / 少步 GPT 模型？**~~ **已核：本机仅 `GPT_weights`/`_v2`/`_v3`/`_v4`，空目录无自定义 ckpt；社区也未找到公开兼容蒸馏模型。** 转为新问题：不换权重、改执行后端（GSV-TTS-Lite / minimal_inference ONNX / TensorRT）能否加载本机预训练 V2 底模并保持音色？（第五轮展开）
6. **SDPA + FP16 + batch=1 下，每 token 25–30ms 是否正常？** 有没有已知性能坑（如每步 `F.pad` 导致重复计算）？
7. **首块 PCM 的 T4/T5/T6 如何实测？** 本机 `-sm normal` 是句子级流式（按 `-cp` 标点切句、`yield audio_chunk`），桌面灵溪侧是否已有分块播放缓冲？若没有，首块到耳朵仍要等客户端收齐，需同步改桌面端。
8. **Torch Profiler 怎么跑才能区分 Attention 算子 / KV 复制 / kernel launch / Python 调度各占多少？** 在 12 层、batch=1、每步 24 次 `cat` 的条件下，哪个才是 3.8s 的主要构成？

---

## 八、复现实验方法

1. 启动 V2：`cd J:/gsvi游戏语音/GSVI && ./runtime/python.exe api.py -a 127.0.0.1 -d cuda -p 19881`
2. 打开 `api.py:896` 的分段日志（去掉注释）
3. POST `http://127.0.0.1:19881/`，body：

```json
{"refer_wav_path":"I:/desk-companion/assets/voices/chun/calm.wav",
 "prompt_text":"黑花是植花身份的证明，这基本可以确认花女在黑海岸最后活动的日期",
 "prompt_language":"zh","text_language":"中英混合","speed":1,
 "sample_steps":32,"inp_refs":[],
 "text":"总觉得，今朝那时，不是我第一次见到你。黑花是植花身份的证明，这基本可以确认花女在黑海岸最后活动的日期。",
 "top_k":20,"top_p":0.6,"temperature":0.6}
```

4. 看日志 `PROFILE` 行和 `T2S Decoding EOS [X -> Y]` 行
5. 测完把第 896 行恢复注释，关闭临时服务

**状态说明**：本次实测已恢复 `api.py` 原样，临时服务（19881）已关闭，正在运行的 9881 服务未受影响。
