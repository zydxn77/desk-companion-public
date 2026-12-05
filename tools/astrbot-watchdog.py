"""
AstrBot + NapCat 自愈守护（Windows / 无窗口常驻）

为什么需要：AstrBot 处理 QQ 图片消息时偶发卡死退出，6199 无人监听，
NapCat 报 ECONNREFUSED，QQ 就掉线了。这个守护每 10 秒探一次端口，
发现服务没了就自动拉起，不需要人工干预。

守护内容：
  - AstrBot：探 6199（反向 WS），进程在但端口长时间不通 = 卡死，先杀进程树再拉起
  - NapCat  ：探 6099（HTTP API），同上
  - 单实例文件锁，避免开机自启多次触发时重复拉起
  - 开机 60 秒保护期 + 拉起后 120 秒冷却，避免和服务自身启动打架
  - 日志：logs/astrbot-guard.log（超过 2MB 自动留最后 2000 行）

用法：
  python tools/astrbot-watchdog.py --status          # 看当前服务状态
  python tools/astrbot-watchdog.py --once            # 只检查/修复一次
  python tools/astrbot-watchdog.py --interval 10     # 常驻守护（默认）
  python tools/astrbot-watchdog.py --service napcat  # 只守护 NapCat
"""
import argparse
import json
import msvcrt
import os
import socket
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LOG_DIR = os.path.join(ROOT, "logs")
LOG_FILE = os.path.join(LOG_DIR, "astrbot-guard.log")
LAUNCH_LOG = os.path.join(LOG_DIR, "astrbot-guard-launch.log")
LOCK_FILE = os.path.join(ROOT, "data", "astrbot-guard.lock")
STATE_FILE = os.path.join(ROOT, "data", "astrbot-guard-state.json")
LAUNCH_HIDDEN = os.path.join(ROOT, "tools", "launch-hidden.py")
CREATE_NO_WINDOW = 0x08000000

SERVICES = {
    "astrbot": {
        "label": "AstrBot",
        "port": 6199,
        "markers": [r"astrbot\uv\bin\astrbot.exe", "astrbot.exe run"],
        "cooldown": 120,
    },
    "napcat": {
        "label": "NapCat",
        "port": 6099,
        "markers": [r"NapCat.Shell.Windows.Node\index.js", r"napcat\napcat.mjs"],
        "cooldown": 120,
    },
}
BOOT_GRACE = 60      # 开机后先观察，不急着拉
STALE_AFTER = 240    # 进程在但端口不通超过这个秒数 = 判定卡死


def log(msg):
    line = f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}"
    print(line, flush=True)
    try:
        os.makedirs(LOG_DIR, exist_ok=True)
        with open(LOG_FILE, "a", encoding="utf-8", errors="replace") as f:
            f.write(line + "\n")
        if os.path.getsize(LOG_FILE) > 2_000_000:
            with open(LOG_FILE, "r", encoding="utf-8", errors="replace") as f:
                tail = f.readlines()[-2000:]
            with open(LOG_FILE, "w", encoding="utf-8", errors="replace") as f:
                f.writelines(tail)
    except OSError:
        pass


def port_open(port, timeout=0.6):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=timeout):
            return True
    except OSError:
        return False


def _ps_literal(s):
    return s.replace("'", "''")


def find_pids(markers):
    """按命令行特征找进程 PID；排除 PowerShell 自己（它的命令行里也有这些字符串）。"""
    cond = " -or ".join(f"$_.CommandLine -like '*{_ps_literal(m)}*'" for m in markers)
    script = (
        "Get-CimInstance Win32_Process | Where-Object { "
        f"$_.ProcessId -ne $PID -and $_.CommandLine -and ({cond}) "
        "} | Select-Object -ExpandProperty ProcessId"
    )
    try:
        r = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
            capture_output=True, text=True, timeout=12,
            creationflags=CREATE_NO_WINDOW,
        )
        return [int(x) for x in r.stdout.split() if x.isdigit()]
    except Exception:
        return []


def kill_tree(pids, label):
    for pid in pids:
        try:
            r = subprocess.run(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                capture_output=True, text=True, timeout=10,
                creationflags=CREATE_NO_WINDOW,
            )
            log(f"{label}：结束卡死的进程树 PID={pid}（rc={r.returncode}）")
        except Exception as e:
            log(f"{label}：结束 PID={pid} 失败：{e}")


