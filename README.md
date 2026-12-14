# LINE Gateway

個人の LINE アカウントを、Web UI・API・MCP から読み書きする。公式 Windows 版 LINE を Wine + Xvfb で動かす。同期は LINE のローカル暗号化 DB を復号して読む（トークを開かないので既読が付かない）。送信だけ xdotool で画面を操作する。LINE は起動したら止めずに常駐させる（起動のたびにログインし直さないため）。取り込んだメッセージは SQLite に保存するので、LINE が止まっていても閲覧できる。

## 起動

`npm ci` で依存を入れ（コンテナは作業コピーを読み取り専用で mount する）、`docker compose up -d --build` で起動する。画面と API は 127.0.0.1:8793、MCP は 127.0.0.1:8794/line/mcp。前段に reverse proxy（Caddy など）を置いてドメインで開くなら、そのドメインを `.env` の `LINE_DOMAIN` に書く（Host ヘッダーの検査と、`get_media` が返すリンクに使う）。

データは `~/.local/share/line-gateway`（コンテナでは /data）に置く。Wine prefix（LINE のログインセッションを含む）、`line.sqlite`、`mcp-token` がある。所有者だけが読み書きできる。

### 初回

他の環境で一から動かす手順は [docs/setup.md](docs/setup.md) にまとめた。

```sh
mkdir -m 700 -p ~/.local/share/line-gateway
docker compose run --rm line sh setup.sh
```

`setup.sh` は Wine prefix を作り、公式インストーラーで LINE を入れる。ログインはメールアドレスとパスワードで行う（QR は自動ログインにならない）。初回にスマホでの本人確認（画面に出る番号をスマホに入力）が要る。

### 自動ログイン

ログイン情報は `/data/line-login`（0600、メールとパスワード）に保存し、同期・送信のたびに LINE がログイン画面なら自動でログインし直す（画面を人が開かなくてよい）。保存は `POST /api/login`、または直接ファイルに書く。パスワードを平文で持つので、`/data` の権限（0700）で守る。自動ログインが 2 回続けて失敗したら（拒否、またはメイン画面が出ない）、アカウントのロックを避けるため、ログイン情報を保存し直すまで（またはコンテナを再起動するまで）試さない。

## LINE を Wine で動かすための前提

