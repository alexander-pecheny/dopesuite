// board.ts — kanban board: unlock, render lists/cards (derived titles),
// drag-reorder with fractional ranks, card detail + timeline + labels.
import { overlayStack } from "./overlaystack.js";
import { modal } from "./modal.js";
import { type Board, boardMenu, createPanelShell, listMenu, listNumbers, listScope, type ListScope, openPanel, type Panel, registerPanel } from "./panels.js";
import { createRewrites } from "./rewrites.js";
import { createReplacePanel } from "./replace.js";
import { createCloneListPanel, createMoveListPanel } from "./movelist.js";
import { createListsManage, unitsOf } from "./listsmanage.js";
import { createAddListPanel, createList } from "./addlist.js";
import { progress } from "./chgk/themes.js";
import { createImportPanel } from "./importpack.js";
import { createExportPanel } from "./export.js";
import { createStatsPanel } from "./statspanel.js";
import { createHandoutsPanel } from "./handouts.js";
import { createMassPanel } from "./masspanel.js";
import { createLabelFilter, shownCards } from "./labelfilter.js";
import { createLabelsEditor, sortLabels } from "./labelsedit.js";
import { createTesterList } from "./testerlist.js";
import { createBundleExportPanel } from "./bundleexport.js";
import { createBundleImport } from "./bundleimportpanel.js";
import { createUnsentPanel } from "./unsent.js";
import { createCopyBoardPanel } from "./copyboard.js";
import { createFontsPanel } from "./fontspanel.js";
import { createAuthorCountPanel } from "./authorcount.js";
import { createAppealsPanels, isAppeals, isManual } from "./appealspanel.js";
import { appealHeading, appealProof, createAppealCard, statusText } from "./appealcard.js";
import { analogous, composeVote, parseAppeal, parseMeta, questionCard, readyStatus, takenByGameJury, tally, verdictStatus, type Vote } from "./appeals.js";
import { xyApp, xySizes } from "./app.js";
import { xyInstance } from "./instance.js";
import { xyCrypto } from "./crypto.js";
import { xyRank } from "./rank.js";
import { chgk4s } from "./chgk/chgk.js";
import { fillPreviewImages, renderPreviewCard } from "./chgk/preview.js";
import { createCardLabels } from "./cardlabels.js";
import { createBell } from "./bell.js";
import { xyVersions } from "./versions.js";
import { missingFields, missingTitle } from "./missingfields.js";
import { xyListExport } from "./listexport.js";
import { carriesHandouts, counter, exported, isTheme, KIND, ladder, numbered, testable, versioned } from "./chgk/cardkind.js";
import { label as kindLabel } from "./kindlabel.js";
import { xySync } from "./sync.js";
import { createBoardMembers } from "./boardmembers.js";
import { DEFAULT_SETTINGS } from "./boardsettings.js";
import { createBoardSettingsPanel } from "./boardsettingspanel.js";
import { authorPills } from "./authorpills.js";
import { create as createAttachments } from "./attachments.js";
import { boardFonts } from "./boardfonts.js";
import { createUnlock, listType, tourCommentFirst } from "./unlock.js";
import { boardOrder, byRank, dragAfterIn, dragAfterInX, placeBlock, rankAfterMove, rankForSlot } from "./dragrank.js";
import { scrollAtEdges } from "./edgescroll.js";
import { createTimeline, eventAuthor } from "./timeline.js";
import { openPayloads, sealPayload } from "./eventpayload.js";
import { createCardDetail, nowStamp } from "./carddetail.js";
import { createDwell, liveTestMode } from "./testmode.js";
import { createChangePass } from "./changepass.js";
import { createPassCheck, passCheckStore } from "./passcheck.js";
import { sendPassphrase } from "./passphrasetg.js";
import { createNameOverflow } from "./nameoverflow.js";
import { middleTrim } from "./middletrim.js";
import { createTransfer } from "./transfer.js";
import { type AnnounceCity, newKey, parseSession, type SessionMeta, serializeSession, sessionLabel, sessionNumbers, type Tester, testerNames, type TitleMode, whoSaw } from "./sessions.js";
import { type CardSeen, parseCardSeen, seenBy, type SeenPlaying, sessionRef, serializeCardSeen } from "./seen.js";
import * as people from "./people.js";
import { createSessionsPanel } from "./sessionspanel.js";
import { byColour, colorField, labelFill, labelInk, LABEL_COLORS } from "./colorpick.js";
import { centreInk } from "./inkcentre.js";
import { createColumnCache, placeChildren, rowsByCard } from "./columncache.js";
import { anchorPopup } from "./popup.js";
import { xyMass } from "./massaction.js";
import { xySearchIndex } from "./searchindex.js";
import type { BoardKeymeta, DataKey } from "./crypto.js";
import { xyStore } from "./store.js";
import type { OpBody } from "./store.js";
import type { BoardCard, BoardLabel, BoardList, BoardState, CardLabel } from "./unlock.js";
import type { MembersState } from "./boardmembers.js";
import type { MenuItem, Timeline } from "./timeline.js";
import type { PreviewCardLike } from "./carddetail.js";
import { icon, iconed } from "./icons_gen.js";
import S from "./i18nstrings.js";

// How often an open board re-checks the test-mode dwell and its badge.
const TEST_DWELL_POLL_MS = 60_000;
// Quiet time after the last change before the search index is rebuilt.
const REINDEX_DEBOUNCE_MS = 800;

const { fetchJSON, jpost, jpatch, jput, jdelete, el, byId, errMsg, deriveTitle, onCmdEnter } = xyApp;
const { keyBetween } = xyRank;

function q(sel: string): HTMLElement {
  const node = document.querySelector<HTMLElement>(sel);
  if (!node) throw new Error(`page is missing ${sel}`);
  return node;
}

// Mutation wrappers — every board mutation flows through the sync engine, which
// sends it immediately when online or queues it (returning a negative temp id
// for creates) when offline, reconciling on reconnect. `create` mints an id;
// the rest return { id: null }. See sync.js.
const create = (kind: string, path: string, body: OpBody): Promise<{ id: number | null }> =>
  xySync.mutate({ kind, method: "POST", path, body, board: boardId, mint: true });
const post = (kind: string, path: string, body: OpBody): Promise<unknown> =>
  xySync.mutate({ kind, method: "POST", path, body, board: boardId });
const patch = (kind: string, path: string, body: OpBody): Promise<unknown> =>
  xySync.mutate({ kind, method: "PATCH", path, body, board: boardId });
const put = (kind: string, path: string, body: OpBody): Promise<unknown> =>
  xySync.mutate({ kind, method: "PUT", path, body, board: boardId });
const del = (kind: string, path: string): Promise<unknown> =>
  xySync.mutate({ kind, method: "DELETE", path, board: boardId });

const boardId = Number(location.pathname.split("/").pop());

// The ☰ is data, and two things change it: the role (which arrives with the
// snapshot, after the menu is first built) and the mass-mode toggle, whose row
// is its own way out.
function refreshBoardMenu(): void {
  window.dopeMenu?.setExtras(boardMenu());
}

const statusNode = byId("status");
const kanban = byId("kanban");
const titleNode = byId("boardTitle");
const importButton = el("button", { class: "btn btn-ghost btn-small crumb-action", type: "button", title: S.import.pack.menuTitle(), "aria-label": S.import.pack.label(), hidden: true },
  leadIcon(icon("file-up")), el("span", { class: "crumb-action-label", text: S.import.pack.label() }));
titleNode.after(importButton);

// The board's live state: the decrypted snapshot (unlock.js BoardState) plus the
// members roster boardmembers.js merges onto it.
type LiveState = BoardState & MembersState;

const state: LiveState = { role: "editor", name: "", lists: [], groups: [], cards: [], labels: [], fonts: [], sessions: [], cardLabels: [], cardSessions: [], tourTesters: [], tourDeclarations: [], members: [], memberNames: {}, me: null, unread: {}, commentCounts: {}, sizes: { ...xySizes.DEFAULT }, defaultAuthor: "", cardTitle: "question", feedDefault: "all", timezone: "", announceCities: null, sessionTitleMode: "", votes: [], ratingToken: "", settings: { ...DEFAULT_SETTINGS } };
let dk: DataKey | null = null;
// Whether that key came out of the cache rather than off the unlock overlay —
// the Passphrase Check's one question (passcheck.ts).
let dkFromCache = false;
// A ?card=… link: the reader came for one question, not for a quiz.
const deepLink = new URLSearchParams(location.search).has("card");
function mustDK(): DataKey {
  if (!dk) throw new Error(S.board.error.noKey());
  return dk;
}
// One-shot guard per card-drag gesture: set true the moment a drop commits the
// move, so a stray duplicate drop is ignored and dragend can tell an aborted
// gesture (which must re-render to undo `dragover`'s DOM relocation) from a real one.
let cardDragCommitted = false;
// Board-level list drag: the dragged list's id + the same commit/abort guard.
// A grouped list drags its whole group as one block (reorder INSIDE a group
// lives in the lists-management dialog).
let listDragId: number | null = null;
let listDragCommitted = false;

const badge = xyApp.syncBadge(statusNode, boardId);
const setStatus = badge.set;

// ---- boot + unlock ----
// The whole boot → unlock → snapshot-load flow lives in unlock.js; the board
// hands it the DOM nodes, the singletons and the callbacks it owns.
const unlock = createUnlock({
  boardId,
  ui: {
    overlay: byId("unlockOverlay"),
    form: byId<HTMLFormElement>("unlockForm"),
    pass: byId<HTMLInputElement>("unlockPass"),
    message: byId("unlockMessage"),
    forgot: byId("unlockForgot"),
    exit: byId("unlockExit"),
    exitBtn: byId("unlockExitBtn"),
  },
  crypto: xyCrypto,
  sync: xySync,
  net: xyApp,
  status: badge,
  applySizes: xySizes.apply,
  onDK: (k, from) => {
    dk = k;
    dkFromCache = from === "cached";
    if (!dkFromCache) passCheck.stamp(); // they just typed the words, correctly
  },
  exit: { deleteBoard, leaveBoard },
  onName: (name) => {
    titleNode.textContent = name;
    document.title = name + " · xy";
  },
  onState: (s, { realIds }) => {
    Object.assign(state, s);
    cardDetail.followRealId(realIds);
    sessionMetaCache = new Map();
    document.title = state.name + " · xy";
    refreshBoardMenu(); // the role came with the snapshot; delete-board wants it
    // Feed the person directory. The tester names are plaintext in hand at this
    // moment, so this costs a pass over a handful of sessions and no decryption.
    rememberPeople();
    render();
    byId("notifToggle").hidden = !xyInstance.offers("activity");
    renderNotifBadge();
    // best-effort, online only: the author-name map for timelines, and the
    // invite links whose pending count the ☰ row shows.
    void boardMembers.load().then(refreshBoardMenu);
    void rewrites.convertLegacyVersions();
    if (dk) void xySearchIndex.refreshComments(boardId, dk);
    cardDetail.maybeOpenDeepLink(); // open a ?card=… / &comment=… deep link on first load
    if (xyInstance.offers("passphrase")) passCheck.maybe({
      owner: state.role === "owner",
      cached: dkFromCache,
      online: xySync.isOnline(),
      testMode: testMode.sessionFor(boardId) != null,
      deepLink,
    });
  },
  onUnavailable: () => {
    kanban.hidden = true;
    titleNode.textContent = S.board.page.offline();
    statusNode.title = S.board.page.offlineHint();
  },
});

// There is no live push from the server, so a tab left in the background misses
// remote changes made meanwhile. Re-pull the authoritative snapshot when the tab
// returns to the foreground (only once unlocked). load() itself skips the network
// fetch when offline or when local edits are still queued, and its `loading`
// guard dedupes this against the sync engine's own onBoardSynced reloads.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && dk) void unlock.load();
});

// ---- board sizes (workspace width / list width / card height) ----
// A per-user display preference, edited on /profile (see profile.js) and
// delivered in the board snapshot; here it only drives the three CSS vars.
// Apply defaults immediately so the vars are defined; the snapshot then
// overrides state.sizes with the user's saved values (see the load path).
xySizes.apply(state.sizes);

// renameBoard / deleteBoard touch board-level metadata, which isn't part of the
// per-board sync outbox (lists/cards) — so both are online-only. The server
// tombstones the board (owner-only); the reaper destroys it after 14 days.
async function renameBoard(): Promise<void> {
  const name = prompt(S.board.rename.boardPrompt(), state.name || "");
  if (name == null) return;
  const t = name.trim();
  if (!t || t === state.name) return;
  if (!xySync.requireOnline(S.board.rename.boardOffline())) return;
  setStatus("saving");
  try {
    await jpatch(`/api/boards/${boardId}`, { name: t });
    state.name = t;
    titleNode.textContent = t;
    document.title = t + " · xy";
    setStatus("saved");
  } catch (err) { setStatus("error"); alert(S.board.rename.failed(errMsg(err))); }
}

