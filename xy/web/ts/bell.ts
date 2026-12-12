// bell.ts — the 🔔: the badge (blue for an unread change by someone else on
// this board, red when any of it mentions me) and the panel of other members'
// activity, newest first. A row is a Timeline event, worded the way the
// Timeline words it, or a Card Event: a card made, moved to another list, or
// deleted. Two switches pick what the panel shows: this board or every board
// this device holds a key for (a locked board is left out, since nothing on it
// could be read), and every event or the unread ones only. A description
// edit's row opens what changed, before against after, rather than the card.
// Clicking a row reads what it stands for. Read tracking is online-only
// best-effort, never through the outbox.
import { xyApp } from "./app.js";
import { xyCrypto } from "./crypto.js";
import { diffView, eventAuthor, eventVerb, renderDescDiff, storeDiffView } from "./timeline.js";
import { UNREADABLE, commentText, openPayload } from "./eventpayload.js";
import type { OpenedPayload } from "./eventpayload.js";
import type { Board, PanelShell } from "./panels.js";
import type { BoardCard, UnreadFlags } from "./unlock.js";
import type { DataKey } from "./crypto.js";
import S from "./i18nstrings.js";

// Characters of the comment shown under each notification.
const PREVIEW_CHARS = 120;
// A run of Card Events of one kind, by one author, between the same lists, is
// one row when each follows the one before within this long: an import of 36
// questions reads as one event, not 36.
const FOLD_MS = 10 * 60 * 1000;
// The two switches, remembered per device.
const PREFS_KEY = "xy.bell";

const { fetchJSON, jpost, el, deriveTitle } = xyApp;

export interface BellUI {
  toggle: HTMLElement;
  badge: HTMLElement;
}

export interface BellDeps {
  mustDK(): DataKey;
  cardTitle(card: BoardCard): string;
  openCard(card: BoardCard): Promise<void>;
  highlightComment(eventId: number): Promise<void>;
  // showPanel opens the board's generic panel modal with a body of its own;
  // closePanel dismisses it, and its onClose runs once it is gone.
  showPanel(spec: Parameters<PanelShell["open"]>[0]): void;
  closePanel(): void;
}

export interface Bell {
  renderBadge(): void;
  close(): void;
}

interface Prefs { allBoards: boolean; unreadOnly: boolean }

function loadPrefs(): Prefs {
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") as Partial<Prefs>;
    return { allBoards: p.allBoards === true, unreadOnly: p.unreadOnly === true };
  } catch (_) {
    return { allBoards: false, unreadOnly: false };
  }
}
function savePrefs(p: Prefs): void {
  // Storage may be full or off; the switches then last as long as the page.
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(p)); } catch (_) { return; }
}

// The feed as /api/activity sends it (reads.go).
interface FeedEvent {
  id: number;
  board_id: number;
  card_id: number;
  type: string;
  created_at: string;
  unread?: boolean;
  mention?: boolean;
  mention_reply?: boolean;
  payload?: string;
  reply_to_id?: number;
  author_user_id?: number | null;
  author_username?: string | null;
  from_list_id?: number;
  to_list_id?: number;
}
interface FeedCard { board_id: number; list_id: number; kind: string; description: string; alias?: string; deleted?: boolean }
interface Feed {
  events: FeedEvent[];
  cards: Record<string, FeedCard>;
  lists: Record<string, { board_id: number; title: string }>;
  boards: Record<string, string>;
}

const isCardEvent = (type: string): boolean => type.startsWith("card_");
// The comment bucket of the unread rule (unread.go): a comment, or a reaction to one.
const inCommentBucket = (ev: FeedEvent): boolean =>
  ev.type === "comment" || (ev.type === "reaction" && ev.reply_to_id != null);

// A row: one event, or a folded run of Card Events (newest first).
interface Row { ev: FeedEvent; run: FeedEvent[] }

// continuesRun says ev belongs to the row whose run so far ends in last: the
// same kind of Card Event, by the same author, between the same lists, soon
// enough after.
function continuesRun(row: Row, ev: FeedEvent): boolean {
  const head = row.ev;
  if (!isCardEvent(ev.type) || ev.type !== head.type) return false;
  if (ev.board_id !== head.board_id || ev.author_user_id !== head.author_user_id) return false;
  if (ev.from_list_id !== head.from_list_id || ev.to_list_id !== head.to_list_id) return false;
  const last = row.run[row.run.length - 1];
  return Date.parse(last.created_at) - Date.parse(ev.created_at) <= FOLD_MS;
}

// foldRows folds each run of like Card Events into the row of its newest.
export function foldRows(events: readonly FeedEvent[]): Row[] {
  const rows: Row[] = [];
  for (const ev of events) {
    const prev = rows[rows.length - 1];
    if (prev && continuesRun(prev, ev)) prev.run.push(ev);
    else rows.push({ ev, run: [ev] });
  }
  return rows;
}