- LINE は system32 の一部の DLL に Microsoft の署名があるかを検査する。Wine の DLL には署名が無いので、[line-linux](https://github.com/Hybirdss/line-linux) の方法で Microsoft の原本をディスクに置き、実際には Wine の builtin を `WINEDLLOVERRIDES` で使う（`compat/`、MIT）。line-linux の 7 個に加えて `dxgi.dll` を足した。LINE の更新で検査対象が増えると「Security verification failed」が出る。そのときは Winbindex で原本を探し、`compat/sources.json` に足す。
- 1280x800 の Wine 仮想デスクトップで最大化した画面の座標で送信を操作する。送信先の取り違えを防ぐため、「トークを保存」ダイアログの既定ファイル名からトーク名を読んで照合する。隣に「通報」「グループ退会」があるので、`assets/save-chat.png` と画像で一致したときだけメニューを押す。
- LINE の表示言語は日本語にしている。
- `msvcp140_2` は LINE が同梱する原本を使う（`msvcp140_2=n,b`）。Wine の builtin には `__std_smf_cyl_bessel_i` が無く、トーク一覧を開いたときなどに LINE が落ちる。
- コンテナの再起動などで LINE が強制終了された直後は「Connecting to LINE...」のまま進まないことがある。60 秒たってもログイン画面もメイン画面も出なければ、一度だけ起動し直す。
- カラー絵文字のフォント（Noto Color Emoji）は入れない。ビットマップだけのフォントなので Wine の `GetOutlineTextMetricsW` が 0 を返し、LINE 同梱の Qt 6.6.3 の `QWindowsFontEngine::getCMap()` が書かれていないメモリを名前として読んで Qt6Core.dll で落ちる（🙏 などをフォールバックで描くとき。Qt の新しい版では直っている）。代わりにアウトラインの Symbola を入れる（LINE の画面の絵文字は白黒になる）。
- LINE が落ちるとログアウトするので、次の起動で自動ログインし直す。落ちる直前に貼った本文が下書き（`LINE.ini` の `chat_temp_*`）に残ると、そのトークを開くたび（起動時を含む）に落ち続けるので、起動前に下書きを消す。クラッシュダンプは `bin/current/.sentry-native/` に出る（次の起動で消える）。Wine の出力は `/data/wine.log`。
- ログイン画面とトーク欄を畳んだ形のウィンドウは位置が数 px ずれる。ロゴは範囲で探し、最大化ボタンは形を見分けて押す。
- クリップボードは Wine の中から直接読み書きする（`compat/wclip.c`、イメージのビルド時に mingw でビルドする）。X（xclip）経由だと Wine との同期が遅れ、古い中身が貼られたり読めたりする。

## 同期

1 分ごと（`LINE_SYNC_MINUTES`）に、常駐中の LINE がローカル DB に取り込んだ新着を、暗号化 DB を復号して SQLite に取り込む。LINE が止まっていれば起動し、`LINE_SYNC_WAIT` ミリ秒（既定 15000）待ってから取り込む。**トークを開かないので既読は付かない。**Wine 上の LINE は実際の入力がしばらく無いと新着を受け取らなくなるので、同期のたびにトーク一覧のタブを押して起こす。 取り込めるのは LINE のローカル DB にあるメッセージ（PC 版でログインして以降に受け取った分）で、それより古い履歴は入らない。

### 暗号化 DB の復号（`edb.js`・`edb/scanner.c`）

LINE のメッセージ DB（`…/Data/db/qw<hex>.edb`）は wxSQLite3 / sqlite3mc の AES-128-CBC（非 legacy scheme）で暗号化されている。ページ鍵は `MD5(masterKey‖page_LE‖"sAlT")`、IV は page から派生する。復号は node:crypto だけで行う（`edb.js`、WAL も適用する）。

マスターキーは LINE.ini からは出ないので、起動中の LINE.exe のメモリ（`/proc/<pid>/mem`）を、page 1 の既知平文で走査して探す（`edb/scanner.c`、OpenSSL）。見つけた鍵は `/data/edb-key`（0600）に保存する。鍵は再ログインするまで変わらないので、走査は初回とログインし直したときだけ走る。`ptrace_scope` が 0 であること（同じ uid で `/proc/<pid>/mem` を読めること）が前提。

### メッセージの対応付け

`_message`（本文・時刻・`_chatId`・`_from`）、`_chat`、`_groupChat`（グループ名）、`_contact`（`_targetProfileDetail` の `profileName`）、`_profile`（自分）から、トーク名と送信者名を解決する。重複は LINE の `_id` で見分ける。本文が無いメッセージ（画像・スタンプ等）は種別のラベルにする。

## 送信

トーク一覧の検索欄にトーク名を入れて先頭を開く。「トークを保存」ダイアログの既定ファイル名がトーク名と一致したときだけ送る（取り違え防止。コピーに失敗しても前の中身で通らないよう、先にクリップボードを空にする）。本文はクリップボード経由で貼り付け、入力欄の中身を読み直して本文と一致したときだけ送る。**画像添付**（`POST /api/chats/:id/image`、image/* の生バイト列）は、PNG にして `PNG` 形式でクリップボードに載せ、入力欄に貼り付けて送る（`CF_DIB` だと LINE は貼り付けない）。送った後はトークを閉じる（常駐中に開いたままだと、届いたメッセージに既読が付く）。最後に暗号化 DB を取り込み直して保存する。

自分のメモ（Keep メモ）は、LINE の画面と同じ「Keepメモ」という名前で持つ。

## 画面

LINE 風の吹き出しで表示する。自分は右寄せ（緑）、相手は左寄せ（白、アバター付き）。グループでは相手の名前を吹き出しの上に出す。日付の変わり目に区切りを入れる。`#c<トーク id>` でトークを直接開ける。

- **アバター・スタンプ**：LINE の公開 CDN から取って `/data/media` にキャッシュして中継する（`/api/avatar/*`、`/api/sticker/:id`）。外部先は `obs.line-scdn.net`（アバター）と `stickershop.line-scdn.net`（スタンプ）だけに限る。アバターの画像パスは人物・グループ・自分のプロフィールから取る。
- **リンク**：本文の URL はリンクにし、LINE と同じく最初のリンクだけ OGP のプレビューを下に出す（`GET /api/ogp?url=`、`/api/ogp/image?url=`）。LINE の DB にもプレビュー（`_message._urlPreview`）はあるが、PC 版の画面に表示したメッセージの分しか取られていないので、ゲートウェイがリンク先を取りに行く。内部アドレス（プライベート・ループバック・Tailscale）には、リダイレクト先も含めて行かない。結果は `/data/media` にキャッシュする。
- **画像・動画・ファイル**：実物を表示・再生・ダウンロードできる（`GET /api/media/:id`、`obs.js`）。本体は LINE の obs サーバに E2EE で置かれているので、`_setting` の obs トークンで `obs.line-apps.com` から取得し、メッセージごとの `keyMaterial` で復号して（HKDF-SHA256 → AES-256-CTR＋HMAC 検証。動画はチャンク HMAC）`/data/media` にキャッシュする。obs の鍵（oid/sid/keyMaterial）はクライアントや MCP には返さない（`media` フラグだけ）。サーバ側で期限切れ・削除された古いメディアは取得できない。方式は evex-dev/linejs を参考にした。ローカルの `.eimg`（暗号化サムネイル・静的鍵）は使わない。

## API

認証は無いので、前段の reverse proxy で自分のネットワーク（LAN・tailnet など）の中だけに制限する。POST は `Content-Type: application/json`。

| | |
|---|---|
| `GET /api/chats` | トーク一覧（最新メッセージ順） |
| `GET /api/chats/:id/messages?before=&limit=` | メッセージ（新しい順） |
| `POST /api/chats/:id/messages` `{text}` | 送信 |
| `POST /api/chats/:id/image`（本文 image/*） | 画像を添付して送信 |
| `POST /api/sync` | 今すぐ同期 |
| `GET /api/status` | LINE の起動状態、最終同期、エラー |
| `GET /api/screen` | LINE の画面（PNG） |
| `GET /api/avatar/person/:mid` / `GET /api/avatar/chat/:id` / `GET /api/sticker/:id` | アバター・スタンプ画像（CDN を中継・キャッシュ） |
| `GET /api/media/:id` | 受信した画像・動画・ファイルの実物（obs から取得して復号） |
| `POST /api/open` / `POST /api/login` / `POST /api/click` | 起動、ログイン、画面のクリック |

## MCP

Bearer トークン（初回起動時に作る）は `~/.local/share/line-gateway/mcp-token`。外の AI クライアントから使うなら、127.0.0.1:8794/line/mcp を Tailscale Funnel などで出す。ChatGPT の app は固定の Bearer ヘッダーを設定できないので、OpenAI の Secure MCP Tunnel（`tunnel-client` の `MCP_EXTRA_HEADERS` で Bearer を付ける）でつなぐ。

| ツール | 内容 |
|---|---|
| `list_chats` | トーク一覧。`unread` は LINE の DB の `_chat._unreadCount`（同期時点の未読数） |
| `read_chat` | 1 トークのメッセージ |
| `send_message` | テキストを送る |
| `send_image` | 画像（JPEG・PNG・GIF・WebP、20 MB まで）を送る。`image` は base64（data URL 可）か、ChatGPT の添付ファイル（`openai/fileParams`、`{download_url}`）。URL は https だけで、内部アドレス（プライベート・ループバック・Tailscale）には取りに行かない |
| `get_media` | 受信メディア。画像は長辺 1600px の JPEG で返す。動画・ファイルは MCP では中身を返せないので、Web UI の `/api/media/:id` のリンク（`LINE_DOMAIN` のドメイン。自分の端末で再生・ダウンロードできる）と長さ・サイズを返す |

自分が送ったメッセージの既読数（`_message._readCount`）は PC 版の DB では常に 0 なので取れない。動画・ファイルの送信はまだ無い。

## 使用技術

Wine（winehq-stable）、Xvfb、xdotool、ImageMagick、暗号化 DB とメディアの復号は node:crypto（`edb.js`・`obs.js`）、鍵の走査は OpenSSL（`edb/scanner.c`、別ステージでビルド）、Express、SQLite (node:sqlite)、公式 MCP SDK、Zod。テストは `npm test`。
