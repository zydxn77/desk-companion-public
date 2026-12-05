r"""
给纯净 AstrBot 配灵溪大脑（Provider + 模型实例 + 测试）。
用法：I:\desk-companion\astrbot\uv\tools\astrbot\Scripts\python.exe -X utf8 lingxi_setup.py
每一步输出对应 WebUI 的哪个菜单，方便对照学习。
"""
import hashlib, json, os, re, sys, urllib.error, urllib.request

PORT = 6285
USER = "astrbot"
PW = "Lingxi6285!"
HUB = r"I:\desk-companion"
URL = f"http://127.0.0.1:{PORT}/api/v1"
HUB_TOKEN = open(os.path.join(HUB, "private", "openai-token.txt"), encoding="utf-8-sig").read().strip()


def call(method, path, body=None, token=None, timeout=120):
    data = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
    req = urllib.request.Request(URL + path, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            text, code = r.read().decode("utf-8", "replace"), r.status
    except urllib.error.HTTPError as e:
        text, code = e.read().decode("utf-8", "replace"), e.code
    except urllib.error.URLError as e:
        sys.exit(f"连不上 AstrBot {URL}：{e.reason}")
    try:
        out = json.loads(text) if text else {}
    except ValueError:
        out = {"raw": text[:300]}
    if not isinstance(out, dict):
        out = {"data": out}
    out["_http"] = code
    return out


def ok(r):
    return r.get("_http", 200) < 400 and r.get("status", "ok") != "error"


# 登录（先明文、再 MD5 试）
T = None
for p in (PW, hashlib.md5(PW.encode()).hexdigest()):
    r = call("POST", "/auth/login", {"username": USER, "password": p})
    if isinstance(r.get("data"), dict) and r["data"].get("token"):
        T = r["data"]["token"]
        break
if not T:
    sys.exit("登录失败")
print("[1/4] 登录 WebUI：好了")

# 1. Provider 源 → 对应 WebUI「服务管理 → 模型提供商 → 新建 OpenAI 兼容」
src = {
    "id": "lingxi", "provider": "lingxi", "type": "openai_chat_completion",
    "provider_type": "chat_completion", "enable": True, "key": [HUB_TOKEN],
    "api_base": "http://127.0.0.1:8791/v1", "timeout": 120, "proxy": "", "custom_headers": {},
}
have = call("GET", "/provider-sources", None, T).get("data") or []
ids = [s.get("id") for s in (have if isinstance(have, list) else have.get("provider_sources", []))]
r = call("PUT", "/provider-sources/lingxi", {"config": src}, T) if "lingxi" in ids else call("POST", "/provider-sources", {"config": src}, T)
print("[2/4] 模型提供商「lingxi」→ 8791/v1：", "好了" if ok(r) else "失败 " + str(r)[:200])

# 2. 模型实例 → 对应 WebUI「模型提供商 → lingxi → 添加模型」
models = call("GET", "/provider-sources/lingxi/models", None, T).get("data")
names = json.dumps(models, ensure_ascii=False)
model = "lingxi" if '"lingxi"' in names else None
if not model:
    m = re.findall(r'"([a-z0-9._\-]+)"', names)
    model = m[0] if m else "lingxi"
pid = "lingxi/" + model
r = call("GET", "/providers/by-id?provider_id=" + pid, None, T)
if not (ok(r) and isinstance(r.get("data"), dict) and r["data"]):
    prov = {"id": pid, "enable": True, "provider_source_id": "lingxi", "model": model,
            "modalities": ["text"], "custom_extra_body": {}, "max_context_tokens": 0}
    r = call("POST", "/provider-sources/lingxi/providers", {"config": prov}, T)
print(f"[3/4] 模型实例 {pid}：", "好了" if ok(r) else "失败 " + str(r)[:200])

# 3. 测试 → 真调灵溪大脑一次 → 对应 WebUI 模型条目的「测试」按钮
r = call("POST", "/providers/test", {"provider_id": pid}, T, 120)
print("[4/4] 测试（真调灵溪大脑）：", "通过" if ok(r) else "没通过 " + str(r)[:300])

# 4. 设为默认模型 → WebUI「模型提供商 → 默认模型」
call("POST", "/providers/set-default", {"provider_id": pid}, T)
print("默认模型已设为", pid)
