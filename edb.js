// LINE の暗号化 DB（wxSQLite3 / sqlite3mc の AES-128-CBC, 非 legacy scheme）を
// 復号して平文 SQLite を書き出す。鍵は edb-scan（LINE プロセスのメモリ走査）で得る。
import { createHash, createDecipheriv } from "node:crypto";
import { readFileSync, existsSync, writeFileSync, chmodSync, globSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dir, importAll } from "./store.js";

const exec = promisify(execFile);

const md5 = (buf) => createHash("md5").update(buf).digest();
const SALT = Buffer.from([0x73, 0x41, 0x6c, 0x54]); // "sAlT"

/** sqlite3mcGenerateInitialVector を移植。seed=page。 */
function pageIv(page) {
  const initkey = Buffer.alloc(16);
  let z = (page + 1) | 0;
  for (let j = 0; j < 4; j++) {
    const q = Math.trunc(z / 52774);
    z = 40692 * (z - 52774 * q) - 3791 * q;
    if (z < 0) z += 2147483399;
    initkey.writeInt32LE(z, 4 * j);
  }
  return md5(initkey);
}

/** pagekey = MD5(masterKey || page_LE32 || "sAlT") */
function pageKey(key, page) {
  const nkey = Buffer.alloc(16 + 4 + 4);
  key.copy(nkey, 0);
  nkey.writeUInt32LE(page >>> 0, 16);
  SALT.copy(nkey, 20);
  return md5(nkey);
}

// 無パディングの 1 回だけの AES-128-CBC 復号
function dec(key, page, buf) {
  const c = createDecipheriv("aes-128-cbc", pageKey(key, page), pageIv(page));
  c.setAutoPadding(false);
  return Buffer.concat([c.update(buf), c.final()]);
}

const MAGIC = Buffer.from("SQLite format 3\0", "latin1");

/** 1 ページを復号して書き戻す（decrypt.c の decrypt_page の移植）。 */
function decryptPage(key, p, page, PS) {
  if (p === 1) {
    const dbHeader = Buffer.from(page.subarray(16, 24)); // 平文で残る pagesize ヘッダ
    page.copy(page, 16, 8, 16); // disk[8..15] を 16..23 へ
    dec(key, 1, page.subarray(16, PS)).copy(page, 16);
    if (page.subarray(16, 24).equals(dbHeader)) MAGIC.copy(page, 0);
    return page.subarray(16, 24).equals(dbHeader); // 鍵が正しいか
  }
  dec(key, p, page.subarray(0, PS)).copy(page, 0);
  return true;
}

const be32 = (b, o) => b.readUInt32BE(o);

/** edb(+-wal) を復号した平文 SQLite の Buffer を返す。鍵が違えば null。 */
export function decrypt(edbPath, keyHex) {
  const key = Buffer.from(keyHex.trim(), "hex");
  if (key.length !== 16) throw Error("キーは 16 バイト(32 hex)");
  const buf = readFileSync(edbPath);
  let PS = buf.readUInt16BE(16);
  if (PS === 1) PS = 65536;
  if (PS < 512 || (PS & (PS - 1)) !== 0) PS = 4096;
  const npages = Math.floor(buf.length / PS);
  for (let p = 1; p <= npages; p++) {
    const ok = decryptPage(key, p, buf.subarray((p - 1) * PS, p * PS), PS);
    if (p === 1 && !ok) return null; // 鍵が違う
  }
  let out = buf;
  let maxpage = npages;

  // WAL を適用（最新の有効フレームを各ページに上書き）
  const walPath = edbPath + "-wal";
  if (existsSync(walPath)) {
    const wb = readFileSync(walPath);
    if (wb.length >= 32) {
      const s1 = be32(wb, 16), s2 = be32(wb, 20);
      const frameSz = 24 + PS;
      const nf = Math.floor((wb.length - 32) / frameSz);
      // コミット済みのフレームだけ当てる（LINE が書いている途中のトランザクションは捨てる）
      let pending = [];
      for (let i = 0; i < nf; i++) {
        const fr = wb.subarray(32 + i * frameSz);
        const pg = be32(fr, 0);
        if (be32(fr, 8) !== s1 || be32(fr, 12) !== s2 || pg < 1) break; // ここから先は古い/無効フレーム
        pending.push(fr);
        if (be32(fr, 4) === 0) continue; // コミットフレームでない
        for (const f of pending) {
          const p = be32(f, 0);
          const page = Buffer.from(f.subarray(24, 24 + PS));
          decryptPage(key, p, page, PS);
          if (p > maxpage) {
            const grown = Buffer.alloc(p * PS);
            out.copy(grown);
            out = grown;
            maxpage = p;
          }
          page.copy(out, (p - 1) * PS);
        }
        pending = [];
      }
    }
  }
  return out.subarray(0, maxpage * PS);
}

