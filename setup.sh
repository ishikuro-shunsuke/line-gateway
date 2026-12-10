#!/bin/sh
# 初回だけ: Wine prefix を作り、Microsoft の原本 DLL を置き、公式 LINE をサイレントインストールする。
#   docker compose run --rm line sh setup.sh
set -eu
export WINEPREFIX=/data/wine WINEARCH=win64 WINEDEBUG=-all
export WINEDLLOVERRIDES='mscoree=d;mshtml=d;winemenubuilder.exe=d'
[ -d "$WINEPREFIX" ] || { wineboot --init; wineserver -w; }
python3 /app/compat/runtime.py prepare --runtime /data/runtime --cache /data/cache
WINEDLLOVERRIDES="$(python3 /app/compat/runtime.py overrides)"
python3 /app/compat/runtime.py apply --runtime /data/runtime
curl -fsSL --proto '=https' -o /data/cache/LineInst.exe https://desktop.line-scdn.net/win/bin/real/installer/LineInst.exe
Xvfb :99 -screen 0 1280x800x24 -nolisten tcp & x=$!
DISPLAY=:99 wine /data/cache/LineInst.exe /S
wineserver -w
kill $x
mkdir -p /data/wine/drive_c/users/line/AppData/Local/LINE/Data
echo "インストールした。docker compose up -d で起動し、画面からログインする"
