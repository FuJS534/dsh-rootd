#!/bin/sh
# 重新编译设备侧守护（需要 aarch64 的 gcc 与静态 libc）
set -e
cd "$(dirname "$0")/daemon"
gcc -O2 -static -s -o rootd-daemon rootd-daemon.c
ls -l rootd-daemon