// ---- 鍵の取得と取り込み -------------------------------------------------

const keyFile = join(dir, "edb-key");
const prefix = join(dir, "wine");
const dbDir = join(prefix, "drive_c/users/line/AppData/Local/LINE/Data/db");

/** メッセージの暗号化 DB（qw<hex>.edb）のパス。album_ 等の別 DB は除く。見つからなければ null。 */
export function edbPath() {
  return globSync(join(dbDir, "qw*.edb")).find((p) => /\/qw[0-9a-f]+\.edb$/.test(p)) ?? null;
}

/** LINE.exe のメモリを走査してマスターキーを得て 0600 で保存する。LINE が起動中である必要がある。 */
export async function findKey() {
  const edb = edbPath();
  if (!edb) throw Error("暗号化 DB が見つからない。先に LINE を起動する");
  const { stdout } = await exec("sh", ["-c", `edb-scan ${JSON.stringify(edb)} < /proc/$(pgrep -f LINE.exe | head -1)/mem`], {
    maxBuffer: 1 << 20,
  });
  const key = stdout.trim();
  if (!/^[0-9a-f]{32}$/.test(key)) throw Error("キーが見つからない。LINE に再ログインが必要かもしれない");
  writeFileSync(keyFile, key, { mode: 0o600 });
  chmodSync(keyFile, 0o600);
  return key;
}

const LABEL = { 1: "[画像]", 2: "[動画]", 3: "[音声]", 6: "[位置情報]", 7: "[スタンプ]", 13: "[連絡先]", 14: "[ファイル]", 16: "[通話]", 18: "[通話]" };

const parse = (s) => { try { return JSON.parse(s || "{}"); } catch { return {}; } };

const MEDIA = { 1: "image", 2: "video", 14: "file" };

/** メッセージの表示用テキストと付加情報（メディア種別・取得情報・スタンプ ID など）を返す。 */
function content(ct, text, md, ci) {
  if (ct === 0) return { text, meta: null };
  const m = parse(md), c = parse(ci);
  if (ct === 7) return { text: m.STKTXT || "[スタンプ]", meta: JSON.stringify({ sticker: m.STKID }) };
  const media = MEDIA[ct];
  if (media) {
    const meta = { media, name: c.fileName, size: m.FILE_SIZE, duration: m.DURATION };
    const key = m.keyMaterial || c.keyMaterial;
    // E2EE なら obs から原本を取れる。鍵が無い古いメッセージはラベルだけ
    if (m.OID && m.SID && key) Object.assign(meta, { oid: m.OID, sid: m.SID, key });
    return { text: text || LABEL[ct], meta: JSON.stringify(meta) };
  }
  return { text: text || LABEL[ct] || `[種別${ct}]`, meta: null };
}

