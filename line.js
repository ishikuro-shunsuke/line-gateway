// 公式 Windows 版 LINE を Xvfb の上で起動し、xdotool で操作する。座標は 1280x800 の Wine 仮想デスクトップで最大化した画面のもの
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync, openSync, closeSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { dir } from "./store.js";

const exec = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const app = new URL(".", import.meta.url).pathname;
const prefix = join(dir, "wine");
const lineDir = join(prefix, "drive_c/users/line/AppData/Local/LINE");
const exportDir = join(dir, "export");
const env = {
  ...process.env,
  DISPLAY: ":99",
  WINEPREFIX: prefix,
  WINEARCH: "win64",
  WINEDEBUG: "-all",
  QT_QPA_PLATFORM: "windows",
};
const NAVY = "202A43"; // サイドバーの色。メイン画面が出ているかの判定に使う
const SIDEBAR = [NAVY, "2A334A"]; // 最大化していないメイン画面のサイドバー（トーク欄を畳んだ形は 2A334A）
const DIALOG = "808080"; // Wine の保存ダイアログのタイトルバー
const LOGO = "07B53B"; // ログイン画面中央の LINE ロゴ（緑）。ログイン画面が描画済みかの判定に使う

const run = (cmd, args, opts = {}) => exec(cmd, args, { env, maxBuffer: 1 << 26, ...opts });
const x = (...args) => run("xdotool", args.map(String));
const click = (px, py) => x("mousemove", px, py, "click", 1);

async function pixel(px, py) {
  // -depth 8 を付けないと ImageMagick(Q16) が 16bit hex（RRRRGGGGBBBB）を返し slice がずれる
  const { stdout } = await run("import", ["-window", "root", "-crop", `1x1+${px}+${py}`, "+repage", "-depth", "8", "-format", "%[hex:p{0,0}]", "info:"]);
  return stdout.trim().slice(0, 6);
}

/** region 内で template に一番近い位置。score は 0（一致）〜1。 */
async function find(template, [rx, ry, rw, rh]) {
  const shot = join(exportDir, "region.png");
  await run("import", ["-window", "root", "-crop", `${rw}x${rh}+${rx}+${ry}`, "+repage", shot]);
  const r = await run("compare", ["-metric", "RMSE", "-dissimilarity-threshold", "1", "-subimage-search", shot, template, "null:"]).catch((e) => e);
  const m = /\(([\d.e-]+)\) @ (\d+),(\d+)/.exec(r.stderr || "");
  if (!m) throw Error("compare failed: " + (r.stderr || r.message));
  return { score: Number(m[1]), x: rx + Number(m[2]), y: ry + Number(m[3]) };
}

