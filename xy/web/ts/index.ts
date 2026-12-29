// index.ts — board list + create-board flow.
import { xyApp } from "./app.js";
import { modal } from "./modal.js";
import { xyCrypto } from "./crypto.js";
import { xyInstance } from "./instance.js";
import { xyFind } from "./find.js";
import { xySearchIndex } from "./searchindex.js";
import type { BoardIndex, Hit } from "./searchindex.js";
import { xySync } from "./sync.js";
import { stampPassCheck } from "./passcheck.js";
import { sendPassphrase } from "./passphrasetg.js";
import { icon, iconed } from "./icons_gen.js";
import { createNameOverflow } from "./nameoverflow.js";
import S from "./i18nstrings.js";

// Quiet time after the last keystroke before the search runs.
const SEARCH_DEBOUNCE_MS = 120;

const { fetchJSON, jpost, el, escapeHtml } = xyApp;

interface BoardListItem {
  id: number;
  name: string;
  role: string;
  unread?: boolean;
  unread_mentions?: boolean;
  creator?: string;
}

const { byId, errMsg } = xyApp;

const statusNode = byId("status");
const listNode = byId("boardList");
const hitNode = byId("hitList");
const commentNode = byId("commentList");
const searchBox = byId<HTMLInputElement>("boardSearch");
const cardNote = byId("cardNote");
const commentNote = byId("commentNote");
const moreQuestions = byId("moreQuestions");
const moreComments = byId("moreComments");
const message = byId("message");

const importIcon = icon("file-up");
importIcon.setAttribute("class", "ico ico-lead");
byId("homeTitle").after(el("a", { class: "btn btn-ghost btn-small crumb-action", href: "/import", title: S.chrome.home.importLabel(), "aria-label": S.chrome.home.importLabel() },
  importIcon, el("span", { class: "crumb-action-label", text: S.chrome.home.importLabel() })));
const createModal = modal("create");
const createForm = byId<HTMLFormElement>("createForm");
const createMessage = byId("createMessage");

const badge = xyApp.syncBadge(statusNode);
const setStatus = badge.set;

async function boot(): Promise<void> {
  if (!(await xyApp.requireLogin())) return;
  if (!xyInstance.offers("passphrase")) {
    byId("createPassBlock").hidden = true;
    boardPass.required = false;
    byId<HTMLButtonElement>("createSubmit").disabled = false;
  }
  xySync.start();
  xySync.onStatus(badge.onSync);
  xySync.onStatus((st) => { void showUnsent(Object.keys(st.rejected).map(Number)); });
  await refresh();
}

// showUnsent links to every board with refused edits. A board this person lost
// is not in the grid any more, so its name comes from the mirror.
const unsentNode = el("p", { class: "hint hint-danger", hidden: true });
listNode.before(unsentNode);
let unsentShown = "";
async function showUnsent(ids: number[]): Promise<void> {
  if (String(ids) === unsentShown) return;
  unsentShown = String(ids);
  const links = await Promise.all(ids.map(async (id) => {
    const name = (await xySync.loadSnapshot(id))?.name || S.chrome.home.unsentBoard(String(id));
    return el("a", { href: `/board/${id}`, text: name });
  }));
  unsentNode.replaceChildren(S.chrome.home.unsent(), ...links.flatMap((a, i) => [i ? ", " : " ", a]));
  unsentNode.hidden = !ids.length;
}

// Prewarm lives in the site-wide burger, next to nothing else on this page: it
// is a rare, deliberate act, and it is what makes search cover boards this
// device has not opened.
window.dopeMenu?.setExtras([{
  icon: "cloud-download",
  label: S.chrome.prewarm.menuLabel(),
  title: S.chrome.prewarm.menuTitle(),
  onClick: () => { void prewarm(); },
}]);