// Everything this device holds for a board, dropped together — the key, the
// names it fed the person directory, its readable words (ADR-0008), and the
// ciphertext Mirror, which is dead weight once the key that read it is gone.
async function forgetLocal(): Promise<void> {
  try { await xyCrypto.forgetDK(boardId); } catch (_) {}
  people.forget(boardId);
  await xySearchIndex.forget(boardId);
  try { await xyStore.deleteSnapshot(boardId); } catch (_) {}
  try { await xyStore.deleteSnapshotBase(boardId); } catch (_) {}
}

// deleteBoard and leaveBoard take the name rather than reading `state`: the
// passphrase overlay offers both to someone who never unlocked the board and so
// has no state at all. Neither act is owner-gated here — the menu offers each to
// the role it belongs to and the server says the rule itself.
async function deleteBoard(name: string): Promise<void> {
  if (!xySync.requireOnline(S.board.delete.offline())) return;
  const warn = S.board.delete.warn();
  const want = (name || "").trim();
  if (want) {
    const typed = prompt(`${warn}\n\n${S.board.delete.typeName(want)}`);
    if (typed == null) return;
    if (typed.trim() !== want) { alert(S.board.delete.mismatch()); return; }
  } else if (!confirm(`${warn} ${S.board.delete.continueQ()}`)) return;
  try {
    await jdelete(`/api/boards/${boardId}`);
    await xySync.forgetBoard(boardId);
    await forgetLocal();
    location.href = "/";
  } catch (err) { alert(S.board.delete.failed(errMsg(err))); }
}

async function leaveBoard(name: string): Promise<void> {
  if (!xySync.requireOnline(S.board.leave.offline())) return;
  const what = (name || "").trim() ? S.board.leave.targetNamed(name.trim()) : S.board.leave.targetThis();
  if (!confirm(S.board.leave.confirm(what))) return;
  try {
    await jdelete(`/api/boards/${boardId}/membership`);
    await xySync.forgetBoard(boardId);
    await forgetLocal();
    location.href = "/";
  } catch (err) { alert(S.board.leave.failed(errMsg(err))); }
}

// ---- members / sharing ----
// The members/sharing seam lives in boardmembers.js; it caches the roster onto
// `state` (memberNames feeds the timeline's author names) and owns its overlay.
const boardMembers = createBoardMembers(state, boardId, () => refreshBoardMenu());

// ---- read markers (blue dots) + 🔔 activity bell ----
// Every user wants to read every OTHER user's changes; own edits never count.
// Read-tracking is online-only best-effort (like the members roster load): it never
// goes through the sync outbox, so it's simply skipped offline.
// unreadDotFor builds a card's dot: red for a mention, blue otherwise.
function unreadDotFor(u: { mentions?: boolean }, extra: string): HTMLElement {
  const mention = u.mentions ? " unread-dot-mention" : "";
  const title = u.mentions ? S.board.unread.mention() : S.board.unread.dot();
  return el("span", { class: "unread-dot " + extra + mention, title });
}

// authorPill is a question author's initials on a colour of their own.
function authorPill(p: { name: string; initials: string; color: string }): HTMLElement {
  const pill = el("span", { class: "kcard-chip kcard-author", title: p.name }, el("span", { text: p.initials }));
  pill.style.background = labelFill(p.color);
  pill.style.color = labelInk(p.color);
  return pill;
}

// cardCorner is a card's top-right corner: its unread dot, its authors when the
// board shows them, and its comment count, side by side. Null when it has none.
function cardCorner(card: BoardCard): HTMLElement | null {
  const u = state.unread[card.id];
  const n = state.commentCounts[card.id] || 0;
  const dot = u && (u.content || u.comments);
  const authors = state.settings.authors ? authorPills(card) : [];
  if (!dot && !n && !authors.length) return null;
  const corner = el("span", { class: "kcard-corner" });
  if (dot) corner.append(unreadDotFor(u, "kcard-unread"));
  corner.append(...authors.map(authorPill));
  if (n) corner.append(el("span", { class: "kcard-comments", title: S.board.card.commentsTitle(String(n)) }, ...iconed("message-circle", String(n))));
  return corner;
}

// refreshCardCorner redraws one kanban card's corner in place (cheaper than a
// full render() and doesn't disturb drag state).
function refreshCardCorner(cardId: number): void {
  const node = kanban.querySelector(`.kcard[data-card-id="${cardId}"]`);
  if (!node) return;
  const card = state.cards.find((c) => c.id === cardId);
  if (card) columns.forget(card.listId);
  node.querySelector(".kcard-corner")?.remove();
  const corner = card && cardCorner(card);
  if (!corner) return;
  node.prepend(corner);
  centreInk(corner, ".kcard-chip");
}


const cardsOf = (listId: number): BoardCard[] => state.cards.filter((c) => c.listId === listId).sort(byRank);
const labelById = (id: number) => state.labels.find((l) => l.id === id);
const sessionById = (id: number) => state.sessions.find((s) => s.id === id);

let sessionMetaCache = new Map<number, SessionMeta>();
function sessionMeta(id: number): SessionMeta | null {
  const hit = sessionMetaCache.get(id);
  if (hit) return hit;
  const s = sessionById(id);
  if (!s) return null;
  const m = parseSession(s.meta);
  sessionMetaCache.set(id, m);
  return m;
}

function titleMode(): TitleMode {
  const m = state.sessionTitleMode;
  return m === "title" || m === "date" ? m : "date-title";
}

function sessionName(id: number): string {
  const m = sessionMeta(id);
  return m ? sessionLabel(m, titleMode()) : S.board.sessions.fallback();
}

function playingsOf(cardId: number): number[] {
  const ids = state.cardSessions.filter((p) => p.cardId === cardId).map((p) => p.sessionId);
  ids.sort((a, b) => {
    const ma = sessionMeta(a), mb = sessionMeta(b);
    return ((mb && mb.date) || "").localeCompare((ma && ma.date) || "") || b - a;
  });
  return ids;
}

// The card's Playings as the Seen fold reads them (seen.ts).
function seenPlayings(cardId: number): SeenPlaying[] {
  return playingsOf(cardId).map((sid) => {
    const m = sessionMeta(sid);
    return { ref: sessionRef(sid, m), testers: (m && m.testers) || [] };
  });
}

function seenOf(cardId: number): Tester[] {
  const card = state.cards.find((c) => c.id === cardId);
  return seenBy(seenPlayings(cardId), parseCardSeen(card && card.seen));
}

async function patchSessionMeta(id: number, meta: string): Promise<void> {
  await patch("patchSession", `/api/sessions/${id}`, { meta: await xyCrypto.encField(mustDK(), meta) });
  const s = state.sessions.find((x) => x.id === id);
  if (s) s.meta = meta;
  sessionMetaCache.delete(id);
}

// writeSeen stores a card's hand corrections. An absence is keyed by the
// Session's key, so a Session from before keys existed gets one first:
// otherwise the absence would name a row id that means nothing after a
// Transfer.
async function writeSeen(card: BoardCard, next: CardSeen): Promise<void> {
  for (const sid of playingsOf(card.id)) {
    const m = sessionMeta(sid);
    const ref = sessionRef(sid, m);
    if (!m || m.key || !next.absent[ref]) continue;
    const keyed = { ...m, key: newKey() };
    await patchSessionMeta(sid, serializeSession(keyed));
    next.absent[sessionRef(sid, keyed)] = next.absent[ref];
    delete next.absent[ref];
  }
  const raw = serializeCardSeen(next);
  await patch("patchCard", `/api/cards/${card.id}`, { seen: raw ? await xyCrypto.encField(mustDK(), raw) : "" });
  card.seen = raw || null;
  rememberPeople();
}

// Feed the Person Directory: every name this board knows, from its Sessions and
// from the people added to questions by hand.
function rememberPeople(): void {
  people.remember(boardId, state.name, [
    ...state.sessions.flatMap((s) => parseSession(s.meta).testers),
    ...state.cards.flatMap((c) => parseCardSeen(c.seen).extra),
  ]);
}

function assignmentsOf(cardId: number, sessionId: number | null | undefined): CardLabel[] {
  return state.cardLabels.filter((a) =>
    a.cardId === cardId && (sessionId === undefined || a.sessionId === sessionId));
}

function sessionsOfCard(cardId: number): SessionMeta[] {
  const out: SessionMeta[] = [];
  for (const sid of playingsOf(cardId)) {
    const m = sessionMeta(sid);
    if (m) out.push(m);
  }
  return out;
}

// ---- render ----
const groupById = (id: number) => state.groups.find((g) => g.id === id);

// listsInGroup returns a group's member lists in board (rank) order.
function listsInGroup(groupId: number): BoardList[] {
  return state.lists.filter((l) => l.groupId === groupId).sort(byRank);
}

// The seam every panel works through (panels.ts).
const board: Board = {
  id: boardId,
  state,
  dk: mustDK,
  cardsOf,
  listsInGroup,
  groupById,
  assignmentsOf,
  playingsOf,
  seenPlayings,
  seenOf,
  writeSeen,
  sessionMeta,
  sessionName,
  verbs: { create, post, patch, put, del },
  render,
  setStatus,
  reload: () => unlock.load(),
};

// ---- test mode (ADR-0012) ----
// The device-local autopilot of a test evening: while a session is live here,
// a minute on an open card — or a comment on it — marks the card with the
// test. The kernel and the rules live in testmode.ts; this block is the
// board's wiring: the dwell watcher on the open card, the topbar badge, and
// the hooks the card detail, the feed and the tests panel call into.
const testMode = liveTestMode();
const testDwell = createDwell({
  now: () => Date.now(),
  setTimer: (fn, ms) => window.setTimeout(fn, ms),
  clearTimer: (id) => window.clearTimeout(id as number),
  tryMark: (cardId) => {
    const sid = testMode.sessionFor(boardId);
    if (sid == null) return false; // no mode live: leave the dwell to retry
    if (testMode.allowMark(boardId, cardId)) void markTestOnCard(cardId, sid);
    return true;
  },
});

async function markTestOnCard(cardId: number, sessionId: number): Promise<void> {
  const card = state.cards.find((c) => c.id === cardId);
  if (card) await cardLabels.ensurePlaying(card, sessionId);
}

// The session a comment on this card is born tagged with (timeline dep). A
// card already carrying the test tags freely; a hand-unmarked one tags not at
// all — a tag the card's picker cannot reproduce helps nobody.
function testTagFor(cardId: number): number | null {
  const sid = testMode.sessionFor(boardId);
  if (sid == null) return null;
  if (playingsOf(cardId).includes(sid)) return sid;
  // A card no test plays is never marked, so its comment is never tagged either.
  if (!testable(state.cards.find((c) => c.id === cardId)?.kind)) return null;
  return testMode.allowMark(boardId, cardId) ? sid : null;
}

function setTestMode(sessionId: number | null): void {
  if (sessionId == null) testMode.stop();
  else testMode.start(boardId, sessionId);
  updateTestBadge();
}

const testBadge = el("button", {
  class: "action-icon testmode-badge", type: "button", hidden: true,
  onclick: () => popupMenu(testBadge, [{ label: S.board.testmode.stop(), onClick: () => setTestMode(null) }]),
});
byId("notifToggle").before(testBadge);

function updateTestBadge(): void {
  const sid = testMode.sessionFor(boardId);
  testBadge.hidden = sid == null;
  if (sid == null) return;
  const name = sessionName(sid);
  testBadge.title = S.board.testmode.badge(name);
  testBadge.setAttribute("aria-label", testBadge.title);
  testBadge.replaceChildren(icon("flask-conical"), el("span", { class: "testmode-badge-name u-clip-fade", text: name }));
}

// The timer a backgrounded tab throttles is only a wake-up call; coming back
// to the tab, and a once-a-minute tick, re-ask the wall clock — which is also
// how the badge learns the idle hour has run out.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    testDwell.check();
    updateTestBadge();
  }
});
window.addEventListener("pagehide", () => testDwell.check());
window.setInterval(() => {
  testDwell.check();
  updateTestBadge();
}, TEST_DWELL_POLL_MS);

