#!/usr/bin/env bash
# 真机 root 执行器（dsh-rootd 127.0.0.1:39671，KernelSU 上下文）
# 用法: ./root.sh '命令' [timeout_ms]
python3 - "$@" <<'PY'
import base64, socket, sys
cmd = sys.argv[1] if len(sys.argv) > 1 else "id"
to  = int(sys.argv[2]) if len(sys.argv) > 2 else 30000
tok = open("/sdcard/Download/DSH-Go/rootd.token").read().strip()
s = socket.create_connection(("127.0.0.1", 39671), 10); s.settimeout(to/1000+15)
s.sendall(("AUTH "+tok+"\n").encode())
if not s.recv(64).startswith(b"OK"): sys.exit("auth failed")
s.sendall(("EXEC "+base64.b64encode(cmd.encode()).decode()+" "+str(to)+"\n").encode())
buf=b""
while True:
    try: c = s.recv(262144)
    except socket.timeout: break
    if not c: break
    buf += c
    if b"\nEND" in buf: break
head = buf.split(b"\n")[0].decode(errors="replace")
if head.startswith("ERR"):
    print(head); sys.exit(1)
parts = head.split(" ", 2)
if len(parts) == 3 and parts[0] == "OK":
    print(base64.b64decode(parts[2]).decode("utf8","replace"), end="")
else:
    print(head)
PY
