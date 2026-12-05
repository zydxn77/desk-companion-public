import { readAppSource } from './_app-source.mjs';
// 队友模式 —— 让灵溪在游戏 / QQ 电话 / 微信电话替你说话。
// 2026-12-01 反转：TTS 走 AUX Input→B1(队友)；游戏声走 VAIO Input→B2(字幕)，默认扬声器保持 Realtek。
// 标准版无 AUX/B2：仍走 VAIO Strip[0/1/2] → A1(本地外放)+B1(队友)。
// 点开队友会顺手关掉代说；关队友不恢复代说。
// 覆盖：路由表、设备识别（按版本选 VAIO/AUX，排除 VAIO3/In2-5）、快照、UI/IPC 接线、关掉必还原。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../shell/ui/team-mode.js');
const TM = globalThis.TeamMode;

const html = readFileSync(path.resolve('shell/ui/index.html'), 'utf8');
const app = readAppSource();
const css = readFileSync(path.resolve('shell/ui/style.css'), 'utf8');
const main = readFileSync(path.resolve('shell/main.js'), 'utf8');
const preload = readFileSync(path.resolve('shell/preload.cjs'), 'utf8');
const vmPy = readFileSync(path.resolve('tools/vm_route.py'), 'utf8');

test('路由表：全部输入条带 A1 本地外放 + B1 给队友都在，没有 B2/AUX', () => {
  assert.deepEqual(TM.STRIPS, [0, 1, 2], '标准版只有 3 条输入条带');
  for (const n of TM.STRIPS) {
    assert.equal(TM.ROUTE_ON[`Strip[${n}].A1`], 1, `Strip[${n}] 本地外放要开`);
    assert.equal(TM.ROUTE_ON[`Strip[${n}].B1`], 1, `Strip[${n}] B1 给队友要开`);
  }
  assert.equal(TM.ROUTE_KEYS.length, 6, '3 条带 × A1/B1 = 6 个参数');
  for (const k of Object.keys(TM.ROUTE_ON)) {
    assert.match(k, /^Strip\[[0-2]\]\.A1$|^Strip\[[0-2]\]\.B1$/, `不该出现多余参数: ${k}`);
    assert.doesNotMatch(k, /\.B2$/, '标准版没有 B2');
  }
});

test('双版本路由表（2026-12-01 反转）：VAIO 收游戏声进 B2、AUX 收 TTS 进 B1', () => {
  assert.deepEqual(TM.EDITIONS.basic.strips, [0, 1, 2]);
  assert.equal(TM.EDITIONS.basic.captionBus, '', '标准版没有 B2，字幕不改道');
  assert.equal(TM.EDITIONS.basic.auxStrip, null, '标准版没有 AUX，TTS/game 仍同走 VAIO（老行为）');
  const b = TM.routesFor('banana');
  assert.deepEqual(b.strips, [3], 'Banana 布局 VAIO=Strip[3]（游戏声）');
  assert.equal(b.auxStrip, 4, 'Banana 的 AUX=Strip[4]（TTS）');
  assert.equal(b.captionBus, 'B2', 'Banana 字幕走 B2');
  assert.deepEqual(b.ROUTE_KEYS, ['Strip[3].A1', 'Strip[3].B1', 'Strip[3].B2', 'Strip[4].A1', 'Strip[4].B1', 'Strip[4].B2']);
  // VAIO（游戏声 / Windows 默认输出 Voicemeeter Input）
  assert.equal(b.ROUTE_ON['Strip[3].A1'], 1, 'VAIO A1 保住本地外放（游戏声自己听得到）');
  assert.equal(b.ROUTE_ON['Strip[3].B1'], 0, 'VAIO B1 必须关，否则游戏声串给队友');
  assert.equal(b.ROUTE_ON['Strip[3].B2'], 1, 'VAIO B2 必须开，字幕才收得到游戏声');
  // AUX（TTS / App 语音输出 Voicemeeter AUX Input）
  assert.equal(b.ROUTE_ON['Strip[4].A1'], 1, 'AUX A1 让灵溪自己听到 TTS');
  assert.equal(b.ROUTE_ON['Strip[4].B1'], 1, 'AUX B1 给队友要开');
  assert.equal(b.ROUTE_ON['Strip[4].B2'], 0, 'AUX B2 必须关，否则 TTS 漏进 B2 被字幕转成文字');
  const p = TM.routesFor('potato');
  assert.deepEqual(p.strips, [5], 'Potato VAIO=Strip[5]');
  assert.equal(p.auxStrip, 6, 'Potato AUX=Strip[6]');
  assert.equal(p.captionBus, 'B2');
  assert.equal(p.ROUTE_ON['Strip[5].B2'], 1, 'Potato VAIO B2 也开（游戏声给字幕）');
  assert.equal(p.ROUTE_ON['Strip[5].B1'], 0, 'Potato VAIO B1 也关');
  assert.equal(p.ROUTE_ON['Strip[6].B1'], 1, 'Potato AUX B1 给队友');
  assert.equal(p.ROUTE_ON['Strip[6].B2'], 0, 'Potato AUX B2 也关');
  assert.deepEqual(TM.routesFor('unknown').strips, [0, 1, 2], '未知版本退回标准版，保持原行为');
  // 关队友时按版本还原：A1 强制亮、B1/B2 按快照实际值还原。
  const snapBanana = {
    voiceSinkId: 'x', vmEdition: 'banana',
    'Strip[3].A1': 0, 'Strip[3].B1': 0, 'Strip[3].B2': 1,
    'Strip[4].A1': 0, 'Strip[4].B1': 1, 'Strip[4].B2': 0,
  };
  assert.deepEqual(TM.routeFromSnapshot(snapBanana, b.ROUTE_KEYS), {
    'Strip[3].A1': 1, 'Strip[3].B1': 0, 'Strip[3].B2': 1,
    'Strip[4].A1': 1, 'Strip[4].B1': 1, 'Strip[4].B2': 0,
  }, 'A1 强制亮、B1/B2 按快照实际值还原（含用户原有的 B1/B2）');
  assert.equal(TM.makeSnapshot({ vmEdition: 'banana' }, b.ROUTE_KEYS).vmEdition, 'banana', '版本进快照，关时按它还原');
});