/** 平文 SQLite からメッセージ・トーク・人物（アバター）を取り込み、増えた件数を返す。 */
function importPlain(buf) {
  const tmp = join(dir, "edb-plain.sqlite");
  writeFileSync(tmp, buf, { mode: 0o600 });
  const db = new DatabaseSync(tmp, { readOnly: true });
  try {
    const prof = db.prepare("SELECT _mid m, _displayName n, _picturePath p FROM _profile LIMIT 1").get() || {};
    const me = prof.m;
    const myName = prof.n || "自分";

    // メディア取得に使う obs トークンを保存する（_setting.obsTokenGeneral.token、都度更新される）
    try {
      const token = JSON.parse(db.prepare("SELECT _value v FROM _setting WHERE _key='setting'").get().v).obsTokenGeneral?.token;
      if (token) writeFileSync(join(dir, "obs-token"), token, { mode: 0o600 });
    } catch {}

    const people = [];
    const person = new Map(); // mid -> {name, avatar}
    if (me) { const self = { name: myName, avatar: prof.p || null }; person.set(me, self); people.push({ mid: me, ...self }); }
    for (const r of db.prepare("SELECT _mid m, _displayName dn, _targetProfileDetail d FROM _contact").all()) {
      const d = parse(r.d);
      const name = r.dn || d.profileName || null;
      const avatar = d.picturePath || null;
      person.set(r.m, { name, avatar });
      people.push({ mid: r.m, name, avatar });
    }

    const group = new Map(db.prepare("SELECT _chatMid m, _chatName n, _picturePath p FROM _groupChat").all().map((r) => [r.m, { name: r.n, avatar: r.p }]));
    const chatInfo = (mid) => {
      if (group.has(mid)) return { name: group.get(mid).name || mid, avatar: group.get(mid).avatar, kind: "group" };
      if (mid === me) return { name: "Keepメモ", avatar: prof.p, kind: "self" };
      const p = person.get(mid);
      return { name: p?.name || mid, avatar: p?.avatar, kind: mid[0] === "u" ? "user" : "room" };
    };

    const unread = new Map(db.prepare("SELECT _id i, _unreadCount u FROM _chat").all().map((r) => [r.i, r.u ?? 0]));
    // 既読：_chat._memberHistory に相手ごとの「どこまで読んだか」（type 55 = NOTIFIED_READ_MESSAGE、param3 = 読んだ最後のメッセージ _id）がある。
    // 自分のメッセージの既読数 = その _id 以上まで読んだ相手の数。グループは今のメンバー（_groupChat._extra の memberMids）だけ数える
    const members = new Map(db.prepare("SELECT _chatMid m, _extra x FROM _groupChat").all().map((r) => [r.m, parse(r.x).groupExtra?.memberMids]));
    const readUpTo = new Map(); // chat -> [読んだ最後の _id (BigInt)]
    for (const r of db.prepare("SELECT _id i, _memberHistory h FROM _chat WHERE _memberHistory <> ''").all()) {
      const ups = [];
      for (const [mid, events] of Object.entries(parse(r.h))) {
        if (mid === me || (members.get(r.i) && !(mid in members.get(r.i)))) continue;
        let up = -1n;
        for (const e of Array.isArray(events) ? events : []) if (e.type === 55 && /^\d+$/.test(e.param3 ?? "")) up = BigInt(e.param3) > up ? BigInt(e.param3) : up;
        if (up >= 0n) ups.push(up);
      }
      readUpTo.set(r.i, ups);
    }
    const readBy = (chat, id) => (/^\d+$/.test(id) ? (readUpTo.get(chat) ?? []).filter((up) => up >= BigInt(id)).length : 0);
    const chats = new Map();
    const messages = [];
    for (const m of db.prepare("SELECT _from f, _chatId c, _createdTime t, _text x, _contentType ct, _contentMetadata md, _contentInfo ci, _id id FROM _message").all()) {
      const info = chatInfo(m.c);
      if (!chats.has(info.name)) chats.set(info.name, { name: info.name, avatar: info.avatar, kind: info.kind, unread: unread.get(m.c) ?? 0 });
      const mine = m.f === "" || m.f === me;
      const { text, meta } = content(m.ct, m.x, m.md, m.ci);
      if (!text) continue;
      messages.push({
        chat: info.name,
        at: new Date(Number(m.t)).toLocaleString("sv-SE", { timeZone: "Asia/Tokyo" }).replace(" ", "T"),
        sender: mine ? myName : person.get(m.f)?.name || m.f,
        senderId: mine ? null : m.f,
        mine,
        ctype: m.ct,
        text,
        meta,
        key: m.id,
        read: mine && m.c !== me ? readBy(m.c, String(m.id)) : null,
      });
    }
    return importAll({ chats: [...chats.values()], people, messages });
  } finally {
    db.close();
  }
}

/** 暗号化 DB（+WAL）を復号して取り込む。鍵が無ければ findKey で取得する。 */
export async function importCurrent() {
  const edb = edbPath();
  if (!edb) throw Error("暗号化 DB が見つからない");
  let key = existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() : await findKey();
  let out = decrypt(edb, key);
  if (!out) {
    // 再ログインで鍵が変わった可能性。取り直して再試行
    key = await findKey();
    out = decrypt(edb, key);
    if (!out) throw Error("復号に失敗した");
  }
  return importPlain(out);
}