// クリップボードは Wine の中から直接読み書きする（compat/wclip.c）。X（xclip）経由だと Wine との同期が遅れ、
// 照合で ctrl+c したファイル名が本文として貼られたり、照合が前の中身を読んで素通りしたりした
function wclip(mode, input) {
  return new Promise((resolve, reject) => {
    const p = spawn("wine", ["/usr/local/lib/wclip.exe", mode], { env, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    p.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    p.on("error", reject).on("exit", (c) => (c ? reject(Error(`wclip ${mode} ${c}`)) : resolve(out)));
    p.stdin.end(input);
  });
}
const setClipboard = (text) => wclip("text", text);
const getClipboard = () => wclip("get");
/** PNG ファイルをクリップボードに載せる。 */
const setImageClipboard = (path) => wclip("png", readFileSync(path));

let xvfb = null;
export const status = { running: false, busy: null, lastSync: null, error: null };

export async function running() {
  return run("pgrep", ["-f", "LINE.exe"]).then(() => true, () => false);
}

/** Xvfb と LINE を起動する。メイン画面は待たない（ログイン画面のこともある）。 */
export async function boot() {
  if (!xvfb || xvfb.exitCode !== null) {
    // docker compose restart では /tmp が残る。前回のロックとソケットがあると Xvfb が起動しない
    rmSync("/tmp/.X99-lock", { force: true });
    rmSync("/tmp/.X11-unix/X99", { force: true });
    xvfb = spawn("Xvfb", [":99", "-screen", "0", "1280x800x24", "-nolisten", "tcp"], { stdio: "ignore" });
    for (let i = 0; i < 50 && (await run("xdpyinfo", []).then(() => false, () => true)); i++) await sleep(100);
  }
  if (await running()) return;
  const overrides = (await run("python3", [join(app, "compat/runtime.py"), "overrides"])).stdout.trim();
  env.WINEDLLOVERRIDES = overrides;
  // LINE が検査する system32 の DLL を Microsoft の原本に戻す（Wine の更新で上書きされるため毎回）
  await run("python3", [join(app, "compat/runtime.py"), "apply", "--runtime", join(dir, "runtime")]);
  const ini = join(lineDir, "Data/LINE.ini");
  if (existsSync(ini)) {
    // PC 版を使っている間はスマホに通知しない、を切る。同期のたびに起動するため
    // 下書き（chat_temp_*）も消す。LINE が貼り付けた本文の描画中に落ちると下書きが残り、そのトークを開くたび（起動時を含む）に落ち続ける
    writeFileSync(ini, readFileSync(ini, "utf8").replaceAll("disabled_mobile_alarm_while_using_pc=true", "disabled_mobile_alarm_while_using_pc=false")
      .replace(/^.*\\chat_temp_(msg|reply|editing)_.*\r?\n/gm, ""));
  }
  // LINE が落ちたときの理由（unimplemented function、Unhandled exception など）を残す。起動のたびに上書きする
  const log = openSync(join(dir, "wine.log"), "w", 0o600);
  spawn("wine", ["explorer", "/desktop=line,1280x800", join(lineDir, "bin/LineLauncher.exe")], { env, stdio: ["ignore", log, log], detached: true }).unref();
  closeSync(log);
  status.running = true;
}

/** 先頭の LINE ウィンドウを activate して左上に置く。WM が無いと描画されず黒いままなので毎回呼ぶ。 */
async function settle() {
  const wid = (await run("xdotool", ["search", "--name", "^LINE$"]).catch(() => ({ stdout: "" }))).stdout.trim().split(/\s+/).at(-1);
  if (!wid) return;
  // WM が無いので windowactivate は失敗する。キーボードのフォーカスは windowfocus で LINE に移す（トレイなどに取られると貼り付けが効かない）
  await run("xdotool", ["windowfocus", "--sync", wid]).catch(() => {});
  await run("xdotool", ["windowraise", wid, "windowmove", wid, "0", "0"]).catch(() => {});
}

const credsFile = join(dir, "line-login");
/** 保存済みのログイン情報（{email,password}）。無ければ null。 */
function loadCreds() {
  try {
    return JSON.parse(readFileSync(credsFile, "utf8"));
  } catch {
    return null;
  }
}
/** 見えている LINE のウィンドウの位置と大きさ。無ければ null。
 * xdotool getwindowgeometry は Wine の仮想デスクトップの下だと位置を倍にして返すので xwininfo で測る。 */
async function lineWindow() {
  const wid = (await run("xdotool", ["search", "--onlyvisible", "--name", "^LINE$"]).catch(() => ({ stdout: "" }))).stdout.trim().split(/\s+/).at(-1);
  if (!wid) return null;
  const { stdout } = await run("xwininfo", ["-id", wid]);
  const n = (k) => Number(new RegExp(k + ":\\s+(-?\\d+)").exec(stdout)[1]);
  return { x: n("Absolute upper-left X"), y: n("Absolute upper-left Y"), w: n("Width"), h: n("Height") };
}

/** ログイン情報を 0600 で保存する。自動ログインに使う。 */
export function saveCreds(email, password) {
  writeFileSync(credsFile, JSON.stringify({ email, password }), { mode: 0o600 });
  loginFailures = 0;
}

/** ログイン画面にメールとパスワードを入れて送る（boot・settle 済み前提）。 */
/** パスワード欄に文字が入っているか（空=白 252 / 入力済み=暗い 209、しきい値 235）。 */
async function pwFilled() {
  const { stdout } = await run("import", ["-window", "root", "-crop", "150x18+415+375", "+repage", "-resize", "1x1", "-format", "%[fx:int(mean*255)]", "info:"]);
  return Number(stdout.trim()) < 235;
}

/** ログイン画面に赤いエラー文（メール/パスワード誤り）が出ているか（白=r-g≈0 / 赤字=15、しきい値 7）。 */
async function loginRejected() {
  const { stdout } = await run("import", ["-window", "root", "-crop", "300x26+388+507", "+repage", "-resize", "1x1", "-format", "%[fx:int((mean.r-mean.g)*255)]", "info:"]);
  return Number(stdout.trim()) > 7;
}

/** ログイン画面の LINE ロゴが描画済みか。ウィンドウの位置が数 px ずれるので、ロゴのあたりの範囲にロゴの緑があるかで見る。 */
async function logoShown() {
  const { stdout } = await run("convert", ["x:root", "-crop", "140x30+455+257", "+repage", "-fuzz", "8%", "-fill", "black", "+opaque", "#" + LOGO, "-format", "%[fx:mean.g]", "info:"]);
  return Number(stdout.trim()) > 0.05;
}

async function typeLogin(email, password) {
  // ログイン画面は Wine 仮想デスクトップ(1280x800)の中央に出る。windowmove では動かせないので中央の絶対座標で操作する。
  // 起動直後は UI が未反応でクリックが落ちるので、入力が反映されるまで数回試す
  await settle();
  for (let i = 0; i < 6; i++) {
    // xdotool type は記号をキーボードレイアウト依存で打ち損ねるので、貼り付けで正確に入れる
    await setClipboard(email);
    await click(529, 341); // メール欄（中央）
    await x("key", "ctrl+a");
    await x("key", "ctrl+v");
    await setClipboard(password);
    await click(529, 383); // パスワード欄（中央）
    await x("key", "ctrl+a");
    await x("key", "ctrl+v");
    await sleep(500);
    if (await pwFilled()) break;
    await sleep(1000); // まだ描画中。待って入れ直す
  }
  await setClipboard(""); // クリップボードにパスワードを残さない
  await x("key", "Return");
}

// 続けて失敗した自動ログインの回数。2 回で止め、ログイン情報を保存し直すまで試さない（アカウントのロックを避ける）
let loginFailures = 0;

/** LINE を起動し、最大化したメイン画面を待つ。ログイン画面なら保存済みの情報で自動ログインする。 */
async function start() {
  await boot();
  await settle();
  if ((await pixel(10, 600)) === NAVY) return;
  if (loginFailures >= 2) throw Error("自動ログインに 2 回続けて失敗したので止めている。ログイン情報を保存し直す");
  const creds = loadCreds();
  let submitted = false;
  try {
    await waitMain();
    loginFailures = 0;
  } catch (e) {
    if (submitted) loginFailures++;
    throw e;
  }

  async function waitMain() {
    // 自動ログイン（スマホでの本人確認を待つ）を見込んで長めに待つ
    for (let i = 0; i < (creds ? 180 : 90); i++) {
      await settle();
      if ((await pixel(10, 600)) === NAVY) return; // 既に最大化済み（自動ログイン成功を含む）
      const win = await lineWindow();
      if (!win) {
        // LINE の自動ログインで起動したときはウィンドウを出さずトレイに入ることがある。トレイのアイコンをダブルクリックして出す
        if (i % 15 === 14) await x("mousemove", 13, 39, "click", "--repeat", 2, "--delay", 120, 1);
      } else if (SIDEBAR.includes(await pixel(win.x + 20, win.y + win.h - 100))) {
        // 最大化していないメイン画面。位置と大きさは前回の形（トーク欄を畳んだ形など）で変わるので、最大化ボタンは右上からの位置で押す
        await click(win.x + win.w - 41, win.y + 23);
        await sleep(2000);
        await settle();
        if ((await pixel(10, 600)) === NAVY) return;
      } else if (creds && !submitted && (await logoShown())) {
        // ログイン画面が描画された。保存済みの情報で一度だけ自動ログインする（起動途中の空振りを避ける）
        await typeLogin(creds.email, creds.password).catch(() => {});
        submitted = true;
      } else if (submitted && (await loginRejected())) {
        throw Error("ログインを拒否された。メールかパスワードが違う。正しいパスワードを再保存して試す");
      } else if (i === 60 && !submitted) {
        // コンテナの再起動などで LINE が強制終了された直後は「Connecting to LINE...」のまま進まない。一度だけ起動し直す
        await run("wineserver", ["-k"]).catch(() => {});
        await sleep(2000);
        await boot();
      }
      await sleep(1000);
    }
    throw Error(creds ? "自動ログインに失敗した。スマホでの本人確認が要るか、情報が違うかもしれない" : "LINE のメイン画面が出ない。ログイン情報を保存する");
  }
}

let chain = Promise.resolve();
/** LINE の操作は 1 つずつ。LINE は止めずに常駐させる（起動のたびにログインし直さないため）。 */
function exclusive(name, fn) {
  const p = chain.then(async () => {
    status.busy = name;
    try {
      const r = await fn();
      status.error = null;
      return r;
    } catch (e) {
      status.error = `${name}: ${e.message}`;
      throw e;
    } finally {
      status.busy = null;
    }
  });
  chain = p.catch(() => {});
  return p;
}

/** 開いているトークを「トークを保存」で書き出し、{name, raw} を返す。 */
async function exportCurrent() {
  mkdirSync(exportDir, { recursive: true });
  const file = join(exportDir, "chat.txt");
  rmSync(file, { force: true });
  let hit;
  for (let i = 0; i < 2 && !(hit?.score < 0.05); i++) {
    await click(1259, 81); // ︙ メニュー。開いた直後の 1 回目は効かないことがある
    await sleep(1000);
    hit = await find(join(app, "assets/save-chat.png"), [880, 60, 400, 400]);
  }
  // メニューには「通報」「グループ退会」もあるので、一致しなければ何も押さない
  if (!(hit.score < 0.05)) {
    await x("key", "Escape");
    throw Error("メニューに「トークを保存」が見つからない");
  }
  await click(hit.x + 42, hit.y + 9);
  for (let i = 0; i < 30 && (await pixel(300, 15)) !== DIALOG; i++) await sleep(200);
  if ((await pixel(300, 15)) !== DIALOG) throw Error("保存ダイアログが開かない");
  await click(450, 476); // ファイル名欄。既定値は [LINE]<トーク名>.txt
  await setClipboard(""); // コピーに失敗したとき前の中身で照合が通らないよう空にしておく
  await x("key", "ctrl+a", "ctrl+c");
  await sleep(500);
  const name = (await getClipboard()).replace(/^\[LINE\]/, "").replace(/\.txt$/, "");
  await x("key", "ctrl+a");
  await x("type", "Z:" + file.replaceAll("/", "\\"));
  await x("key", "Return");
  for (let i = 0; i < 50 && !existsSync(file); i++) await sleep(100);
  if (!existsSync(file)) throw Error("書き出したファイルが無い");
  await sleep(300);
  return { name, raw: readFileSync(file, "utf8") };
}

/** トークのヘッダーの空いている所をクリックして Escape で閉じる。常駐中にトークを開いたままだと、届いたメッセージに既読が付く。 */
const leaveChat = async () => {
  await click(800, 81);
  await x("key", "Escape"); // 検索欄に文字が残っていると 1 回目はそれを消すだけ
  await sleep(300);
  await x("key", "Escape");
  await sleep(500);
};

const openChats = async () => {
  await click(31, 106);
  await sleep(1000);
};

const syncWait = Number(process.env.LINE_SYNC_WAIT || 15000);

/** 常駐中の LINE が受け取った新着を、暗号化 DB を復号して取り込む（トークは開かないので既読は付かない）。 */
export function sync(importCurrent) {
  return exclusive("sync", async () => {
    const fresh = !(await running());
    await start(); // 止まっていればメイン画面まで起動する → サーバに接続して新着をローカル DB に取り込む
    if (fresh) await sleep(syncWait);
    // Wine の LINE は実際の入力がしばらく無いと新着を受け取らなくなる（windowfocus では起きない）。
    // トーク一覧のタブを押して起こす。追いついた分は次の同期で入る
    else await openChats();
    const added = await importCurrent();
    status.lastSync = Date.now();
    return { added };
  });
}

/** 貼り付けたあとに LINE が落ちていたら、送っていないことと理由を返す。 */
async function assertAlive() {
  if (await running()) return;
  status.running = false;
  throw Error("貼り付けた途中で LINE が落ちた。送っていない（LINE は次の同期で起動し直す）");
}

/** 名前で検索してトークを開き、取り違え防止にトーク名を照合する。合わなければ投げる。 */
async function openByName(chatName) {
  // 貼り付けが効かずに絞り込み前の先頭を開いたことがあるので、検索欄を読み直して合うまで貼り直す。
  // メイン画面がトレイに入っている・フォーカスを取られていると毎回空になるので、貼り直す前に start() で出し直す
  let typed;
  for (let i = 0; i < 3 && typed !== chatName; i++) {
    await start();
    await openChats();
    await setClipboard(chatName);
    await click(200, 82);
    await x("key", "ctrl+a", "ctrl+v");
    await sleep(500 + i * 500);
    await setClipboard("");
    await x("key", "ctrl+a", "ctrl+c");
    await sleep(300);
    typed = await getClipboard();
  }
  if (typed !== chatName) throw Error(`検索欄に「${chatName}」を入れられなかった（検索欄「${typed}」）。送っていない`);
  await sleep(1500);
  await click(220, 157); // 検索結果の先頭
  await sleep(1500);
  const before = await exportCurrent(); // 既定ファイル名からトーク名を読んで照合する
  if (before.name !== chatName) throw Error(`開いたトークが「${before.name}」だったので送らなかった`);
}

/** 名前で検索したトークに text を送る。送信後に DB から取り込む。 */
export function send(chatName, text, importCurrent) {
  // LINE の入力欄は NBSP（U+A0、Mac の絵文字入力などで入る）を普通の空白にするので、先にそろえる
  text = text.replaceAll("\u00a0", " ");
  return exclusive("send", async () => {
    await openByName(chatName);
    // 入力欄の中身を読み直し、本文と一致したときだけ送る。
    // 開いた直後は貼り付けが効かず空のことがあるので、空なら貼り直す（空でなく違うときは送らない）
    let typed = "";
    for (let i = 0; i < 3 && !typed; i++) {
      await setClipboard(text);
      await click(800, 710);
      await x("key", "ctrl+a", "ctrl+v");
      await sleep(500 + i * 500);
      await setClipboard("");
      await x("key", "ctrl+a", "ctrl+c");
      await sleep(300);
      // 読み直すと改行が \r\r\n になるので \r は比べない
      typed = (await getClipboard()).replaceAll("\r", "");
    }
    await assertAlive();
    if (typed !== text.replaceAll("\r", "")) {
      await x("key", "ctrl+a", "Delete");
      await leaveChat();
      // どこが違ったかを返す（最初に食い違う位置の前後と、その文字のコードポイント）
      const want = [...text.replaceAll("\r", "")], got = [...typed];
      let k = 0;
      while (k < want.length && want[k] === got[k]) k++;
      const cp = (c) => (c === undefined ? "なし" : "U+" + c.codePointAt(0).toString(16).toUpperCase());
      throw Error(`入力欄の中身が本文と違ったので送らなかった（${k + 1} 文字目：本文 ${cp(want[k])}／入力欄 ${cp(got[k])}、長さ ${want.length}／${got.length}、入力欄「${got.slice(Math.max(0, k - 5), k + 5).join("")}」）`);
    }
    await x("key", "End", "Return");
    await sleep(2000);
    await leaveChat();
    return { added: await importCurrent() };
  });
}

/** LINE でトークを開いて閉じ、既読を付ける。PC 版には既読だけを付ける手段が無いので、開くしかない。 */
export function markRead(chatName, importCurrent) {
  return exclusive("read", async () => {
    await openByName(chatName);
    await sleep(1000);
    await leaveChat();
    return { added: await importCurrent() };
  });
}

/** 画像ファイルをトークに送る。クリップボードに画像を載せて入力欄に貼り付けて送る。 */
export function sendImage(chatName, imagePath, importCurrent) {
  return exclusive("send", async () => {
    await openByName(chatName);
    const png = join(exportDir, "paste.png");
    await run("convert", [imagePath + "[0]", png]); // どの形式でも PNG にして貼り付ける
    await setImageClipboard(png);
    await click(800, 710); // 入力欄
    await x("key", "ctrl+v");
    await sleep(3000); // 添付のプレビューが出るのを待つ
    await assertAlive();
    await x("key", "Return"); // 送信
    await sleep(3000);
    rmSync(png, { force: true });
    await leaveChat();
    return { added: await importCurrent() };
  });
}

/** ログイン情報を保存して自動ログインを試す。以後の同期・送信でも使い回す。 */
export function login(email, password) {
  saveCreds(email, password); // ユーザー許可済み。0600 で /data に保存して自動ログインに使う
  return exclusive("login", async () => {
    await boot();
    await sleep(2000);
    await typeLogin(email, password);
  });
}

/** 画面の座標をクリックする。想定外のダイアログを画面から閉じるため。 */
export const clickAt = (px, py) => exclusive("click", () => click(px, py));

/** 画面全体の PNG。Xvfb が止まっていれば null。 */
export async function screen() {
  if (!xvfb || xvfb.exitCode !== null) return null;
  return (await run("import", ["-window", "root", "png:-"], { encoding: "buffer" })).stdout;
}

/** ログイン画面や状態を確かめるために LINE を起動しておく。 */
export const open = () => exclusive("open", boot);