test('vm_route.py detect 用专用 API GetVoicemeeterType（1/2/3），不用读参数名', () => {
  assert.match(vmPy, /op == "detect"/, 'vm_route.py 缺 detect 操作');
  assert.match(vmPy, /VBVMR_GetVoicemeeterType/, '必须用专用 API 判版本');
  assert.match(vmPy, /\{1: "basic", 2: "banana", 3: "potato"\}/, '类型号映射 1/2/3 要正确');
  assert.doesNotMatch(vmPy, /voicemeeter\.type/, '别用 GetParameterFloat 读参数名那条路（实测返回 -3）');
});

test('detect 实测：本机 VM 在跑时返回合法版本且 voicemeeter.type 能读到', (t) => {
  const { spawnSync } = require('node:child_process');
  const r = spawnSync('python', ['tools/vm_route.py', 'detect', '{}'],
    { cwd: path.resolve('.'), encoding: 'utf8', windowsHide: true, timeout: 10000 });
  let out;
  try { out = JSON.parse((r.stdout || '').trim().split('\n').pop()); } catch { out = null; }
  // 主后端已改为 VB-CABLE，VM 不必常驻；VM 没开时这条实测无意义，跳过而不是判失败。
  if (!out?.ok) { t.skip('VoiceMeeter 未运行（当前主后端是 VB-CABLE），跳过本机实测'); return; }
  assert.equal(r.status, 0, 'detect 脚本执行失败：' + (r.stderr || '').slice(-200));
  assert.equal(out.ok, true);
  assert.ok(['basic', 'banana', 'potato'].includes(out.edition), '版本必须是三选一：' + out.edition);
  assert.equal(out.evidence.typeRc, 0, '专用 API GetVoicemeeterType 应能读到（本机实测 rc=0）');
  assert.ok([1, 2, 3].includes(out.evidence.type), '类型号 1/2/3：' + out.evidence.type);
});

test('竞态防护：routeApplied 标记 + set 前后 alive 双检', () => {
  // 开时初始快照标 false，路由没写成功前关队友不该拿缺省值覆盖用户原值
  assert.match(app, /const snap = \{ \.\.\.TM\.makeSnapshot\(\{ voiceSinkId, voiceSinkLabel \}\), routeApplied: false \}/,
    '初始快照没标 routeApplied=false');
  assert.match(segOf(app, 'async function turnTeamModeOff', 'async function toggleTeamMode'),
    /if \(snap\?\.routeApplied !== false\)/,
    '早退未写路由时关队友没跳过路由还原');
  // 写路由前再验一次存活（detect/enumerate/get 的 await 期间可能被代说顶掉）
  const vmFn = segOf(app, 'async function connectVmForTeam', 'async function toggleTeamMode');
  assert.match(vmFn, /if \(!alive\(\)\) return;[\s\S]{0,80}api\.vmRoute\?\.\('set', R\.ROUTE_ON\)/,
    'set 之前缺 alive 检查');
  assert.match(vmFn, /routeApplied: true/, '路由写成功后没标记，关时会漏还原');
});

function segOf(src, start, end) {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a);
  return a >= 0 && b > a ? src.slice(a, b) : '';
}