// show replaces the board list, unless the list is the one already on screen —
// the usual case when the server confirms the cache — so nothing blinks. The
// search index is assembled FROM this list, so a search that ran before it
// arrived cached an empty one: drop it and re-answer whatever is in the box.
let shown: string | null = null;
async function show(boards: BoardListItem[]): Promise<void> {
  const key = JSON.stringify(boards);
  if (key === shown) return;
  shown = key;
  allBoards = boards;
  indexes = null;
  await renderBoards(boards);
  if (searchBox.value.trim()) await runSearch(searchBox.value);
}

// refresh paints the cached list first — this device has seen the boards before,
// so the page need not wait for the network to show them — then swaps in the
// server's answer (fresh order, fresh unread dots).
async function refresh(): Promise<void> {
  setStatus("saving");
  const cached = (await xySync.getBoardList().catch(() => null)) as BoardListItem[] | null;
  if (cached) await show(cached);
  try {
    const boards = (await fetchJSON("/api/boards")) as BoardListItem[];
    await xySync.putBoardList(boards);
    await show(boards);
    setStatus("saved");
  } catch (e) {
    // Offline (or the server is unreachable): the cached list stays.
    if (cached) { setStatus("saved"); return; }
    message.textContent = errMsg(e);
    setStatus("error");
  }
}

// ---- search ----
// The grid above filters to boards this query can NAME; the grid below shows the
// cards it can quote. Every board therefore appears in exactly one place, and
// the top grid keeps meaning one thing.
// One screenful of results at a time, with a button for the next — a query that
// names four hundred questions wants narrowing, but only the first 50 shown with no
// way to see the fifty-first is just a wall.
const HIT_PAGE = 50;
let shownQuestions = HIT_PAGE;
let shownComments = HIT_PAGE;

let allBoards: BoardListItem[] = [];
let indexes: Array<{ board: number; index: BoardIndex }> | null = null;
let searching = false;

// loadIndexes reads every Search Index this device holds, in board-list order
// (last visited first), and takes each board's name from the list rather than
// the index — the list is authoritative and a rename may not have reached the
// index yet.
async function loadIndexes(): Promise<Array<{ board: number; index: BoardIndex }>> {
  if (indexes) return indexes;
  // Nothing to assemble yet — and nothing to cache either, or a query typed
  // while /api/boards was still in flight would leave the page searchless.
  if (!allBoards.length) return [];
  const held = new Map((await xySearchIndex.all()).map((r) => [r.board, r.index]));
  indexes = allBoards.flatMap((b) => {
    const index = held.get(b.id);
    return index ? [{ board: b.id, index: { ...index, name: b.name || index.name } }] : [];
  });
  return indexes;
}

// setNote writes a count line and takes it off the page when there is nothing to
// count: an empty span is still a line box, and two of them under the board grid
// cost it a row.
function setNote(node: HTMLElement, text: string): void {
  node.textContent = text;
  node.hidden = !text;
}

// clearSearch drops every hit and shows the whole board list again.
async function clearSearch(): Promise<void> {
  hitNode.replaceChildren();
  commentNode.replaceChildren();
  setNote(cardNote, "");
  setNote(commentNote, "");
  moreQuestions.hidden = true;
  moreComments.hidden = true;
  listNode.hidden = false;
  await renderBoards(allBoards);
}

