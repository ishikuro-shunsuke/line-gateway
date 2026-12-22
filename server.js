import express from "express";
import { readFileSync, writeFileSync, mkdirSync, existsSync, createReadStream } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { randomBytes, timingSafeEqual, createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { dir, listChats, chatById, listMessages, avatarOf, messageById, lastChange } from "./store.js";
import * as line from "./line.js";
import { importCurrent } from "./edb.js";
import { fetchMedia, imageBytes, imageType, fetchOgp, safeFetch } from "./obs.js";

// LINE の公開 CDN から画像を取って /data/media にキャッシュして返す。外部先はこの 2 つだけ（SSRF 防止）
const mediaDir = join(dir, "media");
mkdirSync(mediaDir, { recursive: true });
async function proxyImage(res, url, type = "image/jpeg") {
  const file = join(mediaDir, createHash("sha1").update(url).digest("hex"));
  if (!existsSync(file)) {
    const r = await fetch(url).catch(() => null);
    if (!r || !r.ok) return res.sendStatus(404);
    writeFileSync(file, Buffer.from(await r.arrayBuffer()), { mode: 0o600 });
  }
  res.set({ "Content-Type": type, "Cache-Control": "private, max-age=86400" });
  createReadStream(file).pipe(res);
}
const obsUrl = (p) => (/^\/0[\w-]+$/.test(p) ? "https://obs.line-scdn.net" + p : null);

const keyFile = join(dir, "mcp-token");
try {
  writeFileSync(keyFile, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
} catch (e) {
  if (e.code !== "EEXIST") throw e;
}
const token = readFileSync(keyFile, "utf8").trim();
if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Invalid MCP token file");
const secret = Buffer.from("Bearer " + token);

const text = z.string().min(1).max(10000);
const limit = z.coerce.number().int().min(1).max(200).default(50);
const id = z.coerce.number().int().positive();

function chatOf(ref) {
  const c = typeof ref === "number" ? chatById(ref) : listChats().find((c) => c.name === ref);
  if (!c) throw Error("トークが見つからない。先に同期する");
  return c;
}
const send = (ref, body) => line.send(chatOf(ref).name, body, importCurrent);
const sync = () => line.sync(importCurrent);
const markRead = (ref) => line.markRead(chatOf(ref).name, importCurrent);
const sendImage = (ref, buf) => {
  if (!imageType(buf)) throw Error("JPEG・PNG・GIF・WebP の画像だけ送れる");
  const tmp = join(dir, "upload.img");
  writeFileSync(tmp, buf, { mode: 0o600 });
  return line.sendImage(chatOf(ref).name, tmp, importCurrent);
};

// 前段の reverse proxy で使うドメイン（任意）。無ければ 127.0.0.1 / localhost だけ受ける
const host = process.env.LINE_DOMAIN || "";
const webBase = host ? "https://" + host : "http://127.0.0.1:" + (process.env.LINE_PORT || 8793);
const web = express();
web.disable("x-powered-by");
web.use((req, res, next) => {
  if (![host, "127.0.0.1", "localhost"].filter(Boolean).includes(req.hostname)) return res.sendStatus(403);
  const origin = host && req.hostname === host ? "https://" + host : "http://" + req.get("host");
  // ブラウザ以外（他のサービスからの API 呼び出し）は Origin を付けない。付いていれば自分のものに限る。
  // 本文は JSON、または画像アップロード（image/*、CORS プリフライト対象なのでクロスサイトは防がれる）だけ許す
  if (req.method === "POST" && ((req.get("origin") && req.get("origin") !== origin) || !(req.is("application/json") || req.is("image/*"))))
    return res.sendStatus(403);
  res.set({
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy":
      "default-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  });
  next();
});
web.use(express.json({ limit: "64kb" }));
web.get("/api/status", async (req, res) => res.json({ ...line.status, lastChange, running: await line.running() }));
web.get("/api/chats", (req, res) => res.json(listChats()));
web.get("/api/chats/:id/messages", (req, res) =>
  res.json(listMessages(id.parse(req.params.id), { before: req.query.before && id.parse(req.query.before), limit: limit.parse(req.query.limit) })),
);
web.post("/api/chats/:id/read", async (req, res) => res.json(await markRead(id.parse(req.params.id))));
web.post("/api/chats/:id/messages", async (req, res) => res.json(await send(id.parse(req.params.id), text.parse(req.body.text))));
// 画像添付の送信。本文は画像バイト列そのもの（image/*）
web.post("/api/chats/:id/image", express.raw({ type: "image/*", limit: "20mb" }), async (req, res) => {
  if (!req.body?.length) throw Error("画像がありません");
  res.json(await sendImage(id.parse(req.params.id), req.body));
});
web.post("/api/sync", async (req, res) => res.json(await sync()));
web.post("/api/open", async (req, res) => res.json(await line.open()));
web.post("/api/login", async (req, res) => {
  const b = z.object({ email: z.string().min(1).max(200), password: z.string().min(1).max(200) }).parse(req.body);
  await line.login(b.email, b.password);
  res.json({ ok: true });
});
web.post("/api/click", async (req, res) => {
  const b = z.object({ x: z.number().int().min(0).max(1279), y: z.number().int().min(0).max(799) }).parse(req.body);
  await line.clickAt(b.x, b.y);
  res.json({ ok: true });
});
web.get("/api/screen", async (req, res) => {
  const png = await line.screen();
  png ? res.type("png").send(png) : res.sendStatus(404);
});
// アバター（人物 mid またはトーク id）とスタンプの画像。LINE の公開 CDN を中継する
web.get("/api/avatar/person/:mid", (req, res) => {
  const url = obsUrl(avatarOf(req.params.mid) || "");
  url ? proxyImage(res, url) : res.sendStatus(404);
});
web.get("/api/avatar/chat/:id", (req, res) => {
  const url = obsUrl(chatById(id.parse(req.params.id))?.avatar || "");
  url ? proxyImage(res, url) : res.sendStatus(404);
});
web.get("/api/sticker/:id", (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.sendStatus(404);
  proxyImage(res, `https://stickershop.line-scdn.net/stickershop/v1/sticker/${req.params.id}/android/sticker.png`, "image/png");
});
// 受信メディア（画像・動画・ファイル）。obs から取って復号し /data/media にキャッシュして返す
const mediaType = (b, media) => {
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50) return "image/png";
  if (b[0] === 0x47 && b[1] === 0x49) return "image/gif";
  if (b.subarray(4, 8).toString() === "ftyp") return "video/mp4";
  if (b.subarray(0, 5).toString() === "%PDF-") return "application/pdf";
  return media === "image" ? "image/jpeg" : media === "video" ? "video/mp4" : "application/octet-stream";
};
/** 受信メディアを取得（キャッシュ）する。取れるメディアが無ければ null。 */
async function loadMedia(msgId) {
  const m = messageById(msgId);
  const meta = m?.meta ? JSON.parse(m.meta) : null;
  if (!meta?.oid || !meta?.key) return null;
  const file = join(mediaDir, "msg-" + m.id);
  try {
    if (!existsSync(file)) writeFileSync(file, await fetchMedia(meta, m.key), { mode: 0o600 });
  } catch (e) {
    throw Error("メディアを取得できない（期限切れの可能性）: " + e.message);
  }
  const buf = readFileSync(file);
  return { file, buf, meta, type: mediaType(buf, meta.media) };
}
web.get("/api/media/:id", async (req, res) => {
  let r;
  try {
    r = await loadMedia(id.parse(req.params.id));
  } catch (e) {
    return res.status(502).json({ error: e.message });
  }
  if (!r) return res.sendStatus(404);
  res.set({ "Content-Type": r.type, "Cache-Control": "private, max-age=86400" });
  if (r.meta.media === "file" && r.meta.name) res.set("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(r.meta.name)}`);
  res.sendFile(r.file); // Range に応える（Safari は動画再生に要る）
});
// リンクのプレビュー（OGP）。結果は /data/media/ogp-<sha1>.json にキャッシュする（取れなかったことも）
const sha1 = (s) => createHash("sha1").update(s).digest("hex");
async function ogpOf(url) {
  const file = join(mediaDir, "ogp-" + sha1(url) + ".json");
  if (!existsSync(file)) writeFileSync(file, JSON.stringify(await fetchOgp(url).catch(() => ({}))), { mode: 0o600 });
  return JSON.parse(readFileSync(file, "utf8"));
}
const pageUrl = z.string().url().max(2000);
web.get("/api/ogp", async (req, res) => {
  const o = await ogpOf(pageUrl.parse(req.query.url));
  res.set("Cache-Control", "private, max-age=86400").json({ ...o, image: !!o.image });
});
// og:image の中継。任意の URL は受けず、キャッシュ済みページの og:image だけ返す
web.get("/api/ogp/image", async (req, res) => {
  const { image } = await ogpOf(pageUrl.parse(req.query.url));
  if (!image) return res.sendStatus(404);
  const file = join(mediaDir, "ogpimg-" + sha1(image));
  if (!existsSync(file)) {
    const r = await safeFetch(image, { max: 5 << 20 }).catch(() => null);
    if (!r || !imageType(r.buf)) return res.sendStatus(404);
    writeFileSync(file, r.buf, { mode: 0o600 });
  }
  res.set({ "Content-Type": "image/" + imageType(readFileSync(file)), "Cache-Control": "private, max-age=86400" }).sendFile(file);
});
web.use(express.static(new URL("./public/", import.meta.url).pathname));
web.use((err, req, res, next) => {
  res.status(400).json({ error: err instanceof z.ZodError ? "入力内容を確認してください。" : err.message });
});
const listenHost = process.env.LINE_HOST || "127.0.0.1";
web.listen(Number(process.env.LINE_PORT || 8793), listenHost);

const publicApi = express();
publicApi.use("/line/mcp", (req, res, next) => {
  const got = Buffer.from(req.get("authorization") || "");
  if (got.length !== secret.length || !timingSafeEqual(got, secret)) return res.set("WWW-Authenticate", "Bearer").sendStatus(401);
  next();
});
const chatRef = z.union([z.number().int().positive(), z.string().min(1)]).describe("chat id or exact chat name from list_chats");
publicApi.post("/line/mcp", express.json({ limit: "30mb" }), async (req, res) => {
  const m = new McpServer({ name: "line-gateway", version: "1.0.0" });
  const register = (name, description, inputSchema, fn) =>
    m.registerTool(name, { description, inputSchema }, async (args) => ({
      content: [{ type: "text", text: JSON.stringify(await fn(args)) }],
    }));
  register("list_chats", "List LINE chats with their latest synced message, newest first", {}, () => listChats());
  register(
    "read_chat",
    "Read synced messages of one chat, newest first. Pass the last id as before to page back",
    { chat: chatRef, before: z.number().int().positive().optional(), limit: limit.optional() },
    (a) => listMessages(chatOf(a.chat).id, { before: a.before, limit: a.limit ?? 50 }),
  );
  register("send_message", "Send a text message to an existing chat", { chat: chatRef, text }, (a) => send(a.chat, a.text));
  m.registerTool(
    "send_image",
    {
      description: "Send an image (JPEG/PNG/GIF/WebP, up to 20 MB) to an existing chat. image is base64 (data URL ok) or a file the user attached",
      inputSchema: {
        chat: chatRef,
        image: z.union([z.string().min(1), z.object({ download_url: z.string().url(), file_id: z.string().optional() })]),
      },
      _meta: { "openai/fileParams": ["image"] },
    },
    async (a) => ({ content: [{ type: "text", text: JSON.stringify(await sendImage(a.chat, await imageBytes(a.image))) }] }),
  );
  m.registerTool(
    "get_media",
    {
      description:
        "Get the media of a message whose meta has hasMedia. Images come back as an image plus a link; show the link to the user. Files (PDF, Office, etc.) come back as an embedded resource with the file itself (up to 10 MB), plus the extracted text for PDFs. Videos come back as a link to this gateway's web UI, which the user can open on their own devices",
      inputSchema: { message_id: id },
    },
    async ({ message_id }) => {
      const r = await loadMedia(message_id);
      if (!r) throw Error("このメッセージには取得できるメディアが無い");
      const url = `${webBase}/api/media/${message_id}`;
      if (r.type.startsWith("image/")) {
        // 大きい画像はそのまま返すと重いので、長辺 1600px の JPEG にする
        const jpeg = execFileSync("convert", [r.type === "image/gif" ? "-[0]" : "-", "-resize", "1600x1600>", "-quality", "85", "jpeg:-"], { input: r.buf, maxBuffer: 1 << 26 });
        // ChatGPT は MCP の image を表示しないので、開けるリンクも付ける
        return { content: [{ type: "image", data: jpeg.toString("base64"), mimeType: "image/jpeg" }, { type: "text", text: JSON.stringify({ url }) }] };
      }
      const { media, name, duration } = r.meta;
      const info = { media, type: r.type, name, bytes: r.buf.length, duration, url };
      const content = [{ type: "text", text: JSON.stringify(info) }];
      if (media !== "file") return { content };
      // ファイルは中身も返す（10 MB まで）。PDF は読めるように本文のテキストも付ける
      if (r.buf.length <= 10 << 20)
        content.push({ type: "resource", resource: { uri: url, mimeType: r.type, blob: r.buf.toString("base64") } });
      if (r.type === "application/pdf") {
        try {
          const text = execFileSync("pdftotext", ["-layout", "-", "-"], { input: r.buf, maxBuffer: 1 << 26 }).toString();
          content.push({ type: "text", text: text.trim() ? text.slice(0, 200_000) : "（PDF にテキストが無い。画像だけの PDF かもしれない）" });
        } catch (e) {
          content.push({ type: "text", text: "PDF のテキストを取り出せなかった: " + e.message });
        }
      }
      return { content };
    },
  );
  const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => void m.close());
  await m.connect(t);
  await t.handleRequest(req, res, req.body);
});
publicApi.all("/line/mcp", (req, res) => res.sendStatus(405));
publicApi.listen(Number(process.env.LINE_MCP_PORT || 8794), listenHost);

const minutes = Number(process.env.LINE_SYNC_MINUTES || 1);
async function poll() {
  try {
    await sync();
  } catch (e) {
    console.error("sync failed:", e.message);
  } finally {
    setTimeout(poll, minutes * 60_000);
  }
}
setTimeout(poll, 60_000);