// ---- 🔔 bell: the badge and the panel of recent other-authored activity ----
const bell = createBell(board, { toggle: byId("notifToggle"), badge: byId("notifBadge") }, {
  mustDK,
  cardTitle,
  openCard: (card) => cardDetail.openCard(card),
  highlightComment: (id) => cardDetail.highlightComment(id),
  showPanel: (spec) => shell.open(spec),
  closePanel: () => panelModal.close(),
});
const renderNotifBadge = (): void => bell.renderBadge();

// countLabel says what is on a board or in a list — questions, SI themes, or
// both — with the Russian plural the Catalog's template picks for each. A list
// of one kind says only its own, which is the usual case.
function countLabel(questions: number, themes: number): string {
  if (!themes) return S.board.count.questions(questions);
  if (!questions) return S.board.count.themes(themes);
  return S.board.count.both(S.board.count.questions(questions), S.board.count.themes(themes));
}

// renderBoardTitle writes the crumb: the board's name, then how many questions
// are on it. It rides on render() rather than on the snapshot, so adding or
// deleting a card moves the number with it. Hidden at zero — a board with
// nothing on it does not need telling.
function renderBoardTitle(): void {
  const n = state.cards.filter((c) => counter(c.kind) === "question").length;
  const themes = state.cards.filter((c) => counter(c.kind) === "theme").length;
  titleNode.replaceChildren(state.name);
  if (n || themes) titleNode.append(el("span", { class: "board-qcount", text: countLabel(n, themes) }));
  importButton.hidden = false;
  fitBoardTitle();
}

// fitBoardTitle drops the question count when the name and the count do not
// both fit on a narrow header: every list head says its own count, and the
// name is what the crumb is for. Only a name too long even alone fades.
let titleFitQueued = false;
function fitBoardTitle(): void {
  if (titleFitQueued) return;
  titleFitQueued = true;
  requestAnimationFrame(() => {
    titleFitQueued = false;
    const count = titleNode.querySelector<HTMLElement>(".board-qcount");
    if (!count) return;
    // The crumb or the whole trail can be what cuts it off.
    const trail = titleNode.parentElement;
    const cut = (): boolean => titleNode.scrollWidth > titleNode.clientWidth + 1 ||
      (!!trail && titleNode.getBoundingClientRect().right > trail.getBoundingClientRect().right + 1);
    count.hidden = false;
    count.hidden = cut();
    titleNode.classList.toggle("is-clipped", cut());
  });
}
window.addEventListener("resize", fitBoardTitle);

// The Search Index is written by whoever holds the key (ADR-0008), and on this
// page that is every render: the state it reads is already plaintext, so this
// costs a walk over the cards and one IndexedDB put, no decryption. Debounced,
// because a drag renders on every frame.
let reindexTimer = 0;
function scheduleReindex(): void {
  clearTimeout(reindexTimer);
  reindexTimer = setTimeout(() => {
    const lists = [...state.lists].sort(byRank);
    const cards = boardOrder(state.lists, state.cards);
    void xySearchIndex.putCards(
      boardId,
      state.name,
      lists.map((l) => ({ id: l.id, title: l.title })),
      cards.map((c) => ({ id: c.id, list: c.listId, kind: c.kind, desc: c.desc, alias: c.alias || "" })),
    );
  }, REINDEX_DEBOUNCE_MS);
}

// Every column is drawn from these inputs alone: whatever a card or a list head
// shows has to be in one of the two, or a change to it will not be redrawn.
const columns = createColumnCache();
const boardInputs = (): unknown =>
  [state.labels, state.sessions, state.sessionTitleMode, state.cardTitle, state.settings, mass.mode, labelFilter.active()];

function columnInputs(): (list: BoardList, numbers?: Array<string | null>) => unknown {
  const shared = boardInputs();
  const keep = labelFilter.keep();
  const perCard = [state.cardLabels, state.cardSessions, state.votes].map((rows) => rowsByCard<{ cardId: number }>(rows));
  return (list, numbers) => [
    shared, list, list.groupId != null ? groupById(list.groupId)?.name : null, numbers,
    cardsOf(list.id).map((c) => [c, keep?.(c), state.unread[c.id], state.commentCounts[c.id], perCard.map((rows) => rows.get(c.id))]),
  ];
}

function render(): void {
  kanban.hidden = false;
  scheduleReindex();
  renderBoardTitle();
  // render always runs on a fresh snapshot, which is where a session deleted
  // on ANOTHER device shows up — a mode left pointing at it must switch off.
  const liveSid = testMode.sessionFor(boardId);
  if (liveSid != null && !state.sessions.some((s) => s.id === liveSid)) testMode.stop();
  updateTestBadge();
  testNumbers = sessionNumbers(state.sessions);
  // The list "⋯" menu floats on <body>: a rebuild would strand it next to a
  // stale anchor, so close it with the DOM it was opened for.
  if (openListMenu) openListMenu.close();
  const scrollLeft = kanban.scrollLeft;
  const inputs = columnInputs();
  const placed: HTMLElement[] = [];
  const place = (list: BoardList, numbers?: Array<string | null>): void => {
    placed.push(columns.column(list.id, inputs(list, numbers), () => {
      const col = renderList(list, numbers);
      fitListTitles(col);
      return col;
    }));
  };
  const sorted = [...state.lists].sort(byRank);
  // Walk the lists in board order; a maximal run of consecutive lists sharing a
  // group_id gets continuous numbering. On the board the members render as
  // ordinary lists, each with a small 🔗group tag underneath (a bordered
  // wrapper box around the run used to trap the board's scroll).
  let i = 0;
  while (i < sorted.length) {
    const l = sorted[i];
    if (l.groupId != null) {
      const run: BoardList[] = [];
      while (i < sorted.length && sorted[i].groupId === l.groupId) { run.push(sorted[i]); i++; }
      for (const list of run) place(list, listNumbers(board, list));
    } else {
      place(l);
      i++;
    }
  }
  // A redrawn column starts at its top and a moved one loses its scroll. Only
  // those are read: asking an off-screen list for its scroll lays it out.
  const cardsOn = new Map([...kanban.children].map((c) => [(c as HTMLElement).dataset.listId, c.querySelector(".kcards")]));
  const scrolls = placed.filter((col, i) => kanban.children[i] !== col)
    .map((col) => [col.querySelector(".kcards"), cardsOn.get(col.dataset.listId)?.scrollTop ?? 0] as const);
  placeChildren(kanban, [...placed, renderAddList()]);
  centreInk(kanban, '.kcard-chip:not([style*="--ink-dx"])');
  // The workspace width caps the board only while the lists fit inside it, and
  // their number is the one thing the stylesheet cannot work out by itself.
  kanban.style.setProperty("--klist-count", String(kanban.children.length));
  paintLabels();
  // Unconditional: renderBar is also what HIDES the bar, so guarding it on
  // mass.mode left "Done" with nothing to close.
  mass.prune();
  mass.renderBar();
  mass.paintChecks();
  // Also unconditional, and for the same reason: a label the filter names can be
  // deleted under it, and the bar has to stop naming it.
  labelFilter.renderBar();
  kanban.scrollLeft = scrollLeft;
  for (const [cards, top] of scrolls) if (cards && top) cards.scrollTop = top;
}

// A list title is one full-width line. fitListTitles sets one that does not
// fit smaller, a half pixel at a time, down to the floor, and one too long
// even there loses its middle (middletrim.ts), so its start and its end both
// show; the tooltip has the whole name.
const TITLE_FIT_STEP_PX = 0.5;
const titlesToFit = new Set<HTMLElement>();
function fitListTitles(root: HTMLElement = kanban): void {
  if (!titlesToFit.size) requestAnimationFrame(fitQueuedTitles);
  for (const t of root.querySelectorAll<HTMLElement>(".klist-title")) titlesToFit.add(t);
}

// Every title is reset before any is measured, so the ones that fit cost the
// board one layout together and not one each.
function fitQueuedTitles(): void {
  const titles = [...titlesToFit];
  titlesToFit.clear();
  for (const t of titles) {
    t.textContent = t.dataset.full || "";
    t.style.fontSize = "";
  }
  const isOver = (t: HTMLElement): boolean => t.scrollWidth > t.clientWidth;
  for (const t of titles.filter(isOver)) {
    const over = (): boolean => isOver(t);
    const floor = parseFloat(getComputedStyle(t).getPropertyValue("--klist-title-min")) || 0;
    let size = parseFloat(getComputedStyle(t).fontSize);
    while (over() && size - TITLE_FIT_STEP_PX >= floor) {
      size -= TITLE_FIT_STEP_PX;
      t.style.fontSize = size + "px";
    }
    if (over()) t.textContent = middleTrim(t.dataset.full || "", (c) => { t.textContent = c; return !over(); });
  }
}
window.addEventListener("resize", () => fitListTitles());
void document.fonts?.ready.then(() => fitListTitles());

function renderList(list: BoardList, precomputedNumbers?: Array<string | null>): HTMLElement {
  const col = el("div", { class: "klist", draggable: "true", dataset: { listId: list.id } });
  // A reload replaces the state's objects and may keep this column.
  const live = (): BoardList => listByIdNum(list.id) ?? list;
  const menuWrap = el("div", { class: "klist-menu-wrap" });
  // Adding a card is the most-used list action (issue #4): a dedicated "+"
  // beside the ⋯ menu saves the menu round-trip. The menu item stays too.
  const addCardBtn = el("button", { class: "kadd", title: S.board.list.addCard(), "aria-label": S.board.list.addCard() }, icon("plus"));
  addCardBtn.addEventListener("click", () => {
    if (isManual(list)) appealsPanels.add.open(listScope(board, live()));
    else if (isAppeals(list)) appealsPanels.refresh.open(listScope(board, live()));
    else void cardDetail.addCard(live());
  });
  // An appeals list filled from the rating site has its + refresh it, and a
  // manual one has it add an appeal by hand.
  if (isManual(list)) {
    addCardBtn.title = S.appeals.manual.label();
    addCardBtn.setAttribute("aria-label", S.appeals.manual.label());
  } else if (isAppeals(list)) {
    addCardBtn.title = S.appeals.refresh.label();
    addCardBtn.setAttribute("aria-label", S.appeals.refresh.label());
    addCardBtn.replaceChildren(icon("refresh-cw"));
  }
  const menuBtn = el("button", { class: "kadd", title: S.board.list.menuTitle(), "aria-haspopup": "true" }, icon("ellipsis"));
  menuBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const items: MenuItem[] = listMenu(listScope(board, live())).map((it) => ({ icon: icon(it.icon), label: it.label, onClick: it.onClick, divider: it.divider }));
    popupMenu(menuWrap, items);
  });
  menuWrap.append(menuBtn);
  // The preview is the other thing people open a list for. Always this one
  // list: the whole group stays a ⋯ row.
  const previewBtn = el("button", { class: "kadd", title: S.board.preview.title(), "aria-label": S.board.preview.title() }, icon("eye"));
  previewBtn.addEventListener("click", () => { void previewList(live()); });
  const cards = cardsOf(list.id);
  const name = list.title || S.board.list.untitled();
  const title = el("div", { class: "klist-title", title: name, dataset: { full: name }, text: name });
  const headMain = el("div", { class: "klist-headmain" });
  // The numbers belong to the questions, not to the view: they are computed over
  // the WHOLE list and carried across, so a filtered tour reads 1, 4, 7.
  const allNumbers = precomputedNumbers || chgk4s.numberQuestionCards(cards);
  const view = shownCards(cards, allNumbers, labelFilter.keep());
  const shown = view.cards;
  const counted = (cs: ReadonlyArray<BoardCard>): number => cs.filter((c) => numbered(c.kind)).length;
  const qCount = counted(cards);
  const qShown = counted(shown);
  const themed = ["si", "troika"].includes(listType(list));
  if (isAppeals(list)) headMain.append(appealsCount(cards));
  else if (!qCount) headMain.append(el("span", { class: "klist-count", text: themed ? S.board.count.themes(0) : S.board.count.questions(0) }));
  else {
    headMain.append(el("span", {
      class: "klist-count",
      // "1 of 4", not "1 of 4 questions": the word cannot agree with both numbers.
      // The "of" form appears whenever a filter is on, even where it happens to
      // hide nothing, so the head reads the same way across the board.
      text: labelFilter.active()
        ? S.board.count.filtered(String(qShown), String(qCount))
        : countLabel(cards.filter((c) => counter(c.kind) === "question").length, cards.filter((c) => counter(c.kind) === "theme").length),
    }));
  }
  const headKids: HTMLElement[] = [];
  if (mass.mode) {
    const ids = shown.map((c) => c.id);
    const all = el("input", { type: "checkbox", "aria-label": S.board.mass.selectList() }) as HTMLInputElement;
    all.dataset.listId = String(list.id);
    all.checked = xyMass.allSelected(mass.selected, ids);
    all.addEventListener("change", () => mass.toggleAll(ids));
    headKids.push(el("label", { class: "klist-check" }, all));
  }
  // Two lines: the name across the whole column, then the count with the
  // list's buttons.
  col.append(el("div", { class: "klist-head" }, title,
    el("div", { class: "u-row u-align-center u-gap-sm" }, ...headKids, headMain, addCardBtn, previewBtn, menuWrap)));
  if (list.groupId != null) {
    const g = groupById(list.groupId);
    col.append(el("div", { class: "klist-group-tag u-clip-fade", title: S.board.list.groupTitle() }, ...iconed("link", (g && g.name) || S.board.list.groupFallback())));
  }
  const body = el("div", { class: "kcards", dataset: { listId: list.id } });
  // Grouped lists carry continuous numbering computed across the whole group;
  // standalone lists number from 1.
  shown.forEach((card, i) => body.append(renderCard(card, view.numbers[i])));
  col.append(body);

  // list drag — a grouped list picks up its whole group (all member columns
  // move as one block); a standalone list moves alone.
  col.addEventListener("dragstart", (e) => {
    if (e.target !== col) return;
    e.dataTransfer?.setData("text/xy-list", String(list.id));
    listDragId = list.id;
    listDragCommitted = false;
    for (const n of listDragBlock()) n.classList.add("dragging");
  });
  col.addEventListener("dragend", (e) => {
    if (e.target !== col) return;
    for (const n of kanban.querySelectorAll(".klist.dragging")) n.classList.remove("dragging");
    listDragId = null;
    // Aborted gesture: `dragover` may have relocated the block without a commit
    // to back it — re-render from state so the DOM matches the source of truth.
    if (!listDragCommitted) render();
  });

  return col;
}

