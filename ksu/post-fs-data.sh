#!/system/bin/sh
# 早期阶段：只做权限准备，等服务阶段再启守护
MODDIR=${0%/*}
chmod 700 "$MODDIR/rootd-daemon" 2>/dev/null
chown 0:0 "$MODDIR/rootd-daemon" 2>/dev/null
