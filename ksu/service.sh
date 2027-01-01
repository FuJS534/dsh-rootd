#!/system/bin/sh
# late_start：等 sdcard 挂好，再以 root 常驻守护；崩了就重拉
MODDIR=${0%/*}
BIN=$MODDIR/rootd-daemon
LOG=/data/local/tmp/rootd.log
TOKEN_FILE=/sdcard/Download/DSH-Go/rootd.token
PORT=39671

chmod 700 "$BIN" 2>/dev/null

n=0
while [ ! -f "$TOKEN_FILE" ] && [ "$n" -lt 60 ]; do
  sleep 2
  n=$((n + 1))
done

[ -f "$TOKEN_FILE" ] || {
  echo "$(date) 找不到令牌文件 $TOKEN_FILE，守护未启动" > "$LOG"
  exit 0
}

while true; do
  "$BIN" --port "$PORT" --token-file "$TOKEN_FILE" >> "$LOG" 2>&1 &
  pid=$!
  echo "$pid" > /data/local/tmp/rootd.pid
  wait "$pid"
  echo "$(date) 守护退出，5 秒后重启" >> "$LOG"
  sleep 5
done