async function runSearch(query: string, keepShown = false): Promise<void> {
  const q = query.trim();
  // A new query starts from the first page again; Show more does not.
  if (!keepShown) { shownQuestions = HIT_PAGE; shownComments = HIT_PAGE; }
  document.body.classList.toggle("searching", !!q);
  hitNode.hidden = !q;
  commentNode.hidden = !q;
  if (!q) {
    await clearSearch();
    return;
  }
  // A board matches by name without any key, because names are plaintext.
  const named = allBoards.filter((b) => xyFind.searchSpans(b.name || "", q).length > 0);
  await renderBoards(named);
  // An empty grid is not a result — it is padding with a message in it. Each
  // section shows only when it has something, and its count says the rest.
  listNode.hidden = !named.length;
  const held = await loadIndexes();
  const res = xySearchIndex.search(held, q, shownQuestions, shownComments);
  renderHits(hitNode, res.questions);
  renderHits(commentNode, res.comments);
  moreQuestions.hidden = res.questionTotal <= res.questions.length;
  moreComments.hidden = res.commentTotal <= res.comments.length;
  setNote(cardNote, note(S.chrome.search.questions(), res.questionTotal, res.questions.length, held.length));
  setNote(commentNote, res.commentTotal ? note(S.chrome.search.comments(), res.commentTotal, res.comments.length, held.length) : "");
  hitNode.hidden = !res.questions.length;
  commentNode.hidden = !res.comments.length;
}

function note(what: string, total: number, shown: number, boards: number): string {
  if (!boards) {
    return S.chrome.search.noteNoBoards();
  }
  if (!total) return S.chrome.search.noteNone(what);
  if (total > shown) return S.chrome.search.notePartial(what, String(total), String(shown));
  return S.chrome.search.noteAll(what, String(total));
}

function renderHits(into: HTMLElement, hits: Hit[]): void {
  into.replaceChildren(...hits.map((h) => {
    const href = `/board/${h.board}?card=${h.card}` + (h.comment ? `&comment=${h.comment}` : "");
    const where = h.list ? `${h.boardName} · ${h.list}` : h.boardName;
    // Every match the window reaches is marked — one highlighted and its
    // neighbour left plain reads as a bug, because it is one.
    const parts: Array<Node | string> = [];
    let at = 0;
    for (const m of h.snippet.marks) {
      parts.push(h.snippet.text.slice(at, m.start), el("mark", { text: h.snippet.text.slice(m.start, m.end) }));
      at = m.end;
    }
    parts.push(h.snippet.text.slice(at));
    const snip = el("span", { class: "hit-snippet" }, ...parts);
    if (h.more) snip.append(el("span", { class: "hit-more", text: ` +${h.more}` }));
    return el("a", { class: "board-card hit-card", href },
      el("span", { class: "hit-title", text: h.title }),
      el("span", { class: "hit-where u-clip-fade" }, ...(h.comment ? iconed("message-circle", where) : [where])),
      snip);
  }));
}

moreQuestions.addEventListener("click", () => {
  shownQuestions += HIT_PAGE;
  void runSearch(searchBox.value, true);
});
moreComments.addEventListener("click", () => {
  shownComments += HIT_PAGE;
  void runSearch(searchBox.value, true);
});

let searchTimer = 0;
searchBox.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { void runSearch(searchBox.value); }, SEARCH_DEBOUNCE_MS);
});

// Prewarm: fill the Mirror and the Search Index for every board this device can
// unlock, so search stops depending on which boards happened to be opened.
async function prewarm(): Promise<void> {
  if (searching) return;
  if (!xySync.requireOnline(S.chrome.prewarm.offline(), cardNote)) return;
  searching = true;
  try {
    const indexed = await xySearchIndex.prewarm(
      allBoards.map((b) => ({ id: b.id, name: b.name })),
      (done, total) => { setNote(cardNote, S.chrome.prewarm.progress(String(done), String(total))); },
    );
    indexes = null;
    setNote(cardNote, S.chrome.prewarm.done(String(indexed), String(allBoards.length)) +
      (indexed < allBoards.length ? S.chrome.prewarm.lockedNote() : ""));
    if (searchBox.value.trim()) await runSearch(searchBox.value);
  } finally {
    searching = false;
  }
}