// renameList re-encrypts a new title under the board key and patches the list
// (offline-capable via the sync outbox).
async function renameList(list: BoardList): Promise<void> {
  const name = prompt(S.board.rename.listPrompt(), list.title || "");
  if (name == null) return;
  const t = name.trim();
  if (!t || t === list.title) return;
  setStatus("saving");
  try {
    await patch("patchList", `/api/lists/${list.id}`, { title: await xyCrypto.encField(mustDK(), t) });
    list.title = t;
    setStatus("saved");
    render();
  } catch (err) { setStatus("error"); alert(S.board.rename.failed(errMsg(err))); }
}

// listSettings opens what the list holds and its tour's field order. The order
// is written where it lives: on the group when the list is in one.
let settingsFor: BoardList | null = null;
const listSettingsModal = modal("listSettings");

function openListSettings(list: BoardList): void {
  settingsFor = list;
  byId<HTMLSelectElement>("listTypeSelect").value = listType(list);
  byId<HTMLSelectElement>("listOrderSelect").value = tourCommentFirst(state, list) ? "comment" : "answer";
  const group = list.groupId != null ? groupById(list.groupId) : undefined;
  const orderHint = byId("listOrderHint");
  orderHint.hidden = !group;
  orderHint.textContent = group ? S.board.list.orderGroupHint(group.name) : "";
  listSettingsModal.open({ onClose: () => { settingsFor = null; } });
}

byId("listSettingsForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const list = settingsFor;
  if (!list) return;
  const type = byId<HTMLSelectElement>("listTypeSelect").value;
  const commentFirst = byId<HTMLSelectElement>("listOrderSelect").value === "comment";
  const group = list.groupId != null ? groupById(list.groupId) : undefined;
  setStatus("saving");
  try {
    if (type !== listType(list)) {
      await patch("patchList", `/api/lists/${list.id}`, { type });
      list.type = type;
    }
    if (commentFirst !== tourCommentFirst(state, list)) {
      if (group) await patch("patchGroup", `/api/list-groups/${group.id}`, { comment_first: commentFirst });
      else await patch("patchList", `/api/lists/${list.id}`, { comment_first: commentFirst });
      (group || list).commentFirst = commentFirst;
    }
    setStatus("saved");
    listSettingsModal.close();
    render();
  } catch (err) { setStatus("error"); listSettingsModal.message(S.board.rename.failed(errMsg(err))); }
});

// deleteList soft-deletes the list and its cards (server cascades the cards),
// offline-capable via the sync outbox.
async function deleteList(list: BoardList): Promise<void> {
  const n = cardsOf(list.id).length;
  const tail = n ? S.board.delete.listTail(n) : "";
  if (!confirm(S.board.delete.listConfirm(list.title || S.board.delete.listUntitled(), tail))) return;
  setStatus("saving");
  try {
    const removed = cardsOf(list.id);
    await del("deleteList", `/api/lists/${list.id}`);
    state.lists = state.lists.filter((l) => l.id !== list.id);
    state.cards = state.cards.filter((c) => c.listId !== list.id);
    const oc = cardDetail.openCardId();
    if (oc != null && !state.cards.some((c) => c.id === oc)) cardDetail.closeCard();
    forgetCardLabels(removed);
    setStatus("saved");
    render();
  } catch (err) { setStatus("error"); alert(S.board.delete.failed(errMsg(err))); }
}

// forgetCardLabels drops dead cards' assignments and playings. cardLabels is a
// flat list, so this MUST filter — `delete list[id]` punches a hole at that
// index, dropping someone else's assignment and keeping the dead card's own.
function forgetCardLabels(deletedCards: BoardCard[]): void {
  const dead = new Set(deletedCards.map((c) => c.id));
  state.cardLabels = state.cardLabels.filter((a) => !dead.has(a.cardId));
  state.cardSessions = state.cardSessions.filter((p) => !dead.has(p.cardId));
}

// Cards carry the card's *whole* text (whitespace collapsed), not a truncated
// preview: how much of it is visible is a display choice, made in CSS by the
// --kcard-lines clamp (see the sizes modal). Truncating here instead would cap
// the card at 80 characters no matter how much room the reader gives it.
// An alias (a card's own 1–3 keywords) wins over both: it was written precisely
// to identify this card at a glance, so it beats any derivation from the text.
// state.cardTitle is the reader's fallback preference — question text or answer.
const cardBody = (card: BoardCard): string =>
  card.kind === KIND.handoutsPreamble ? kindLabel(card.kind) ?? "" :
  aliasOf(card) || (card.kind === KIND.appeal ? appealTitle(card) : deriveTitle(chgk4s.previewText(card.kind, card.desc, state.cardTitle), Infinity));

function appealTitle(card: BoardCard): string {
  const a = parseAppeal(card.desc);
  return a ? appealHeading(a) : "";
}

// aliasOf normalizes a card's alias to a non-empty string or "" (absent cards,
// null, and whitespace-only all collapse to "no alias").
const aliasOf = (card: BoardCard | null | undefined): string => ((card && card.alias) || "").trim();

// cardTitle is the plain-text form (move/copy dialogs, titles); renderCardTitle
// below is the DOM form.
function cardTitle(card: BoardCard, number?: string | null): string {
  const body = cardBody(card);
  if (numbered(card.kind) && number) return `${number}. ${body}`;
  return body;
}

// renderCardTitle builds the title node. For numbered question cards the auto/
// directive number is rendered in a muted span so it reads as scaffolding,
// visually distinct from the question content itself.
function renderCardTitle(card: BoardCard, number?: string | null): HTMLElement {
  // An aliased card gets a modifier class: the alias is a label, not an excerpt,
  // so it should not be line-clamped down to nothing by --kcard-lines.
  const cls = "kcard-title" + (aliasOf(card) ? " kcard-title-alias" : "");
  if (numbered(card.kind) && number) {
    const title = el("div", { class: cls },
      el("span", { class: "kcard-num", text: `${number}. ` }),
      cardBody(card));
    // A tour in progress is read by which themes are still short, so a theme
    // says how many of its questions are written right where it is looked at.
    if (!isTheme(card.kind)) return title;
    const p = progress(card.desc, ladder(card.kind));
    title.append(el("span", {
      class: "kcard-progress", title: S.card.slot.progressTitle(),
      text: S.card.slot.progress(String(p.filled), String(p.total)),
    }));
    return title;
  }
  return el("div", { class: cls, text: cardTitle(card, number) });
}

// leadIcon marks a glyph as having words after it — see .ico-lead: CSS cannot
// tell "glyph alone" from "glyph then text" apart, because a label is a bare
// text node and :only-child counts elements.
function leadIcon(node: Node): Node {
  if (node instanceof SVGElement) node.setAttribute("class", "ico ico-lead");
  return node;
}

// labelDot is a label: a disc of the label's own colour and nothing else. A
// glyph outlined in one colour and filled with another needs room the row does
// not have — at the size a card badge actually renders, a rim is half a device
// pixel and only mutes the colour it encircles. A disc is all fill.
function labelDot(color: string, title: string): HTMLElement {
  const dot = el("span", { class: "kcard-label", title });
  dot.style.background = labelFill(color);
  return dot;
}

// missingChip is the red chip on a question whose first version leaves a field
// it should have empty: a letter per field, the names in the tooltip.
function missingChip(card: BoardCard): HTMLElement | null {
  const gaps = missingFields(card.kind, xyVersions.versionBody(card.desc, 0), state.settings.warnOff);
  if (!gaps.length) return null;
  return el("span", { class: "kcard-chip kcard-missing", title: missingTitle(gaps) }, el("span", { text: gaps.map((g) => g.letter).join("") }));
}

// ---- the test chip ----
// A playing is a chip with the test's number, so two tests on one card can be
// told apart. Its colour is the first verdict recorded at that test, or --muted
// when the testers recorded nothing. Verdicts past the first hang beside it as
// a braille-like grid of discs (see .kcard-verdicts).
const VERDICT_DOTS = 6;

function testChip(color: string, n: number): HTMLElement {
  const chip = el("span", { class: "kcard-chip" }, el("span", { text: String(n) }));
  chip.style.background = labelFill(color);
  chip.style.color = labelInk(color) || "var(--kanban-card)";
  return chip;
}

let testNumbers = new Map<number, number>();

// ---- appeals (ADR-0021) ----
// appealsCount is an appeals list's head: how many of its appeals are ready.
function appealsCount(cards: ReadonlyArray<BoardCard>): HTMLElement {
  const ready = cards.filter((c) => {
    const a = parseAppeal(c.desc);
    return a && readyStatus(a, tally(state.votes, c.id));
  }).length;
  return el("span", { class: "klist-count", text: S.appeals.list.count(String(ready), String(cards.length)) });
}

// appealBadges lead an appeal card's row: the status once it is ready, the votes, and
// a tick once the site has the verdict as the jury wrote it or the game jury's own.
function appealBadges(card: BoardCard): HTMLElement[] {
  const a = parseAppeal(card.desc);
  if (!a) return [];
  const t = tally(state.votes, card.id);
  const status = readyStatus(a, t);
  const out: HTMLElement[] = [];
  if (status) out.push(el("span", { class: "badge " + (status === "A" ? "badge-positive" : "badge-negative"), text: statusText(status) }));
  if (t.for || t.against) out.push(el("span", { class: "kcard-votes", title: S.appeals.vote.title(String(t.for), String(t.against)) }, ...iconed(t.against > t.for ? "thumbs-down" : "thumbs-up", `${t.for}:${t.against}`)));
  const decided = verdictStatus(a, t).status;
  const byGameJury = takenByGameJury(a.site);
  if (byGameJury || (decided && a.site.status === decided && a.site.comment.trim() === a.verdict.text.trim())) {
    out.push(el("span", { class: "kcard-handout", title: byGameJury ? S.appeals.list.gameJury() : S.appeals.list.sent() }, icon("check")));
  }
  return out;
}

// The appeals list's packet question, as the card editor shows it.
function appealQuestion(listId: number, n: number): HTMLElement {
  const list = state.lists.find((l) => l.id === listId);
  const packetId = list ? parseMeta(list.meta).packetListId : null;
  const packet = packetId != null ? state.lists.find((l) => l.id === packetId) : undefined;
  if (!packet) return el("p", { class: "hint", text: S.appeals.card.noPacket() });
  const scope = listScope(board, packet);
  const card = questionCard(scope.cards, scope.numbers, n);
  if (!card) return el("p", { class: "hint", text: S.appeals.card.noQuestion(scope.title, String(n)) });
  const imgMap = new Map<string, string>();
  const node = renderPreviewCard(card, String(n), imgMap, true, { commentFirst: scope.commentFirst });
  void attachments.resolveImages([card], chgk4s.imageRefs([card]), (name, url) => { imgMap.set(name, url); fillPreviewImages(node, imgMap); });
  return node;
}

