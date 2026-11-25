"""Chrome の Native Messaging ホスト。拡張から呼ばれて、翻訳サーバーを起動・停止する。

拡張は chrome.runtime.sendNativeMessage で 1 件だけメッセージを送り、ここは 1 件だけ返して終わる。
サーバーは別のプロセスグループで起動するので、このホストが終わっても動き続ける。

  {"cmd": "status", "port": 47820} → {"ok": true, "running": bool, "ours": bool}
  {"cmd": "start",  "port": 47820} → {"ok": true, "running": true}（起動済み）/ {"ok": true, "started": true, "pid": n}
  {"cmd": "stop"}                  → {"ok": true, "stopped": bool}

あわせて見張り役（--watch）を起動し、Chrome が終了したらサーバーも止める。
"""

import json
import os
import signal
import socket
import struct
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RUN = ROOT / ".run"
PID_FILE = RUN / "server.pid"
LOG_FILE = RUN / "server.log"
START = ROOT / "start-server.sh"
DEFAULT_PORT = 47820


def read_message():
    raw = sys.stdin.buffer.read(4)
    if len(raw) < 4:
        return None
    (n,) = struct.unpack("<I", raw)
    return json.loads(sys.stdin.buffer.read(n).decode("utf-8"))


def send(obj):
    data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(data)) + data)
    sys.stdout.buffer.flush()


def port_open(port):
    with socket.socket() as s:
        s.settimeout(0.5)
        return s.connect_ex(("127.0.0.1", port)) == 0


def our_pid():
    """このホストが起動したサーバーのプロセス番号（動いていなければ None）"""
    try:
        pid = int(PID_FILE.read_text().strip())
        os.kill(pid, 0)
        return pid
    except (OSError, ValueError):
        return None


def env_with_path():
    env = dict(os.environ)
    # Chrome から起動されると PATH が最小限なので、uv などの場所を足す
    extra = [str(Path.home() / ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin"]
    env["PATH"] = ":".join(extra + [env.get("PATH", "/usr/bin:/bin")])
    return env


def start(port):
    if port_open(port):
        return {"ok": True, "running": True, "ours": our_pid() is not None}
    if our_pid():
        return {"ok": True, "starting": True}  # 起動途中（モデルを読み込み中）
    RUN.mkdir(exist_ok=True)
    env = env_with_path()
    env["PORT"] = str(port)
    log = open(LOG_FILE, "ab")
    log.write(f"\n==== {time.strftime('%Y-%m-%d %H:%M:%S')} 起動 (port {port}) ====\n".encode())
    log.flush()
    proc = subprocess.Popen(
        ["/bin/zsh", str(START)],
        cwd=str(ROOT),
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=log,
        stderr=subprocess.STDOUT,
        start_new_session=True,  # 拡張のホストが終わっても止まらない
    )
    PID_FILE.write_text(str(proc.pid))
    # Chrome が終了したらサーバーも止める見張り役
    subprocess.Popen(
        [sys.executable, str(Path(__file__).resolve()), "--watch", str(proc.pid)],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    return {"ok": True, "started": True, "pid": proc.pid}


def stop():
    pid = our_pid()
    if not pid:
        PID_FILE.unlink(missing_ok=True)
        return {"ok": True, "stopped": False}
    try:
        os.killpg(pid, signal.SIGTERM)
    except OSError:
        pass
    for _ in range(20):
        time.sleep(0.25)
        try:
            os.kill(pid, 0)
        except OSError:
            break
    else:
        try:
            os.killpg(pid, signal.SIGKILL)
        except OSError:
            pass
    PID_FILE.unlink(missing_ok=True)
    return {"ok": True, "stopped": True}


def chrome_running():
    r = subprocess.run(["/usr/bin/pgrep", "-x", "Google Chrome"], stdout=subprocess.DEVNULL)
    return r.returncode == 0


def watch(pid):
    """Chrome が終了したら、起動したサーバーを止める"""
    while True:
        time.sleep(30)
        try:
            os.kill(pid, 0)
        except OSError:
            return  # サーバーはもう止まっている
        if our_pid() != pid:
            return  # 別に起動し直された
        if not chrome_running():
            stop()
            return


def main():
    if len(sys.argv) >= 3 and sys.argv[1] == "--watch":
        watch(int(sys.argv[2]))
        return
    msg = read_message() or {}
    cmd = msg.get("cmd")
    port = int(msg.get("port") or DEFAULT_PORT)
    try:
        if cmd == "start":
            send(start(port))
        elif cmd == "stop":
            send(stop())
        elif cmd == "status":
            send({"ok": True, "running": port_open(port), "ours": our_pid() is not None})
        else:
            send({"ok": False, "error": f"unknown command: {cmd}"})
    except Exception as e:  # noqa: BLE001
        send({"ok": False, "error": str(e)})


if __name__ == "__main__":
    main()
