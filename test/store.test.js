import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.LINE_DATA = mkdtempSync(join(tmpdir(), "line-gateway-"));
const { importAll, listChats, listMessages, avatarOf } = await import("../store.js");

const base = {
  chats: [
    { name: "友だちA", avatar: "/0hABC", kind: "user" },
    { name: "テストグループ", avatar: "/0hGRP", kind: "group" },
  ],
  people: [
    { mid: "u_friend", name: "友だちA", avatar: "/0hFRND" },
    { mid: "u_member", name: "メンバーB", avatar: "/0hTAKA" },
  ],
  messages: [
    { chat: "友だちA", at: "2026-12-08T09:11:00", sender: "友だちA", senderId: "u_friend", mine: 0, ctype: 0, text: "おはよう", key: "m1" },
    { chat: "友だちA", at: "2026-12-08T23:59:30", sender: "自分", mine: 1, ctype: 0, text: "また今度", key: "m2" },
    { chat: "テストグループ", at: "2026-12-09T09:17:01", sender: "メンバーB", senderId: "u_member", mine: 0, ctype: 7, text: "[Sticker]", meta: '{"sticker":"123"}', key: "m3" },
  ],
};

test("importAll stores chats, people avatars, mine-flag and dedupes by key", () => {
  assert.equal(importAll(base), 3);
  assert.equal(importAll(base), 0); // 同じ key は入らない
  assert.equal(importAll({ messages: [{ chat: "友だちA", at: "2026-12-10T00:00:00", sender: "友だちA", senderId: "u_friend", mine: 0, ctype: 0, text: "新着", key: "m4" }] }), 1);

  assert.equal(avatarOf("u_member"), "/0hTAKA");

  const chats = listChats();
  const friend = chats.find((c) => c.name === "友だちA");
  assert.equal(friend.avatar, "/0hABC");
  assert.equal(friend.lastText, "新着");

  const group = chats.find((c) => c.name === "テストグループ");
  const gm = listMessages(group.id, { limit: 10 });
  assert.equal(gm[0].ctype, 7);
  assert.equal(gm[0].mine, 0);
  assert.equal(gm[0].avatar, "/0hTAKA"); // 送信者のアバターが join される

  const page = listMessages(friend.id, { limit: 2 });
  assert.equal(page.length, 2);
  assert.equal(page[0].text, "新着");
  assert.equal(page[1].mine, 1); // 自分の送信
  assert.equal(listMessages(friend.id, { before: page[1].id }).length, 1);
});