def launch(service, label):
    """复用 launch-hidden.py，无窗口拉起，日志落文件。"""
    try:
        env = os.environ.copy()
        env["PYTHONUTF8"] = "1"
        env["PYTHONIOENCODING"] = "utf-8"
        os.makedirs(LOG_DIR, exist_ok=True)
        with open(LAUNCH_LOG, "a", encoding="utf-8", errors="replace") as lf:
            proc = subprocess.Popen(
                [sys.executable, LAUNCH_HIDDEN, service],
                cwd=ROOT, env=env, stdout=lf, stderr=subprocess.STDOUT,
                creationflags=CREATE_NO_WINDOW, shell=False,
            )
        log(f"{label}：已无窗口拉起（launcher pid={proc.pid}）")
        return proc.pid
    except Exception as e:
        log(f"{label}：拉起失败：{e}")
        return None


def load_state():
    try:
        with open(STATE_FILE, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def save_state(st):
    try:
        os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
        with open(STATE_FILE, "w", encoding="utf-8") as f:
            json.dump(st, f, ensure_ascii=False, indent=2)
    except OSError:
        pass


def acquire_lock():
    """单实例锁：拿到返回文件句柄，拿不到返回 None。"""
    try:
        os.makedirs(os.path.dirname(LOCK_FILE), exist_ok=True)
        fh = open(LOCK_FILE, "a+", encoding="utf-8")
        fh.seek(0)
        if not fh.read(1):
            fh.seek(0)
            fh.write("0")
            fh.flush()
        fh.seek(0)
        msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
        fh.seek(0)
        fh.truncate()
        fh.write(str(os.getpid()))
        fh.flush()
        return fh
    except OSError:
        try:
            fh.close()
        except Exception:
            pass
        return None


def show_status():
    for key, cfg in SERVICES.items():
        up = port_open(cfg["port"])
        pids = find_pids(cfg["markers"])
        print(f"{cfg['label']}: 端口 {cfg['port']} {'通' if up else '不通'}；进程 PID: {pids or '无'}")
    st = load_state()
    if st.get("restarts"):
        print("历史自愈次数:", json.dumps(st["restarts"], ensure_ascii=False))
        print("最近自愈:", json.dumps(st.get("last_heal", {}), ensure_ascii=False))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--once", action="store_true", help="只检查并修复一次")
    ap.add_argument("--status", action="store_true", help="打印当前状态后退出")
    ap.add_argument("--interval", type=int, default=10, help="检查间隔秒数")
    ap.add_argument("--service", choices=["all", "astrbot", "napcat"], default="all")
    args = ap.parse_args()

    if args.status:
        show_status()
        return

    lock = acquire_lock()
    if lock is None:
        log("已有守护实例在运行，本次退出")
        return

    started = time.time()
    last_try = {}
    first_seen = {}
    state = load_state()
    state.setdefault("restarts", {})
    state.setdefault("last_heal", {})

    log(f"自愈守护启动：每 {args.interval}s 检查 {args.service}，pid={os.getpid()}")

    while True:
        now = time.time()
        for key, cfg in SERVICES.items():
            if args.service != "all" and key != args.service:
                continue
            label = cfg["label"]
            if port_open(cfg["port"]):
                first_seen.pop(key, None)
                continue

            pids = find_pids(cfg["markers"])
            if pids:
                # 进程还在但端口不通：可能是刚启动，也可能是事件循环卡死
                seen = first_seen.setdefault(key, now)
                if now - seen < STALE_AFTER:
                    continue
                log(f"{label}：进程在但端口 {cfg['port']} 不通超过 {STALE_AFTER}s，判定卡死")
                kill_tree(pids, label)
                first_seen.pop(key, None)
            elif now - started < BOOT_GRACE:
                # 开机保护期：别的自启脚本可能还在拉服务
                continue

            if now - last_try.get(key, 0) < cfg["cooldown"]:
                continue

            log(f"{label}：端口 {cfg['port']} 无监听，正在拉起…")
            pid = launch(key, label)
            if pid:
                last_try[key] = now
                state["restarts"][key] = state["restarts"].get(key, 0) + 1
                state["last_heal"][key] = time.strftime("%Y-%m-%d %H:%M:%S")
                save_state(state)

        if args.once:
            return
        time.sleep(args.interval)


if __name__ == "__main__":
    main()
