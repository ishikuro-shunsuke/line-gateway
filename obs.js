// LINE の E2EE メディア（画像・動画・ファイル）を obs サーバから取得して復号する。
// 必要なものはすべて復号済み DB にある：_message の OID/SID/keyMaterial と _setting の obs トークン。
// 方式は evex-dev/linejs（base/obs・base/e2ee）から。.eimg は使わない（obs は原寸の原本を返す）。
import { hkdfSync, createHmac, createHash, createDecipheriv, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dir } from "./store.js";
import { BlockList } from "node:net";
import { lookup } from "node:dns/promises";

const OBS_HOST = "https://obs.line-apps.com";
// x-line-application: 公式 Windows クライアント相当（device\tver\tos\tosver）
const APP = process.env.LINE_APP || "DESKTOPWIN\t9.9.0\tWINDOWS\t10.0.0-NT-x64";

function deriveKeys(keyMaterial) {
  const d = Buffer.from(hkdfSync("sha256", keyMaterial, new Uint8Array(0), Buffer.from("FileEncryption"), 76));
  return { encKey: d.subarray(0, 32), macKey: d.subarray(32, 64), nonce: Buffer.concat([d.subarray(64, 76), Buffer.alloc(4)]) };
}
const hmac = (data, key) => createHmac("sha256", key).update(data).digest();
function chunkDigests(enc) {
  const out = [];
  for (let at = 0; at < enc.length; at += 128 * 1024) out.push(createHash("sha256").update(enc.subarray(at, at + 128 * 1024)).digest());
  return Buffer.concat(out);
}
/** keyMaterial(base64) で復号。whole / chunked(動画) 両方の HMAC を許す。 */
export function decryptMedia(raw, keyMaterialB64) {
  const keys = deriveKeys(Buffer.from(keyMaterialB64, "base64"));
  const enc = raw.subarray(0, -32), tag = raw.subarray(-32);
  const whole = hmac(enc, keys.macKey), chunked = hmac(chunkDigests(enc), keys.macKey);
  if (!(tag.length === 32 && (timingSafeEqual(tag, whole) || timingSafeEqual(tag, chunked)))) throw Error("HMAC mismatch");
  const d = createDecipheriv("aes-256-ctr", keys.encKey, keys.nonce);
  return Buffer.concat([d.update(enc), d.final()]);
}

const be32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
/** X-Talk-Meta: thrift TBinaryProtocol struct{4:string id, 27:list<struct> 空} を 2 重 base64 で包む。 */
function talkMeta(msgId) {
  const id = Buffer.from(String(msgId), "ascii");
  const s = Buffer.concat([
    Buffer.from([0x0b, 0x00, 0x04]), be32(id.length), id,
    Buffer.from([0x0f, 0x00, 0x1b, 0x0c]), be32(0),
    Buffer.from([0x00]),
  ]);
  return Buffer.from(JSON.stringify({ message: s.toString("base64") })).toString("base64");
}

/** 取り込み時に保存した obs トークン（_setting.obsTokenGeneral.token）。 */
export function obsToken() {
  return readFileSync(join(dir, "obs-token"), "utf8").trim();
}

/** 1 件のメディアを取得して復号したバイト列を返す。meta は {oid, sid, key}、msgId はメッセージの _id。 */
export async function fetchMedia({ oid, sid, key }, msgId, token = obsToken()) {
  const res = await fetch(`${OBS_HOST}/r/talk/${sid}/${encodeURIComponent(oid)}`, {
    headers: { accept: "application/json, text/plain, */*", "x-line-application": APP, "X-Talk-Meta": talkMeta(msgId), "x-line-access": token },
  });
  if (!res.ok) throw Error(`obs ${res.status}`);
  return decryptMedia(Buffer.from(await res.arrayBuffer()), key);
}

// ---- 送る画像の受け取り（MCP） -------------------------------------------

const internal = new BlockList();
for (const [a, p] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16]])
  internal.addSubnet(a, p, "ipv4");
for (const [a, p] of [["::", 127], ["fc00::", 7], ["fe80::", 10]]) internal.addSubnet(a, p, "ipv6");
/** ループバック・プライベート・Tailscale（CGNAT）などの内部アドレスか。 */
export function isInternal(addr) {
  const v4 = addr.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)?.[1];
  return v4 ? internal.check(v4, "ipv4") : internal.check(addr, addr.includes(":") ? "ipv6" : "ipv4");
}

/** 送れる画像の形式（ImageMagick に任意の形式を読ませない）。 */
export const imageType = (b) =>
  b[0] === 0xff && b[1] === 0xd8 ? "jpeg"
  : b[0] === 0x89 && b.subarray(1, 4).toString() === "PNG" ? "png"
  : b.subarray(0, 3).toString() === "GIF" ? "gif"
  : b.subarray(0, 4).toString() === "RIFF" && b.subarray(8, 12).toString() === "WEBP" ? "webp"
  : null;

/** base64（data URL 可）か {download_url}（ChatGPT の file param）から画像のバイト列を得る。 */
export async function imageBytes(img, max = 20 << 20) {
  let buf;
  if (typeof img === "string") buf = Buffer.from(img.replace(/^data:[^,]*,/, ""), "base64");
  else {
    const u = new URL(img.download_url);
    if (u.protocol !== "https:") throw Error("画像の URL は https だけ");
    // ponytail: 解決と接続の間の DNS rebinding は防げない。要るなら解決済みアドレスへ直接つなぐ
    if ((await lookup(u.hostname, { all: true })).some((a) => isInternal(a.address))) throw Error("内部アドレスの画像は取りに行かない");
    const r = await fetch(u, { redirect: "error" });
    if (!r.ok) throw Error(`画像を取得できない（${r.status}）`);
    if (Number(r.headers.get("content-length")) > max) throw Error("画像が大きすぎる");
    buf = Buffer.from(await r.arrayBuffer());
  }
  if (buf.length > max) throw Error("画像が大きすぎる");
  if (!imageType(buf)) throw Error("JPEG・PNG・GIF・WebP の画像だけ送れる");
  return buf;
}
