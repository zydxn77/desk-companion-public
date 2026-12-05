"""
以无控制台窗口方式启动后台服务（AstrBot / NapCat）。
用法: python launch-hidden.py astrbot | napcat
原理: subprocess.Popen(creationflags=CREATE_NO_WINDOW) —— 进程不分配控制台窗口，日志照常写文件。
"""
import sys
import os
import subprocess

CREATE_NO_WINDOW = 0x08000000

CONFIG = {
    "astrbot": {
        "cwd": r"I:\desk-companion\astrbot\astrbot",
        "cmd": [r"I:\desk-companion\astrbot\uv\bin\astrbot.exe", "run"],
        "log": r"I:\desk-companion\astrbot\astrbot\run.log",
        "env": {"PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8"},
    },
    "napcat": {
        "cwd": r"I:\desk-companion\NapCat.Shell.Windows.Node",
        "cmd": [
            r"I:\desk-companion\NapCat.Shell.Windows.Node\node.exe",
            r"I:\desk-companion\NapCat.Shell.Windows.Node\index.js",
            "-q", "12345678902",
        ],
        "log": r"I:\desk-companion\logs\napcat-node.log",
        "env": {},
    },
    # AstrBot + NapCat 自愈守护：端口掉了自动无窗口拉起。
    "guard": {
        "cwd": r"I:\desk-companion",
        "cmd": [
            r"C:\Users\<用户名>\AppData\Local\Programs\Python\Python313\python.exe",
            r"I:\desk-companion\tools\astrbot-watchdog.py",
            "--interval", "10",
        ],
        "log": r"I:\desk-companion\logs\astrbot-guard-launch.log",
        "env": {},
    },
    # DSH → 灵溪账本的记账镜像：只读 DSH 会话，把对话增量抄进 chat.jsonl。
    # 用 DSH 自带的 Node 24（内置 zstd），常驻每 30 秒扫一次。
    "dsh-mirror": {
        "cwd": r"I:\desk-companion",
        "cmd": [
            r"C:\Users\<用户名>\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe",
            r"I:\desk-companion\tools\dsh-mirror.mjs",
            "--watch",
        ],
        "log": r"I:\desk-companion\logs\dsh-mirror.log",
        "env": {},
    },
}


def main():
    svc = sys.argv[1] if len(sys.argv) > 1 else ""
    if svc not in CONFIG:
        print("usage: python launch-hidden.py astrbot|napcat|guard|dsh-mirror")
        sys.exit(2)
    cfg = CONFIG[svc]
    env = os.environ.copy()
    env.update(cfg["env"])
    os.makedirs(os.path.dirname(cfg["log"]), exist_ok=True)
    with open(cfg["log"], "a", encoding="utf-8", errors="replace") as f:
        proc = subprocess.Popen(
            cfg["cmd"],
            cwd=cfg["cwd"],
            env=env,
            stdout=f,
            stderr=subprocess.STDOUT,
            creationflags=CREATE_NO_WINDOW,
            shell=False,
        )
    print(f"{svc} started hidden, pid={proc.pid}")
    sys.exit(proc.wait())


if __name__ == "__main__":
    main()