// saveVote stores the member's whole vote on an appeal. Saves queue up, and each
// change is worked out in its turn, so quick clicks do not undo one another.
let voteQueue: Promise<void> = Promise.resolve();
function saveVote(cardId: number, change: (mine: Vote) => Partial<Vote>): Promise<void> {
  voteQueue = voteQueue.then(async () => {
    const me = state.me?.user_id;
    if (me == null) return;
    const isMine = (v: Vote): boolean => v.cardId === cardId && v.userId === me;
    const mine = state.votes.find(isMine) || { cardId, userId: me, value: "" };
    const next = { ...mine, ...change(mine) };
    const raw = composeVote(next.value, next.also || []);
    setStatus("saving");
    try {
      if (raw) await put("putVote", `/api/cards/${cardId}/vote`, { value: await xyCrypto.encField(mustDK(), raw) });
      else await del("deleteVote", `/api/cards/${cardId}/vote`);
      state.votes = state.votes.filter((v) => !isMine(v));
      if (raw) state.votes.push(next);
      setStatus("saved");
      render();
    } catch (err) { setStatus("error"); alert(errMsg(err)); }
  });
  return voteQueue;
}

function renderCard(card: BoardCard, number?: string | null): HTMLElement {
  const node = el("div", { class: "kcard kcard-" + (card.kind || "normal"), draggable: "true", dataset: { cardId: card.id }, onclick: () => { void cardDetail.openCard(state.cards.find((c) => c.id === card.id) ?? card); } });
  // In mass mode a card is something you pick, not something you open:
  // the tickbox swallows the click so ticking a run never opens one by accident.
  if (mass.mode) {
    const box = el("input", { type: "checkbox", "aria-label": S.board.mass.selectCard() }) as HTMLInputElement;
    box.dataset.cardId = String(card.id);
    box.checked = mass.selected.has(card.id);
    const wrap = el("label", { class: "kcard-check" }, box);
    wrap.addEventListener("click", (e) => { e.stopPropagation(); });
    box.addEventListener("change", () => mass.toggle(card.id));
    node.append(wrap);
  }
  const labelRow = el("div", { class: "kcard-labels" });
  // Derived from the text, so it leads the row: nobody put it there and nobody
  // can take it off, unlike everything after it.
  if (carriesHandouts(card.kind) && xyListExport.handoutForCard(card.desc)) {
    labelRow.append(el("span", { class: "kcard-handout", title: S.board.card.handoutTitle() }, icon("file-text")));
  }
  // Which questions the group has not settled on yet — the card itself shows
  // version 1, and this is the only sign the others exist.
  const versions = xyVersions.versionCount(card.desc);
  if (versioned(card.kind) && versions > 1) {
    labelRow.append(el("span", { class: "kcard-versions", title: S.board.card.versionsTitle(String(versions)) }, ...iconed("copy", String(versions))));
  }
  // The board card shows the author's own labels; a test's verdict belongs to the
  // card detail, where it can say WHICH test it came from.
  const own = assignmentsOf(card.id, null).map((a) => labelById(a.labelId)).filter((l): l is BoardLabel => !!l);
  for (const lbl of own.sort(byColour)) labelRow.append(labelDot(lbl.color, lbl.name));
  // One chip per test the question was played at, coloured by the verdicts
  // recorded there. The colours are the only signal now, so the tooltip names
  // them — it used to live on the individual dots. They run oldest test first.
  const num = (sid: number): number => testNumbers.get(sid) || 0;
  const when = (sid: number): string => { const m = sessionMeta(sid); return m ? `${m.date} ${m.time}` : ""; };
  for (const sid of playingsOf(card.id).sort((a, b) => when(a).localeCompare(when(b)) || num(a) - num(b))) {
    const verdicts = assignmentsOf(card.id, sid)
      .map((a) => labelById(a.labelId))
      .filter((l): l is BoardLabel => !!l);
    const n = num(sid);
    const title = S.board.card.testLead(String(n)) + sessionName(sid) +
      (verdicts.length ? S.board.card.testMid() + verdicts.map((l) => l.name).join(", ") : "");
    const test = el("span", { class: "kcard-test", title }, testChip(verdicts[0]?.color || "", n));
    // The rest of the verdicts, as many as the grid holds; the tooltip above
    // still names every one of them.
    if (verdicts.length > 1) {
      const grid = el("span", { class: "kcard-verdicts" });
      for (const v of verdicts.slice(1, 1 + VERDICT_DOTS)) {
        const dot = el("span", { class: "kcard-verdict" });
        dot.style.background = labelFill(v.color);
        grid.append(dot);
      }
      test.append(grid);
    }
    labelRow.append(test);
  }
  // People who saw it outside any test (#90) have no test chip to show them, so
  // they get a badge of their own in the same slot.
  const byHand = parseCardSeen(card.seen).extra;
  if (byHand.length) {
    const { players, teams } = testerNames(byHand);
    labelRow.append(el("span", { class: "kcard-test", title: S.board.card.seenByHandTitle([...players, ...teams].join(", ")) },
      el("span", { class: "kcard-test-icon" }, icon("user-plus"))));
  }
  if (card.kind === KIND.appeal) labelRow.prepend(...appealBadges(card));
  const missing = missingChip(card);
  if (missing) labelRow.prepend(missing);
  if (labelRow.children.length) node.append(labelRow);
  node.append(renderCardTitle(card, number));
  const corner = cardCorner(card);
  if (corner) node.prepend(corner);
  node.addEventListener("dragstart", (e) => {
    e.stopPropagation();
    e.dataTransfer?.setData("text/xy-card", String(card.id));
    node.classList.add("dragging");
    cardDragCommitted = false;
  });
  // On dragend, if no drop committed the move, the gesture was aborted (common on
  // mobile, where native DnD is flaky / unsupported): `dragover` may have already
  // relocated this node into another list's DOM without a patch to back it. Re-render
  // from state so the DOM matches the source of truth — otherwise the orphaned,
  // uncommitted node reads as a duplicate. See the duplication bug investigation.
  node.addEventListener("dragend", () => {
    node.classList.remove("dragging");
    if (!cardDragCommitted) render();
  });
  return node;
}

// Apply label colors through the CSSOM (avoids inline-style CSP issues).
// The value written is `var(--label-green)`, not a hex, so the browser re-reads
// it when the theme flips — nothing here has to re-render on a theme change.
function paintLabels(): void {
  for (const chip of document.querySelectorAll<HTMLElement>(".label-swatch[data-c]")) {
    chip.style.background = labelFill(chip.dataset.c || "");
  }
  // A pick is the one that carries its name, so its ink follows its colour.
  for (const pick of document.querySelectorAll<HTMLElement>(".label-pick[data-c]")) {
    pick.style.background = labelFill(pick.dataset.c || "");
    const ink = labelInk(pick.dataset.c || "");
    if (ink) pick.style.color = ink;
  }
}

// draggedCardListId is the list the card in flight came from — dragover cannot
// read the dataTransfer (only the drop can), so the dragging node is the source.
function draggedCardListId(): number | null {
  const node = kanban.querySelector<HTMLElement>(".kcard.dragging");
  const card = node ? state.cards.find((c) => c.id === Number(node.dataset.cardId)) : undefined;
  return card ? card.listId : null;
}

function dragAfter(container: HTMLElement, y: number): Element | null {
  return dragAfterIn([...container.querySelectorAll(".kcard:not(.dragging)")], y);
}

// ---- card drop ----
// A card lands in the list whose column of the board the pointer is in, below
// the list too: an empty list is only its head tall.
const isCardDrag = (e: DragEvent): boolean => !!e.dataTransfer?.types.includes("text/xy-card");
// The margins around the board take a drop too: scrolling to a far list leaves
// the pointer at the very edge of the screen.
const dropZone = kanban.parentElement ?? kanban;
scrollAtEdges(kanban, (e) => listDragId != null || isCardDrag(e));

// The strip between two lists belongs to the left one.
function cardsUnder(x: number): HTMLElement | null {
  const col = [...kanban.querySelectorAll<HTMLElement>(".klist[data-list-id]")]
    .find((c) => x < (c.nextElementSibling?.getBoundingClientRect().left ?? Infinity));
  return col?.querySelector<HTMLElement>(".kcards") ?? null;
}

function markDrop(body: HTMLElement | null): void {
  for (const n of kanban.querySelectorAll(".kcards-drop")) if (n !== body) n.classList.remove("kcards-drop");
  body?.classList.add("kcards-drop");
}

// The drop places the card once more: a quick release over a new spot comes
// without a dragover of its own.
function placeDraggedCard(body: HTMLElement, y: number): void {
  const after = dragAfter(body, y);
  const dragging = document.querySelector(".kcard.dragging");
  if (!dragging || (dragging.parentElement === body && dragging.nextElementSibling === after)) return;
  // Both columns now differ from the state, so neither may outlive the drag.
  columns.forget(draggedCardListId() ?? undefined);
  columns.forget(Number(body.dataset.listId));
  body.insertBefore(dragging, after);
}

dropZone.addEventListener("dragover", (e) => {
  const body = isCardDrag(e) ? cardsUnder(e.clientX) : null;
  if (!body) return;
  e.preventDefault();
  const listId = Number(body.dataset.listId);
  // Under a filter the cards between two visible ones are hidden, so an
  // insertion point among them means nothing — the column only says «drop
  // here» and the drop appends to the list's true end.
  if (labelFilter.active()) { markDrop(draggedCardListId() === listId ? null : body); return; }
  placeDraggedCard(body, e.clientY);
});
// Chrome refuses a drop on an element that has accepted neither dragenter nor
// dragover, which a quick release over the next card would otherwise hit.
dropZone.addEventListener("dragenter", (e) => {
  if (listDragId != null || (isCardDrag(e) && cardsUnder(e.clientX))) e.preventDefault();
});
dropZone.addEventListener("dragleave", (e) => {
  if (!dropZone.contains(e.relatedTarget as Node | null)) markDrop(null);
});
dropZone.addEventListener("drop", (e) => {
  const body = isCardDrag(e) ? cardsUnder(e.clientX) : null;
  if (!body) return;
  e.preventDefault();
  markDrop(null);
  if (cardDragCommitted) return; // ignore a stray second drop from the same gesture
  const cardId = Number(e.dataTransfer?.getData("text/xy-card"));
  const listId = Number(body.dataset.listId);
  if (labelFilter.active()) {
    // Reorder is off; only a move to ANOTHER list means anything.
    const card = state.cards.find((c) => c.id === cardId);
    if (!card || card.listId === listId) return;
    cardDragCommitted = true;
    void commitCardAppend(cardId, listId);
    return;
  }
  cardDragCommitted = true;
  placeDraggedCard(body, e.clientY);
  void commitCardMove(cardId, listId, body);
});

// ---- board-level list reorder (drag a column) ----
// Orderable units are standalone lists and whole groups, same as the
// lists-management modal: the dragged block is every column of the
// dragged list's unit, and an insertion point is only ever BETWEEN units —
// snapToUnitStart keeps a drop from splitting somebody else's group.

const listByIdNum = (id: number): BoardList | undefined => state.lists.find((l) => l.id === id);

// listDragBlock returns the dragged unit's column nodes in DOM order.
function listDragBlock(): HTMLElement[] {
  const dragged = listDragId != null ? listByIdNum(listDragId) : undefined;
  if (!dragged) return [];
  const ids = new Set(
    dragged.groupId == null
      ? [String(dragged.id)]
      : state.lists.filter((l) => l.groupId === dragged.groupId).map((l) => String(l.id)),
  );
  return [...kanban.querySelectorAll<HTMLElement>(".klist[data-list-id]")].filter((n) => ids.has(n.dataset.listId || ""));
}

// snapToUnitStart walks a grouped target column back to the first column of its
// group's run, so the block is inserted before the whole group, never inside it.
function snapToUnitStart(col: Element | null): Element | null {
  if (!col) return null;
  const gidOf = (n: Element | null): number | null => {
    if (!(n instanceof HTMLElement) || !n.dataset.listId || n.classList.contains("dragging")) return null;
    const l = listByIdNum(Number(n.dataset.listId));
    return l ? l.groupId : null;
  };
  const gid = gidOf(col);
  if (gid == null) return col;
  let first = col;
  while (gidOf(first.previousElementSibling) === gid) first = first.previousElementSibling as Element;
  return first;
}

function placeDraggedLists(x: number): void {
  const others = [...kanban.querySelectorAll(".klist[data-list-id]:not(.dragging)")];
  const after = snapToUnitStart(dragAfterInX(others, x));
  placeBlock(kanban, listDragBlock(), after || kanban.querySelector(".klist-add"));
}

