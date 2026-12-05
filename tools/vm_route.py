#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""队友模式的 VoiceMeeter 路由开关（改 strip 的 A1/B1/B2 发送位，以及 B1 推子 dB）。

主进程 spawn 调用，stdin/stdout 走 JSON，适配 Windows 无控制台：
    python vm_route.py set  '{"Strip[3].B1":0,"Strip[4].B1":1}'
    python vm_route.py get  '["Strip[3].B1","Strip[4].B1"]'
    python vm_route.py getf '["Bus[1].Gain"]'       # 浮点读（dB 不能四舍五入）
    python vm_route.py setf '{"Bus[1].Gain":3.5}'   # 浮点写（队友音量条）

踩坑记录（务必保留）：
  * 参数名是点号 + 大写 A1/B1/B2（Strip[3].B1）；写成 A1:Mute 那种返回 -3。
  * login 后必须先循环 IsParametersDirty 清干净，否则 set 看着 rc=0、实际没生效。
  * set 完不能立刻读，要循环 dirty + 读回比对，约 0.6s 才生效。
  * set 只碰发送位，不动增益/音量——别把用户调好的推子冲掉；
    音量条走新增的 getf/setf（保留小数），别拿 set 的 round() 处理 dB。
"""
import ctypes
import json
import sys
import time
from ctypes import c_float, c_int, byref

DLL = r"C:\Program Files (x86)\VB\Voicemeeter\voicemeeterRemote64.dll"


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main():
    try:
        op = sys.argv[1]
    except IndexError:
        emit({"ok": False, "error": "缺少操作 set/get"})
        return

    try:
        payload = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    except Exception as e:
        emit({"ok": False, "error": "参数不是合法 JSON: %s" % e})
        return

    try:
        dll = ctypes.CDLL(DLL)
    except OSError as e:
        emit({"ok": False, "error": "加载 VoiceMeeter 接口失败: %s" % e})
        return

    if dll.VBVMR_Login() != 0:
        emit({"ok": False, "error": "VoiceMeeter 没在运行，先启动它"})
        return

    try:
        # 先把参数缓存同步干净，否则下面的 set 不会立即落到引擎
        for _ in range(40):
            if dll.VBVMR_IsParametersDirty() == 0:
                break
            time.sleep(0.05)

        def read(name):
            v = c_float()
            rc = dll.VBVMR_GetParameterFloat(name.encode("ascii"), byref(v))
            return (rc, v.value)

        if op == "detect":
            # 探测 VM 版本，决定队友模式走哪套条带 + 字幕能不能切 B2。
            # 必须用专用 API VBVMR_GetVoicemeeterType（1=basic / 2=banana / 3=potato）：
            #   踩坑：用 GetParameterFloat 去读版本参数名会返回 -3 读不到，别走那条路。
            # 类型对应 strip 布局（SDK 官方）：basic 3 条(VAIO=2)、banana 5 条(VAIO=3)、potato 8 条(VAIO=5)。
            vm_type = c_int(0)
            rc = dll.VBVMR_GetVoicemeeterType(byref(vm_type))
            vtype = vm_type.value if rc == 0 else -1
            edition = {1: "basic", 2: "banana", 3: "potato"}.get(vtype, "")
            if not edition:
                # 判不出就按标准版，保持原行为（不猜）。
                edition = "basic"
            emit({"ok": True, "edition": edition, "evidence": {"typeRc": rc, "type": vtype}})
            return

        if op == "get":
            names = payload if isinstance(payload, list) else list(payload.keys())
            values = {}
            bad = []
            for n in names:
                rc, v = read(str(n))
                if rc != 0:
                    bad.append(str(n))
                values[str(n)] = int(round(v))
            emit({"ok": not bad, "values": values, "bad": bad,
                  "error": None if not bad else "VoiceMeeter 没就绪（读不到参数）"})
            return

        if op == "getf":
            # 浮点读：推子 dB 有小数，get 的 round() 会把它抹平。
            names = payload if isinstance(payload, list) else list(payload.keys())
            values, bad = {}, []
            for n in names:
                rc, v = read(str(n))
                if rc != 0:
                    bad.append(str(n))
                values[str(n)] = round(v, 2)
            emit({"ok": not bad, "values": values, "bad": bad,
                  "error": None if not bad else "VoiceMeeter 没就绪（读不到参数）"})
            return

        if op == "setf":
            # 浮点写：队友音量条只动 Bus[1].Gain（队友听到的），不碰 A1 本地监听。
            if not isinstance(payload, dict) or not payload:
                emit({"ok": False, "error": "setf 需要非空的 {参数:数值}"})
                return
            want = {}
            for name, val in payload.items():
                try:
                    f = float(val)
                except (TypeError, ValueError):
                    emit({"ok": False, "error": "参数 %s 不是数字" % name})
                    return
                if not (-100.0 <= f <= 100.0):
                    emit({"ok": False, "error": "参数 %s 超出范围" % name})
                    return
                want[str(name)] = f
            for name, val in want.items():
                dll.VBVMR_SetParameterFloat(name.encode("ascii"), c_float(val))
            got = {}
            for _ in range(24):
                time.sleep(0.1)
                dll.VBVMR_IsParametersDirty()
                got = {n: (lambda rc_v: round(rc_v[1], 2) if rc_v[0] == 0 else None)(read(n))
                       for n in want}
                if all(got.get(n) is not None and abs(got[n] - v) < 0.06 for n, v in want.items()):
                    break
            ok = all(got.get(n) is not None and abs(got[n] - v) < 0.06 for n, v in want.items())
            emit({"ok": ok, "want": want, "got": got,
                  "error": None if ok else "音量没写进去，确认 VoiceMeeter 在运行"})
            return

        if op == "set":
            if not isinstance(payload, dict) or not payload:
                emit({"ok": False, "error": "set 需要非空的 {参数:0/1}"})
                return
            want = {str(k): int(round(float(v))) for k, v in payload.items()}
            for name, val in want.items():
                dll.VBVMR_SetParameterFloat(name.encode("ascii"), c_float(float(val)))

            # 等引擎真正应用：循环 dirty + 读回，最多约 2s
            got = {}
            for _ in range(24):
                time.sleep(0.1)
                dll.VBVMR_IsParametersDirty()
                got = {n: (lambda rc_v: int(round(rc_v[1])) if rc_v[0] == 0 else -99)(read(n))
                       for n in want}
                if all(got[n] == v for n, v in want.items()):
                    break
            ok = all(got.get(n) == v for n, v in want.items())
            emit({"ok": ok, "want": want, "got": got,
                  "error": None if ok else "路由没写进去，确认 VoiceMeeter 在运行"})
            return

        emit({"ok": False, "error": "未知操作: %s" % op})
    finally:
        dll.VBVMR_Logout()


if __name__ == "__main__":
    main()
