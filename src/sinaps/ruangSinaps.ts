// Sinaps Hub Gelombang I: tampilan "Ruang Sinaps" (chat Kantor) bergaya aplikasi chat dengan TOPIK.
//
// Pola (atas permintaan Amaan, referensi grup bertopik di aplikasi chat): Kantor = satu grup bertopik;
// tiap ruang divisi (GroupChatRecord yang sudah ada) = satu topik. Data pesan tetap milik app
// (snapshot Rust); modul ini hanya menggambar dan menyimpan metadata tampilan topik di perangkat:
// ikon, disematkan, ditutup (hanya baca), pesan tersemat, terakhir dibaca. Ikon/aset dibuat sendiri
// (huruf/simbol teks + warna tema Sinaps), tidak menyalin aset aplikasi lain.
import { dateLocale, escapeHtml, t, tHtml } from "../i18n";
import type { AccountKey, AccountRecord, GroupChatMessage, GroupChatRecord } from "../types";

export interface TopicMeta {
  icon?: string;
  pinned?: boolean;
  closed?: boolean;
  pinnedMsgId?: string;
  lastReadAt?: number;
}

export type TopicFilter = "all" | "unread" | "pinned";

export interface RuangState {
  topics: Record<string, TopicMeta>;
  open: string | null;
  filter: TopicFilter;
  memberFilter: string | null;
  search: string;
  replyTo: Record<string, string>;
  showInfo: boolean;
  /** Panel "Grup baru" dadakan sedang terbuka. */
  showNewGroup?: boolean;
}

/** Ikon topik: simbol teks sederhana (bukan aset aplikasi lain). */
export const TOPIC_ICONS = ["#", "!", "i", "★", "✎", "✓", "♪", "⚑", "⌘", "☰", "◆", "▶"] as const;

export interface RuangCtx {
  rooms: GroupChatRecord[];
  findAcc: (key: string) => AccountRecord | undefined;
  accKey: (a: AccountKey) => string;
  accLabel: (a: AccountRecord) => string;
  avatarHtml: (a: AccountRecord) => string;
  memberStatus: (a: AccountRecord | undefined) => { cls: string; label: string };
  mentionName: (a: AccountRecord) => string;
  /** Reaksi milik pengguna di perangkat ini + jumlah pengguna lain. */
  myReactions: (msgId: string) => string[];
  otherReactions: (msgId: string, emoji: string) => number;
  reactions: readonly string[];
  /** Panel tambahan per topik (ringkasan, keputusan, bel) dari hub.ts. */
  topicExtras: (g: GroupChatRecord) => string;
  /** Kartu "topik baru" dari hub.ts. */
  newTopicCard: () => string;
  pendingFiles: (gid: string) => Array<{ name: string; size: number }>;
}

const DAY = 24 * 60 * 60 * 1000;

function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

/** Warna nama/ikon dari palet tema (cyan, ungu, hijau, kuning, merah muda, biru). */
function hue(s: string): number {
  return hash(s) % 6;
}

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString(dateLocale(), { hour: "2-digit", minute: "2-digit" });
}

/** Jam untuk hari ini, nama hari dalam seminggu, selain itu tanggal. */
export function listTime(ms: number, now = Date.now()): string {
  if (!ms) return "";
  const d = new Date(ms);
  const today = new Date(now);
  if (d.toDateString() === today.toDateString()) return clock(ms);
  if (now - ms < 6 * DAY) return d.toLocaleDateString(dateLocale(), { weekday: "short" });
  return d.toLocaleDateString(dateLocale(), { day: "numeric", month: "short" });
}