test('隔离语义（反转）：VAIO 游戏声只进字幕总线、AUX TTS 只进队友总线', () => {
  for (const ed of ['basic', 'banana', 'potato']) {
    const R = TM.routesFor(ed);
    for (const n of R.strips) {
      if (R.captionBus) {
        assert.equal(R.ROUTE_ON[`Strip[${n}].${R.captionBus}`], 1, `${ed}: VAIO 游戏声必须进字幕总线 ${R.captionBus}`);
        assert.equal(R.ROUTE_ON[`Strip[${n}].B1`], 0, `${ed}: VAIO 游戏声不能串给队友`);
      } else {
        assert.equal(R.ROUTE_ON[`Strip[${n}].B1`], 1, `${ed}: 标准版无 AUX，TTS 仍走 VAIO→B1`);
      }
    }
    if (R.auxStrip != null) {
      const n = R.auxStrip;
      assert.equal(R.ROUTE_ON[`Strip[${n}].A1`], 1, `${ed}: AUX A1 让灵溪自己听 TTS`);
      assert.equal(R.ROUTE_ON[`Strip[${n}].B1`], 1, `${ed}: AUX B1 把 TTS 送给队友`);
      assert.equal(R.ROUTE_ON[`Strip[${n}].B2`], 0, `${ed}: AUX B2 必须关，TTS 不能漏进字幕`);
    }
  }
});

test('兜底还原：A1 保底点亮保住外放，B1/B2 关掉不占队友麦克风、不留字幕改道', () => {
  for (const n of TM.STRIPS) {
    assert.equal(TM.ROUTE_OFF[`Strip[${n}].A1`], 1, '兜底 A1 常亮，保证外放');
    assert.equal(TM.ROUTE_OFF[`Strip[${n}].B1`], 0, '兜底 B1 关掉');
  }
  for (const ed of ['banana', 'potato']) {
    const R = TM.routesFor(ed);
    const n = R.auxStrip;
    assert.equal(R.ROUTE_OFF[`Strip[${n}].A1`], 1, `${ed}: AUX A1 兜底常亮`);
    assert.equal(R.ROUTE_OFF[`Strip[${n}].B1`], 0, `${ed}: AUX B1 兜底关掉`);
    assert.equal(R.ROUTE_OFF[`Strip[${n}].B2`], 0, `${ed}: AUX B2 兜底关掉，不留字幕改道`);
  }
});

test('还原：A1 强制点亮，B1 按进入前的实际值还原', () => {
  const s = {
    'Strip[0].A1': 0, 'Strip[0].B1': 1,
    'Strip[1].A1': 0, 'Strip[1].B1': 0,
    'Strip[2].A1': 1, 'Strip[2].B1': 1,
  };
  const out = TM.routeFromSnapshot(s);
  assert.equal(out['Strip[0].A1'], 1, '快照 A1=0 也要强制点亮，关队友后仍有外放');
  assert.equal(out['Strip[0].B1'], 1, 'B1 按快照实际值还原');
  assert.equal(out['Strip[1].B1'], 0, 'B1 按快照实际值还原');
  assert.deepEqual(TM.routeFromSnapshot(null), {}, '没快照就返回空，让调用方用 ROUTE_OFF 兜底');
});

