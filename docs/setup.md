# 初期設定

自分の LINE アカウントを、このゲートウェイで読み書きできるようにするまでの手順。

## 注意

- 非公式のツール。公式 Windows 版 LINE を Wine で動かし、ローカル DB の復号と画面操作で読み書きする。LINE の利用規約上の扱いや、アカウントが制限されるリスクは自分で判断する。
- PC 版 LINE は同時に 1 台しかログインできない。ほかの PC で LINE を使っていると、そちらはログアウトされる。
- ログインのメールアドレスとパスワードを、平文で `~/.local/share/line-gateway/line-login`（0600）に保存する。自動ログインに使う。

## 必要なもの

- x86_64 の Linux と Docker（Compose v2）
- ホストの Node.js 24 以上（`npm ci` で依存を入れるため。コンテナは作業コピーをそのまま mount する）
- `kernel.yama.ptrace_scope` が 0（暗号化 DB の鍵を、同じ uid で LINE のメモリから読むため）。`cat /proc/sys/kernel/yama/ptrace_scope` で確かめる。Ubuntu の既定は 1 なので、`sudo sysctl kernel.yama.ptrace_scope=0` で変える（再起動後も保つなら `/etc/sysctl.d/` に書く）。ホスト全体の設定なので、変えてよいかは自分で判断する。
- ホストのユーザーの uid と gid が 1000（コンテナはその uid で `/data` に書く）。違うときは `compose.yaml` の `user` と、`Dockerfile` の `useradd -u` を自分の値に変える。
- LINE アカウント側の準備（スマホの LINE で設定する）
  - メールアドレスとパスワードを登録しておく（設定 → アカウント）
  - 「ログイン許可」をオンにする（設定 → アカウント）

## 手順

### 1. 取得とビルド

```sh
git clone https://github.com/ishikuro-shunsuke/line-gateway.git
cd line-gateway
npm ci
mkdir -m 700 -p ~/.local/share/line-gateway
docker compose build
```

### 2. LINE のインストール（初回だけ）

```sh
docker compose run --rm line sh setup.sh
```

Wine prefix を作り、Microsoft の配布元から原本 DLL を取ってきて（`compat/sources.json`、ハッシュを検査する）、公式インストーラーで LINE を入れる。数分かかる。

### 3. 起動

```sh
docker compose up -d
```

ブラウザで http://127.0.0.1:8793 を開く。

### 4. ログイン

1. 右上の「画面」を押すと、LINE の画面とログイン欄が出る。LINE が起動していなければ「LINE を起動」を押す。
2. LINE のログイン画面が出たら、ログイン欄にメールアドレスとパスワードを入れて「ログイン」を押す。
3. 初回は LINE の画面に本人確認の番号が出るので、スマホの LINE に入力する。
4. LINE の画面にトーク一覧が出たらログインできている。

以後は、LINE がログイン画面に戻っていても自動でログインし直す。自動ログインが 2 回続けて失敗すると止まるので、そのときはログイン欄から入れ直す。

### 5. 同期を確かめる

起動の 1 分後に最初の同期が走り、以後 15 分ごとに同期する。すぐに試すなら右上の「同期」を押す。

Web UI の左にトークが並べば完了。取り込めるのは、この PC 版でログインしてから届いたメッセージだけ。それより前の履歴は入らない。

## 送信を試す

送信は画面操作なので、最初は自分の「Keepメモ」に送って確かめる。Web UI で Keepメモを開いて送るか、次を実行する（`<id>` は `GET /api/chats` で Keepメモの `id` を見る）。

```sh
curl -X POST -H 'Content-Type: application/json' -d '{"text":"テスト"}' http://127.0.0.1:8793/api/chats/<id>/messages
```

## MCP をつなぐ（任意）

- エンドポイントは `http://127.0.0.1:8794/line/mcp`。`Authorization: Bearer <token>` が要る。
- token は初回起動時に `~/.local/share/line-gateway/mcp-token` に作られる。
- 同じマシンの MCP クライアントなら、この URL と token をそのまま設定する。
- 外の AI クライアントから使う場合
  - ほかのマシンから使うなら、Tailscale Funnel などで 8794 番を出す。
  - ChatGPT は固定の Bearer ヘッダーを設定できない。OpenAI の Secure MCP Tunnel でつなぎ、`tunnel-client` の `MCP_EXTRA_HEADERS` で Bearer を付ける。

MCP で読んだメッセージや画像は、使う AI サービスに送られる。

## ドメインで開く（任意）

Web UI と API に認証は無い。外から開くなら、Caddy などの reverse proxy を前段に置き、自分のネットワーク（LAN、tailnet）の中だけに制限する。

そのうえで、使うドメインを `.env` に書いて起動し直す。

```sh
echo 'LINE_DOMAIN=line.example.com' > .env
docker compose up -d
```

## 困ったとき

| 症状 | 対処 |
|---|---|
| 「Security verification failed」 | LINE の更新で、署名を検査される DLL が増えた。README の「LINE を Wine で動かすための前提」を見て、`compat/sources.json` に足す |
| 同期で「キーが見つからない」 | `ptrace_scope` が 0 か確かめる。LINE にログインし直すと鍵が変わるが、自動で取り直す |
| 画面が「Connecting to LINE...」のまま | 60 秒で一度だけ起動し直す。直らなければ `docker compose restart` |
| ログやエラーを見たい | `docker compose logs -f`、`GET /api/status` |