// A card is painted once, lock included: the DK lookup happens before the grid
// is touched, so a repaint never shows a name unlocked and then locks it.
async function renderBoards(boards: BoardListItem[]): Promise<void> {
  const locked = await Promise.all(boards.map((b) =>
    xyCrypto.loadCachedDK(b.id).then((dk) => !dk, () => false)));
  listNode.replaceChildren();
  if (!boards.length) {
    listNode.append(el("p", { class: "empty", text: searchBox.value.trim() ? S.chrome.home.emptyNamed() : S.chrome.home.emptyAll() }));
    return;
  }
  // Boards arrive already ordered by the caller's last visit (server-side).
  boards.forEach((b, i) => listNode.append(boardCard(b, locked[i])));
  boardNames.measure();
}

// boardCard is one tile of the board list.
function boardCard(b: BoardListItem, locked: boolean): HTMLElement {
  // The name is plaintext, shown with no key needed; the lock marks a board
  // that will still ask for the passphrase.
  const name = b.name;
  const card = el("a", { class: "board-card", href: `/board/${b.id}` },
    el("span", { class: "board-card-name-wrap" },
      el("span", { class: "board-card-name" }, ...(locked ? iconed("lock", name) : [name]))),
  );
  // Only a board somebody else created says whose it is; your own says nothing.
  if (b.creator) card.append(el("span", { class: "board-card-creator", text: S.chrome.home.creator(b.creator) }));
  if (b.unread) {
    const mention = b.unread_mentions ? " unread-dot-mention" : "";
    const title = b.unread_mentions ? S.chrome.home.unreadMentionTitle() : S.chrome.home.unreadTitle();
    card.append(el("span", { class: "unread-dot unread-dot-corner board-card-unread" + mention, title }));
  }
  return card;
}

// A board tile's name is one line: the ones that overflow fade at the right edge
// and float their full name on hover/focus (nameoverflow.ts).
const boardNames = createNameOverflow({
  root: listNode,
  item: ".board-card",
  name: ".board-card-name",
  truncatedClass: "board-card-name-truncated",
});

// ---- create board ----
const boardPass = byId<HTMLInputElement>("boardPass");
const passSetup = xyApp.wirePassphraseSetup({
  input: boardPass,
  dice: byId("genPassBtn"),
  copied: byId("createPassCopied"),
  saved: byId<HTMLInputElement>("createPassSaved"),
  submit: byId<HTMLButtonElement>("createSubmit"),
  promise: [byId("createPassDanger"), byId("createPassSaved").closest("label")!],
  copyNote: byId("createPassCopyNote"),
}, xyCrypto.generatePassphrase);

// The passphrase is rolled and copied inside the click, not on submit: the
// clipboard only answers to a user gesture, and this is the one moment the words
// are ever shown in the clear.
byId("newBoardBtn").addEventListener("click", () => {
  createForm.reset();
  if (xyInstance.offers("passphrase")) {
    passSetup.reset();
    void passSetup.roll(true);
  }
  createModal.open();
  byId("boardName").focus();
});

createForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  createMessage.textContent = "";
  const name = byId<HTMLInputElement>("boardName").value.trim();
  const pass = boardPass.value;
  const plain = !xyInstance.offers("passphrase");
  if (!name || (!pass && !plain)) return;
  const passErr = plain ? null : xyCrypto.validatePassphrase(pass);
  if (passErr) { createMessage.textContent = passErr; return; }
  if (!xySync.requireOnline(S.chrome.home.createOffline(), createMessage)) return;
  try {
    // The passphrase still mints the board's data key (lists/cards stay encrypted);
    // only the name travels in the clear now.
    const { keymeta, dk } = await xyCrypto.createBoardKeys(pass);
    const res = (await jpost("/api/boards", { ...keymeta, name })) as { id: number };
    await xyCrypto.cacheDK(res.id, dk);
    stampPassCheck(res.id); // the words are known today; the check is a month off
    await sendPassphrase(res.id, pass); // the owner's copy, in their Telegram
    window.location.href = `/board/${res.id}`;
  } catch (err) {
    createMessage.textContent = errMsg(err);
  }
});

boot();
