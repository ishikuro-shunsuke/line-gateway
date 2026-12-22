# 公式 Windows 版 LINE を Wine + Xvfb で動かし、node が操作する。node_modules はホストで npm ci して mount する
# edb-scan（暗号化 DB の鍵をメモリから探す）は別ステージで OpenSSL を使ってビルドする
FROM debian:trixie-slim AS scanbuild
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev libssl-dev
COPY edb/scanner.c /tmp/scanner.c
RUN gcc -O2 -Wno-deprecated-declarations -o /usr/local/bin/edb-scan /tmp/scanner.c -lcrypto

FROM debian:trixie-slim
RUN dpkg --add-architecture i386 && apt-get update && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
 && mkdir -pm755 /etc/apt/keyrings && curl -fsSL https://dl.winehq.org/wine-builds/winehq.key | gpg --dearmor -o /etc/apt/keyrings/winehq.gpg \
 && echo "deb [signed-by=/etc/apt/keyrings/winehq.gpg] https://dl.winehq.org/wine-builds/debian trixie main" > /etc/apt/sources.list.d/winehq.list \
 && apt-get update && apt-get install -y --install-recommends winehq-stable \
 && apt-get install -y --no-install-recommends xvfb x11-utils xdotool imagemagick fonts-noto-cjk fonts-symbola \
    fontconfig cabextract gcc-mingw-w64-x86-64 python3 procps libssl3 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=scanbuild /usr/local/bin/edb-scan /usr/local/bin/edb-scan
# Wine の中から Windows のクリップボードを読み書きする（compat/wclip.c）
COPY compat/wclip.c /tmp/wclip.c
RUN x86_64-w64-mingw32-gcc -Os -s -Wall -o /usr/local/lib/wclip.exe /tmp/wclip.c && rm /tmp/wclip.c
COPY --from=node:24-slim /usr/local/bin/node /usr/local/bin/node
# 受け取った PDF のテキストを MCP で返す（pdftotext）。Wine の層を作り直さないよう別の層にする
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils && rm -rf /var/lib/apt/lists/*
RUN useradd -m -u 1000 line
USER line