test('设备识别：优先「Voicemeeter Input」，旧驱动回退「Voicemeeter In 1」，排除 AUX / VAIO3 / In2-5', () => {
  const devices = [
    { kind: 'audiooutput', deviceId: 'v-vaio', label: 'Voicemeeter Input (VB-Audio Voicemeeter VAIO)' },
    { kind: 'audiooutput', deviceId: 'v-in1', label: 'Voicemeeter In 1 (VB-Audio)' },
    { kind: 'audiooutput', deviceId: 'v-aux', label: 'Voicemeeter AUX Input (VB-Audio)' },
    { kind: 'audiooutput', deviceId: 'v-vaio3', label: 'Voicemeeter VAIO3 Input (VB-Audio)' },
    { kind: 'audiooutput', deviceId: 'v-in2', label: 'Voicemeeter In 2 (VB-Audio)' },
    { kind: 'audioinput', deviceId: 'cap-b1', label: 'Voicemeeter Out B1 (VB-Audio VAIO)' },
  ];
  assert.equal(TM.pickTeamSink(devices).id, 'v-vaio', '标准版默认仍优先 Voicemeeter Input');
  assert.equal(TM.pickTeamSink(devices, 'basic').id, 'v-vaio', 'basic 版 TTS 走 VAIO');
  assert.equal(TM.pickVaioSink(devices).id, 'v-vaio', 'pickVaioSink 固定选 VAIO（游戏声）');
  assert.equal(TM.pickAuxSink(devices).id, 'v-aux', 'pickAuxSink 固定选 AUX（TTS）');
  // 2026-12-01：Banana/Potato 的 TTS 必须选 AUX，别选成 VAIO（否则和游戏声同条，字幕串字）
  assert.equal(TM.pickTeamSink(devices, 'banana').id, 'v-aux', 'Banana TTS 走 AUX Input');
  assert.equal(TM.pickTeamSink(devices, 'potato').id, 'v-aux', 'Potato TTS 走 AUX Input');
  // 旧驱动没有目标设备时回退「Voicemeeter In 1」
  const legacyOnly = devices.filter((d) => !/voicemeeter\s+input\b/i.test(d.label));
  assert.equal(TM.pickTeamSink(legacyOnly, 'basic').id, 'v-in1', '标准版没有 Voicemeeter Input 时回退 In 1');
  assert.equal(TM.pickTeamSink([{ kind: 'audiooutput', label: 'Realtek' }]).id, '', '没设备就返回空，不猜');
  // AUX 缺失时绝不回退 VAIO/In1 —— 否则 TTS 落进 VAIO：队友听不到、字幕把 TTS 转成文字。
  const noAux = devices.filter((d) => !/aux/i.test(d.label));
  assert.equal(TM.pickTeamSink(noAux, 'banana').id, '', 'Banana 没 AUX 时返回空，让上层报错中止，不回退 VAIO');
  assert.equal(TM.pickTeamSink(noAux, 'potato').id, '', 'Potato 同样不回退');
  assert.equal(TM.pickAuxSink(noAux).id, '', 'pickAuxSink 固定选 AUX，没 AUX 也不退回 VAIO');
});

test('快照：只存进入前的语音输出和路由，不碰代说状态，能还原成系统默认', () => {
  const snap = TM.makeSnapshot({ voiceSinkId: 'old-sink', voiceSinkLabel: 'Voicemeeter In 1', speakMode: false });
  assert.equal(snap.voiceSinkId, 'old-sink');
  assert.equal(snap.voiceSinkLabel, 'Voicemeeter In 1');
  assert.equal(snap['Strip[0].A1'], 0, '路由值缺省存 0');
  assert.equal(Object.hasOwn(snap, 'speakMode'), false, '快照不能带 speakMode，避免与代说按钮联动');
  const empty = TM.makeSnapshot({});
  assert.equal(empty.voiceSinkId, '', '本来就是系统默认也能存');
  assert.equal(TM.validSnapshot(empty), true, '全空快照合法 = 还原成系统默认');
  assert.equal(TM.validSnapshot(null), false);
});

