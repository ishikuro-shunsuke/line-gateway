const $ = (s) => document.querySelector(s);
function el(tag, props = {}, ...children) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
}

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
  if (!res.ok) throw Error(data?.error || res.statusText);
  return data;
}

let current = null;
let oldest = null;

const hhmm = (at) => at?.slice(11, 16) ?? "";
const day = (at) => at?.slice(0, 10) ?? "";
const dayLabel = (d) => {
  const [y, m, dd] = d.split("-");
  return `${y}/${Number(m)}/${Number(dd)}`;
};
const size = (n) => {
  n = Number(n) || 0;
  return n > 1 << 20 ? (n / (1 << 20)).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB";
};
const dur = (ms) => {
  const s = Math.round((Number(ms) || 0) / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

// 送信者ごとに色を散らしてアバターのフォールバックに使う
const hue = (s) => [...(s || "?")].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7);
function avatarEl(src, label) {
  const img = el("img", { className: "avatar", alt: "", loading: "lazy", src });
  const fb = el("span", { className: "avatar fb", textContent: (label || "?").slice(0, 1) });
  fb.style.background = `hsl(${hue(label)} 45% 55%)`;
  fb.hidden = true;
  img.onerror = () => { img.hidden = true; fb.hidden = false; };
  return el("span", { className: "avatar-wrap" }, img, fb);
}

// メッセージ本文（種別ごと）
function body(m) {
  const meta = m.meta ? JSON.parse(m.meta) : null;
  if (m.ctype === 7 && meta?.sticker)
    return el("img", { className: "sticker", alt: "スタンプ", loading: "lazy", src: `/api/sticker/${meta.sticker}` });
  if (meta?.media) {
    const url = `/api/media/${m.id}`;
    if (meta.hasMedia && meta.media === "image")
      return el("a", { className: "photo", href: url, target: "_blank" }, el("img", { alt: "画像", loading: "lazy", src: url }));
    if (meta.hasMedia && meta.media === "video")
      return el("video", { className: "photo", controls: true, preload: "metadata", src: url });
    if (meta.hasMedia && meta.media === "file")
      return el("a", { className: "media", href: url, download: meta.name || "" },
        el("span", { className: "ico", textContent: "📄" }),
        el("span", { textContent: `${meta.name || "ファイル"}${meta.size ? " ・ " + size(meta.size) : ""}` }));
    // 鍵が無い等で取得できないメディアはラベル
    const ico = meta.media === "video" ? "▶" : meta.media === "file" ? "📄" : "🖼";
    const label = meta.media === "video" ? `動画${meta.duration ? " " + dur(meta.duration) : ""}` : meta.media === "file" ? meta.name || "ファイル" : "画像";
    return el("div", { className: "media" }, el("span", { className: "ico", textContent: ico }),
      el("span", { textContent: label + (meta.size ? " ・ " + size(meta.size) : "") }));
  }
  return textBody(m.text);
}

// 本文中のリンクを開けるようにし、LINE と同じく最初のリンクだけプレビュー（OGP）を下に出す
const URL_RE = /https?:\/\/[^\s<>"'（）「」『』【】、。]+/g;
function textBody(text) {
  const parts = [];
  let at = 0;
  for (const m of text.matchAll(URL_RE)) {
    parts.push(text.slice(at, m.index), el("a", { href: m[0], target: "_blank", rel: "noopener noreferrer", textContent: m[0] }));
    at = m.index + m[0].length;
  }
  parts.push(text.slice(at));
  const box = el("div", { className: "text" }, ...parts);
  const first = text.match(URL_RE)?.[0];
  if (!first) return box;
  const card = el("a", { className: "ogp", href: first, target: "_blank", rel: "noopener noreferrer", hidden: true });
  api(`/api/ogp?url=${encodeURIComponent(first)}`).then((o) => {
    if (!o?.title) return;
    if (o.image) {
      const img = el("img", { alt: "", loading: "lazy", src: `/api/ogp/image?url=${encodeURIComponent(first)}` });
      img.onerror = () => img.remove();
      card.append(img);
    }
    card.append(el("b", { textContent: o.title }), el("span", { textContent: o.description }), el("small", { textContent: o.site }));
    card.hidden = false;
  }).catch(() => {});
  box.ogp = card; // 吹き出しの外（下）に置く
  return box;
}

function bubble(m, showName) {
  const content = body(m);
  const bare = content.classList?.contains("sticker") || content.classList?.contains("photo") || content.tagName === "VIDEO";
  const line = el("div", { className: "line" },
    bare ? content : el("div", { className: "balloon" }, content),
    el("div", { className: "t" },
      m.mine && m.read ? el("div", { textContent: showName ? `既読 ${m.read}` : "既読" }) : "",
      el("time", { textContent: hhmm(m.at) })));
  const row = el("div", { className: "msg " + (m.mine ? "mine" : "other") });
  const col = el("div", { className: "col" }, !m.mine && showName ? el("div", { className: "name", textContent: m.sender ?? "" }) : "", line, content.ogp ?? "");
  if (m.mine) row.append(col);
  else row.append(avatarEl(`/api/avatar/person/${encodeURIComponent(m.senderId)}`, m.sender), col);
  return row;
}

function render(rows, group, into) {
  // rows は新しい順。古い順に並べ、日付の変わり目に区切りを入れる
  const out = [];
  let prevDay = null;
  for (const m of rows.slice().reverse()) {
    const d = day(m.at);
    if (d !== prevDay) out.push(el("div", { className: "daydiv" }, el("span", { textContent: dayLabel(d) })));
    out.push(bubble(m, group));
    prevDay = d;
  }
  return out;
}

// 未読が増えたトークをデスクトップ通知する（画面を開いている間だけ）。見ているトークは出さない
let prevUnread;
function notifyNew(chats) {
  if (prevUnread && window.Notification?.permission === "granted")
    for (const c of chats) {
      if (!(c.unread > (prevUnread.get(c.id) ?? 0)) || (document.hasFocus() && current?.id === c.id)) continue;
      const n = new Notification(c.name, { body: c.lastText ?? "", icon: `/api/avatar/chat/${c.id}`, tag: "c" + c.id });
      n.onclick = () => { focus(); location.hash = "c" + c.id; n.close(); };
    }
  prevUnread = new Map(chats.map((c) => [c.id, c.unread ?? 0]));
}
if (window.Notification?.permission === "default") {
  $("#notify").hidden = false;
  $("#notify").onclick = () => Notification.requestPermission().then(() => ($("#notify").hidden = true));
}

async function loadChats() {
  const chats = await api("/api/chats");
  notifyNew(chats);
  $("#chats").replaceChildren(
    ...chats.map((c) => {
      const b = el("button", { className: c.id === current?.id ? "active" : "" },
        avatarEl(`/api/avatar/chat/${c.id}`, c.name),
        el("span", { className: "name", textContent: c.name }),
        el("span", { className: "time", textContent: hhmm(c.lastAt) }),
        el("span", { className: "last", textContent: c.lastText ?? "" }),
        c.unread ? el("span", { className: "unread", textContent: c.unread > 999 ? "999+" : c.unread }) : "");
      b.onclick = () => openChat(c);
      return b;
    }),
  );
  return chats;
}

async function openChat(c) {
  current = c;
  // Web で開いたら LINE でも既読にする（LINE のトークを開いて閉じる。終わったら一覧の未読数を更新）
  if (c.unread) api(`/api/chats/${c.id}/read`, {}).then(loadChats, () => {});
  const group = c.kind === "group";
  const list = el("div", { className: "messages" });
  const more = el("button", { className: "more", textContent: "以前のメッセージ" });
  const fileInput = el("input", { type: "file", accept: "image/*", hidden: true });
  const sendButton = el("button", { textContent: "送信" });
  // 送信中は入力欄とボタンを無効にし、入力欄に「送信中…」を出す。ボタンの文字は変えない（幅が動かないように）
  const sending = async (fn, { clear = true } = {}) => {
    const ta = form.text, kept = ta.value;
    form.querySelectorAll("button, textarea").forEach((e) => (e.disabled = true));
    ta.value = "送信中…";
    try {
      await fn(kept);
      ta.value = clear ? "" : kept;
    } catch (err) {
      ta.value = kept;
      alert(err.message);
    } finally {
      form.querySelectorAll("button, textarea").forEach((e) => (e.disabled = false));
    }
  };
  const attach = el("button", { type: "button", className: "attach", title: "画像を送る", textContent: "📷" });
  attach.onclick = () => fileInput.click();
  const form = el("form", { className: "send" },
    attach, fileInput,
    el("textarea", { name: "text", rows: 2, required: true, placeholder: "メッセージを入力" }),
    sendButton);
  $("#chat").replaceChildren(el("h2", { textContent: c.name }), more, list, form);
  const reload = async () => { list.replaceChildren(); await page(); list.lastElementChild?.scrollIntoView(); };
  reloadCurrent = reload;
  fileInput.onchange = async () => {
    const file = fileInput.files[0];
    if (!file) return;
    await sending(async () => {
      const res = await fetch(`/api/chats/${c.id}/image`, { method: "POST", headers: { "Content-Type": file.type || "image/jpeg" }, body: file });
      if (!res.ok) throw Error((await res.json().catch(() => ({})))?.error || res.statusText);
      await reload();
    }, { clear: false }); // 画像の送信では書きかけの本文を消さない
    fileInput.value = "";
  };
  const page = async (before) => {
    const rows = await api(`/api/chats/${c.id}/messages?limit=50${before ? "&before=" + before : ""}`);
    if (rows.length) oldest = rows.at(-1).id;
    more.hidden = rows.length < 50;
    list.prepend(...render(rows, group, list));
  };
  more.onclick = () => page(oldest);
  form.onsubmit = async (e) => {
    e.preventDefault();
    await sending(async (text) => {
      await api(`/api/chats/${c.id}/messages`, { text });
      await reload();
    });
  };
  await page();
  list.lastElementChild?.scrollIntoView();
  location.hash = "c" + c.id;
  loadChats();
}

// #c<id> でトークを直接開く
async function openFromHash() {
  const m = location.hash.match(/^#c(\d+)$/);
  if (!m || current?.id === Number(m[1])) return;
  const c = (await api("/api/chats")).find((x) => x.id === Number(m[1]));
  if (c) openChat(c);
}
addEventListener("hashchange", openFromHash);

// 取り込みで新着・既読・未読が変わったら一覧と開いているトークを読み直す（開きっぱなしの画面にも新着を出す）
let seenSync, reloadCurrent;
async function refreshStatus() {
  const s = await api("/api/status");
  if (seenSync !== undefined && s.lastChange !== seenSync) {
    const chats = await loadChats();
    const c = chats.find((x) => x.id === current?.id);
    if (c?.unread) api(`/api/chats/${c.id}/read`, {}).then(loadChats, () => {});
    reloadCurrent?.();
  }
  seenSync = s.lastChange;
  $("#status").textContent = [
    s.running ? "LINE 起動中" : "LINE 停止中",
    s.busy && `${s.busy} 中…`,
    s.lastSync && `最終同期 ${new Date(s.lastSync).toLocaleString("ja-JP")}`,
    s.error && `エラー: ${s.error}`,
  ].filter(Boolean).join(" ・ ");
  $("#status").className = s.error ? "error" : "";
}

let shotTimer;
function showScreen(on) {
  $("#screen").hidden = !on;
  $("#screenToggle").textContent = on ? "閉じる" : "画面";
  clearInterval(shotTimer);
  if (!on) return;
  const tick = () => ($("#shot").src = "/api/screen?t=" + Date.now());
  tick();
  shotTimer = setInterval(tick, 2000);
}

$("#screenToggle").onclick = () => showScreen($("#screen").hidden);
$("#shot").onclick = (e) => {
  const r = e.target.getBoundingClientRect();
  const x = Math.round(((e.clientX - r.left) * 1280) / r.width);
  const y = Math.round(((e.clientY - r.top) * 800) / r.height);
  api("/api/click", { x, y }).catch((err) => alert(err.message));
};
$("#open").onclick = () => api("/api/open", {}).catch((err) => alert(err.message));
$("#login").onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    await api("/api/login", { email: f.email.value, password: f.password.value });
    f.reset();
  } catch (err) {
    alert(err.message);
  }
};
$("#sync").onclick = async () => {
  $("#sync").disabled = true;
  try {
    await api("/api/sync", {});
    await loadChats();
  } catch (err) {
    alert(err.message);
  } finally {
    $("#sync").disabled = false;
  }
};

loadChats().then(openFromHash);
refreshStatus();
setInterval(refreshStatus, 5000);
