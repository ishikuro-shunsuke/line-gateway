import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";

process.umask(0o077);
export const dir =
  process.env.LINE_DATA || join(homedir(), ".local/share/line-gateway");
mkdirSync(dir, { recursive: true, mode: 0o700 });
export const db = new DatabaseSync(join(dir, "line.sqlite"));
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS chats(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, synced INTEGER, avatar TEXT, kind TEXT);
CREATE TABLE IF NOT EXISTS people(mid TEXT PRIMARY KEY, name TEXT, avatar TEXT);
CREATE TABLE IF NOT EXISTS messages(
 id INTEGER PRIMARY KEY, chat INTEGER NOT NULL REFERENCES chats, at TEXT NOT NULL,
 sender TEXT, sender_id TEXT, mine INTEGER NOT NULL DEFAULT 0,
 ctype INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL, meta TEXT, key TEXT NOT NULL UNIQUE);
CREATE INDEX IF NOT EXISTS messages_chat ON messages(chat, at, id);`);
if (!db.prepare("SELECT 1 FROM pragma_table_info('chats') WHERE name='unread'").get()) db.exec("ALTER TABLE chats ADD COLUMN unread INTEGER");
// 自分のメッセージを読んだ相手の数（1:1 は 0/1）。同期のたびに更新する
if (!db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name='read'").get()) db.exec("ALTER TABLE messages ADD COLUMN read INTEGER");

/** 最後に取り込みで何か変わった（新着・既読数・未読数）時刻。画面はこれが変わったら読み直す */
export let lastChange = null;

/** 取り込み。{chats:[{name,avatar,kind,unread}], people:[{mid,name,avatar}], messages:[{chat,at,sender,senderId,mine,ctype,text,meta,key,read}]}。増えたメッセージ数を返す。 */
export function importAll({ chats = [], people = [], messages = [] }) {
  // null で既存の avatar/kind/name を上書きしない（メッセージ経由の暗黙作成で消さないため）
  const upChat = db.prepare(
    "INSERT INTO chats(name,avatar,kind,unread) VALUES(?,?,?,?) ON CONFLICT(name) DO UPDATE SET avatar=COALESCE(excluded.avatar, chats.avatar), kind=COALESCE(excluded.kind, chats.kind), unread=COALESCE(excluded.unread, chats.unread) RETURNING id",
  );
  const upPerson = db.prepare(
    "INSERT INTO people(mid,name,avatar) VALUES(?,?,?) ON CONFLICT(mid) DO UPDATE SET name=COALESCE(excluded.name, people.name), avatar=COALESCE(excluded.avatar, people.avatar)",
  );
  const insert = db.prepare(
    "INSERT INTO messages(chat,at,sender,sender_id,mine,ctype,text,meta,key,read) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(key) DO NOTHING",
  );
  const setRead = db.prepare("UPDATE messages SET read=? WHERE key=? AND read IS NOT ?");
  const touch = db.prepare("UPDATE chats SET synced=? WHERE id=?");
  const unreadOf = db.prepare("SELECT unread FROM chats WHERE name=?");
  const now = Date.now();
  const ids = new Map();
  let added = 0, changed = 0, oldest = null;
  db.exec("BEGIN");
  try {
    for (const c of chats) {
      if (c.unread != null && unreadOf.get(c.name)?.unread !== c.unread) changed++;
      ids.set(c.name, upChat.get(c.name, c.avatar ?? null, c.kind ?? null, c.unread ?? null).id);
    }
    for (const p of people) upPerson.run(p.mid, p.name ?? null, p.avatar ?? null);
    for (const m of messages) {
      let id = ids.get(m.chat);
      if (id === undefined) {
        id = upChat.get(m.chat, null, null, null).id;
        ids.set(m.chat, id);
      }
      const n = insert.run(id, m.at, m.sender ?? null, m.senderId ?? null, m.mine ? 1 : 0, m.ctype ?? 0, m.text, m.meta ?? null, m.key, m.read ?? null).changes;
      added += Number(n);
      if (n && !m.mine && (!oldest || m.at < oldest)) oldest = m.at;
      if (!n && m.read != null) changed += Number(setRead.run(m.read, m.key, m.read).changes);
      if (n) touch.run(now, id);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  if (added || changed) lastChange = now;
  // 届いてから取り込むまでの遅れを残す（LINE 側が受け取っていなかったのか、取り込みが遅れたのかを後で見分ける）
  if (oldest) console.log(`import: +${added}, oldest new incoming ${oldest} (${Math.round((now - new Date(oldest)) / 60000)} min ago)`);
  return added;
}

export function listChats() {
  return db
    .prepare(
      `SELECT c.id, c.name, c.synced, c.avatar, c.kind, c.unread, m.at AS lastAt, m.sender AS lastSender, m.text AS lastText, m.ctype AS lastType
       FROM chats c LEFT JOIN messages m ON m.id = (SELECT id FROM messages WHERE chat=c.id ORDER BY at DESC, id DESC LIMIT 1)
       ORDER BY lastAt IS NULL, lastAt DESC`,
    )
    .all();
}

export function chatById(id) {
  return db.prepare("SELECT id, name, synced, avatar, kind FROM chats WHERE id=?").get(id);
}

/** mid から avatar を引く（アバター画像の中継用）。 */
export function avatarOf(mid) {
  return db.prepare("SELECT avatar FROM people WHERE mid=?").get(mid)?.avatar ?? null;
}

/** メディア取得用に 1 件のメッセージ（key=LINE の _id, ctype, meta）を引く。 */
export function messageById(id) {
  return db.prepare("SELECT id, key, ctype, meta FROM messages WHERE id=?").get(id);
}

// クライアント・MCP に返す前に、obs の取得情報（oid/sid/key は秘密）を落として media フラグだけ残す
function safeMeta(s) {
  if (!s) return null;
  const m = JSON.parse(s);
  const { oid, sid, key, ...rest } = m;
  if (rest.media) rest.hasMedia = !!(oid && key); // 原本を obs から取れるか
  return JSON.stringify(rest);
}

/** 新しい順に limit 件。before（message id）より前を返す。 */
export function listMessages(chat, { before, limit = 50 } = {}) {
  const cols = "id, at, sender, sender_id AS senderId, mine, ctype, text, meta, read, (SELECT avatar FROM people WHERE mid=messages.sender_id) AS avatar";
  const rows = before
    ? db
        .prepare(
          `SELECT ${cols} FROM messages WHERE chat=? AND (at, id) < (SELECT at, id FROM messages WHERE id=?)
           ORDER BY at DESC, id DESC LIMIT ?`,
        )
        .all(chat, before, limit)
    : db.prepare(`SELECT ${cols} FROM messages WHERE chat=? ORDER BY at DESC, id DESC LIMIT ?`).all(chat, limit);
  for (const r of rows) r.meta = safeMeta(r.meta);
  return rows;
}
