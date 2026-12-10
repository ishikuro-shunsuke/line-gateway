import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createCipheriv } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

process.env.LINE_DATA = mkdtempSync(join(tmpdir(), "line-gateway-edb-"));
const { decrypt } = await import("../edb.js");

// edb.js の復号と対になる暗号化（sqlite3mc 非 legacy AES-128）。テスト用。
const md5 = (b) => createHash("md5").update(b).digest();
const SALT = Buffer.from([0x73, 0x41, 0x6c, 0x54]);
function pageIv(page) {
  const k = Buffer.alloc(16);
  let z = (page + 1) | 0;
  for (let j = 0; j < 4; j++) {
    const q = Math.trunc(z / 52774);
    z = 40692 * (z - 52774 * q) - 3791 * q;
    if (z < 0) z += 2147483399;
    k.writeInt32LE(z, 4 * j);
  }
  return md5(k);
}
function pageKey(key, page) {
  const n = Buffer.alloc(24);
  key.copy(n, 0);
  n.writeUInt32LE(page >>> 0, 16);
  SALT.copy(n, 20);
  return md5(n);
}
const encBlock = (key, page, buf) => {
  const c = createCipheriv("aes-128-cbc", pageKey(key, page), pageIv(page));
  c.setAutoPadding(false);
  return Buffer.concat([c.update(buf), c.final()]);
};

function encrypt(plain, key, PS) {
  const npages = plain.length / PS;
  const out = Buffer.from(plain);
  for (let p = 1; p <= npages; p++) {
    const page = out.subarray((p - 1) * PS, p * PS);
    if (p === 1) {
      const ct = encBlock(key, 1, page.subarray(16, PS)); // P[16..] を暗号化
      page.subarray(24, PS).set(ct.subarray(8)); // CT[8..] → disk[24..]
      // disk[16..23] は pagesize ヘッダ(平文)のまま、disk[8..15]=CT[0..7]
      const hdr = Buffer.from(page.subarray(16, 24));
      page.subarray(8, 16).set(ct.subarray(0, 8));
      hdr.copy(page, 16);
    } else {
      encBlock(key, p, page).copy(page, 0);
    }
  }
  return out;
}

test("decrypt round-trips an encrypted SQLite DB", () => {
  const dir = process.env.LINE_DATA;
  const plainPath = join(dir, "plain.sqlite");
  const db = new DatabaseSync(plainPath);
  db.exec("PRAGMA page_size=4096; PRAGMA journal_mode=DELETE;");
  db.exec("CREATE TABLE t(a,b); " + Array.from({ length: 50 }, (_, i) => `INSERT INTO t VALUES(${i},'値${i}');`).join(""));
  db.close();

  const plain = readFileSync(plainPath);
  const PS = 4096;
  const key = Buffer.from("00112233445566778899aabbccddeeff", "hex");
  const edbPath = join(dir, "c.edb");
  writeFileSync(edbPath, encrypt(plain, key, PS));
  rmSync(edbPath + "-wal", { force: true });

  const out = decrypt(edbPath, key.toString("hex"));
  assert.ok(out, "復号できる");
  assert.equal(out.subarray(0, 16).toString("latin1"), "SQLite format 3\0");

  const re = join(dir, "re.sqlite");
  writeFileSync(re, out);
  const db2 = new DatabaseSync(re, { readOnly: true });
  assert.equal(db2.prepare("SELECT COUNT(*) c FROM t").get().c, 50);
  assert.equal(db2.prepare("SELECT b FROM t WHERE a=42").get().b, "値42");
  db2.close();

  assert.equal(decrypt(edbPath, "ff".repeat(16)), null, "違う鍵なら null");
});
