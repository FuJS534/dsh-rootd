#!/bin/sh
# 在仓库根目录执行：重新打包 KSU / Magisk 模块 zip
set -e
ROOT=$(cd "$(dirname "$0")" && pwd)
OUT="$ROOT/dsh-rootd-ksu-1.0.0.zip"
cd "$ROOT/ksu"
rm -f "$OUT"
zip -qr "$OUT" module.prop post-fs-data.sh service.sh customize.sh rootd-daemon META-INF
echo "已生成: $OUT"