test('UI：信息卡有队友按钮，代说旁，脚本已引入', () => {
  const row = html.slice(html.indexOf('id="cardChatRow"'), html.indexOf('id="cardToggles"'));
  assert.match(row, /id="cardTeamBtn"/, '缺队友按钮');
  assert.ok(row.indexOf('cardChatSpeak') < row.indexOf('cardTeamBtn'), '队友按钮不在代说旁');
  assert.match(html, /<script src="team-mode\.js"><\/script>/, '没引入 team-mode.js');
  assert.match(css, /#cardChatRow #cardTeamBtn\.on/, '队友按钮没有开启态高亮');
});

test('队友音量条：设置行滑块 → B1 推子 setf，队友模式开时应用、关时按快照还原', () => {
  assert.match(html, /id="teamVolBtn"/, '设置行缺「队友音量」入口');
  assert.match(html, /id="teamVolEditor"/, '缺队友音量浮层');
  assert.match(html, /id="teamVolRange"[^>]*min="-12"[^>]*max="12"[^>]*step="0\.5"/, '滑块范围/步进不对');
  assert.match(css, /#teamVolEditor\.on \{ display: flex; \}/, '浮层没有展开态样式');
  assert.match(app, /api\.vmRoute\?\.\('getf', \[TEAM_VOL_GAIN\]\)/, '没读 VM 当前推子');
  assert.match(app, /api\.vmRoute\?\.\('setf', \{ \[TEAM_VOL_GAIN\]: v \}\)/, '滑块没写 B1 推子');
  assert.match(app, /function clampTeamDb/, 'dB 没有限幅/半步取整');
  assert.match(app, /function queueTeamVolWrite/, '音量写入没有串行队列（还原可能被滑块写盖掉）');
  assert.match(html, /拖动或滚轮立即生效/, '文案没说明滑块支持滚轮');
  assert.match(html, /title="拖动滑块或用鼠标滚轮调节/, '滑块没有滚轮提示');
  assert.match(app, /function readTeamBusGainRaw/, '快照没有原始 dB 读取（限幅会改掉 5.7/-30 这类值）');
  assert.match(app, /if \(localStorage\.getItem\(TEAM_VOL_KEY\) == null\)/,
    '已有偏好不能再被 VM 还原后的推子覆盖');
  const vmFn = app.slice(app.indexOf('async function connectVmForTeam'), app.indexOf('async function turnTeamModeOff'));
  assert.match(vmFn, /fullSnap\.teamBusGainBefore = await readTeamBusGainRaw\(\)/, '开队友没记下原始推子');
  assert.match(vmFn, /const hasBefore = typeof fullSnap\.teamBusGainBefore === 'number';/,
    '读不到原推子时不该改音量（改了无法还原）');
  assert.match(vmFn, /writeTeamBusGain\(teamVolDb\(\), \{ persist: false \}\)/, '开队友没应用偏好音量');
  assert.match(vmFn, /teamGainApplied: true/, '改过推子没标记，关时不会还原');
  assert.match(vmFn, /writeTeamBusGain\(teamVolDb\(\)[\s\S]{0,400}if \(!alive\(\)\)/,
    '写推子期间被代说顶掉要补还原，别把音量留在队友模式的值');
  const offFn = app.slice(app.indexOf('async function turnTeamModeOff'), app.indexOf('async function toggleTeamMode'));
  assert.match(offFn, /snap\?\.teamGainApplied === true/, '关队友没判断是否需要还原推子');
  assert.match(offFn, /clearTimeout\(teamVolTimer\); teamVolTimer = null/, '关队友没取消未触发的防抖写');
  assert.match(offFn, /queueTeamVolWrite\(snap\.teamBusGainBefore\)/,
    '关队友没把 B1 推子原样还原并排到滑块写之后');
});

test('队友音量滑块支持鼠标滚轮：上滚加、下滚减、阻止页面滚动', () => {
  // 2026-12-02：滚轮步进抽成 stepTeamVolByWheel，两个滑块和整行共用，断言改看共用函数。
  const start = app.indexOf('function stepTeamVolByWheel(e, r)');
  const wheel = app.slice(start, app.indexOf('\n}', start) + 2);
  assert.ok(wheel.length > 0, '滚轮步进没抽成共用函数');
  assert.match(wheel, /e\.preventDefault\(\)/, '没阻止默认滚动，滚轮会带着页面一起滚');
  assert.match(wheel, /e\.stopPropagation\(\)/, '没阻止冒泡，会触发外层圆标缩放');
  assert.match(wheel, /Number\(e\.deltaY\) < 0 \? 1 : -1/, '滚轮方向不对（上滚应增大）');
  assert.match(wheel, /clampTeamDb/, '滚轮改值后没做限幅');
  assert.match(wheel, /slideTeamVol\(next\)/, '滚轮改值没走即时写入链路');
  assert.match(app, /getElementById\('teamVolRange'\)\?\.addEventListener\('wheel'/,
    '详细浮层滑块没有绑定 wheel 事件');
  assert.match(app, /cardVolRange\?\.addEventListener\('wheel'/,
    '信息卡滑块没有绑定 wheel 事件');
});

test('IPC：vm:route / vm:start 齐全、限本窗口', () => {
  assert.match(main, /ipcMain\.handle\('vm:route'/, '缺 vm:route handler');
  assert.match(main, /fromAnyUi\(event\)/, 'vm:route 没做来源校验');
  assert.match(main, /tools', 'vm_route\.py'/, '没指向路由脚本');
  assert.match(main, /ipcMain\.handle\('vm:start'/, '缺按需拉起 VM 的 handler');
  assert.match(main, /voicemeeter_x64\.exe/, 'vm:start 没列出标准版 VM（兜底）');
  assert.match(main, /voicemeeter8x64\.exe/, 'vm:start 没列出 Potato VM');
  assert.match(main, /voicemeeterpro_x64\.exe/, 'vm:start 没列出专业版 64 位 VM');
  assert.match(main, /VM_EXES\.find/, 'vm:start 没按已安装 exe 选版本');
  assert.match(main, /let vmStartInFlight = null/, 'vm:start 缺并发单飞标记');
  assert.match(main, /if \(vmStartInFlight\) return vmStartInFlight/, '已在启动中不该再 spawn 一次');
  assert.match(main, /vmStartInFlight\.finally\(\(\) => \{ vmStartInFlight = null; \}\)/, '启动结果没回收');
  assert.match(preload, /vmRoute:/, 'preload 没暴露 vmRoute');
  assert.match(preload, /vmStart:/, 'preload 没暴露 vmStart');
});

test('vm:start 优先专业版（Banana/Potato），不再默认拉标准版；32 位 pro 进程也认得出', () => {
  const block = main.slice(main.indexOf('const VM_EXES'), main.indexOf('function vmRunningExe'));
  const pro32 = block.indexOf("'voicemeeterpro.exe'");
  const pro64 = block.indexOf("'voicemeeterpro_x64.exe'");
  const basic = block.indexOf("'voicemeeter_x64.exe'");
  assert.ok(pro32 >= 0 && pro64 >= 0, '候选里要有专业版 exe');
  assert.ok(pro32 < basic && pro64 < basic, '专业版必须排在标准版前面');
  // 本机实际跑的是 32 位 voicemeeterpro.exe，漏了它就会误判「VM 没开」再拉一个标准版。
  assert.match(main, /VM_EXES\.find\(\(exe\) => out\.toLowerCase\(\)\.includes/,
    '进程检测要遍历全部候选名（含 32 位 pro）');
});

test('vm_route.py getf/setf：dB 保留小数，专供队友音量条', () => {
  assert.match(vmPy, /op == "getf"/, '缺浮点读');
  assert.match(vmPy, /op == "setf"/, '缺浮点写');
  assert.match(vmPy, /round\(rc_v\[1\], 2\)/, '读回不能把 2.5 dB 四舍五入成 3');
  assert.match(vmPy, /VBVMR_SetParameterFloat\(name\.encode\("ascii"\), c_float\(val\)\)/, 'setf 要写浮点值');
  assert.match(vmPy, /abs\(got\[n\] - v\) < 0\.06/, '浮点写回要有容差比对');
});

test('Python：login → 清 dirty → set → 读回确认 → logout，失败有明确错误', () => {
  assert.match(vmPy, /VBVMR_Login\(\)/, '没 login');
  assert.match(vmPy, /IsParametersDirty\(\)/, '没清 dirty（不清则 set 不生效）');
  assert.match(vmPy, /VBVMR_SetParameterFloat/, '没 set 参数');
  assert.match(vmPy, /VBVMR_GetParameterFloat/, '没读回确认');
  assert.match(vmPy, /VBVMR_Logout\(\)/, '没 logout');
  assert.match(vmPy, /"ok": ok/, '没把验证结论回给主进程');
  assert.match(vmPy, /VoiceMeeter 没在运行/, 'VM 没运行时没有明确提示');
});

test('app.js 接线：VM 之前的设置全做完 + 高亮，VM 放最后，关必还原，busy 防连点', () => {
  // 关分支已抽成 turnTeamModeOff（手动关 / 被代说顶掉共用），断言段要把它一起纳入
  const seg = app.slice(app.indexOf('async function turnTeamModeOff'), app.lastIndexOf('document.getElementById(\'cardTeamBtn\')'));
  const open = seg.slice(seg.indexOf('if (!teamModeOn) {'), seg.indexOf('await connectVmForTeam'));
  assert.match(open, /turnSpeakModeOff\(\)/, 'VM 之前没关代说');
  assert.match(open, /localStorage\.setItem\('teamSnapshot'/, 'VM 之前没存快照');
  assert.match(open, /teamModeOn = true/, 'VM 之前没置开启状态');
  assert.match(open, /localStorage\.setItem\('teamMode', 'on'\)/, 'VM 之前没持久化开启状态');
  assert.match(open, /applyTeamBtn\(\)/, 'VM 之前没高亮按钮');
  assert.doesNotMatch(open, /await/, 'VM 之前不该有任何 await（VM 没起也要立刻生效）');
  // 不做字幕：队友模式全程不碰字幕
  assert.doesNotMatch(seg, /pauseCaptions|captionPause/, '队友模式不该暂停/恢复字幕');
  // VM 相关收在 connectVmForTeam 里，全在那之后
  const vmFn = app.slice(app.indexOf('async function connectVmForTeam'), app.indexOf('async function toggleTeamMode'));
  assert.match(vmFn, /ensureVmReady\(TM\)/, 'VM 段没确认 VM 就绪');
  assert.match(vmFn, /TM\.pickTeamSink\(devices, edition\)/, 'VM 段没按版本找 TTS 设备（Banana 要 AUX）');
  assert.match(vmFn, /api\.vmRoute\?\.\('set', R\.ROUTE_ON\)/, 'VM 段没写开启路由（按探测版本的 R）');
  assert.match(vmFn, /TM\.makeSnapshot\(\{ \.\.\.snap, vmEdition: edition \}, R\.ROUTE_KEYS\)/, '定版本后先写一份快照，早退也按该版本还原');
  assert.match(vmFn, /api\.vmRoute\?\.\('get', R\.ROUTE_KEYS\)/, '没按本版本真实 keys 重读路由值');
  assert.match(vmFn, /TM\.makeSnapshot\(\{ \.\.\.snap, \.\.\.routeBefore, vmEdition: edition \}, R\.ROUTE_KEYS\)/, 'VM 起来后没把真实路由+版本补进快照');
  assert.match(vmFn, /api\.vmRoute\?\.\('detect'\)/, '没探测 VM 版本');
  assert.match(vmFn, /TM\.routesFor\?\.\(edition\)/, '没按版本选路由表');
  assert.match(vmFn, /api\.captionUseBus\?\.\(R\.captionBus\)/, '有 B2 时没让字幕切总线');
  assert.match(vmFn, /游戏声走 VAIO→B2 给字幕/, '提示要说明游戏声走 VAIO→B2');
  assert.match(vmFn, /系统默认扬声器保持不动/, '提示要说明系统默认扬声器不用改');
  assert.match(vmFn, /setVoiceSink\(sink\.id/, 'VM 段没切 In 1');
  // 关分支照旧
  assert.match(seg, /TM\.routeFromSnapshot\(snap, R\.ROUTE_KEYS\)/, '关时没按进入版本从快照取实际路由值');
  assert.match(seg, /api\.captionUseBus\?\.\(''\)/, '关队友时没撤销字幕改道');
  assert.match(seg, /TM\.ROUTE_OFF/, '没留兜底还原路由');
  assert.doesNotMatch(seg, /snap\.speakMode/, '关队友时不该从快照恢复代说');
  assert.doesNotMatch(seg, /toggleSpeakMode/, '开队友时不应切换（可能反而打开）代说');
  assert.match(seg, /setVoiceSink\(snap\.voiceSinkId/, '关时没还原语音输出');
  assert.match(seg, /if \(teamBusy\) return/, '没防连点');
  assert.match(seg, /finally \{/, '没有 finally 兜底解锁按钮');
  const off = seg.slice(seg.indexOf('} else {'));
  assert.equal(off.indexOf('return'), -1, '关的模式里不该有 return（否则语音/代说不还原）');
});

test('高亮：等 VM 那几秒开启态不能被禁用态压暗', () => {
  assert.match(css, /#cardTeamBtn\.on:disabled \{ opacity: 1/, '开启态 + 切换中没保持高亮');
});

test('代说转队友：turnSpeakModeOff 静默关代说，两个发送入口文本直念', () => {
  const offStart = app.indexOf('function turnSpeakModeOff');
  const offFn = app.slice(offStart, app.indexOf('\n}', offStart));
  assert.match(offFn, /speakMode = false/, '没把代说状态置关');
  assert.match(offFn, /localStorage\.setItem\('speakMode', 'off'\)/, '没持久化关闭状态');
  assert.match(offFn, /applySpeakMode\(\)/, '没刷新按钮外观');
  assert.doesNotMatch(offFn, /setCardReply|chatLine/, '关代说是静默的，不该弹「代说关了」那句');
  const chat = app.slice(app.indexOf('function sendChat()'), app.indexOf('async function sendCardChat()'));
  assert.match(chat, /if \(speakMode \|\| teamModeOn\) \{ sendSpeak\(text\); return; \}/,
    '对话面板没有把队友模式的文本直念出去');
  const card = app.slice(app.indexOf('async function sendCardChat()'), app.indexOf("document.getElementById('cardChatSend')"));
  assert.match(card, /if \(speakMode \|\| teamModeOn\) \{ sendSpeak\(text\); return; \}/,
    '信息卡没有把队友模式的文本直念出去');
  assert.match(card, /!speakMode && !teamModeOn/, '队友模式下图片路径还会被念出来');
  const tmSeg = app.slice(app.indexOf('async function toggleTeamMode'), app.lastIndexOf("document.getElementById('cardTeamBtn')"));
  assert.doesNotMatch(tmSeg, /localStorage\.setItem\('speakMode'/, '队友模式应经 turnSpeakModeOff 关代说，别直接写键');
});

test('重启恢复：teamMode 状态持久化，外放路由启动保底', () => {
  assert.match(app, /localStorage\.getItem\('teamMode'\) === 'on'/, '没读持久化状态');
  assert.match(app, /localStorage\.setItem\('teamMode', 'on'\)/, '开时没写状态');
  assert.match(app, /localStorage\.setItem\('teamMode', 'off'\)/, '关时没写状态');
  assert.match(app, /applyTeamBtn\(\)/, '没有按钮状态刷新');
  assert.match(app, /ensureVmExternalRoute/, '没有启动外放保底');
  assert.match(app, /set\[`Strip\[\$\{n\}\]\.A1`\] = 1/, '外放保底没有点亮 A1（按版本 strip 计算）');
  assert.match(app, /routesFor\?\.\(edition\)/, '外放保底没按 VM 版本选 strip');
  // 重启纠正 TTS 设备：detect 失败要退回快照版本，别把 Banana 的 AUX 误判成 basic 的 VAIO
  const healFn = app.slice(app.indexOf('async function selfHealTeamSink'), app.indexOf('setTimeout(selfHealTeamSink'));
  assert.match(healFn, /api\.vmRoute\?\.\('detect'\)/, '重启纠正没探测 VM 版本');
  assert.match(healFn, /teamSnapshot\(\)\?\.vmEdition/, 'detect 失败没退回快照版本（会误把 AUX 纠正回 VAIO）');
  assert.match(healFn, /if \(!edition\) return/, '版本都不知道时还去纠正设备，可能选错');
  assert.match(healFn, /TM\.pickTeamSink\(devices, edition\)/, '纠正设备没按版本选（Banana 要 AUX）');
  // VM 在跑时重放路由 + 字幕总线：VM 重启过会丢 B1/B2，队友模式显示开但实际不工作
  assert.match(healFn, /let vmUp = false/, '没记录 VM 是否在跑');
  assert.match(healFn, /if \(vmUp\)[\s\S]{0,260}api\.vmRoute\?\.\('set', R\.ROUTE_ON\)/, 'VM 在跑时没重放路由');
  assert.match(healFn, /if \(vmUp\)[\s\S]{0,320}api\.captionUseBus\?\.\(R\.captionBus\)/, 'VM 在跑时没重放字幕总线');
  // 竞态：detect/set/enumerate 都是 await，期间队友被关/被代说顶掉就不能再点灯或改设备
  assert.match(healFn, /if \(VIEW !== 'main'\) return/, '面板窗也跑 selfHeal，会拿旧状态覆盖主窗镜像');
  assert.match(healFn, /const seq = teamSeq/, '没捕获入口代次');
  assert.match(healFn, /const alive = \(\) => seq === teamSeq && teamModeOn/, 'alive 检查不完整');
  assert.match(healFn, /if \(!alive\(\)\) return/, 'await 之间没复核存活状态');
  assert.match(healFn, /captionBus && alive\(\)/, '字幕总线重放前没再验存活（关队友后会被重新点亮）');
});

test('互斥反向：开代说必关队友（信息卡按钮 / 快捷栏广播 / 启动收敛三处）', () => {
  const toggle = app.slice(app.indexOf('function toggleSpeakMode'), app.indexOf('// 队友模式专用'));
  assert.match(toggle, /if \(!speakMode && teamModeOn\) turnTeamModeOff\(\{ quiet: true \}\)/,
    '信息卡点开代说时没把队友顶掉');

  const onSpeak = app.slice(app.indexOf('api.onSpeakMode?.((on) => {'), app.indexOf('// ————————————————————————————————————————————————————————————', app.indexOf('api.onSpeakMode?.((on) => {')));
  assert.match(onSpeak, /if \(next && teamModeOn\) turnTeamModeOff\(\{ quiet: true \}\)/,
    '快捷栏点开代说时没把队友顶掉');

  assert.match(app, /if \(teamModeOn && speakMode\) turnTeamModeOff\(\{ quiet: true \}\)/,
    '重启时没收敛上次误留的双开状态');
});

test('关队友只有一套还原：状态先落、VM 后还原，开流程被顶掉会作废', () => {
  const offStart = app.indexOf('async function turnTeamModeOff');
  const offFn = app.slice(offStart, app.indexOf('async function toggleTeamMode'));
  assert.match(offFn, /teamModeOn = false;\s*\n\s*localStorage\.setItem\('teamMode', 'off'\);\s*\n\s*reportTeamState\(\);\s*\n\s*applyTeamBtn\(\);/,
    '状态/上报/按钮要先落，UI 和快捷栏都要立刻响应');
  assert.match(offFn, /teamSeq \+= 1;/, '没作废还在跑的 VM 开流程');
  assert.match(offFn, /TM\.routeFromSnapshot\(snap, R\.ROUTE_KEYS\)/, '没按快照还原路由');
  assert.match(offFn, /TM\.validSnapshot\(snap\)/, '没还原语音输出设备');

  const toggle = app.slice(app.indexOf('async function toggleTeamMode'), app.lastIndexOf("document.getElementById('cardTeamBtn')"));
  assert.match(toggle, /await turnTeamModeOff\(\);/, '手动关队友没走同一套还原');

  const vmFn = app.slice(app.indexOf('async function connectVmForTeam'), app.indexOf('async function turnTeamModeOff'));
  assert.match(vmFn, /const alive = \(\) => seq === teamSeq && teamModeOn;/, '没检测是否被顶掉');
  assert.match(vmFn, /if \(!alive\(\)\) return;/, '被顶掉后还继续写路由');
  assert.match(vmFn, /await connectVmForTeam|TM\.ROUTE_ON/, 'VM 开流程缺路由写入');
});