dropZone.addEventListener("dragover", (e) => {
  if (listDragId == null || !e.dataTransfer?.types.includes("text/xy-list")) return;
  e.preventDefault();
  placeDraggedLists(e.clientX);
});

dropZone.addEventListener("drop", (e) => {
  if (listDragId == null || !e.dataTransfer?.types.includes("text/xy-list")) return;
  e.preventDefault();
  listDragCommitted = true;
  placeDraggedLists(e.clientX);
  // Fold the DOM column order into units and persist it via the same rank
  // writer the lists-management modal uses.
  const order = [...kanban.querySelectorAll<HTMLElement>(".klist[data-list-id]")]
    .map((n) => listByIdNum(Number(n.dataset.listId)))
    .filter((l): l is BoardList => !!l);
  void listsManage.applyUnitOrder(unitsOf(order));
});

// ---- add list / card ----
function renderAddList(): HTMLElement {
  const wrap = el("div", { class: "klist klist-add" });
  const form = el("form", { class: "kadd-form" });
  const input = el("input", { class: "input u-grow", type: "text", placeholder: S.board.list.addPlaceholder() }) as HTMLInputElement;
  // Android's soft keyboard has no Enter on this field, so a visible ✓ submit
  // appears as soon as there is a name to create.
  const okBtn = el("button", {
    class: "kadd kadd-ok", type: "submit", title: S.board.list.create(), "aria-label": S.board.list.create(), hidden: true,
  }, icon("check")) as HTMLButtonElement;
  input.addEventListener("input", () => { okBtn.hidden = !input.value.trim(); });
  // What the list holds. It decides which card the add-card button makes and
  // nothing else — both kinds stay offered on every card, and the type is
  // changeable later from the ⋯ menu.
  const typeSel = el("select", { class: "input", "aria-label": S.board.list.typeLabel() },
    el("option", { value: "normal", text: S.board.list.typeChgk() }),
    el("option", { value: "si", text: S.board.list.typeSi() }),
    el("option", { value: "troika", text: S.board.list.typeTroika() }),
    el("option", { value: "brain", text: S.board.list.typeBrain() }),
    el("option", { value: "appeals", text: S.appeals.list.type() })) as HTMLSelectElement;
  form.append(el("div", { class: "u-col u-gap-sm" },
    el("div", { class: "u-row u-gap-sm" }, input, okBtn), typeSel));
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = input.value.trim();
    if (!title) return;
    const type = typeSel.value;
    const ranks = [...state.lists].sort(byRank);
    const rank = keyBetween(ranks.length ? ranks[ranks.length - 1].rank : null, null);
    if (type === "appeals") { input.value = ""; okBtn.hidden = true; appealsPanels.create(title, rank); return; }
    try {
      await createList(board, title, type, rank);
      input.value = "";
      typeSel.value = type; // the next list is usually the same kind of list
      okBtn.hidden = true;
      render();
    } catch (err) { setStatus("error"); }
  });
  wrap.append(form);
  return wrap;
}

// ---- list menu (popup) ----

// popupMenu mounts a small dropdown (dope .menu-dropdown styling) on <body>,
// position:fixed next to the anchor and clamped to the viewport — an
// absolutely-positioned menu inside the kanban scroll container got CLIPPED at
// the work area's edge whenever it was wider than the space beside its list.
// Closes on outside click / Escape / scroll / item choice.
// Reused by the per-list "⋯" menu. `at` puts it at a point instead (a right click).
let openListMenu: { anchor: HTMLElement; close: () => void } | null = null; // { anchor, close } of the one open menu
function popupMenu(anchor: HTMLElement, items: MenuItem[], at?: DOMRect): void {
  if (openListMenu) {
    const sameAnchor = openListMenu.anchor === anchor;
    openListMenu.close();
    if (sameAnchor) return; // toggle off
  }
  const menu = el("div", { class: "menu-dropdown menu-fixed", role: "menu" });
  for (const it of items) {
    // A rule that would open the menu or double another separates nothing.
    if (it.divider && menu.lastElementChild && !menu.lastElementChild.classList.contains("menu-sep")) {
      menu.append(el("div", { class: "menu-sep", role: "separator" }));
    }
    // An item with `checked` is a toggle: a real checkbox, styled by the design
    // system's input[type=checkbox] rules, rather than a ☐/☑ glyph. It is a
    // <label> so the whole row remains the hit target. preventDefault keeps the
    // box from flipping optimistically — the caller re-renders from what the
    // server actually stored.
    if (it.checked !== undefined) {
      // `radio` picks one of a set instead of flipping one flag — a comment
      // belongs to at most one test, unlike a card, which is played at several.
      const kind = it.radio ? "radio" : "checkbox";
      const box = el("input", { type: kind, name: "menu-" + kind, role: "menuitem" + kind }) as HTMLInputElement;
      box.checked = !!it.checked;
      const row = el("label", { class: "menu-item menu-item-check" }, box, it.label);
      row.addEventListener("click", (e) => { e.preventDefault(); close(); it.onClick(); });
      menu.append(row);
      continue;
    }
    // The glyph is a separate node, never part of the label: a menu row is read
    // by its words, and the icon is only an anchor for the eye.
    menu.append(el("button", {
      class: "menu-item", type: "button", role: "menuitem",
      onclick: () => { close(); it.onClick(); },
    }, it.icon ? [leadIcon(it.icon)] : [], it.label));
  }
  const onClose = (): void => { openListMenu = null; };
  const { close } = at
    ? anchorPopup(menu, { getBoundingClientRect: () => at }, { align: "start", onClose })
    : anchorPopup(menu, anchor, { anchor, onClose });
  openListMenu = { anchor, close };
}

// ---- card menu (right click) ----
// A long press on a touch screen starts a drag, so it opens no menu there, and
// in mass mode the actions belong to the ticked cards.
kanban.addEventListener("contextmenu", (e) => {
  const node = (e.target as Element).closest<HTMLElement>(".kcard");
  if (!node || mass.mode || (e as PointerEvent).pointerType === "touch") return;
  e.preventDefault();
  const id = Number(node.dataset.cardId);
  popupMenu(node, [
    { icon: icon("link"), label: S.board.card.copyLink(), onClick: () => { void cardDetail.copyCardLink(id).catch((err) => alert(S.card.copy.failed(errMsg(err)))); } },
    { icon: icon("copy"), label: S.card.move.cloneLabel(), onClick: () => { void cardDetail.cloneCard(id); } },
    { icon: icon("arrow-left-right"), label: S.card.move.openLabel(), onClick: () => { void cardDetail.openMoveDialog(id); } },
    { icon: icon("trash-2"), label: S.board.card.delete(), divider: true, onClick: () => { void cardDetail.deleteCard(id); } },
  ], new DOMRect(e.clientX, e.clientY));
});

// ---- list preview (docx-style HTML render, entirely client-side) ----
// Renders a whole list the way chgksuite's docx export would — questions with
// numbered labels and Answer/Correct/Comment/etc. fields, plus meta, headings
// and handouts — but in the browser, so it's instant. Inline 4s markup
// (bold/italic/links/(img …)/(screen …)) is parsed via chgk4s; referenced image
// handouts are resolved from the cards' attachments (decrypted + object-URL'd).

// The card shape the preview renders: a persisted board card, the card detail's
// transient draft card, or an import-verify block (which has no list yet).
const previewOverlay = byId("previewOverlay");
// A long list name fades out at the edge and shows whole on hover, as in the
// list head.
const previewNames = createNameOverflow({
  root: previewOverlay,
  item: ".preview-title",
  name: ".preview-title",
  truncatedClass: "preview-title-truncated",
});

// pvEditBtn builds the small inline ✏️ button rendered just before each preview
// block's leading label (e.g. "✏️Question 1."): it hides the preview and drops
// straight into the card editor, remembering the preview + card so the card's
// ↩️ back button can restore this exact preview scrolled to the same question.
// The preview is hidden rather than closed: the card takes over its place on the
// overlay stack (openCard replaces it), so this is one step forward, not two.
function pvEditBtn(card: BoardCard): HTMLElement {
  const list = previewListRef;
  return el("button", {
    class: "pv-edit", title: S.board.preview.editTitle(), "aria-label": S.board.preview.editTitle(),
    onclick: (e: Event) => {
      e.stopPropagation();
      const group = previewGroupMode;
      hidePreview();
      // The preview renders the export-folded card (every wording page-broken
      // under one number); open the real one so the editor sees its versions.
      const real = state.cards.find((c) => c.id === card.id) || card;
      void cardDetail.openCard(real, { returnTo: list ? { listId: list.id, cardId: card.id, group } : null });
    },
  }, icon("pencil"));
}

// previewCtx holds the resolved cards/numbers/images for the open preview so the
// screen-mode toggle can re-render without refetching attachments.
let previewCtx: { cards: BoardCard[]; numbers: Array<string | null>; imgMap: Map<string, string> } | null = null;
let previewListRef: BoardList | null = null; // the list currently shown in the preview overlay
let previewGroupMode = false; // true when the overlay shows the whole group

function renderPreviewBody(screen: boolean): void {
  const body = byId("previewBody");
  body.replaceChildren();
  if (!previewCtx) return;
  const { cards, numbers, imgMap } = previewCtx;
  if (previewListRef && isAppeals(previewListRef)) {
    for (const card of cards) {
      const a = parseAppeal(card.desc);
      if (!a) continue;
      const node = appealProof(a, pvEditBtn(card), appealBadges(card), analogous(a, state.votes, card.id));
      node.dataset.cardId = String(card.id);
      body.append(node);
    }
    return;
  }
  const order = previewListRef ? tourCommentFirst(state, previewListRef) : false;
  cards.forEach((card, i) => body.append(renderPreviewCard(card, numbers[i], imgMap, screen, { edit: pvEditBtn, commentFirst: order })));
}

function closePreview(): void { overlayStack.pop(); }

function hidePreview(): void {
  previewNames.hide();
  previewOverlay.hidden = true;
  previewCtx = null;
  previewListRef = null;
  previewGroupMode = false;
  byId("previewBody").replaceChildren();
}

// previewList opens the preview modal and renders the whole list. Test lists show
// their tester summary (the same line the copy action produces); question lists
// render docx-style — text instantly, image handouts resolved + filled in after.
// wholeGroup previews the list's entire group (non-test members, board order,
// continuous numbering) — the same scope its export/handouts cover.
async function previewList(list: BoardList, wholeGroup = false): Promise<void> {
  const group = wholeGroup && list.groupId != null ? groupById(list.groupId) : null;
  const scopeLists = group ? listsInGroup(list.groupId as number) : [list];
  // The preview is what the pack will look like, so a versioned card is folded
  // the way exportSource folds it — every wording page-broken under one number.
  // (The card editor's Preview is the other thing: there you are reading ONE
  // version, so it renders the body it is handed.)
  const cards = scopeLists.flatMap((l) => cardsOf(l.id)).filter((c) => (isAppeals(list) ? c.kind === KIND.appeal : exported(c.kind)))
    .map((c) => (xyVersions.versionCount(c.desc) > 1 ? { ...c, desc: xyVersions.composeVersions(c.desc) } : c));
  const title = byId("previewTitle");
  if (group) title.replaceChildren(...iconed("link", group.name || S.board.list.groupFallback()));
  else title.textContent = list.title || S.board.preview.title();
  const body = byId("previewBody");
  body.replaceChildren();
  previewCtx = null;
  previewListRef = list;
  previewGroupMode = !!group;
  q(".preview-screen-toggle").hidden = isAppeals(list);
  showPreviewOutputs(listScope(board, list));
  previewOverlay.hidden = false;
  overlayStack.open({ el: previewOverlay, close: hidePreview });
  previewNames.measure();
  if (!cards.length) {
    body.append(el("p", { class: "pv-empty", text: S.board.preview.empty() }));
    return;
  }
  // Text renders straight away (cards are decrypted at board load); image
  // handouts resolve in the background and replace their placeholders as they
  // arrive, so a long list is readable immediately.
  // Match the board: a grouped list numbers continuously across its group. In
  // whole-group mode the cards ARE the concatenated group, so number them flat.
  const numbers = !group && list.groupId != null ? listNumbers(board, list) : chgk4s.numberQuestionCards(cards);
  const imgMap = new Map<string, string>();
  const ctx = { cards, numbers, imgMap };
  previewCtx = ctx;
  renderPreviewBody(byId<HTMLInputElement>("previewScreen").checked);
  await attachments.resolveImages(cards, chgk4s.imageRefs(cards), (name, url) => {
    imgMap.set(name, url);
    // Ignore a close (or another list's preview) that happened during the await.
    if (previewCtx === ctx && !previewOverlay.hidden) fillPreviewImages(body, imgMap);
  });
}

