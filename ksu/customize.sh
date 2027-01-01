#!/system/bin/sh
SKIPUNZIP=0
if [ -f "$MODPATH/rootd-daemon" ]; then
  set_perm "$MODPATH/rootd-daemon" 0 0 0700
fi
set_perm "$MODPATH/service.sh" 0 0 0755
set_perm "$MODPATH/post-fs-data.sh" 0 0 0755