function dayLabel(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const today = new Date(now);
  const yest = new Date(now - DAY);
  if (d.toDateString() === today.toDateString()) return t("Today");
  if (d.toDateString() === yest.toDateString()) return t("Yesterday");
  return d.toLocaleDateString(dateLocale(), { day: "numeric", month: "long", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}

export function isMine(m: GroupChatMessage): boolean {
  return m.role === "user";
}

export function unreadCount(g: GroupChatRecord, meta: TopicMeta | undefined): number {
  const since = meta?.lastReadAt ?? 0;
  return g.messages.filter((m) => !isMine(m) && m.createdAtMs > since && m.status !== "streaming").length;
}

function lastMessage(g: GroupChatRecord): GroupChatMessage | undefined {
  return g.messages[g.messages.length - 1];
}

/** Centang pesan sendiri: jam = belum terkirim, satu = terkirim, dua = sudah dibalas/dibaca anggota. */
export function deliveryMark(g: GroupChatRecord, m: GroupChatMessage): "pending" | "sent" | "read" | "error" {
  if (m.status === "error" || m.status === "needs_auth") return "error";
  if (m.status === "queued" || m.status === "sending") return "pending";
  const answered = g.messages.some((x) => !isMine(x) && (x.replyToId === m.id || x.createdAtMs > m.createdAtMs));
  return answered ? "read" : "sent";
}

function topicIcon(g: GroupChatRecord, meta: TopicMeta | undefined): string {
  const icon = meta?.icon || (g.id.startsWith("srv:") ? "◎" : "#");
  return `<span class="rs-ticon rs-h${hue(g.id)}" aria-hidden="true">${escapeHtml(icon)}</span>`;
}

function lockSvg(): string {
  return `<svg class="rs-ico" viewBox="0 0 16 16" aria-hidden="true"><rect x="3" y="7" width="10" height="7" rx="1.5" fill="currentColor"/><path d="M5 7V5a3 3 0 0 1 6 0v2" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>`;
}

function pinSvg(): string {
  return `<svg class="rs-ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 2h4l-.6 4 2.6 2.4V10H8.8L8 14l-.8-4H4V8.4L6.6 6z" fill="currentColor"/></svg>`;
}

function senderName(ctx: RuangCtx, m: GroupChatMessage): string {
  if (isMine(m)) return t("You");
  const a = m.sender ? ctx.findAcc(ctx.accKey(m.sender)) : undefined;
  return m.senderName || (a ? ctx.accLabel(a) : m.role);
}

function snippet(text: string, n = 90): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
}

/** Label peran kru (seperti label admin di aplikasi chat). */
function roleOf(g: GroupChatRecord, sender: AccountKey | null, ctx: RuangCtx): string {
  if (!sender) return "";
  const key = ctx.accKey(sender);
  if (g.commander && ctx.accKey(g.commander) === key) return t("Manager");
  const r = g.memberRoles?.find((x) => ctx.accKey(x.member) === key)?.role ?? "";
  return r.trim().slice(0, 24);
}

// ------------------------------------------------------------------ daftar topik

export function renderTopicList(ctx: RuangCtx, st: RuangState): string {
  const q = st.search.trim().toLowerCase();
  const rows = ctx.rooms
    .map((g) => ({ g, meta: st.topics[g.id], last: lastMessage(g) }))
    .filter(({ g, meta }) => {
      if (st.filter === "unread" && unreadCount(g, meta) === 0) return false;
      if (st.filter === "pinned" && !meta?.pinned) return false;
      if (st.memberFilter && !g.members.some((m) => ctx.accKey(m) === st.memberFilter)) return false;
      if (!q) return true;
      return g.name.toLowerCase().includes(q) || g.messages.some((m) => m.content.toLowerCase().includes(q));
    })
    .sort((a, b) => {
      const pa = a.meta?.pinned ? 1 : 0;
      const pb = b.meta?.pinned ? 1 : 0;
      if (pa !== pb) return pb - pa;
      return (b.last?.createdAtMs ?? b.g.createdAtMs) - (a.last?.createdAtMs ?? a.g.createdAtMs);
    });
  const totalUnread = ctx.rooms.reduce((n, g) => n + (unreadCount(g, st.topics[g.id]) > 0 ? 1 : 0), 0);
  const pinnedN = ctx.rooms.filter((g) => st.topics[g.id]?.pinned).length;
  const members = new Map<string, AccountKey>();
  for (const g of ctx.rooms) for (const m of g.members) members.set(ctx.accKey(m), m);
  const strip = Array.from(members.entries())
    .slice(0, 40)
    .map(([key]) => {
      const a = ctx.findAcc(key);
      const s = ctx.memberStatus(a);
      const unread = ctx.rooms.reduce(
        (n, g) => n + g.messages.filter((m) => m.sender && ctx.accKey(m.sender) === key && m.createdAtMs > (st.topics[g.id]?.lastReadAt ?? 0)).length,
        0
      );
      const label = a ? ctx.accLabel(a) : key;
      return `<button class="rs-strip-item ${st.memberFilter === key ? "is-on" : ""}" data-act="rs-member" data-key="${escapeHtml(key)}" title="${escapeHtml(`${label} · ${s.label}`)}" aria-label="${escapeHtml(label)}" aria-pressed="${st.memberFilter === key}">
        ${a ? ctx.avatarHtml(a) : `<div class="sx-av"><span>?</span></div>`}<span class="rs-dot ${s.cls}"></span>${unread ? `<span class="rs-badge rs-badge-sm">${unread > 99 ? "99+" : unread}</span>` : ""}
      </button>`;
    })
    .join("");
  const filters: Array<[TopicFilter, string, number]> = [
    ["all", t("All"), ctx.rooms.length],
    ["unread", t("Unread"), totalUnread],
    ["pinned", t("Pinned"), pinnedN],
  ];
  const list = rows
    .map(({ g, meta, last }) => {
      const n = unreadCount(g, meta);
      const who = last ? senderName(ctx, last) : "";
      const text = last ? snippet(last.content || (last.media?.length ? t("Attachment") : "")) : t("No messages yet");
      return `<button class="rs-row ${n ? "has-unread" : ""}" data-act="rs-open" data-gid="${escapeHtml(g.id)}">
        ${topicIcon(g, meta)}
        <span class="rs-row-main">
          <span class="rs-row-top"><span class="rs-row-name">${escapeHtml(g.name)}</span>
            <span class="rs-row-flags">${meta?.closed ? lockSvg() : ""}${meta?.pinned ? pinSvg() : ""}<span class="rs-time">${escapeHtml(listTime(last?.createdAtMs ?? 0))}</span></span></span>
          <span class="rs-row-bottom"><span class="rs-row-snip">${who ? `<span class="rs-who">${escapeHtml(who)}:</span> ` : ""}${escapeHtml(text)}</span>${n ? `<span class="rs-badge">${n > 999 ? "999+" : n}</span>` : ""}</span>
        </span>
      </button>`;
    })
    .join("");
  return `<section class="rs-wrap rs-list-view">
    <aside class="rs-strip" aria-label="${tHtml("Crew")}">${strip || `<span class="sx-muted">${tHtml("No crew yet")}</span>`}</aside>
    <div class="rs-list-col">
      <header class="rs-head">
        <span class="rs-gicon" aria-hidden="true">S</span>
        <span class="rs-head-text"><b>${tHtml("Office")}</b><span class="sx-muted">${tHtml("{0} topics · {1} crew", ctx.rooms.length, members.size)}</span></span>
        <button class="sx-btn sx-primary rs-new-group" data-act="rs-new-group" aria-expanded="${!!st.showNewGroup}">+ ${tHtml("New group")}</button>
      </header>
      <input class="sx-input rs-search" data-rs-search="1" value="${escapeHtml(st.search)}" maxlength="80" placeholder="${tHtml("Search topics and messages")}" />
      <div class="rs-filters" role="tablist">${filters
        .map(([id, label, n]) => `<button class="rs-filter ${st.filter === id ? "is-on" : ""}" role="tab" aria-selected="${st.filter === id}" data-act="rs-filter" data-f="${id}">${escapeHtml(label)}${n ? ` <span class="rs-fcount">${n}</span>` : ""}</button>`)
        .join("")}${st.memberFilter ? `<button class="rs-filter is-on" data-act="rs-member" data-key="${escapeHtml(st.memberFilter)}">${tHtml("Crew filter")} &#x2715;</button>` : ""}</div>
      <div class="rs-rows">${list || `<div class="sx-empty">${q ? tHtml("Nothing found") : tHtml("No topics yet")}</div>`}</div>
      <details class="rs-new" ${st.showNewGroup ? "open" : ""}><summary>${tHtml("New group")}</summary>${ctx.newTopicCard()}</details>
    </div>
  </section>`;
}

// ------------------------------------------------------------------ isi topik

function quoteHtml(ctx: RuangCtx, g: GroupChatRecord, id: string | null | undefined): string {
  if (!id) return "";
  const r = g.messages.find((x) => x.id === id);
  if (!r) return `<div class="rs-quote"><span class="sx-muted">${tHtml("Original message not found")}</span></div>`;
  return `<button class="rs-quote rs-q${hue(senderName(ctx, r))}" data-act="rs-goto" data-id="${escapeHtml(r.id)}"><b>${escapeHtml(senderName(ctx, r))}</b><span>${escapeHtml(snippet(r.content, 80))}</span></button>`;
}

function markHtml(mark: ReturnType<typeof deliveryMark>): string {
  const label = { pending: t("Sending"), sent: t("Sent"), read: t("Read by a member"), error: t("Failed") }[mark];
  const glyph = { pending: "◷", sent: "✓", read: "✓✓", error: "!" }[mark];
  return `<span class="rs-mark rs-mark-${mark}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">${glyph}</span>`;
}

function mediaHtml(m: GroupChatMessage): string {
  if (!m.media?.length) return "";
  return `<div class="rs-media">${m.media
    .slice(0, 8)
    .map((x) => `<span class="rs-file">${escapeHtml(x.name || x.kind)}</span>`)
    .join("")}</div>`;
}

function bubble(ctx: RuangCtx, g: GroupChatRecord, m: GroupChatMessage, meta: TopicMeta | undefined, showHead: boolean): string {
  const mine = isMine(m);
  const name = senderName(ctx, m);
  const role = mine ? "" : roleOf(g, m.sender, ctx);
  const a = !mine && m.sender ? ctx.findAcc(ctx.accKey(m.sender)) : undefined;
  const my = ctx.myReactions(m.id);
  const shown = ctx.reactions
    .map((r) => ({ r, n: ctx.otherReactions(m.id, r) + (my.includes(r) ? 1 : 0), on: my.includes(r) }))
    .filter((x) => x.n > 0);
  const reacts = shown
    .map((x) => `<button class="rs-react ${x.on ? "is-on" : ""}" data-act="react" data-id="${escapeHtml(m.id)}" data-r="${x.r}" aria-pressed="${x.on}">${x.r} ${x.n}</button>`)
    .join("");
  const picker = ctx.reactions
    .map((r) => `<button class="rs-react-pick" data-act="react" data-id="${escapeHtml(m.id)}" data-r="${r}" aria-label="${escapeHtml(t("React {0}", r))}">${r}</button>`)
    .join("");
  const status = m.status === "streaming" ? `<span class="sx-muted">${tHtml("typing…")}</span>` : "";
  const err = m.error ? `<div class="rs-err">${escapeHtml(snippet(m.error, 200))}</div>` : "";
  return `<div class="rs-msg ${mine ? "is-mine" : ""}" data-msg-id="${escapeHtml(m.id)}" data-gid="${escapeHtml(g.id)}" id="rs-m-${escapeHtml(m.id)}">
    ${mine ? "" : `<div class="rs-msg-av">${showHead && a ? ctx.avatarHtml(a) : ""}</div>`}
    <div class="rs-bubble ${meta?.pinnedMsgId === m.id ? "is-pinned" : ""}" tabindex="0">
      ${!mine && showHead ? `<div class="rs-bhead"><b class="rs-name rs-q${hue(name)}">${escapeHtml(name)}</b>${role ? `<span class="rs-role">${escapeHtml(role)}</span>` : ""}</div>` : ""}
      ${quoteHtml(ctx, g, m.replyToId)}
      <div class="rs-text">${escapeHtml(m.content)}</div>${status}${err}
      ${mediaHtml(m)}
      <div class="rs-meta">${escapeHtml(clock(m.createdAtMs))}${mine ? markHtml(deliveryMark(g, m)) : ""}</div>
    </div>
    <div class="rs-msg-acts">
      <button class="rs-act" data-act="rs-reply" data-gid="${escapeHtml(g.id)}" data-id="${escapeHtml(m.id)}">${tHtml("Reply (verb)")}</button>
      <button class="rs-act" data-act="rs-pin-msg" data-gid="${escapeHtml(g.id)}" data-id="${escapeHtml(m.id)}">${meta?.pinnedMsgId === m.id ? tHtml("Unpin") : tHtml("Pin")}</button>
      <details class="rs-react-menu"><summary>${tHtml("React")}</summary>${picker}</details>
    </div>
    ${reacts ? `<div class="rs-reacts ${mine ? "is-mine" : ""}">${reacts}</div>` : ""}
  </div>`;
}

export function renderTopic(ctx: RuangCtx, st: RuangState, g: GroupChatRecord, searchQ: string): string {
  const meta = st.topics[g.id];
  const gid = escapeHtml(g.id);
  const online = g.members.filter((mk) => ctx.memberStatus(ctx.findAcc(ctx.accKey(mk))).cls === "ok").length;
  const q = searchQ.trim().toLowerCase();
  const msgs = q
    ? g.messages.filter((m) => m.content.toLowerCase().includes(q) || (m.senderName ?? "").toLowerCase().includes(q)).slice(-100)
    : g.messages.slice(-200);
  let body = "";
  let lastDay = "";
  let prev: GroupChatMessage | undefined;
  for (const m of msgs) {
    const day = new Date(m.createdAtMs).toDateString();
    if (day !== lastDay) {
      body += `<div class="rs-day"><span>${escapeHtml(dayLabel(m.createdAtMs))}</span></div>`;
      lastDay = day;
      prev = undefined;
    }
    const sameSender =
      prev && isMine(prev) === isMine(m) && (prev.sender && m.sender ? ctx.accKey(prev.sender) === ctx.accKey(m.sender) : !prev.sender && !m.sender) && m.createdAtMs - prev.createdAtMs < 5 * 60 * 1000;
    body += bubble(ctx, g, m, meta, !sameSender);
    prev = m;
  }
  const pinned = meta?.pinnedMsgId ? g.messages.find((m) => m.id === meta.pinnedMsgId) : undefined;
  const replyId = st.replyTo[g.id];
  const replyMsg = replyId ? g.messages.find((m) => m.id === replyId) : undefined;
  const files = ctx.pendingFiles(g.id);
  const composer = meta?.closed
    ? `<div class="rs-closed">${lockSvg()} ${tHtml("This topic is closed")} <button class="sx-link" data-act="rs-close-topic" data-gid="${gid}">${tHtml("Reopen topic")}</button></div>`
    : `<div class="rs-compose">
        ${replyMsg ? `<div class="rs-replybar"><span>${tHtml("Reply to {0}", senderName(ctx, replyMsg))}: ${escapeHtml(snippet(replyMsg.content, 60))}</span><button class="sx-link" data-act="rs-reply-cancel" data-gid="${gid}" aria-label="${tHtml("Cancel reply")}">&#x2715;</button></div>` : ""}
        ${files.length ? `<div class="rs-replybar"><span>${tHtml("Attachments")}: ${files.map((f) => escapeHtml(f.name)).join(", ")}</span><button class="sx-link" data-act="rs-attach-clear" data-gid="${gid}" aria-label="${tHtml("Remove attachments")}">&#x2715;</button></div>` : ""}
        <div class="rs-compose-row">
          <label class="rs-attach" title="${tHtml("Attach file")}" aria-label="${tHtml("Attach file")}"><svg class="rs-ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M10.5 4.5 5.2 9.8a1.6 1.6 0 0 0 2.3 2.3l5.4-5.4a3 3 0 0 0-4.3-4.3L3.3 7.7a4.4 4.4 0 0 0 6.2 6.2l4-4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg><input type="file" multiple hidden data-rs-file="${gid}"/></label>
          <input id="room-msg-${gid}" class="sx-input rs-input" maxlength="8000" placeholder="${tHtml("Message (type @name to send only to that member)")}"/>
          <button class="sx-btn sx-primary rs-send" data-act="room-send" data-gid="${gid}">${tHtml("Send")}</button>
        </div>
      </div>`;
  return `<section class="rs-wrap rs-topic-view">
    <header class="rs-head">
      <button class="sx-icon-btn" data-act="rs-back" aria-label="${tHtml("Back to topics")}">&#x2190;</button>
      ${topicIcon(g, meta)}
      <span class="rs-head-text"><b>${escapeHtml(g.name)}</b><span class="sx-muted">${tHtml("{0} messages · {1} members, {2} online", g.messages.length, g.members.length, online)}</span></span>
      <button class="sx-icon-btn" data-act="rs-info" aria-pressed="${st.showInfo}" aria-label="${tHtml("Topic info")}">&#x2630;</button>
    </header>
    ${pinned ? `<button class="rs-pinbar" data-act="rs-goto" data-id="${escapeHtml(pinned.id)}"><b>${tHtml("Pinned message")}</b><span>${escapeHtml(snippet(pinned.content, 100))}</span></button>` : ""}
    ${st.showInfo ? renderTopicInfo(ctx, g, meta, searchQ) : ""}
    ${q ? `<p class="sx-muted rs-found">${tHtml("{0} matching messages", msgs.length)}</p>` : ""}
    <div class="rs-log" data-rs-log="${gid}">${body || `<div class="sx-empty">${q ? tHtml("Nothing found") : tHtml("No messages yet")}</div>`}</div>
    <button class="rs-jump" data-act="rs-jump" aria-label="${tHtml("Jump to latest")}">&#x2193;</button>
    ${composer}
  </section>`;
}

function renderTopicInfo(ctx: RuangCtx, g: GroupChatRecord, meta: TopicMeta | undefined, searchQ: string): string {
  const gid = escapeHtml(g.id);
  const chips = g.members
    .map((mk) => {
      const a = ctx.findAcc(ctx.accKey(mk));
      const s = ctx.memberStatus(a);
      const name = a ? ctx.mentionName(a) : mk.uuid.slice(0, 8);
      const role = roleOf(g, mk, ctx);
      return `<button class="sx-chip" data-act="room-mention" data-gid="${gid}" data-name="${escapeHtml(name)}" title="${escapeHtml(s.label)}"><span class="sx-dot ${s.cls}"></span>${escapeHtml(a ? ctx.accLabel(a) : name)}${role ? ` <span class="rs-role">${escapeHtml(role)}</span>` : ""}</button>`;
    })
    .join("");
  return `<div class="rs-info">
    <input class="sx-input" data-room-search="${gid}" value="${escapeHtml(searchQ)}" maxlength="80" placeholder="${tHtml("Search messages in this room")}"/>
    <div class="sx-row">
      <button class="sx-btn" data-act="rs-pin-topic" data-gid="${gid}">${meta?.pinned ? tHtml("Unpin topic") : tHtml("Pin topic")}</button>
      <button class="sx-btn" data-act="rs-close-topic" data-gid="${gid}">${meta?.closed ? tHtml("Reopen topic") : tHtml("Close topic (read only)")}</button>
    </div>
    <div class="rs-icons" role="group" aria-label="${tHtml("Topic icon")}">${TOPIC_ICONS.map(
      (ic) => `<button class="rs-ticon rs-h${hue(g.id)} ${(meta?.icon || "#") === ic ? "is-on" : ""}" data-act="rs-icon" data-gid="${gid}" data-icon="${escapeHtml(ic)}" aria-pressed="${(meta?.icon || "#") === ic}">${escapeHtml(ic)}</button>`
    ).join("")}</div>
    <h4 class="sx-sub">${tHtml("Members")}</h4>
    <div class="sx-members">${chips}</div>
    ${ctx.topicExtras(g)}
  </div>`;
}

// ------------------------------------------------------------------ geser untuk membalas

/** Geser gelembung ke kanan (sentuh/pena) ≥ 56 px → balas pesan itu. Dipasang sekali di root. */
export function bindSwipeReply(root: HTMLElement, onReply: (gid: string, msgId: string) => void): void {
  let start: { x: number; y: number; el: HTMLElement; id: number } | null = null;
  root.addEventListener("pointerdown", (ev) => {
    if (ev.pointerType === "mouse") return;
    const el = (ev.target as HTMLElement).closest<HTMLElement>(".rs-msg");
    if (!el || (ev.target as HTMLElement).closest("button, a, input, details")) return;
    start = { x: ev.clientX, y: ev.clientY, el, id: ev.pointerId };
  });
  root.addEventListener("pointermove", (ev) => {
    if (!start || ev.pointerId !== start.id) return;
    const dx = Math.max(0, Math.min(80, ev.clientX - start.x));
    if (Math.abs(ev.clientY - start.y) > 30) {
      start.el.style.transform = "";
      start = null;
      return;
    }
    start.el.style.transform = `translateX(${dx}px)`;
  });
  const end = (ev: PointerEvent) => {
    if (!start || ev.pointerId !== start.id) return;
    const dx = ev.clientX - start.x;
    const { el } = start;
    el.style.transform = "";
    start = null;
    if (dx >= 56 && el.dataset.gid && el.dataset.msgId) onReply(el.dataset.gid, el.dataset.msgId);
  };
  root.addEventListener("pointerup", end);
  root.addEventListener("pointercancel", end);
}