// The header's export and handouts buttons open the same panels as the list's
// ⋯ rows, over the preview, and for the same scope: the group when there is one.
const previewExport = byId<HTMLButtonElement>("previewExport");
const previewHandouts = byId<HTMLButtonElement>("previewHandouts");
let previewScope: ListScope | null = null;
function showPreviewOutputs(scope: ListScope): void {
  previewScope = scope;
  previewExport.hidden = isAppeals(scope.list) || !(exportPanel.offered?.(scope) ?? true);
  previewHandouts.hidden = isAppeals(scope.list) || !(handoutsPanel.offered?.(scope) ?? true);
}
previewExport.addEventListener("click", () => { if (previewScope) exportPanel.open(previewScope); });
previewHandouts.addEventListener("click", () => { if (previewScope) handoutsPanel.open(previewScope); });

byId("previewScreen").addEventListener("change", (e) => renderPreviewBody((e.target as HTMLInputElement).checked));
byId("previewClose").addEventListener("click", closePreview);
previewOverlay.addEventListener("pointerdown", (e) => { if (e.target === previewOverlay) closePreview(); });

// ---- commit card move (rank recompute from DOM order) ----
async function commitCardMove(cardId: number, targetListId: number, body: HTMLElement): Promise<void> {
  const order = [...body.querySelectorAll<HTMLElement>(".kcard")].map((n) => Number(n.dataset.cardId));
  const rankOf = (id: number): string | null => { const c = state.cards.find((x) => x.id === id); return c ? c.rank : null; };
  await commitCardTo(cardId, targetListId, rankAfterMove(order, cardId, rankOf));
}

// commitCardAppend is what a drop does while a filter is on: the DOM holds only
// the cards that matched, so a rank read off the visible neighbours would land
// the card at an arbitrary point among the hidden ones. The end of the true list
// is the one position that means the same thing filtered or not.
async function commitCardAppend(cardId: number, targetListId: number): Promise<void> {
  await commitCardTo(cardId, targetListId, rankForSlot(cardsOf(targetListId), "end", cardId));
}

async function commitCardTo(cardId: number, targetListId: number, rank: string): Promise<void> {
  const card = state.cards.find((c) => c.id === cardId);
  if (!card) return;
  card.listId = targetListId;
  card.rank = rank;
  setStatus("saving");
  try {
    await patch("patchCard", `/api/cards/${cardId}`, { list_id: targetListId, rank });
    setStatus("saved");
    render();
  } catch (err) { setStatus("error"); void unlock.load(); }
}

// ---- copy a question to the clipboard for a test session ----
// questionNumberFor returns the display number this question card would show on
// the board (auto-assigned or directive-driven), matching the kanban preview.
function questionNumberFor(card: PreviewCardLike): string | null {
  if (!card || !numbered(card.kind)) return null;
  const list = state.lists.find((l) => l.id === card.listId);
  if (!list) return null;
  const idx = cardsOf(list.id).findIndex((c) => c.id === card.id);
  return idx >= 0 ? listNumbers(board, list)[idx] : null;
}

// ---- card detail + timeline ----
// Both live in their own modules (carddetail.ts / timeline.ts), wired to what
// the board owns. The card module is created first so its document-level
// listeners (the Escape handler) register before the timeline's; the timeline
// seam it needs binds lazily through arrow closures.
let timeline: Timeline;
// The board's Font Families (ADR-0025): what the image editor sets text in,
// what exports send along, what a copied card brings to another board.
const fonts = boardFonts({ boardId, state: () => state, dk: mustDK, onReplaced: (old, now) => attachments.replaceFamily(old, now) });
const attachments = createAttachments({
  ui: {
    message: byId("cardMessage"), list: byId("attachments"), upload: byId("attachUpload"),
    file: byId<HTMLInputElement>("attachFile"), compress: byId<HTMLInputElement>("attachCompress"),
    createImage: byId("attachCreateImage"),
    cardOverlay: byId("cardOverlay"), pasteForm: byId("pasteForm"),
    pasteName: byId<HTMLInputElement>("pasteName"), pasteCompress: byId<HTMLInputElement>("pasteCompress"),
  },
  mustDK,
  openCardId: () => cardDetail.openCardId(),
  popupMenu,
  timeline: {
    load: (cardId) => timeline.load(cardId),
    setAttachments: (list) => timeline.setAttachments(list),
  },
  onCommentImage: (attId) => timeline.addDraftImage(attId),
  fonts,
  boardId,
});

// transfer moves and copies cards within and across boards; the card editor,
// mass action and "move list" share it.
const transfer = createTransfer({ boardId, getState: () => state, getDK: () => dk, verbs: { patch }, cardsOf, labelById, askPassphrase: askTargetPass, fonts });

// askTargetPass keeps the dialog open through a wrong passphrase, so a typo
// costs a retype rather than the whole transfer.
function askTargetPass(unlock: (pass: string) => Promise<DataKey>): Promise<DataKey | null> {
  const m = modal("targetPass");
  const form = byId<HTMLFormElement>("targetPassForm");
  const input = byId<HTMLInputElement>("targetPassInput");
  return new Promise((resolve) => {
    let key: DataKey | null = null;
    const submit = async (e: Event): Promise<void> => {
      e.preventDefault();
      try { key = await unlock(input.value); m.close(); } catch (err) { m.message(errMsg(err)); }
    };
    form.addEventListener("submit", submit);
    input.value = "";
    m.open({ onClose: () => { form.removeEventListener("submit", submit); resolve(key); } });
    input.focus();
  });
}

const appealCard = createAppealCard({
  votes: () => state.votes,
  memberName: (uid) => (state.memberNames || {})[uid] || `#${uid}`,
  myId: () => state.me?.user_id ?? null,
  question: appealQuestion,
  vote: (cardId, value) => saveVote(cardId, () => ({ value: value || "" })),
  back: (cardId, id, on) => saveVote(cardId, ({ also = [] }) => ({ also: [...also.filter((x) => x !== id), ...(on ? [id] : [])] })),
  manual: (listId) => { const l = state.lists.find((x) => x.id === listId); return l ? isManual(l) : false; },
});
const cardDetail = createCardDetail({
  boardId,
  transfer,
  appeal: appealCard,
  ui: {
    addSlot: byId<HTMLButtonElement>("cardAddSlot"),
    addVersion: byId("cardAddVersion"),
    alias: byId<HTMLInputElement>("cardAlias"),
    close: byId<HTMLButtonElement>("cardClose"),
    commentsUnreadDot: byId("commentsUnreadDot"),
    contentUnreadDot: byId("contentUnreadDot"),
    copy: byId("cardCopy"),
    clone: byId("cardClone"),
    copyMsg: byId("cardCopyMsg"),
    del: byId("cardDelete"),
    desc: byId<HTMLTextAreaElement>("cardDesc"),
    descLabel: byId("cardDescLabel"),
    copy4s: byId("cardCopy4s"),
    editTools: byId("cardEditTools"),
    fields: byId("cardFields"),
    fieldsMode: byId("cardFieldsMode"),
    insStress: byId<HTMLButtonElement>("cardInsStress"),
    kind: byId<HTMLSelectElement>("cardKind"),
    link: byId("cardLink"),
    message: byId("cardMessage"),
    overlay: byId("cardOverlay"),
    previewBody: byId("cardPreviewBody"),
    previewScreen: byId<HTMLInputElement>("cardPreviewScreen"),
    missing: byId("cardMissing"),
    revert: byId("cardRevert"),
    save: byId<HTMLButtonElement>("cardSave"),
    timeline: byId("timeline"),
    title: byId("cardDetailTitle"),
    to4s: byId("cardTo4s"),
    tabs: { preview: byId<HTMLButtonElement>("cardTabPreview"), fields: byId<HTMLButtonElement>("cardTabFields"), text: byId<HTMLButtonElement>("cardTabText") },
    typo: byId("cardTypo"),
    versions: byId("cardVersions"),
    viewFields: byId("cardViewFields"),
    viewPreview: byId("cardViewPreview"),
    viewTabs: byId("cardViewTabs"),
    viewText: byId("cardViewText"),
    dirty: {
      cancel: byId("dirtyCancel"),
      discard: byId("dirtyDiscard"),
      message: byId("dirtyMessage"),
      overlay: byId("dirtyOverlay"),
      save: byId("dirtySave"),
    },
    move: {
      board: byId<HTMLSelectElement>("moveBoard"),
      btn: byId("moveBtn"),
      list: byId<HTMLSelectElement>("moveList"),
      message: byId("cardMoveMessage"),
      open: byId("cardMoveOpen"),
      pos: byId<HTMLSelectElement>("movePos"),
    },
    listPreview: {
      body: byId("previewBody"),
      overlay: byId("previewOverlay"),
    },
  },
  getState: () => state,
  getDK: () => dk,
  verbs: { create, patch, put, del },
  setStatus,
  render,
  cardsOf,
  labelById,
  renderLabelPicker: (card) => cardLabels.render(card),
  paintLabels,
  questionNumberFor,
  commentFirst: (listId) => { const l = state.lists.find((x) => x.id === listId); return !!l && tourCommentFirst(state, l); },
  testersLine: (listId) => { const l = state.lists.find((x) => x.id === listId); return l ? testerList.summary(l) : ""; },
  forgetCardLabels,
  preview: { renderPreviewCard, resolveImages: attachments.resolveImages, imageRefs: chgk4s.imageRefs, fillPreviewImages, previewList },
  attachments,
  onOpenCard: (id) => { if (id != null) testDwell.opened(id); else testDwell.closed(); },
  popupMenu,
  readMarkers: { refreshCardUnreadDot: refreshCardCorner, renderNotifBadge },
  timeline: {
    load: (cardId) => timeline.load(cardId),
    events: () => timeline.events(),
    resetFilter: () => timeline.resetFilter(),
    readBuckets: () => timeline.readBuckets(),
    ensureVisible: (type) => timeline.ensureVisible(type),
    commentDraft: () => timeline.commentDraft(),
    postComment: () => timeline.postComment(),
    clearCommentDraft: () => timeline.clearCommentDraft(),
  },
});
timeline = createTimeline({
  // The open card's feed is the freshest count of its comments there is.
  onComments: (cardId, n) => {
    if ((state.commentCounts[cardId] || 0) === n) return;
    if (n) state.commentCounts[cardId] = n;
    else delete state.commentCounts[cardId];
    refreshCardCorner(cardId);
  },
  ui: {
    timeline: byId("timeline"),
    cardReactions: byId("cardReactions"),
    cardMessage: byId("cardMessage"),
    commentForm: byId<HTMLFormElement>("commentForm"),
    commentInput: byId<HTMLTextAreaElement>("commentInput"),
    threadForm: byId<HTMLFormElement>("threadForm"),
    threadInput: byId<HTMLTextAreaElement>("threadInput"),
    threadBody: byId("threadBody"),
    threadMessage: byId("threadMessage"),
    feedExpand: byId("feedExpand"),
    feedGrid: byId("feedGrid"),
    feedOrder: byId<HTMLSelectElement>("feedOrder"),
    feedFilter: byId<HTMLSelectElement>("feedFilter"),
    feedFilterFull: byId<HTMLSelectElement>("feedFilterFull"),
    feedDiffViewRow: byId("feedDiffViewRow"),
    feedDiffViewFullRow: byId("feedDiffViewFullRow"),
    feedDiffView: byId<HTMLSelectElement>("feedDiffView"),
    feedDiffViewFull: byId<HTMLSelectElement>("feedDiffViewFull"),
    excerptsView: byId<HTMLButtonElement>("excerptsView"),
    excerptsCount: byId("excerptsCount"),
    excerptsBody: byId("excerptsBody"),
  },
  getState: () => state,
  getDK: () => dk,
  post,
  popupMenu,
  card: {
    openCardId: () => cardDetail.openCardId(),
    copyCommentLink: (id) => { void cardDetail.copyCommentLink(id); },
  },
  labelName: (id) => { const l = labelById(id); return l ? l.name : ""; },
  cardSessions: (cardId) => playingsOf(cardId).map((id) => ({ id, label: sessionName(id) })),
  sessionName,
  testSession: testTagFor,
  onTestComment: (cardId, sid) => { void markTestOnCard(cardId, sid); },
  attachments: { url: attachments.attachmentUrl, download: attachments.download },
});