// describeCardEvent words a Card Event row: its verb (a count when it folds a
// run) and where it happened, from the titles of its lists.
function describeCardEvent(ev: FeedEvent, n: number, from: string, to: string): { verb: string; where: string } {
  switch (ev.type) {
    case "card_create": return { verb: n > 1 ? S.chrome.bell.cardCreateN(String(n)) : S.chrome.bell.cardCreate(), where: S.chrome.bell.inList(to) };
    case "card_move": return { verb: n > 1 ? S.chrome.bell.cardMoveN(String(n)) : S.chrome.bell.cardMove(), where: S.chrome.bell.moveLists(from, to) };
    default: return { verb: n > 1 ? S.chrome.bell.cardDeleteN(String(n)) : S.chrome.bell.cardDelete(), where: S.chrome.bell.fromList(from) };
  }
}

export function createBell(board: Board, ui: BellUI, deps: BellDeps): Bell {
  // renderNotifBadge shows the 🔔 badge iff any card has an unread bucket — red
  // when any of it mentions me.
  function renderNotifBadge(): void {
    const flags = Object.values(board.state.unread);
    ui.badge.hidden = !flags.some((u) => u.content || u.comments);
    ui.badge.classList.toggle("unread-dot-mention", flags.some((u) => u.mentions));
  }

  const prefs = loadPrefs();
  let notifPanelEl: HTMLElement | null = null;

  function closeNotifPanel(): void {
    if (!notifPanelEl) return;
    notifPanelEl.remove();
    notifPanelEl = null;
    ui.toggle.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", onNotifOutside, true);
    document.removeEventListener("keydown", onNotifKey, true);
  }
  function onNotifOutside(e: PointerEvent): void {
    if (notifPanelEl && e.target instanceof Node && !notifPanelEl.contains(e.target) && e.target !== ui.toggle) closeNotifPanel();
  }
  // Transient popups (this panel, the ⋯ menu, the label picker) claim Escape in
  // the CAPTURE phase and stop it there. They are not on the overlay stack — no
  // history entry, nothing to go back to — but they are the innermost dismissible
  // thing on screen, so Escape must close them without also closing the card
  // underneath. Capture is what puts them ahead of the stack's own listener.
  function onNotifKey(e: KeyboardEvent): void {
    if (e.key !== "Escape") return;
    e.stopImmediatePropagation();
    closeNotifPanel();
  }

  // readableBoards is the boards the feed covers, each with its key: this one,
  // or every board whose key this device holds. Offline, the board list cannot
  // be had, and this board is what there is.
  async function readableBoards(): Promise<Map<number, DataKey>> {
    const keys = new Map<number, DataKey>([[board.id, deps.mustDK()]]);
    if (!prefs.allBoards) return keys;
    let boards: { id: number }[] = [];
    try { boards = (await fetchJSON("/api/boards")) as { id: number }[]; } catch (_) { return keys; }
    await Promise.all(boards.map(async (b) => {
      if (keys.has(b.id)) return;
      const dk = await xyCrypto.loadCachedDK(b.id).catch(() => null);
      if (dk) keys.set(b.id, dk);
    }));
    return keys;
  }

  // segSwitch is a two-way switch: the kit's segmented control.
  function segSwitch(labels: [string, string], second: boolean, onPick: (second: boolean) => void): HTMLElement {
    const seg = el("div", { class: "seg seg-grow", role: "group" });
    labels.forEach((text, i) => {
      const on = (i === 1) === second;
      seg.append(el("button", {
        class: "seg-btn" + (on ? " active" : ""), type: "button", text, "aria-pressed": String(on),
        onclick: () => { if (!on) onPick(i === 1); },
      }));
    });
    return seg;
  }

  let shownBoards: number[] = [];

  async function openNotifPanel(): Promise<void> {
    if (notifPanelEl) { closeNotifPanel(); return; }
    const panel = el("div", { class: "popover notif-panel" });
    const body = el("div", { class: "notif-panel-body" });
    const switches = el("div", { class: "u-col u-gap-sm" });
    const drawSwitches = (): void => {
      switches.replaceChildren(
        segSwitch([S.chrome.bell.scopeBoard(), S.chrome.bell.scopeAll()], prefs.allBoards, (v) => { prefs.allBoards = v; savePrefs(prefs); drawSwitches(); void load(); }),
        segSwitch([S.chrome.bell.filterAll(), S.chrome.bell.filterUnread()], prefs.unreadOnly, (v) => { prefs.unreadOnly = v; savePrefs(prefs); drawSwitches(); void load(); }));
    };
    drawSwitches();
    panel.append(el("div", { class: "notif-panel-head" },
      el("div", { class: "u-row u-justify-between u-align-center u-gap-sm" },
        el("span", { class: "notif-panel-title", text: S.chrome.bell.title() }),
        el("button", {
          class: "btn btn-small", type: "button", text: S.chrome.bell.readAll(),
          onclick: async () => {
            try { await jpost("/api/read-all", { board_ids: shownBoards }); } catch (_) { return; }
            if (shownBoards.includes(board.id)) {
              board.state.unread = {};
              board.render();
              renderNotifBadge();
            }
            closeNotifPanel();
          },
        })),
      switches), body);
    ui.toggle.setAttribute("aria-expanded", "true");
    ui.toggle.parentElement?.append(panel);
    notifPanelEl = panel;
    document.addEventListener("pointerdown", onNotifOutside, true);
    document.addEventListener("keydown", onNotifKey, true);

    // load draws the feed for the switches as they stand. A later load (a
    // switch flipped while one was in flight) wins: the earlier one sees it is
    // stale and draws nothing.
    let seq = 0;
    async function load(): Promise<void> {
      const mine = ++seq;
      body.replaceChildren(el("div", { class: "notif-empty", text: S.chrome.bell.loading() }));
      const keys = await readableBoards();
      shownBoards = [...keys.keys()];
      let feed: Feed = { events: [], cards: {}, lists: {}, boards: {} };
      try {
        feed = (await fetchJSON(`/api/activity?boards=${shownBoards.join(",")}` + (prefs.unreadOnly ? "&unread=1" : ""))) as Feed;
      } catch (_) {
        // Offline or failed: the panel says there is nothing, as it always has.
      }
      const rows = await Promise.all(foldRows(feed.events).map((row) => renderRow(row, feed, keys)));
      if (notifPanelEl !== panel || mine !== seq) return; // closed, or switched, while loading
      const drawn = rows.filter((r): r is HTMLElement => r !== null);
      if (!drawn.length) {
        body.replaceChildren(el("div", { class: "notif-empty", text: prefs.unreadOnly ? S.chrome.bell.emptyUnread() : S.chrome.bell.empty() }));
        return;
      }
      body.replaceChildren(...drawn);
    }
    await load();
  }

  async function dec(dk: DataKey | undefined, b64: string | undefined): Promise<string> {
    if (!dk || !b64) return "";
    try { return await xyCrypto.decField(dk, b64); } catch (_) { return ""; }
  }

  // rowCard is the card a row names: the board's own when it is on the open
  // board, otherwise the feed's, opened with its board's key.
  async function rowCard(ev: FeedEvent, fc: FeedCard, dk: DataKey | undefined): Promise<{ card: BoardCard; live: BoardCard | undefined }> {
    const live = ev.board_id === board.id ? board.state.cards.find((c) => c.id === ev.card_id) : undefined;
    if (live) return { card: live, live };
    return {
      live,
      card: {
        id: ev.card_id, listId: fc.list_id, kind: fc.kind, rank: "", handoutMeta: null, createdAt: null,
        desc: await dec(dk, fc.description), alias: fc.alias ? await dec(dk, fc.alias) : null,
      },
    };
  }

  // listTitle names a list a row mentions, from the open board's state when it
  // is there.
  async function listTitle(id: number | undefined, feed: Feed, keys: Map<number, DataKey>): Promise<string> {
    if (id == null) return "";
    const own = board.state.lists.find((x) => x.id === id);
    if (own) return own.title;
    const l = feed.lists[String(id)];
    return l ? dec(keys.get(l.board_id), l.title) : "";
  }

  // markRead reads a row's unread events, card by card. A Card Event has no
  // content id of its own: any content_read_id reads it. The server answers
  // with what is still unread on the card.
  async function markRead(run: readonly FeedEvent[]): Promise<void> {
    const reads = new Map<number, { content_read_id?: number; comment_read_id?: number }>();
    for (const ev of run.filter((e) => e.unread)) {
      const r = reads.get(ev.card_id) ?? {};
      if (inCommentBucket(ev)) r.comment_read_id = Math.max(r.comment_read_id ?? 0, ev.id);
      else r.content_read_id = Math.max(r.content_read_id ?? 0, isCardEvent(ev.type) ? 0 : ev.id);
      reads.set(ev.card_id, r);
    }
    const here = run[0].board_id === board.id;
    await Promise.all([...reads].map(async ([cardId, body]) => {
      let left: UnreadFlags;
      try { left = (await jpost(`/api/cards/${cardId}/read`, body)) as UnreadFlags; } catch (_) { return; }
      if (!here) return;
      if (left.content || left.comments) board.state.unread[cardId] = left;
      else delete board.state.unread[cardId];
    }));
    if (here && reads.size) {
      board.render();
      renderNotifBadge();
    }
  }

  // openRow goes to what a row is about: the card here, or on its own board.
  function openRow(ev: FeedEvent, live: BoardCard | undefined): void {
    closeNotifPanel();
    if (!live) {
      location.href = `/board/${ev.board_id}?card=${ev.card_id}` + (ev.type === "comment" ? `&comment=${ev.id}` : "");
      return;
    }
    void deps.openCard(live).then(() => { if (ev.type === "comment") void deps.highlightComment(ev.id); });
  }

  // showEdit opens a description edit in the panel modal: who and when, the
  // diff in the reader's brief/full view (the switch is the timeline's own
  // preference), and the way on to the card. The card opens from the modal's
  // onClose: opening it while the modal's history entry is still being popped
  // would let that pop take the card's entry instead.
  async function showEdit(ev: FeedEvent, title: string, dk: DataKey | undefined, meta: string, live: BoardCard | undefined): Promise<void> {
    const opened = await openPayload(dk ?? null, ev.type, ev.payload).catch(() => UNREADABLE);
    if (opened.kind !== "desc_edit") { openRow(ev, live); return; }
    closeNotifPanel();
    const diffBox = el("div");
    const views = el("div");
    const draw = (): void => {
      const full = diffView() === "full";
      views.replaceChildren(segSwitch([S.board.feed.optBrief(), S.board.feed.optFull()], full, (v) => {
        storeDiffView(v ? "full" : "brief");
        draw();
      }));
      diffBox.replaceChildren(renderDescDiff(opened.before, opened.after, diffView()));
    };
    draw();
    let thenCard = false;
    const body = el("div", { class: "u-col u-gap-md" },
      el("div", { class: "tl-meta", text: opened.author ? `${opened.author} · ${meta}` : meta }),
      views, diffBox);
    deps.showPanel({
      icon: "pencil", title, body, done: S.board.actions.close(),
      actions: [{ text: S.chrome.bell.openCard(), onclick: () => { thenCard = true; deps.closePanel(); } }],
      onClose: () => { if (thenCard) openRow(ev, live); },
    });
  }

  // renderRow draws one row, or null for an event whose card the feed did not
  // name (reaped since).
  async function renderRow(row: Row, feed: Feed, keys: Map<number, DataKey>): Promise<HTMLElement | null> {
    const { ev, run } = row;
    const fc = feed.cards[String(ev.card_id)];
    if (!fc) return null;
    const dk = keys.get(ev.board_id);
    const { card, live } = await rowCard(ev, fc, dk);
    let verb = ev.mention ? (ev.mention_reply ? S.chrome.bell.mentionReply() : S.chrome.bell.mention()) : eventVerb(ev.type);
    let where = "";
    if (isCardEvent(ev.type)) {
      ({ verb, where } = describeCardEvent(ev, run.length,
        await listTitle(ev.from_list_id, feed, keys), await listTitle(ev.to_list_id, feed, keys)));
    }
    const parts = [
      prefs.allBoards ? feed.boards[String(ev.board_id)] : "",
      `${eventAuthor(ev, board.state.me, board.state.memberNames)} ${verb}`,
      run.length === 1 ? deps.cardTitle(card) : "",
      where,
      new Date(ev.created_at).toLocaleString("ru-RU"),
    ];

    const rowEl = el("button", { class: "notif-row", type: "button", disabled: !!fc.deleted });
    if (run.some((e) => e.unread)) rowEl.append(el("span", { class: "unread-dot" + (ev.mention ? " unread-dot-mention" : "") }));
    const bodyWrap = el("div", { class: "notif-row-body" },
      el("div", { class: "notif-row-meta", text: parts.filter(Boolean).join(" · ") }));
    if (ev.type === "comment" || ev.type === "reaction") {
      const opened: OpenedPayload = await openPayload(dk ?? null, ev.type, ev.payload).catch(() => UNREADABLE);
      bodyWrap.append(el("div", { class: "notif-row-preview u-clip-fade", text: deriveTitle(commentText(opened), PREVIEW_CHARS) }));
    }
    rowEl.append(bodyWrap);
    if (fc.deleted) return rowEl;
    rowEl.addEventListener("click", () => { void markRead(run); });
    if (ev.type === "desc_edit") {
      const meta = `${eventAuthor(ev, board.state.me, board.state.memberNames)} · ${new Date(ev.created_at).toLocaleString("ru-RU")}`;
      rowEl.addEventListener("click", () => { void showEdit(ev, deps.cardTitle(card), dk, meta, live); });
    } else {
      rowEl.addEventListener("click", () => openRow(ev, live));
    }
    return rowEl;
  }

  ui.toggle.addEventListener("click", () => { if (notifPanelEl) closeNotifPanel(); else void openNotifPanel(); });

  return { renderBadge: renderNotifBadge, close: closeNotifPanel };
}
