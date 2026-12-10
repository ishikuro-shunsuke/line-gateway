import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hkdfSync, createHmac, createHash, createCipheriv, randomBytes } from "node:crypto";

process.env.LINE_DATA = mkdtempSync(join(tmpdir(), "line-gateway-obs-"));
const { decryptMedia, isInternal, imageBytes, parseOgp } = await import("../obs.js");

// obs.js の復号と対になる暗号化（テスト用）。HKDF→AES-256-CTR、HMAC は本体 or チャンクダイジェスト。
function keysOf(km) {
  const d = Buffer.from(hkdfSync("sha256", km, new Uint8Array(0), Buffer.from("FileEncryption"), 76));
  return { encKey: d.subarray(0, 32), macKey: d.subarray(32, 64), nonce: Buffer.concat([d.subarray(64, 76), Buffer.alloc(4)]) };
}
function encrypt(plain, kmB64, chunked = false) {
  const k = keysOf(Buffer.from(kmB64, "base64"));
  const c = createCipheriv("aes-256-ctr", k.encKey, k.nonce);
  const enc = Buffer.concat([c.update(plain), c.final()]);
  let macInput = enc;
  if (chunked) {
    const digs = [];
    for (let at = 0; at < enc.length; at += 128 * 1024) digs.push(createHash("sha256").update(enc.subarray(at, at + 128 * 1024)).digest());
    macInput = Buffer.concat(digs);
  }
  const tag = createHmac("sha256", k.macKey).update(macInput).digest();
  return Buffer.concat([enc, tag]);
}

test("decryptMedia round-trips (whole and chunked HMAC) and rejects a wrong key", () => {
  const km = randomBytes(32).toString("base64");
  const img = randomBytes(5000);
  assert.deepEqual(decryptMedia(encrypt(img, km), km), img);

  const vid = randomBytes(300 * 1024); // 複数チャンク
  assert.deepEqual(decryptMedia(encrypt(vid, km, true), km), vid);

  const wrong = randomBytes(32).toString("base64");
  assert.throws(() => decryptMedia(encrypt(img, km), wrong), /HMAC/);
});

test("送る画像：内部アドレスと画像以外を断る", async () => {
  for (const a of ["127.0.0.1", "10.1.2.3", "100.101.102.103", "192.168.0.1", "::1", "::ffff:127.0.0.1", "fd7a:115c:a1e0::1"]) assert.ok(isInternal(a), a);
  for (const a of ["8.8.8.8", "2606:4700::1111"]) assert.ok(!isInternal(a), a);
  const png = Buffer.concat([Buffer.from([0x89]), Buffer.from("PNG\r\n\x1a\n"), Buffer.alloc(8)]);
  assert.deepEqual(await imageBytes("data:image/png;base64," + png.toString("base64")), png);
  await assert.rejects(imageBytes(Buffer.from("<svg/>").toString("base64")), /画像だけ/);
  await assert.rejects(imageBytes({ download_url: "http://example.com/a.png" }), /https/);
  await assert.rejects(imageBytes({ download_url: "https://localhost/a.png" }), /内部/);
});

test("parseOgp：og:* を優先し、相対 URL と文字参照を解決する", () => {
  const html = `<html><head><title>T &amp; t</title>
    <meta property="og:title" content="記事 &quot;A&quot;"><meta content='説明' name="description">
    <meta property="og:image" content="/img/a.png"></head><body><meta property="og:title" content="本文側"></body></html>`;
  assert.deepEqual(parseOgp(html, "https://example.com/post/1"), {
    title: '記事 "A"', description: "説明", site: "example.com", image: "https://example.com/img/a.png",
  });
  assert.equal(parseOgp("<title>Only</title>", "https://example.com/").title, "Only");
});
