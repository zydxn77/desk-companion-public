// 2026-12-05：GSV-Lite 服务端代码从 vendor/ 挪进 hub/tts-server/ 并纳入 Git。
// vendor/ 只剩纯运行时（venv + 权重，网盘单独发），以后改流式/时长/LRU 不用重发大包。
// 这个测试盯住路径契约，防止有人把 script 或 args[0] 改回 vendor 下的旧位置。
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const json = (p) => JSON.parse(read(p));
const EXPECTED = 'hub/tts-server/gsv-lite-server.py';

const cfg = json('config/hub.json');
const svc = cfg.gsvi.service;
const resolved = path.resolve(svc.dir, svc.script);
// config 里的 dir 是装机前写死的原路径（relocate 会重写），不能拿 cwd 跟它比相对路径；
// 只看 script 的尾段是否落在新位置，再单独验本仓库里文件确实在。
const tail = resolved.replace(/\\/g, '/').split('/').slice(-3).join('/');

assert.equal(tail, EXPECTED, 'service.script 没指向 hub/tts-server 下的服务端');
assert.ok(existsSync(path.join(ROOT, EXPECTED)), '挪后的服务端脚本不存在');
assert.equal(svc.args?.[0], svc.script, 'args[0] 没跟 script 同步，python 会按 cwd 找旧脚本');
assert.ok(existsSync(path.join(ROOT, 'hub', 'tts-server', 'gsv-lite-phrases.json')), '固定句配置没跟着挪');

// 装机模板必须跟当前配置一致，否则对方装完还是找 vendor 下的旧脚本
const tplSvc = json('installer/pack/config/hub.template.json').gsvi.service;
assert.equal(tplSvc.script, svc.script, '安装器模板的 script 没同步');
assert.equal(tplSvc.args?.[0], svc.args?.[0], '安装器模板的 args[0] 没同步');

// 写入端要往新位置写，否则保存常用句时服务端热重载读不到
assert.match(read('hub/core/tts/phrase-cache.js'),
  /path\.join\('hub', 'tts-server', 'gsv-lite-phrases\.json'\)/,
  'phrase-cache.js 还指向 vendor 下的旧文件');

// 服务端用 __file__ 回退两级找 vendor/gsvlite-models，不能依赖 cwd 或写死盘符
const srv = read(EXPECTED);
assert.match(srv, /ROOT = os\.path\.dirname\(os\.path\.dirname\(HERE\)\)/, '服务端缺项目根推导');
assert.match(srv, /MODELS_DIR = os\.path\.join\(ROOT, "vendor", "gsvlite-models"\)/, '模型路径没回退到 vendor');
assert.match(srv, /WARM_REF = os\.path\.join\(ROOT, "assets", "voices", "chun", "calm\.wav"\)/,
  '参考音路径还写死盘符，装机后 relocate 跳过 vendor 会坏');

// 2026-12-05：device 自动检测。让对方自己 pip 装轮子时可能是 CPU 版 torch，
// 写死 device="cuda" 会直接崩；dtype 也要跟着切，float16 在 CPU 上不支持。
assert.match(srv, /torch\.cuda\.is_available\(\)/, '服务端没做 cuda 可用性检测');
assert.match(srv, /_device = "cuda" if _use_cuda else "cpu"/, 'device 没回退到 cpu');
assert.match(srv, /_dtype = "float16" if _use_cuda else "float32"/, 'dtype 没跟设备切换');
assert.doesNotMatch(srv, /TTS\(models_dir=MODELS_DIR, use_bert=True, device="cuda", dtype="float16"\)/,
  '服务端又写死了 cuda+float16');

console.log('tts-server-path 14/14 OK');