// ---- the open card's labels, playings and seen strip (cardlabels.ts) ----
const cardLabels = createCardLabels(board, {
  picker: byId("labelPicker"), playings: byId("cardPlayings"), seen: byId("cardSeen"),
  addRow: byId("labelAddRow"), addBtn: byId("labelAddBtn"),
  playingAddRow: byId("playingAddRow"), playingAddBtn: byId("playingAddBtn"), seenAddBtn: byId("seenAddBtn"),
  newLabelForm: byId<HTMLFormElement>("newLabelForm"), newLabelName: byId<HTMLInputElement>("newLabelName"), newLabelColor: byId("newLabelColor"),
  message: byId("cardMessage"),
}, {
  mustDK,
  openCardId: () => cardDetail.openCardId(),
  copyPlain: (text) => cardDetail.copyPlain(text),
  tourPicked: (list) => testerList.tourPicked(list),
  createLabel: (name, color) => labelsEditor.createLabel(name, color),
  loadTimeline: (cardId) => timeline.load(cardId),
  paintLabels,
  onPlayingRemoved: (cardId, sessionId) => {
    if (testMode.sessionFor(boardId) === sessionId) testMode.noteUnmarked(boardId, cardId);
  },
});
// ---- the tests panel + the label editor ----

const sessionsPanel = createSessionsPanel({
  boardId,
  el,
  byId,
  sessions: () => state.sessions,
  boardName: () => state.name,
  defaultTimezone: () => state.timezone,
  defaultCities: () => {
    const c = state.announceCities;
    return Array.isArray(c) ? (c as AnnounceCity[]) : [];
  },
  // How many questions and SI themes were played at this test, which the
  // tests panel shows on the session's row.
  playedCount: (sessionId) => {
    const ids = new Set(state.cardSessions.filter((p) => p.sessionId === sessionId).map((p) => p.cardId));
    const kinds = state.cards.filter((c) => ids.has(c.id)).map((c) => counter(c.kind));
    return { questions: kinds.filter((k) => k !== "theme").length, themes: kinds.filter((k) => k === "theme").length };
  },
  createSession: async (meta) => {
    const res = await create("createSession", `/api/boards/${boardId}/sessions`, {
      meta: await xyCrypto.encField(mustDK(), meta),
    });
    const id = res.id as number;
    state.sessions.push({ id, meta, createdAt: nowStamp() });
    sessionMetaCache.delete(id);
    return id;
  },
  patchSession: patchSessionMeta,
  deleteSession: async (id) => {
    await del("deleteSession", `/api/sessions/${id}`);
    state.sessions = state.sessions.filter((s) => s.id !== id);
    // The label survives — it is an ordinary board label. What goes is the
    // playings and the assignments scoped to them (ADR-0004).
    state.cardSessions = state.cardSessions.filter((p) => p.sessionId !== id);
    state.cardLabels = state.cardLabels.filter((a) => a.sessionId !== id);
    sessionMetaCache.delete(id);
    if (testMode.sessionFor(boardId) === id) setTestMode(null);
  },
  copyText: (text: string) => cardDetail.copyPlain(text),
  activeTestSession: () => testMode.sessionFor(boardId),
  setTestMode,
  loadNotes: async (sessionId) => {
    const raw = (await fetchJSON(`/api/sessions/${sessionId}/timeline`)) as Array<{
      id?: number; type?: string; payload: string; card_id?: number; created_at: string;
      author_user_id?: number | null; author_username?: string | null;
    }>;
    const opened = await openPayloads(mustDK(), raw.map((e) => ({ type: e.type || "comment", payload: e.payload })));
    const out: Array<{ text: string; card: number | null; when: string; author: string }> = [];
    for (const [i, e] of raw.entries()) {
      const p = opened[i];
      if (p.kind !== "comment") continue;
      const text = p.text;
      // Same author resolution the card's feed uses, so the two read alike.
      out.push({ text, card: e.card_id ?? null, when: e.created_at, author: eventAuthor(e, state.me, state.memberNames) });
    }
    return out;
  },
  addNote: async (sessionId, text) => {
    await post("addSessionNote", `/api/sessions/${sessionId}/comments`, {
      payload: await sealPayload(mustDK(), "comment", { text, images: [] }),
    });
  },
  modal,
  render,
});


// ---- the board passphrase ----
// Two surfaces over one fact: the words that wrap this board's key are known to
// a person, not to this device. changePass sets new ones; passCheck asks for the
// old ones once a month, and hands over to changePass when they are gone.
const changePassModal = modal("changePass");
const changePass = createChangePass({
  boardId,
  owner: () => state.role === "owner",
  dk: mustDK,
  ui: {
    modal: changePassModal,
    form: byId<HTMLFormElement>("changePassForm"),
    input: byId<HTMLInputElement>("changePassInput"),
    setup: xyApp.wirePassphraseSetup({
      input: byId<HTMLInputElement>("changePassInput"),
      dice: byId("changePassGen"),
      copied: byId("changePassCopied"),
      saved: byId<HTMLInputElement>("changePassSaved"),
      submit: byId<HTMLButtonElement>("changePassSubmit"),
      promise: [byId("changePassDanger"), byId("changePassSaved").closest("label")!],
      copyNote: byId("changePassCopyNote"),
    }, xyCrypto.generatePassphrase),
  },
  crypto: xyCrypto,
  requireOnline: (msg) => xySync.requireOnline(msg, byId("changePassMessage")),
  jput,
  errMsg,
  onChanged: () => passCheck.stamp(),
  sendPassphrase: (pass) => sendPassphrase(boardId, pass),
});

const passCheckClock = passCheckStore(localStorage);
const passCheckModal = modal("passCheck");
const passCheck = createPassCheck({
  ui: {
    modal: passCheckModal,
    title: q("#passCheckOverlay .appearance-modal-title"),
    step1: byId("passCheckStep1"),
    step2: byId("passCheckStep2"),
    form: byId<HTMLFormElement>("passCheckForm"),
    pass: byId<HTMLInputElement>("passCheckPass"),
    forgot: byId("passCheckForgot"),
    sentHint: byId("passCheckSentHint"),
    backupHint: byId("passCheckBackupHint"),
    backup: byId("passCheckBackup"),
    close: byId("passCheckClose"),
  },
  now: () => Date.now(),
  read: () => passCheckClock.read(boardId),
  write: (at) => passCheckClock.write(boardId, at),
  verify: async (pass) => {
    const keymeta = (await fetchJSON(`/api/boards/${boardId}/keymeta`)) as BoardKeymeta;
    await xyCrypto.unlockBoard(pass, keymeta);
  },
  send: (pass) => sendPassphrase(boardId, pass, true),
  changePass: (onDone) => changePass.open(onDone),
  backup: () => openPanel("bundle-export"),
});

// ---- the panels ----
// Every feature the ☰ and the list ⋯ menus offer lives in its own module and
// registers here, in menu order (panels.ts). The two menus render the registry.
const panelModal = modal("panel");
const shell = createPanelShell(panelModal, { title: q("#panelOverlay .appearance-modal-title"), body: byId("panelBody"), done: byId("panelClose") });
const rewrites = createRewrites(board);
const labelsEditor = createLabelsEditor(board);
const testerList = createTesterList(board, shell, cardDetail);
const listsManage = createListsManage(board);
const mass = createMassPanel(board, { kanban, transfer, forgetCardLabels, paintLabels, refreshMenu: refreshBoardMenu });
const labelFilter = createLabelFilter({ board, paintLabels, onChange: () => { refreshBoardMenu(); render(); } });
const copyBoard = createCopyBoardPanel(board, shell);
const unsentPanel = createUnsentPanel(board, shell, { copyPlain: cardDetail.copyPlain, refreshMenu: refreshBoardMenu });
statusNode.addEventListener("click", () => { if (unsentPanel.offered?.() && dk) unsentPanel.open(); });

// starts marks the head of a cluster: the menu draws a rule above it. Order and
// clustering are this file's business — a panel module has no idea what it will
// sit next to.
const starts = <P extends Panel>(p: P): P => ({ ...p, divider: true });

const exportPanel = createExportPanel(board, attachments);
const handoutsPanel = createHandoutsPanel(board, attachments);
const appealsPanels = createAppealsPanels(board, shell);
// questions marks a panel that works on a packet, which an appeals list is not.
const questions = <P extends Panel & { menu: "list" }>(p: P): P => ({ ...p, offered: (s: ListScope) => !isAppeals(s.list) && (p.offered?.(s) ?? true) });
const importPanel = createImportPanel(board, renderPreviewCard, createBundleImport(board, shell));
importButton.addEventListener("click", () => importPanel.open());
registerPanel(
  unsentPanel,

  // What is on the board
  starts(listsManage.panel),
  labelsEditor.panel,
  labelFilter.panel,
  createFontsPanel(board, shell, { fonts, picturesUsing: (hash) => attachments.picturesUsing(hash) }),
  { id: "sessions", menu: "board", icon: "flask-conical", label: S.board.sessions.name(), title: S.board.sessions.menuTitle(), open: () => sessionsPanel.open() },

  // Board-wide edits
  starts(mass.panel),
  createReplacePanel(board, rewrites),
  rewrites.typograph,

  // Files: the same content there and back. Import is on the topbar instead.
  starts(createBundleExportPanel(board, shell)),

  // The board itself
  starts({ id: "rename-board", menu: "board", icon: "pencil", label: S.board.rename.boardLabel(), title: S.board.rename.boardTitle(), open: () => { void renameBoard(); } }),
  copyBoard,
  // The waiting count rides the row: a join request is board-level plaintext, so
  // it has no place in the 🔔 (which reads encrypted card events), and the owner
  // would otherwise never learn someone is queued (ADR-0017).
  {
    id: "members", menu: "board", needs: "members", icon: "users", title: S.board.members.menuTitle(),
    label: () => { const n = boardMembers.pendingCount(); return n ? S.board.members.menuPending(String(n)) : S.board.members.name(); },
    open: () => boardMembers.open(),
  },
  createBoardSettingsPanel(board, shell),
  {
    id: "forget-password", menu: "board", needs: "passphrase", icon: "lock", label: S.board.forget.label(), title: S.board.forget.title(),
    // Once the DK is gone the board is ciphertext with no key on this device, so
    // everything derived from it goes too — the Search Index for a sharper reason
    // (ADR-0008): plaintext outliving its key would keep the board readable with none.
    open: async () => {
      await forgetLocal();
      location.reload();
    },
  },
  { ...changePass.panel, needs: "passphrase" },
  { id: "delete-board", menu: "board", icon: "trash-2", label: S.board.delete.label(), title: S.board.delete.title(), offered: () => state.role === "owner", open: () => { void deleteBoard(state.name); } },
  { id: "leave-board", menu: "board", needs: "members", icon: "unlink", label: S.board.leave.label(), title: S.board.leave.title(), offered: () => state.role !== "" && state.role !== "owner", open: () => { void leaveBoard(state.name); } },

  // The list's cards
  questions({ id: "add-card", menu: "list", icon: "plus", label: S.board.list.addCard(), open: (s) => { void cardDetail.addCard(s.list); } }),
  { id: "preview", menu: "list", icon: "eye", label: (s) => s.grouped ? S.board.preview.list() : S.board.preview.title(), open: (s) => { void previewList(s.list); } },
  questions({ id: "preview-group", menu: "list", icon: "eye", label: S.board.preview.group(), offered: (s) => s.grouped, open: (s) => { void previewList(s.list, true); } }),
  appealsPanels.add,
  appealsPanels.refresh,
  appealsPanels.export,
  appealsPanels.xlsx,

  // What is counted within it
  starts(questions(testerList.panel)),
  questions(createAuthorCountPanel(shell, cardDetail)),

  // What comes out of it
  starts(questions(exportPanel)),
  questions(handoutsPanel),
  questions(createStatsPanel(board, transfer)),

  // The list itself
  starts(createAddListPanel(board, appealsPanels.create)),
  { id: "rename-list", menu: "list", icon: "pencil", label: S.board.rename.listLabel(), open: (s) => { void renameList(s.list); } },
  questions({ id: "list-settings", menu: "list", icon: "settings", label: S.board.list.settings(), open: (s) => openListSettings(s.list) }),
  appealsPanels.settings,
  createMoveListPanel(board, transfer),
  createCloneListPanel(board, transfer),
  { id: "delete-list", menu: "list", icon: "trash-2", label: S.board.delete.listLabel(), open: (s) => { void deleteList(s.list); } },
);
// Board-level actions live in the burger (☰) menu — sharing (rarely opened) and
// "forget password" (rarely needed) don't warrant header buttons.
refreshBoardMenu();

void unlock.boot();

