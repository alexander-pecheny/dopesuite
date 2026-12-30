// carddetail.ts — the card-detail modal, lifted out of board.js into a typed
// create(deps) factory: card creation (addCard), the preview/fields/text views
// over a shared draft (carddraft.js), the field builders with their hand-drawn
// suggest dropdowns, the edit-tools row (stress mark / typographer / →.4s),
// direct links + deep links, open/close/back, read tracking, the clone and
// the move dialog over transfer.ts, copy-question-for-test, and the alias's own save
// path. The board injects what it owns (live state, DK,
// mutation verbs, render, the preview/attachments/read-marker seams and
// questionNumberFor, which lives with the board's group-numbering logic); the
// timeline module is injected as `timeline` — the orchestrator creates the
// timeline first and wires its `card` seam back to this factory's API.
import { overlayStack } from "./overlaystack.js";
import { modal, type Modal } from "./modal.js";
import { xyApp } from "./app.js";
import { xyCrypto } from "./crypto.js";
import { sealPayload } from "./eventpayload.js";
import { xySync } from "./sync.js";
import { chgk4s, isZeroQuestion, withZeroNumber } from "./chgk/chgk.js";
import { composeHeading, splitHeading } from "./headingfields.js";
import { xyVersions } from "./versions.js";
import { missingFields, missingTitle } from "./missingfields.js";
import type { BoardSettings } from "./boardsettings.js";
import { blankTheme, composeTheme, isFilled, splitTheme, swapSlots, withSlot, type Theme } from "./chgk/themes.js";
import { xyTypo } from "./typo.js";
import { watchFocus } from "./core/richtext.js";
import { createVisualFields } from "./visualfields.js";
import { parseSession, serializeSession } from "./sessions.js";
import { normalizeAlias, xyCardDraft } from "./carddraft.js";
import { createUnsavedText } from "./unsavedtext.js";
import { xyRank } from "./rank.js";
import { counter, forListType, isTheme as holdsTheme, KIND, ladder, numbered, versioned } from "./chgk/cardkind.js";
import { KINDS } from "./chgk/cardkind_gen.js";
import { label as kindLabel } from "./kindlabel.js";
import { byRank, rankForSlot } from "./dragrank.js";
import { parseAppeal } from "./appeals.js";
import { appealHeading, verdictLines, type AppealCard } from "./appealcard.js";
import type { BoardKeymeta, DataKey } from "./crypto.js";
import type { CardFields, CopyTarget, Handout } from "./chgk/chgk.js";
import type { BoardCard, BoardLabel, BoardList, BoardSession, CardLabel, Playing, Snapshot, UnreadFlags, BoardFont } from "./unlock.js";
import type { OpBody } from "./store.js";
import type { CardEvent } from "./timeline.js";
import type { Transfer } from "./transfer.js";
import { icon, iconed } from "./icons_gen.js";
import S from "./i18nstrings.js";
import { grip, moveIndex, reorderable } from "./reorderable.js";
import chgkStrings from "./chgk/i18nstrings.js";

const { fetchJSON, jpost, jput, jdelete, el, onCmdEnter } = xyApp;
const { keyBetween } = xyRank;

const MAX_SUGGESTIONS = 8; // rows in an autocomplete dropdown
const ZACHET_ROWS = 3; // a zachet field's starting height, in lines
const HIGHLIGHT_MS = 2500; // a linked comment's highlight, and a copy note
const CONTENT_DWELL_MS = 10000; // on the card body before its edits count as read
const TIMELINE_DWELL_MS = 2000; // the timeline on screen before it counts as read

// ---- pure helpers (exported for tests and for the board) ----

// nowStamp is the local stand-in for cards.created_at on a card this session
// just made: it is not in a snapshot yet, and offline it may not reach the
// server for a while. The next snapshot replaces it with the server's value.
export const nowStamp = (): string => new Date().toISOString();

// The 4s skeleton a new question's text view opens on: question / answer /
// comment / source / author, the blocks a question is expected to carry. The
// "@" line pre-fills the user's default author (a /profile setting) — saving
// an otherwise untouched stub is allowed and creates a card with just that.
export function questionStub(defaultAuthor: string): string {
  return "? \n! \n/ \n^ \n@ " + (defaultAuthor || "");
}

// stubFor is what a fresh, still blank card of this kind opens its text view on:
// the question skeleton for a question, the whole blank ladder for a theme
// (what addCard writes into a new one), and nothing for any other kind — a
// heading or a note has no blocks to prompt for.
export function stubFor(kind: string, defaultAuthor: string): string {
  if (counter(kind) === "question") return questionStub(defaultAuthor);
  if (holdsTheme(kind)) return blankTheme(ladder(kind), defaultAuthor || null);
  return "";
}

// isBlankStub is whether a draft is still untouched: empty, only the default
// author (what an untouched fields view composes), or the stub of some kind.
// That is what may be swapped for another kind's stub when the kind changes.
export function isBlankStub(text: string, defaultAuthor: string): boolean {
  const bare = text.trim();
  if (!bare || (defaultAuthor && bare === "@ " + defaultAuthor)) return true;
  return KINDS.some((k) => stubFor(k.name, defaultAuthor).trim() === bare);
}

// ---- injected seams ----

// The slice of the board's live state this module reads and mutates in place.
export interface CardDetailState {
  name: string;
  lists: BoardList[];
  cards: BoardCard[];
  labels: BoardLabel[];
  fonts: BoardFont[];
  cardLabels: CardLabel[];
  cardSessions: Playing[];
  sessions: BoardSession[];
  unread: Record<string, UnreadFlags>;
  defaultAuthor: string;
  settings: BoardSettings;
}

// The board's mutation wrappers (board.ts) — every board mutation flows
// through the sync engine. `create` mints an id; the rest return { id: null }.
export interface MutationVerbs {
  create(kind: string, path: string, body: OpBody): Promise<{ id: number | null }>;
  patch(kind: string, path: string, body: OpBody): Promise<unknown>;
  put(kind: string, path: string, body: OpBody): Promise<unknown>;
  del(kind: string, path: string): Promise<unknown>;
}

// The card shape the preview seam consumes: renderCardPreview builds a
// transient one from the draft, so it is looser than a persisted BoardCard.
export interface PreviewCardLike {
  id: number;
  kind: string;
  desc: string;
  listId: number;
}

// The board's docx-style preview machinery (renderPreviewCard and friends stay
// with the list preview in board.ts; the card preview reuses them).
export interface PreviewSeam {
  renderPreviewCard(card: PreviewCardLike, number: string | null, imgMap: Map<string, string>, screen: boolean, opts?: { commentFirst?: boolean }): HTMLElement;
  resolveImages(cards: PreviewCardLike[], wanted: Set<string>, onImage: (name: string, url: string) => void): Promise<Map<string, string>>;
  imageRefs(cards: PreviewCardLike[]): Set<string>;
  fillPreviewImages(root: ParentNode, imgMap: Map<string, string>): void;
  previewList(list: BoardList, wholeGroup?: boolean): Promise<void>;
}

// The board's attachments seam: load refreshes the open card's attachment list
// (and the timeline's excerpt attachments); imageNames are the open card's
// image attachment filenames (the handout picker's choices), cleared on create
// mode where there is no card to load them from.
export interface AttachmentsSeam {
  load(cardId: number): Promise<void>;
  imageNames(): string[];
  clearImageNames(): void;
  upload(file: File, lossless: boolean, name: string): Promise<number | null>;
  resolveImages(cards: ReadonlyArray<{ id: number }>, wanted: Set<string>): Promise<Map<string, string>>;
  imageBlob(cardId: number, name: string): Promise<Blob | null>;
  // openImage opens the image editor on one of the open card's pictures.
  openImage(attId: number): Promise<void>;
}

// The board-owned halves of read tracking: the kanban card dot and the 🔔 badge.
export interface ReadMarkerSeam {
  refreshCardUnreadDot(cardId: number): void;
  renderNotifBadge(): void;
}

// The timeline module's card-detail-facing surface (see timeline.ts).
export interface TimelineSeam {
  load(cardId: number): Promise<void>;
  events(): CardEvent[];
  resetFilter(): void;
  readBuckets(): { content: boolean; comments: boolean };
  ensureVisible(type: string): Promise<void>;
  commentDraft(): string;
  postComment(): Promise<boolean>;
  clearCommentDraft(): void;
}

// The nodes the card detail works on, resolved once by the page (board.ts).
// Names follow the ids, without the card prefix.
export interface CardDetailUI {
  addVersion: HTMLElement;
  alias: HTMLInputElement;
  close: HTMLButtonElement;
  commentsUnreadDot: HTMLElement;
  contentUnreadDot: HTMLElement;
  copy: HTMLElement;
  clone: HTMLElement;
  copyMsg: HTMLElement;
  copy4s: HTMLElement;
  addSlot: HTMLButtonElement;
  del: HTMLElement;
  desc: HTMLTextAreaElement;
  descLabel: HTMLElement;
  editTools: HTMLElement;
  fields: HTMLElement;
  fieldsMode: HTMLElement;
  insStress: HTMLButtonElement;
  kind: HTMLSelectElement;
  link: HTMLElement;
  message: HTMLElement;
  overlay: HTMLElement;
  previewBody: HTMLElement;
  previewScreen: HTMLInputElement;
  missing: HTMLElement;
  revert: HTMLElement;
  save: HTMLButtonElement;
  timeline: HTMLElement;
  title: HTMLElement;
  to4s: HTMLElement; // #cardTo4s
  tabs: { preview: HTMLButtonElement; fields: HTMLButtonElement; text: HTMLButtonElement };
  typo: HTMLElement;
  versions: HTMLElement;
  viewFields: HTMLElement;
  viewPreview: HTMLElement;
  viewTabs: HTMLElement;
  viewText: HTMLElement;
  dirty: {
    cancel: HTMLElement;
    discard: HTMLElement;
    message: HTMLElement;
    overlay: HTMLElement;
    save: HTMLElement;
  };
  move: {
    board: HTMLSelectElement;
    btn: HTMLElement;
    list: HTMLSelectElement;
    message: HTMLElement;
    open: HTMLElement;
    pos: HTMLSelectElement;
  };
  listPreview: {
    body: HTMLElement;
    overlay: HTMLElement;
  };
}

export interface CardDetailDeps {
  boardId: number;
  ui: CardDetailUI;
  getState(): CardDetailState;
  getDK(): DataKey | null;
  verbs: MutationVerbs;
  setStatus(op: "saving" | "saved" | "error"): void;
  render(): void;
  cardsOf(listId: number): BoardCard[];
  labelById(id: number): BoardLabel | undefined;
  renderLabelPicker(card: BoardCard): void;
  paintLabels(): void;
  questionNumberFor(card: PreviewCardLike): string | null;
  // Whether the card's tour shows the comment before the answer.
  commentFirst(listId: number): boolean;
  // The line naming who tested the card's tour, "" when nobody did.
  testersLine(listId: number): string;
  // The board's shared transient popup (board.ts popupMenu) — the copy
  // button opens one when a card has more than one thing worth copying.
  popupMenu(anchor: HTMLElement, items: Array<{ label: string; onClick: () => void }>): void;
  forgetCardLabels(cards: BoardCard[]): void;
  preview: PreviewSeam;
  attachments: AttachmentsSeam;
  readMarkers: ReadMarkerSeam;
  timeline: TimelineSeam;
  // Moving or copying the open card (transfer.ts); the board wires one for
  // every panel that transfers.
  transfer: Pick<Transfer, "moveBoardOptions" | "loadMoveBoard" | "transferCard">;
  // Fires whenever the open card changes — a card id on open, null on close.
  // The test-mode dwell watcher (testmode.ts) is the one listener.
  onOpenCard?(cardId: number | null): void;
  // How an appeal Card is drawn and edited (appealcard.ts).
  appeal: AppealCard;
}

// cardReturn's shape: where the open card was launched from (a list preview's
// ✏️ button), so ↩️ can restore that preview scrolled to the same question.
export interface CardReturn {
  listId: number;
  cardId: number;
  group?: boolean;
}

// moveCtx: the currently-selected destination board for a move — its DK,
// lists (with titles) and cards-per-list (for computing the insertion rank).
export interface MoveLabel { id: number; name: string; color: string }
// A target board's sessions, decrypted, so a transferred test label can find the
// sitting it belongs to instead of matching on a name that may render differently.
export interface MoveSession { id: number; meta: string }
export interface MoveCtx {
  boardId: number;
  dk: DataKey;
  lists: Array<{ id: number; title: string; rank: string }>;
  cardsByList: Map<number, Array<{ id: number; rank: string }>>;
  labels: MoveLabel[];
  sessions: MoveSession[];
  // The hashes of the Font Families the board holds (ADR-0025): a copied
  // picture set in one it lacks brings it along.
  fontHashes: Set<string>;
  name: string;
}

export interface CardDetail {
  addCard(list: BoardList): Promise<void>;
  openCard(card: BoardCard, opts?: { returnTo?: CardReturn | null }): Promise<void>;
  closeCard(): void;
  openCardId(): number | null;
  followRealId(realIds: Record<number, number>): void;
  maybeOpenDeepLink(): void;
  highlightComment(eventId: number): Promise<void>;
  copyCommentLink(eventId: number): Promise<void>;
  // The clipboard write, with its insecure-context fallback — the playings panel
  // copies invite and tester lines through the same path.
  copyPlain(text: string): Promise<void>;
  // What can be done to a card as a whole, open or not.
  copyCardLink(cardId: number): Promise<void>;
  openMoveDialog(cardId: number): Promise<void>;
  cloneCard(cardId: number): Promise<void>;
  deleteCard(cardId: number): Promise<void>;
}

interface FieldReader<T> { node: HTMLElement; read(): T }
interface FieldReaders {
  handout: FieldReader<Handout | null>;
  question: FieldReader<string | null>;
  answer: FieldReader<string | null>;
  zachet: FieldReader<string | null>;
  nezachet: FieldReader<string | null>;
  comment: FieldReader<string | null>;
  sources: FieldReader<string[] | null>;
  authors: FieldReader<AuthorsValue>;
  hndt: FieldReader<string | null>;
}

// The author field reads back as two things: the names and the caption chosen for
// them. `names: null` is the field being absent altogether.
interface AuthorsValue { names: string[] | null; label: string | null }

export function createCardDetail(deps: CardDetailDeps): CardDetail {
  const ui = deps.ui;
  const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

  const { boardId, verbs, setStatus, transfer } = deps;
  const state = deps.getState;
  function mustDK(): DataKey {
    const dk = deps.getDK();
    if (!dk) throw new Error(S.card.error.noBoardKey());
    return dk;
  }

  const cardOverlay = ui.overlay;
  const cardDescEl = ui.desc;
  const cardAliasEl = ui.alias;
  const cardKindEl = ui.kind;
  const cardMessageEl = ui.message;
  const cardFieldsEl = ui.fields;
  const cardSaveBtn = ui.save;
  const cardCloseBtn = ui.close;
  const moveBoardSel = ui.move.board;
  const moveListSel = ui.move.list;
  const movePosSel = ui.move.pos;
  const previewOverlay = ui.listPreview.overlay;

  // ---- card detail state ----
  let openCardId: number | null = null;
  // Set while the open card is one just created and still untouched. The card is
  // persisted from the start; this only drives the blank-form affordances — the
  // 4s stub, the two fields opened ready to type into, and hiding the preview view,
  // which has nothing to show yet.
  let freshCard = false;
  // What choosing a kind wrote into the fresh card, so that choosing another
  // kind can still take it back.
  let kindStub = "";
  // Which version the card editor is scoped to. A version is a whole 4s body, so
  // all three views — preview, fields and text — show this one and no other.
  // Purely a view cursor: versions live in the card's own description (see
  // chgk.js), and nothing about the cursor is persisted.
  let versionIdx = 0;
  // cardReturn remembers where the open card was launched from so its ↩️ back
  // button lands there: null → plain close (board view); {listId, cardId} → reopen
  // that list's preview scrolled to this question (set only when opened from a
  // preview's ✏️ button).
  let cardReturn: CardReturn | null = null;

  // contentReadTimer: 10s content-dwell timer; commentsObserver: IntersectionObserver
  // that starts a short dwell once #timeline scrolls into view. Both are armed in
  // openCard and torn down in closeCard (and re-armed on every openCard, so
  // switching cards never leaks a timer/observer onto the wrong card).
  let contentReadTimer: ReturnType<typeof setTimeout> | null = null;
  let commentsObserver: IntersectionObserver | null = null;

  // ---- card detail views: preview / fields / text (raw 4s) ----
  // The open card carries a working draft of its 4s description (and handout
  // settings) that flows between the three views without persisting; Save commits
  // the draft. cardView is the active view; lastEditView is the edit tab restored
  // when the user clicks ✎ / double-clicks the preview.
  let cardView = "";
  let lastEditView = "fields";
  // The card's working draft (4s desc + handout meta + alias) and its persisted
  // baseline live in carddraft.js so the dirty check is unit-tested; this file
  // keeps the DOM and drives `draft`.
  const draft = xyCardDraft.create();
  let cardFieldReaders: FieldReaders | null = null; // per-field read() closures for the fields view
  // A theme and a heading read back as one closure over the whole card rather
  // than a field record: their shape is the 4s's own, not a fixed set of slots.
  let bodyReader: (() => string) | null = null;
  // The «+ question» button beside Save appends a rung through this, since only
  // renderThemeFields can read the ladder back first.
  let themeAddSlot: (() => void) | null = null;
  // An appeal's fields view reads back as its whole JSON, the way a theme's does.
  let appealReader: (() => string) | null = null;
  // Blocks the fields editor doesn't render but must not eat: the pre-question
  // markup (№/№№ and friends) and anything else unmodelled. Both are captured at
  // render time and re-emitted verbatim on recompose; the text view edits them.
  let cardFieldsPre: string | null = null;
  let cardFieldsExtra: string | null = null;
  // What the fields view was rendered from, and what its inputs composed to
  // before anyone typed. Composing is not the identity on 4s (a one-line
  // handout comes back in the block form, sources come back as a list), so
  // reading untouched fields back would rewrite the card just for opening the
  // fields view. While the inputs still compose to `composed`, the card keeps
  // `source`.
  let fieldsBaseline: { source: string; composed: string } | null = null;

  const CARD_TABS = ["preview", "fields", "text"] as const;
  const tabBtn = (v: string): HTMLButtonElement => ui.tabs[v as (typeof CARD_TABS)[number]];

  // ---- add card ----
  // addCard persists a blank card and opens it. It used to stay unsaved until you
  // typed a description, which meant everything a card needs a row for — labels,
  // playings, attachments, the timeline, move/copy — was hidden on the one screen where
  // you most want to attach a picture (issue #26). A blank card is a real card;
  // an accidental one is deleted like any other.
  async function addCard(list: BoardList): Promise<void> {
    const existing = deps.cardsOf(list.id);
    const rank = keyBetween(existing.length ? existing[existing.length - 1].rank : null, null);
    // What the list holds decides which card this is, and nothing else: both
    // kinds stay offered on the card itself.
    const kind = forListType(list.type);
    // A question opens blank and grows its markers as it is typed; a theme is
    // born as its whole ladder, which is the template an editor fills in.
    const desc = holdsTheme(kind) ? blankTheme(ladder(kind), state().defaultAuthor || null) : "";
    try {
      const dk = mustDK();
      const res = await verbs.create("createCard", `/api/lists/${list.id}/cards`, {
        description: await xyCrypto.encField(dk, desc), rank, kind,
      });
      const card: BoardCard = {
        id: res.id as number, listId: list.id, kind, rank, desc,
        handoutMeta: null, alias: null, createdAt: nowStamp(),
      };
      state().cards.push(card);
      deps.render();
      await openCard(card, { fresh: true });
    } catch (err) {
      // The overlay is not open yet, so its message line would be invisible —
      // this failure has to surface on the board itself.
      deps.setStatus("error");
      alert(S.card.create.failed(errMsg(err)));
    }  }

  // fitTextarea grows a textarea to fit its content so the user never scrolls
  // inside it (CSS min-height still sets the floor). scrollHeight is 0 while the
  // element is display:none, so callers fit on render / when a field is revealed.
  function fitTextarea(ta: HTMLTextAreaElement): void {
    // "" — not "auto" — so the floor is whatever `rows` and CSS say; a field
    // asking for three lines keeps them while its content is one line long.
    ta.style.height = "";
    if (ta.scrollHeight <= ta.clientHeight) return;
    // box-sizing is border-box, so the height must include the borders that
    // scrollHeight (content + padding only) omits, else the last line is clipped.
    const border = ta.offsetHeight - ta.clientHeight;
    ta.style.height = ta.scrollHeight + border + "px";
  }
  // autoGrow makes a textarea self-sizing: no inner scrollbar or resize handle,
  // and it regrows on every input.
  function autoGrow(ta: HTMLTextAreaElement): void {
    ta.style.overflowY = "hidden";
    ta.style.resize = "none";
    ta.addEventListener("input", () => fitTextarea(ta));
  }
  autoGrow(cardDescEl);

  function openCardCard(): BoardCard | undefined { return state().cards.find((c) => c.id === openCardId); }

  function draftKind(): string {
    const c = openCardCard();
    return c ? c.kind : cardKindEl.value || KIND.question;
  }
  function isTheme(): boolean { return holdsTheme(draftKind()); }
  function isHeading(): boolean { return draftKind() === KIND.heading; }
  // Both card kinds that hold question fields get the Fields tab; a theme fills it
  // with a ladder of them instead of one, a heading with fields of its own.
  function fieldsAvailable(): boolean { return numbered(draftKind()) || isHeading() || isAppeal(); }
  // A handouts preamble is .hndt, not 4s: it has only its text, and no preview.
  function isPreamble(): boolean { return draftKind() === KIND.handoutsPreamble; }
  // An appeal is JSON, not 4s: preview and fields only, and none of the text tools.
  function isAppeal(): boolean { return draftKind() === KIND.appeal; }

  // boardAuthors / boardSources collect the author names and source lines already
  // used across the board's question cards (deduped, sorted) — the autocomplete
  // suggestions for the author and source fields. A pack's questions tend to
  // share both (the same authors, the same handful of references), so offering
  // what the board already says beats retyping it.
  function boardFieldValues(pick: (f: CardFields) => string[] | null): string[] {
    const set = new Set<string>();
    const add = (vs: string[] | null): void => {
      for (const v of vs || []) {
        const t = (v || "").trim();
        if (t) set.add(t);
      }
    };
    for (const c of state().cards) {
      if (c.kind === KIND.question) add(pick(chgk4s.splitFields(c.desc)));
      // A theme's authors and sources are those of the questions inside it.
      else if (holdsTheme(c.kind)) for (const slot of splitTheme(c.desc).slots) add(pick(slot.fields));
    }
    return [...set].sort((a, b) => a.localeCompare(b, "ru"));
  }
  // Plus, for authors, every theme's own — the commonest place an SI package
  // names one, and the field the theme head suggests from.
  function boardAuthors(): string[] {
    const names = new Set(boardFieldValues((f) => f.authors));
    for (const c of state().cards) {
      if (!holdsTheme(c.kind)) continue;
      const a = (splitTheme(c.desc).author || "").trim();
      if (a) names.add(a);
    }
    return [...names].sort((a, b) => a.localeCompare(b, "ru"));
  }
  function boardSources(): string[] { return boardFieldValues((f) => f.sources); }

  // suggestWrap wraps an input in a hand-drawn autocomplete dropdown (substring
  // filter, tap or ↑/↓+Enter to pick). A <datalist> would be less code, but iOS
  // Safari simply never shows its options, so the suggestions are drawn by hand.
  // `values` is captured at build time — the board's authors/sources don't change
  // while the editor is open. onPick (optional) runs after a suggestion is taken.
  function suggestWrap(input: HTMLInputElement | HTMLTextAreaElement, values: string[], onPick?: (v: string) => void): HTMLElement {
    const menu = el("div", { class: "suggest-menu", hidden: true });
    const wrap = el("div", { class: "suggest-wrap" }, input, menu);
    let items: string[] = [], active = -1;
    const close = (): void => { menu.hidden = true; menu.replaceChildren(); items = []; active = -1; };
    // The "input" event is what the editor listens to — a picked suggestion has
    // to grow the field and arm Save exactly as typing it would.
    const pick = (v: string): void => { input.value = v; input.dispatchEvent(new Event("input", { bubbles: true })); close(); if (onPick) onPick(v); };
    const setActive = (i: number): void => {
      active = i;
      [...menu.children].forEach((n, j) => n.classList.toggle("active", j === i));
    };
    const open = (): void => {
      const q2 = input.value.trim().toLowerCase();
      items = values.filter((v) => v.toLowerCase().includes(q2) && v !== input.value.trim()).slice(0, MAX_SUGGESTIONS);
      if (!items.length) { close(); return; }
      menu.replaceChildren(...items.map((v) => {
        const b = el("button", { class: "suggest-item u-clip-fade", type: "button", text: v });
        // pointerdown + preventDefault, not click: picking must not blur the input
        // (blur closes the menu before a click would land).
        b.addEventListener("pointerdown", (e) => { e.preventDefault(); pick(v); });
        return b;
      }));
      menu.hidden = false;
      active = -1;
    };
    input.addEventListener("input", open);
    input.addEventListener("focus", open);
    input.addEventListener("blur", close);
    // Registered before any caller keydown handler (Enter-commits-tag in the
    // authors field), so a menu pick can stopImmediatePropagation past it.
    // Bound through HTMLElement: on the input|textarea union TS drops the typed
    // event map and hands the listener a bare Event.
    const node: HTMLElement = input;
    node.addEventListener("keydown", (e) => {
      if (menu.hidden) return;
      if (e.key === "ArrowDown") { e.preventDefault(); setActive((active + 1) % items.length); }
      else if (e.key === "ArrowUp") { e.preventDefault(); setActive((active - 1 + items.length) % items.length); }
      else if (e.key === "Enter" && active >= 0) { e.preventDefault(); e.stopImmediatePropagation(); pick(items[active]); }
      else if (e.key === "Escape") { e.stopPropagation(); close(); }
    });
    return wrap;
  }

  // captureDraft folds the currently-visible view's edits back into the draft so
  // switching views never loses unsaved input.
  function captureDraft(): void {
    if (cardView === "text") writeVersionDesc(cardDescEl.value);
    else if (cardView === "fields" && bodyReader) writeVersionDesc(unlessUntouched(bodyReader()));
    else if (cardView === "fields" && appealReader) draft.desc = unlessUntouched(appealReader());
    else if (cardView === "fields" && cardFieldReaders) {
      const r = readCardFields(cardFieldReaders);
      writeVersionDesc(unlessUntouched(r.desc));
      draft.meta = r.meta;
    }
  }

  // unlessUntouched maps the fields view's composed 4s back to the source it was
  // rendered from while no field has changed (see fieldsBaseline).
  function unlessUntouched(composed: string): string {
    return fieldsBaseline && composed === fieldsBaseline.composed ? fieldsBaseline.source : composed;
  }

  // markFieldsBaseline records what the fields view was just rendered from. A
  // fresh card is left out: its pre-filled default author is meant to land in
  // the draft without a keystroke.
  function markFieldsBaseline(source: string, compose: () => string): void {
    fieldsBaseline = null;
    if (freshCard && !draft.desc.trim()) return;
    fieldsBaseline = { source, composed: compose() };
  }

  // isDirty tells whether there is anything to save. A blank card that holds only
  // the prefilled default author has not been touched yet.
  function isDirty(): boolean {
    const untouched = freshCard && !isTheme() && !draft.normalizedMeta()
      && !openCardCard()?.desc.trim() && isBlankStub(draft.desc, state().defaultAuthor);
    return draft.contentDirty(false) && !untouched;
  }

  const unsaved = createUnsavedText(mustDK);
  function dropUnsaved(): void { if (openCardId != null) unsaved.drop(openCardId); }

  // restoreUnsaved brings back what was typed into this card and never saved.
  async function restoreUnsaved(card: BoardCard): Promise<void> {
    const text = await unsaved.read(card.id);
    if (!text || openCardId !== card.id || isDirty()) return;
    cardView = ""; // the view on screen must not overwrite the restored draft
    draft.desc = text.desc;
    draft.meta = text.meta;
    setCardView(isDirty() ? lastEditView : "preview");
    if (!isDirty()) return;
    cardMessageEl.textContent = text.base === card.desc ? S.card.unsaved.restored() : S.card.unsaved.restoredOverNewer();
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "hidden" || openCardId == null) return;
    refreshSaveState();
    unsaved.flush();
  });

  // refreshSaveState enables the save button only when the draft differs from what
  // was last persisted, so it's obvious whether the current edits are applied. A
  // new (unsaved) card has no baseline — save stays enabled while it has content.
  function refreshSaveState(): void {
    captureDraft();
    const btn = cardSaveBtn;
    const dirty = isDirty();
    const card = openCardCard();
    if (dirty && card) unsaved.keep(card.id, { desc: draft.desc, meta: draft.normalizedMeta(), base: card.desc });
    else if (!dirty) dropUnsaved();
    btn.disabled = !dirty;
    ui.revert.hidden = !dirty;
    // The preview view is read-only, so nothing can be dirty there; the button hides.
    btn.hidden = cardView === "preview" && !dirty;
    // A stale saved message next to a re-enabled button reads as a lie.
    if (dirty && cardMessageEl.textContent === S.card.save.saved()) cardMessageEl.textContent = "";
  }

  function setCardView(view: string): void {
    captureDraft();
    // A card with no fields view falls back to the text view.
    if (view === "fields" && !fieldsAvailable()) view = "text";
    if (view === "preview" && isPreamble()) view = "text";
    if (view === "text" && isAppeal()) view = "fields";
    cardView = view;
    if (view !== "preview") lastEditView = view;
    ui.viewPreview.hidden = view !== "preview";
    ui.viewFields.hidden = view !== "fields";
    ui.viewText.hidden = view !== "text";
    for (const t of CARD_TABS) tabBtn(t).classList.toggle("active", t === view);
    tabBtn("text").textContent = S.card.view.tabText();
    tabBtn("text").hidden = isAppeal();
    (ui.previewScreen.closest("label") || ui.previewScreen).hidden = isAppeal();
    tabBtn("fields").hidden = !fieldsAvailable();
    // Nothing to preview until the card has content; the tab appears as soon as
    // it does, so the flag needs no clearing.
    tabBtn("preview").hidden = freshCard && !draft.desc.trim();
    ui.viewTabs.hidden = isPreamble();
    // (the save button's visibility is refreshSaveState's alone — see the end of
    // this function — because it depends on more than the view)
    // The tools edit text, so they follow the two edit views. →.4s additionally
    // needs the raw 4s editor it types into.
    ui.editTools.hidden = view === "preview" || isPreamble() || isAppeal();
    ui.addVersion.hidden = !versioned(draftKind());
    ui.addSlot.hidden = view !== "fields" || !isTheme();
    renderVersionTabs();
    ui.typo.hidden = false;
    visual.showTools(view === "fields" && !isAppeal(), isHeading());
    ui.to4s.hidden = view !== "text" || !numbered(draftKind()) || isTheme();
    ui.descLabel.textContent = S.card.view.descLabel();
    if (view === "text") {
      const ta = cardDescEl;
      ta.value = versionDesc();
      // A brand-new question opens on an empty editor, which says nothing about what
      // the format wants. Seed the markers so the writer fills in blanks instead of
      // recalling 4s from memory; the caret lands after the "?". "Empty" includes
      // the author-only draft an untouched fields view composes when a default
      // author is set — that's still a blank form.
      // Only a question gets that skeleton and only a theme its ladder; any
      // other kind opens empty (stubFor).
      if (freshCard && isBlankStub(ta.value, state().defaultAuthor)) {
        ta.value = stubFor(draftKind(), state().defaultAuthor);
        ta.focus();
        const caret = ta.value.indexOf("\n");
        if (caret >= 0) ta.setSelectionRange(caret, caret);
      }
      fitTextarea(ta);
    } else if (view === "fields") renderCardFields();
    else if (view === "preview") void renderCardPreview();
    refreshSaveState();
  }

  // buildField is the generic absent/present field control: a "+ label" pill when
  // absent, a labelled input with a "×" (back to absent) when present.
  function buildField(label: string, kind: "area" | "input", initial: string | null | undefined, opts: { muted?: boolean; open?: boolean; rows?: number; suggest?: string[]; images?: boolean; fill?: string; meta?: boolean } = {}): FieldReader<string | null> {
    const wrap = el("div", { class: "fld" + (opts.muted ? " fld-muted" : "") });
    const addBtn = el("button", { class: "fld-add", type: "button", text: S.card.field.add(label), title: S.card.field.addTitle() });
    const rmBtn = el("button", { class: "fld-rm", type: "button", text: "×", title: S.card.field.removeTitle() });
    const copyBtn = el("button", { class: "btn btn-ghost btn-small fld-copy", type: "button", title: S.card.field.copyTitle() }, ...iconed("clipboard", S.card.field.copy()));
    const head = el("div", { class: "fld-head" }, el("span", { class: "fld-label", text: label }), rmBtn, copyBtn);
    const input = (kind === "area"
      ? el("textarea", { class: "card-desc fld-input", spellcheck: "false", rows: String(opts.rows || 1) })
      : el("input", { class: "input fld-input", type: "text" })) as HTMLTextAreaElement | HTMLInputElement;
    const body = el("div", { class: "fld-body" },
      opts.suggest && kind === "input" ? suggestWrap(input as HTMLInputElement, opts.suggest) : input);
    if (kind === "area") autoGrow(input as HTMLTextAreaElement);
    let present = initial !== null && initial !== undefined;
    if (present) input.value = initial as string;
    if (kind === "area" && !opts.muted) visual.attach(input as HTMLTextAreaElement, label, opts.meta);
    if (opts.images && kind === "area") body.append(imageInsert(input as HTMLTextAreaElement));
    // opts.open pre-expands an absent field (new cards open the question and
    // answer fields ready to type). Left untouched it still reads as absent, so
    // an unedited stub composes to the same (empty) draft as before.
    const autoOpened = !present && !!opts.open;
    if (autoOpened) present = true;
    const sync = (): void => { addBtn.hidden = present; head.hidden = !present; body.hidden = !present; wrap.classList.toggle("fld-present", present); if (present && kind === "area") fitTextarea(input as HTMLTextAreaElement); };
    addBtn.addEventListener("click", () => { present = true; input.value ||= opts.fill ?? ""; sync(); if (kind === "area") visual.focus(input as HTMLTextAreaElement); else input.focus(); });
    rmBtn.addEventListener("click", () => { present = false; sync(); });
    // The tab shows only while its field holds the caret (or the pointer), so
    // pressing it must not take the focus away and hide it before the click.
    copyBtn.addEventListener("mousedown", (e) => { e.preventDefault(); });
    copyBtn.addEventListener("click", async () => {
      try { await copyText(input.value); showCopyMsg(S.card.copy.done(label.toLowerCase()), false); }
      catch (err) { showCopyMsg(S.card.copy.failed(errMsg(err)), true); }
    });
    wrap.append(addBtn, head, body);
    sync();
    return { node: wrap, read: () => (present ? (autoOpened && input.value === "" ? null : input.value) : null) };
  }

  const visual = createVisualFields({
    mode: ui.fieldsMode,
    drawImage: (name) => {
      const box = el("span", {}, name);
      const c = openCardCard();
      if (c) void deps.attachments.resolveImages([c], new Set([name])).then((urls) => {
        const url = urls.get(name);
        if (url) box.replaceChildren(el("img", { src: url, alt: name, title: name }));
      });
      return box;
    },
  });

  // imagePicker chooses a picture among the open card's images, or uploads one
  // and chooses it in the same gesture, and shows what was chosen. The handout,
  // a picture row of the sources and the image insert all pick through it.
  function imagePicker(initial: string): { node: HTMLElement; name(): string } {
    const sel = el("select", { class: "input fld-input" }) as HTMLSelectElement;
    // The card gains images while this field is alive — a paste, the attachments
    // uploader — so the picker rebuilds its options each time it is opened rather
    // than freezing them at render. `want` stays among them even when nothing is
    // attached under that name (a chgksuite import, a picture on another card):
    // read() runs on every keystroke, so dropping it would rewrite the question.
    const syncOptions = (want = sel.value): void => {
      const names = deps.attachments.imageNames();
      const all = names.includes(want) ? names : [want, ...names];
      sel.replaceChildren(...all.map((n) => el("option", { value: n, text: n })));
      sel.value = want;
    };
    // focus alone misses reopening a select that already has it.
    for (const ev of ["focus", "mousedown"]) sel.addEventListener(ev, () => syncOptions());
    const thumbs = el("span", { class: "tl-draft-imgs fld-thumb", hidden: true });
    const showThumb = (): void => { void fillThumbs(thumbs, sel.value ? [sel.value] : [], null); };
    sel.addEventListener("change", showThumb);
    // Before this, attaching meant a trip down to the attachments and back, and
    // a card with none had an empty dropdown and no way out of it (issue #26).
    const attach = uploadButton(S.card.handout.attach(), (name) => { syncOptions(name); showThumb(); sel.dispatchEvent(new Event("input", { bubbles: true })); });
    syncOptions(initial);
    showThumb();
    return { node: el("div", { class: "fld-row" }, sel, ...attach, thumbs), name: () => sel.value };
  }

  // uploadButton attaches a picture to the open card and hands back its name.
  function uploadButton(text: string, onName: (name: string) => void): [HTMLElement, HTMLInputElement] {
    const filePick = el("input", { type: "file", accept: "image/*", hidden: true }) as HTMLInputElement;
    const btn = el("button", { class: "input fld-add-row", type: "button", title: S.card.handout.attachTitle() }, ...iconed("paperclip", text));
    btn.addEventListener("click", () => filePick.click());
    filePick.addEventListener("change", async () => {
      const file = filePick.files && filePick.files[0];
      filePick.value = ""; // so re-picking the same file fires change again
      if (!file) return;
      try {
        await deps.attachments.upload(file, true, file.name);
        onName(file.name);
      } catch (err) { cardMessageEl.textContent = errMsg(err); }
    });
    return [btn, filePick];
  }

  // fillThumbs draws the named pictures as chips. With `remove`, each chip gets
  // a × that takes its reference out of the text.
  async function fillThumbs(box: HTMLElement, names: string[], remove: ((name: string) => void) | null): Promise<void> {
    const c = openCardCard();
    const urls = c && names.length ? await deps.attachments.resolveImages([c], new Set(names)) : new Map<string, string>();
    box.replaceChildren(...names.map((name) => {
      const url = urls.get(name);
      const chip = el("span", { class: "tl-draft-img", title: name },
        url ? el("img", { class: "pv-img", src: url, alt: name }) : el("span", { class: "muted", text: name }));
      if (remove) chip.append(el("button", { class: "attach-del", type: "button", title: S.card.image.removeTitle(), text: "×", onclick: () => remove(name) }));
      return chip;
    }));
    box.hidden = names.length === 0;
  }

  // imageInsert is what a text field gets to hold pictures: a button that puts
  // (img name) at the caret, and the pictures the text already shows.
  function imageInsert(input: HTMLTextAreaElement): HTMLElement {
    const thumbs = el("div", { class: "tl-draft-imgs", hidden: true });
    const refresh = (): void => {
      void fillThumbs(thumbs, chgk4s.imgRefs(input.value), (name) => {
        const ref = new RegExp(String.raw`[ \t]*\(img\s+(?:\S+\s+)*` + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + String.raw`\)`, "g");
        replaceField(input, input.value.replace(ref, "").trim());
      });
    };
    input.addEventListener("input", refresh);
    // A picture is a word of the text: it gets a space on each side it touches one.
    const insert = (name: string): void => {
      if (visual.insertImage(input, name)) return;
      const at = input.selectionStart ?? input.value.length, end = input.selectionEnd ?? at;
      const pad = (ch: string | undefined): string => (ch && !/\s/.test(ch) ? " " : "");
      insertAtCaret(input, `${pad(input.value[at - 1])}(img ${name})${pad(input.value[end])}`);
    };
    const pick = el("button", { class: "input fld-add-row", type: "button", title: S.card.image.insertTitle() }, ...iconed("image", S.card.image.insert()));
    // The menu, not a select: a mousedown here would take the caret out of the text.
    pick.addEventListener("mousedown", (e) => e.preventDefault());
    pick.addEventListener("click", () => {
      const names = deps.attachments.imageNames();
      if (!names.length) { upload[1].click(); return; }
      deps.popupMenu(pick, names.map((name) => ({ label: name, onClick: () => insert(name) })));
    });
    const upload = uploadButton(S.card.image.upload(), insert);
    refresh();
    return el("div", { class: "u-col u-gap-xs" }, el("div", { class: "u-row u-gap-xs" }, pick, ...upload), thumbs);
  }

  // buildHandoutField: the handout field with a text/image
  // toggle. Image mode picks among the card's attached images.
  function buildHandoutField(initial: Handout | null): FieldReader<Handout | null> {
    const wrap = el("div", { class: "fld" });
    const addBtn = el("button", { class: "fld-add", type: "button", text: S.card.field.add(S.card.field.handout()), title: S.card.field.addTitle() });
    const rmBtn = el("button", { class: "fld-rm", type: "button", text: "×", title: S.card.field.removeTitle() });
    const head = el("div", { class: "fld-head" }, el("span", { class: "fld-label", text: S.card.field.handout() }), rmBtn);
    const modeText = el("button", { class: "seg-btn", type: "button", text: S.card.handout.modeText() });
    const modeImg = el("button", { class: "seg-btn", type: "button", text: S.card.handout.modeImage() });
    const toggle = el("div", { class: "seg" }, modeText, modeImg);
    const ta = el("textarea", { class: "card-desc fld-input", spellcheck: "false", rows: "1" }) as HTMLTextAreaElement;
    autoGrow(ta);
    const picker = imagePicker(initial && initial.kind === "image" ? initial.name || "" : "");
    const imgRow = picker.node;
    const textBox = el("div", {}, ta);
    const body = el("div", { class: "fld-body" }, toggle, textBox, imgRow);
    visual.attach(ta, S.card.field.handout());
    let mode: "text" | "image" = initial && initial.kind === "image" ? "image" : "text";
    if (initial && initial.kind === "text") ta.value = initial.text || "";
    const syncMode = (): void => {
      modeText.classList.toggle("active", mode === "text");
      modeImg.classList.toggle("active", mode === "image");
      textBox.hidden = mode !== "text";
      imgRow.hidden = mode !== "image";
      if (mode === "text" && present) fitTextarea(ta);
    };
    modeText.addEventListener("click", () => { mode = "text"; syncMode(); });
    modeImg.addEventListener("click", () => { mode = "image"; syncMode(); });
    let present = !!initial;
    const sync = (): void => { addBtn.hidden = present; head.hidden = !present; body.hidden = !present; wrap.classList.toggle("fld-present", present); if (present && mode === "text") fitTextarea(ta); };
    addBtn.addEventListener("click", () => { present = true; sync(); });
    rmBtn.addEventListener("click", () => { present = false; sync(); });
    wrap.append(addBtn, head, body);
    sync(); syncMode();
    return {
      node: wrap,
      read: (): Handout | null => (present ? (mode === "image" ? { kind: "image", name: picker.name() } : { kind: "text", text: ta.value }) : null),
    };
  }

  // buildSourcesField: the source field, one row per source,
  // each row text that autocompletes from the board's sources or a picture.
  function buildSourcesField(initial: string[] | null, suggestions: string[]): FieldReader<string[] | null> {
    const wrap = el("div", { class: "fld" });
    const addBtn = el("button", { class: "fld-add", type: "button", text: S.card.field.add(S.card.field.source()), title: S.card.field.addTitle() });
    const rmBtn = el("button", { class: "fld-rm", type: "button", text: "×", title: S.card.field.removeTitle() });
    const head = el("div", { class: "fld-head" }, el("span", { class: "fld-label", text: S.card.field.source() }), rmBtn);
    // The rows read back in the order they stand, which their grips change.
    const rows = el("div", { class: "fld-rows" });
    const readers = new WeakMap<Element, () => string>();
    const lines = (): string[] => [...rows.children].map((row) => readers.get(row)?.() ?? "");
    reorderable(rows, { item: ".fld-row", handle: ".reorder-grip", axis: "y" });
    const addRow = (val: string, asImage = false): HTMLElement => {
      const r = sourceRow(val, asImage, suggestions, () => addRow("").focus());
      r.row.prepend(grip(S.card.field.moveRowTitle()));
      readers.set(r.row, r.read);
      r.remove.addEventListener("click", () => { r.row.remove(); });
      rows.append(r.row);
      return r.focusable();
    };
    const rowAdd = el("button", { class: "input fld-add-row", type: "button", text: S.card.field.addRow() });
    rowAdd.addEventListener("click", () => addRow("").focus());
    const imageAdd = el("button", { class: "input fld-add-row", type: "button", title: S.card.field.addImageRowTitle() }, ...iconed("image", S.card.field.addImageRow()));
    imageAdd.addEventListener("click", () => { addRow("", true); });
    const body = el("div", { class: "fld-body" }, rows, el("div", { class: "u-row u-gap-xs" }, rowAdd, imageAdd));
    let present = initial !== null && initial !== undefined;
    (present ? ((initial as string[]).length ? (initial as string[]) : [""]) : []).forEach((s) => addRow(s));
    const sync = (): void => { addBtn.hidden = present; head.hidden = !present; body.hidden = !present; wrap.classList.toggle("fld-present", present); };
    addBtn.addEventListener("click", () => { present = true; if (!rows.children.length) addRow(""); sync(); });
    rmBtn.addEventListener("click", () => { present = false; sync(); });
    wrap.append(addBtn, head, body);
    sync();
    return { node: wrap, read: () => (present ? lines() : null) };
  }

  // sourceRow is one of the sources: text, or a picture when the whole source is
  // one (img …). The row's toggle switches between the two.
  function sourceRow(val: string, asImage: boolean, suggestions: string[], onEnter: () => void): { row: HTMLElement; remove: HTMLElement; read(): string; focusable(): HTMLElement } {
    const whole = chgk4s.imgRefs(val);
    const isImage = asImage || (whole.length === 1 && /^\(img\s[^\n]*\)$/.test(val.trim()));
    // A line as written, (img w=… name) sizes and all, survives until its picture changes.
    const original = isImage ? val.trim() : "";
    // A source is usually one line of the 4s but often a URL longer than the card is
    // wide, so it is a textarea: it wraps and grows instead of scrolling out of
    // sight. Enter still belongs to the row list, not to the text.
    const inp = el("textarea", { class: "card-desc fld-row-input fld-src", spellcheck: "false", rows: "1" }) as HTMLTextAreaElement;
    inp.value = isImage ? "" : val || "";
    autoGrow(inp);
    const text = suggestWrap(inp, suggestions);
    // After suggestWrap, so an Enter that takes a suggestion is stopped before
    // it reaches this and opens a row nobody asked for.
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); onEnter(); } });
    let picker: { node: HTMLElement; name(): string } | null = null;
    let image = isImage;
    const slot = el("div", { class: "fld-row-input" });
    const toggle = el("button", { class: "fld-row-rm", type: "button" });
    const remove = el("button", { class: "fld-row-rm", type: "button", text: "×", title: S.card.field.removeRowTitle() });
    const sync = (): void => {
      if (image && !picker) picker = imagePicker(whole[0] || "");
      slot.replaceChildren(image && picker ? picker.node : text);
      toggle.replaceChildren(icon(image ? "text-cursor-input" : "image"));
      toggle.title = image ? S.card.field.sourceToText() : S.card.field.sourceToImage();
      toggle.setAttribute("aria-label", toggle.title);
    };
    toggle.addEventListener("click", () => { image = !image; sync(); slot.dispatchEvent(new Event("input", { bubbles: true })); });
    sync();
    const read = (): string => {
      if (!image || !picker) return inp.value;
      const name = picker.name();
      if (!name) return "";
      return original && whole[0] === name ? original : `(img ${name})`;
    };
    return { row: el("div", { class: "fld-row" }, slot, toggle, remove), remove, read, focusable: () => (image ? slot : inp) };
  }

  // buildAuthorsField: a tag input (like labels) seeded with autocomplete from the
  // board's existing authors; free text adds a new author. The field's own label
  // is a dropdown, because the caption is a choice the 4s carries as a
  // "!!override" — the AUTHOR_LABELS captions (issue #44).
  function buildAuthorsField(initial: string[] | null, suggestions: string[], label: string | null): FieldReader<AuthorsValue> {
    const wrap = el("div", { class: "fld" });
    const addBtn = el("button", { class: "fld-add", type: "button", text: S.card.field.add(chgk4s.AUTHOR_LABELS[0]), title: S.card.field.addTitle() });
    const rmBtn = el("button", { class: "fld-rm", type: "button", text: "×", title: S.card.field.removeTitle() });
    const labelSel = el("select", { class: "fld-label-select", title: S.card.authors.captionTitle() }) as HTMLSelectElement;
    for (const l of chgk4s.AUTHOR_LABELS) labelSel.append(el("option", { value: l, text: l }));
    // A card may already carry a caption of its own (a custom "!!" override). It
    // gets its own entry rather than being silently folded into the default
    // caption — nothing an editor wrote is thrown away by opening the card.
    if (label && !(chgk4s.AUTHOR_LABELS as readonly string[]).includes(label)) {
      labelSel.append(el("option", { value: label, text: label }));
    }
    labelSel.value = label || chgk4s.AUTHOR_LABELS[0];
    const head = el("div", { class: "fld-head" }, labelSel, rmBtn);
    const tags = el("div", { class: "fld-tags" });
    const tagSet: string[] = [];
    const inp = el("input", { class: "input fld-tag-input", type: "text", placeholder: S.card.authors.placeholder() }) as HTMLInputElement;
    const renderTags = (): void => {
      tags.replaceChildren(...tagSet.map((t, i) => {
        const rm = el("button", { class: "fld-tag-rm", type: "button", text: "×" });
        rm.addEventListener("click", () => { tagSet.splice(i, 1); renderTags(); });
        return el("span", { class: "fld-tag", title: S.card.authors.moveTitle() }, document.createTextNode(t), rm);
      }));
    };
    // An author's tag is dragged by itself, to put the authors in print order.
    reorderable(tags, {
      item: ".fld-tag", handle: ".fld-tag", axis: "x",
      moved: (from, to) => { tagSet.splice(0, tagSet.length, ...moveIndex(tagSet, from, to)); renderTags(); },
    });
    const commit = (): void => { const v = inp.value.trim(); if (v) { tagSet.push(v); inp.value = ""; renderTags(); } };
    // suggestWrap first, so its keydown handler outranks the Enter-commit below.
    const inpWrap = suggestWrap(inp, suggestions, commit);
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === ",") { e.preventDefault(); commit(); } });
    inp.addEventListener("blur", commit);
    const body = el("div", { class: "fld-body" }, tags, inpWrap);
    let present = initial !== null && initial !== undefined;
    if (present) (initial as string[]).forEach((t) => tagSet.push(t));
    renderTags();
    const sync = (): void => { addBtn.hidden = present; head.hidden = !present; body.hidden = !present; wrap.classList.toggle("fld-present", present); };
    addBtn.addEventListener("click", () => { present = true; sync(); inp.focus(); });
    rmBtn.addEventListener("click", () => { present = false; sync(); });
    wrap.append(addBtn, head, body);
    sync();
    // read() runs on EVERY input event (refreshSaveState → captureDraft), so it
    // must not commit() — that turned each typed letter into its own author tag.
    // Include the in-progress text without touching the input; actual commits
    // happen on Enter/comma/blur/suggestion-pick.
    return { node: wrap, read: () => {
      if (!present) return { names: null, label: null };
      const v = inp.value.trim();
      return { names: v ? [...tagSet, v] : tagSet.slice(), label: labelSel.value || null };
    } };
  }

  // renderCardFields rebuilds the fields editor from the current draft (and handout
  // settings). The last field (handout-gen markup) binds to draft.meta, not the 4s.
  function renderCardFields(): void {
    appealReader = null;
    if (isTheme()) { renderThemeFields(); return; }
    if (isHeading()) { renderHeadingFields(); return; }
    if (isAppeal()) { renderAppealFields(); return; }
    const source = versionDesc();
    const f = chgk4s.splitFields(source);
    // A brand-new card pre-fills the user's default author (a /profile setting)
    // and opens the two fields every question has, ready to type into.
    const fresh = freshCard && !draft.desc.trim();
    if (fresh && f.authors == null && state().defaultAuthor) f.authors = [state().defaultAuthor];
    cardFieldsPre = f.preMarkup;
    cardFieldsExtra = f.extra;
    const box = cardFieldsEl;
    box.replaceChildren();
    const R = buildQuestionFields(f, { open: fresh });
    bodyReader = null;
    box.append(zeroBox(source), ...R.nodes, R.hndt.node);
    // Size pre-filled fields now they're in the live DOM (scrollHeight is 0 while
    // detached, so the fit during buildField is a no-op for visible content).
    for (const ta of box.querySelectorAll("textarea")) fitTextarea(ta);
    cardFieldReaders = R.readers;
    markFieldsBaseline(source, () => readCardFields(R.readers).desc);
  }

  // zeroBox ticks a question as a zero one. The number is the question's, not a
  // wording's, so the tick reaches every version.
  function zeroBox(source: string): HTMLElement {
    const box = el("input", { type: "checkbox" }) as HTMLInputElement;
    box.checked = isZeroQuestion(source);
    box.addEventListener("change", () => {
      cardFieldsPre = withZeroNumber(cardFieldsPre ?? "", box.checked);
      cardFieldsExtra = withZeroNumber(cardFieldsExtra ?? "", false);
      for (let i = 0; i < versionCount(); i++) {
        if (i !== versionIdx) draft.desc = xyVersions.setVersionBody(draft.desc, i, withZeroNumber(xyVersions.versionBody(draft.desc, i), box.checked));
      }
      refreshSaveState();
    });
    return el("label", { class: "checkbox fld-wide" }, box, S.card.field.zero());
  }

  // buildQuestionFields is one question's field set — the whole of Fields on an OD
  // card, and one rung of the ladder on a SI one. The handout-generation markup
  // rides along as its own node rather than inside `nodes`: it binds to the
  // draft's meta rather than to the 4s, and a theme does not show it at all
  // (the handouts panel keys its settings by question number, and every theme
  // has a № 10).
  function buildQuestionFields(f: CardFields, opts: { open?: boolean } = {}): { nodes: HTMLElement[]; hndt: FieldReader<string | null>; readers: FieldReaders } {
    const R: FieldReaders = {
      handout: buildHandoutField(f.handout),
      question: buildField(S.card.field.question(), "area", f.question, { open: opts.open }),
      answer: buildField(S.card.field.answer(), "area", f.answer, { open: opts.open }),
      // Three lines, and growing: a zachet is a list of accepted wordings, and
      // one line of it was a slot you wrote a paragraph through.
      zachet: buildField(S.card.field.zachet(), "area", f.zachet, { rows: ZACHET_ROWS }),
      nezachet: buildField(S.card.field.nezachet(), "area", f.nezachet, { rows: ZACHET_ROWS }),
      comment: buildField(S.card.field.comment(), "area", f.comment, { images: true }),
      sources: buildSourcesField(f.sources, boardSources()),
      authors: buildAuthorsField(f.authors, boardAuthors(), f.authorLabel),
      hndt: buildField(S.card.field.hndt(), "area", draft.meta, { muted: true }),
    };
    const c = openCardCard();
    const rest = chgk4s.fieldOrder(!!c && deps.commentFirst(c.listId)).map((f) => (f === "source" ? "sources" : f === "author" ? "authors" : f));
    const order = ["handout", "question", ...rest] as const;
    return { nodes: order.map((k) => R[k].node), hndt: R.hndt, readers: R };
  }

  // readQuestionFields collapses one field set back into a field record. `pre` is
  // the markup the editor doesn't model (a № line and friends) — nothing on a
  // theme's rung, whose № the ladder owns.
  function readQuestionFields(R: FieldReaders, pre: string | null, extra: string | null): CardFields {
    const authors = R.authors.read();
    return {
      preMarkup: pre,
      handout: R.handout.read(),
      question: R.question.read(),
      answer: R.answer.read(),
      zachet: R.zachet.read(),
      nezachet: R.nezachet.read(),
      comment: R.comment.read(),
      sources: R.sources.read(),
      authors: authors.names,
      authorLabel: authors.label,
      extra,
    };
  }

  // renderAppealFields draws the verdict editor; the appeal itself is the
  // site's and is only read.
  function renderAppealFields(): void {
    const c = openCardCard();
    const a = parseAppeal(draft.desc);
    cardFieldReaders = null;
    bodyReader = null;
    if (!c || !a) { cardFieldsEl.replaceChildren(el("p", { class: "pv-empty", text: S.card.preview.empty() })); return; }
    const ed = deps.appeal.editor(c.id, c.listId, a, refreshSaveState);
    cardFieldsEl.replaceChildren(ed.node);
    for (const ta of ed.node.querySelectorAll("textarea")) { autoGrow(ta); fitTextarea(ta); }
    appealReader = ed.read;
    markFieldsBaseline(draft.desc, ed.read);
  }

  function renderHeadingFields(): void {
    const source = versionDesc();
    const { parts, values } = splitHeading(source);
    const listId = openCardCard()?.listId;
    cardFieldReaders = null;
    const title = buildField(S.card.heading.title(), "area", values.title, { open: true, meta: true });
    const editor = buildField(S.card.heading.editor(), "area", values.editor, { meta: true });
    const date = buildField(S.card.heading.date(), "area", values.date, { meta: true });
    const thanks = buildField(S.card.heading.thanks(), "area", values.thanks, { meta: true, fill: listId == null ? "" : deps.testersLine(listId) });
    const first = buildField(S.card.heading.first(), "input", values.first);
    cardFieldsEl.replaceChildren(title.node, editor.node, date.node, thanks.node, first.node);
    for (const ta of cardFieldsEl.querySelectorAll("textarea")) fitTextarea(ta);
    bodyReader = () => composeHeading(parts, {
      title: title.read() || null, editor: editor.read(), date: date.read(), thanks: thanks.read(), first: first.read(),
    });
    markFieldsBaseline(source, bodyReader);
  }

  // ---- SI and troika themes ----
  // renderThemeFields draws a theme: its head, then one flat block per rung of
  // the ladder, each the ordinary field set under a № head carrying ↑ / ↓ / 🗑.
  // It draws the slots the 4s holds and no others — the creation template writes
  // five, an import brings what it brought, and nothing here invents one.
  function renderThemeFields(): void {
    const source = versionDesc();
    const t = splitTheme(source);
    const fresh = freshCard && !draft.desc.trim();
    if (fresh && t.author === null && state().defaultAuthor) t.author = state().defaultAuthor;
    const box = cardFieldsEl;
    box.replaceChildren();
    cardFieldReaders = null;
    cardFieldsPre = cardFieldsExtra = null;

    const nameInput = el("input", { class: "input fld-input", type: "text", value: t.name }) as HTMLInputElement;
    box.append(el("div", { class: "fld fld-present" },
      el("div", { class: "fld-head" }, el("span", { class: "fld-label", text: S.card.field.themeName() })),
      el("div", { class: "fld-body" }, nameInput)));
    const author = buildField(S.card.field.themeAuthor(), "input", t.author, { suggest: boardAuthors() });
    const comment = buildField(S.card.field.themeComment(), "area", t.comment);
    box.append(author.node, comment.node);

    // Reading the whole theme back before every structural change is what keeps
    // an in-flight edit from being reshuffled away — the discipline applyVersions
    // follows on an OD card.
    const readers: FieldReaders[] = [];
    const current = (): Theme => ({
      name: nameInput.value,
      author: author.read(),
      comment: comment.read(),
      headExtra: t.headExtra,
      slots: t.slots.map((s, i) => ({
        number: s.number,
        fields: readers[i] ? readQuestionFields(readers[i], null, s.fields.extra) : s.fields,
      })),
    });
    const redraw = (next: Theme): void => { writeVersionDesc(composeTheme(next)); renderThemeFields(); refreshSaveState(); };

    t.slots.forEach((slot, i) => {
      const act = (glyph: "arrow-up" | "arrow-down" | "trash-2", title: string, aria: string, run: () => Theme): HTMLElement => {
        const b = el("button", { class: "vtab-act", type: "button", title, "aria-label": aria }, icon(glyph));
        b.addEventListener("click", () => redraw(run()));
        return b;
      };
      const acts: HTMLElement[] = [];
      if (i > 0) acts.push(act("arrow-up", S.card.slot.upTitle(), S.card.slot.upAria(), () => swapSlots(current(), i, i - 1)));
      if (i < t.slots.length - 1) acts.push(act("arrow-down", S.card.slot.downTitle(), S.card.slot.downAria(), () => swapSlots(current(), i, i + 1)));
      acts.push(act("trash-2", S.card.slot.removeTitle(), S.card.slot.removeAria(), () => {
        const c = current();
        return { ...c, slots: c.slots.filter((_, j) => j !== i) };
      }));
      box.append(el("div", { class: "fld-wide slot-head u-row u-gap-sm u-align-center u-justify-between" },
        el("span", { class: "slot-points", text: S.card.slot.head(slot.number) }),
        el("div", { class: "u-row u-gap-xs" }, ...acts)));
      const R = buildQuestionFields(slot.fields);
      readers.push(R.readers);
      box.append(el("div", { class: "card-fields fld-wide" }, ...R.nodes));
    });

    themeAddSlot = (): void => redraw(withSlot(current(), ladder(draftKind())));

    for (const ta of box.querySelectorAll("textarea")) fitTextarea(ta);
    bodyReader = (): string => composeTheme(current());
    markFieldsBaseline(source, bodyReader);
  }

  // ---- versions ----
  // draft.desc holds the card whole — every version of it. The editor works on
  // one: versionDesc is the window all three views read, writeVersionDesc the one
  // they write back through. Both go through the draft rather than the editor,
  // which is what keeps the versions you cannot see from being dropped on save.
  function versionDesc(): string {
    return xyVersions.versionBody(draft.desc, versionIdx);
  }

  function writeVersionDesc(body: string): void {
    draft.desc = xyVersions.setVersionBody(draft.desc, versionIdx, body);
  }

  function versionCount(): number {
    return xyVersions.versionCount(draft.desc);
  }

  // applyVersions reshapes the card's versions and re-renders. Every version edit
  // — add, delete, promote, rename — goes through here, so there is one place that
  // keeps draft, cursor and views in step. The transform is passed in rather than
  // its result: the draft has to be captured BEFORE the description is read, or an
  // in-flight edit is reshuffled away.
  function applyVersions(fn: (desc: string) => { desc: string; index: number }): void {
    captureDraft();
    const next = fn(draft.desc);
    draft.desc = next.desc;
    selectVersion(next.index);
  }

  // selectVersion moves the cursor and redraws. It captures nothing itself: both
  // callers fold their edits in first, and a capture taken after the cursor moved
  // files the outgoing version's words under the incoming one — which is how
  // editing a freshly added version used to change both, and how promoting one
  // could overwrite the version it swapped with.
  //
  // Every editor still holds the OUTGOING version at this point, and setCardView
  // opens with a capture of its own, so both have to be re-pointed BEFORE it runs:
  // the field readers are dropped (renderCardFields rebuilds them immediately) and
  // the raw editor is retyped, which makes that capture a write of the incoming
  // body onto itself.
  function selectVersion(i: number): void {
    versionIdx = i;
    cardFieldReaders = null;
    bodyReader = null;
    appealReader = null;
    cardDescEl.value = versionDesc();
    setCardView(cardView || "fields");
    refreshSaveState();
  }

  // renderVersionTabs draws the second strip. It only appears once there is more
  // than one version — a plain question must not grow a row of chrome that says
  // its fallback name and nothing else, and a name is there to tell siblings apart. The
  // three actions ride on the selected tab rather than on every one: that many
  // controls per version is a lot on a phone, and all of them act on what you are
  // looking at.
  function renderVersionTabs(): void {
    const box = ui.versions;
    const n = versionCount();
    if (versionIdx >= n) versionIdx = n - 1;
    // All three views are scoped to one version now, text included, so the strip
    // belongs above every one of them.
    const show = n > 1 && versioned(draftKind());
    box.hidden = !show;
    if (!show) { box.replaceChildren(); return; }
    const nodes: HTMLElement[] = [];
    for (let i = 0; i < n; i++) {
      const name = xyVersions.versionName(draft.desc, i);
      const btn = el("button", { class: "seg-btn" + (i === versionIdx ? " active" : ""), type: "button", role: "tab", text: name || S.card.version.fallbackName(String(i + 1)) });
      btn.addEventListener("click", () => { captureDraft(); selectVersion(i); });
      btn.addEventListener("dblclick", () => renameVersion(i));
      nodes.push(btn);
      if (i !== versionIdx) continue;
      if (i > 0) {
        const up = el("button", { class: "vtab-act", type: "button", title: S.card.version.promoteTitle(), "aria-label": S.card.version.promoteAria() }, icon("arrow-up"));
        up.addEventListener("click", () => applyVersions((d) => xyVersions.promoteVersion(d, i)));
        nodes.push(up);
      }
      const ren = el("button", { class: "vtab-act", type: "button", title: S.card.version.renameTitle(), "aria-label": S.card.version.renameAria() }, icon("pencil"));
      ren.addEventListener("click", () => renameVersion(i));
      nodes.push(ren);
      const rm = el("button", { class: "vtab-act", type: "button", title: S.card.version.removeTitle(), "aria-label": S.card.version.removeAria() }, icon("trash-2"));
      rm.addEventListener("click", () => applyVersions((d) => xyVersions.removeVersion(d, i)));
      nodes.push(rm);
    }
    box.replaceChildren(...nodes);
  }

  function renameVersion(i: number): void {
    const name = xyVersions.versionName(draft.desc, i);
    const shown = name || S.card.version.fallbackName(String(i + 1));
    const typed = prompt(S.card.version.renamePrompt(), shown);
    if (typed === null || typed === shown) return;
    applyVersions((d) => ({ desc: xyVersions.setVersionName(d, i, typed), index: i }));
  }

  ui.addVersion.addEventListener("click", () => {
    applyVersions((d) => xyVersions.addVersion(d, versionIdx));
  });

  // readCardFields collapses the fields editor back into a 4s description + handout
  // settings, preserving the pre-question and unmodelled blocks captured at render time.
  function readCardFields(R: FieldReaders): { desc: string; meta: string | null } {
    return { desc: chgk4s.composeFields(readQuestionFields(R, cardFieldsPre, cardFieldsExtra)), meta: R.hndt.read() };
  }

  // renderCardPreview renders the open card's draft the docx way (single-card
  // version of the list preview). Read-only; double-click jumps back to editing.
  async function renderCardPreview(): Promise<void> {
    const body = ui.previewBody;
    const gaps = missingFields(draftKind(), versionDesc(), state().settings.warnOff);
    ui.missing.hidden = !gaps.length;
    ui.missing.textContent = gaps.length ? missingTitle(gaps) : "";
    if (!draft.desc.trim()) { body.replaceChildren(el("p", { class: "pv-empty", text: S.card.preview.empty() })); return; }
    const c = openCardCard();
    const appeal = isAppeal() ? parseAppeal(draft.desc) : null;
    body.classList.toggle("card-preview-appeal", !!appeal);
    if (c && appeal) { body.replaceChildren(deps.appeal.view(c.id, c.listId, appeal)); return; }
    const card: PreviewCardLike = { id: c ? c.id : 0, kind: draftKind(), desc: versionDesc(), listId: c ? c.listId : 0 };
    const number = numbered(card.kind) ? deps.questionNumberFor(card) : null;
    const reqId = openCardId;
    const screen = ui.previewScreen.checked;
    const imgMap = new Map<string, string>();
    body.replaceChildren(deps.preview.renderPreviewCard(card, number, imgMap, screen, { commentFirst: deps.commentFirst(card.listId) }));
    await deps.preview.resolveImages([card], deps.preview.imageRefs([card]), (name, url) => {
      imgMap.set(name, url);
      if (cardView === "preview" && openCardId === reqId) deps.preview.fillPreviewImages(body, imgMap);
    });
  }

  // Tab clicks + the preview screen toggle + double-click-to-edit.
  for (const v of CARD_TABS) tabBtn(v).addEventListener("click", () => setCardView(v));
  ui.previewScreen.addEventListener("change", () => { if (cardView === "preview") void renderCardPreview(); });
  ui.previewBody.addEventListener("dblclick", () => setCardView(lastEditView));

  // ---- edit tools (the row under the tabs) ----
  // A button takes focus on mousedown, and the author tag input commits what is
  // typed on blur — so "Va" + the stress tool became a chip and a lone accent (issue
  // #63). The tools keep the caret where it is; the phone keyboard stays up too.
  for (const node of [ui.insStress, ui.typo, ui.to4s]) {
    node.addEventListener("mousedown", (e) => e.preventDefault());
  }
  // The stress tool needs a caret, so it is off while no field has the focus. The
  // field is remembered for a press from the keyboard, which takes the focus away.
  let lastEditField: HTMLElement | null = null;
  for (const panel of [ui.viewFields, ui.viewText]) {
    panel.addEventListener("focusin", (e) => {
      const t = e.target;
      if (t instanceof HTMLElement && t.matches("textarea, input[type=text], .rt-text")) lastEditField = t;
    });
  }

  // editField is the field the stress tool writes into.
  function editField(): HTMLElement | null {
    const at = document.activeElement;
    return lastEditField?.isConnected && (at === lastEditField || at === ui.insStress) ? lastEditField : null;
  }
  const syncStress = (): void => { ui.insStress.disabled = !editField(); };
  watchFocus(syncStress);
  // The wheel beside the card scrolls the card.
  ui.overlay.addEventListener("wheel", (e) => {
    if (e.target === ui.overlay && !e.ctrlKey) ui.overlay.firstElementChild?.scrollBy({ top: e.deltaY });
  }, { passive: true });
  // The on-screen keyboard covers the page without resizing it.
  const seen = window.visualViewport;
  for (const type of ["resize", "scroll"]) seen?.addEventListener(type, () => {
    ui.overlay.style.setProperty("--keyboard", `${Math.max(0, Math.round(innerHeight - seen.height - seen.offsetTop))}px`);
  });
  syncStress();

  // insertAtCaret types text at the field's caret (replacing its selection). It goes
  // through execCommand because that is the only way to edit a field without
  // throwing away the browser's undo stack — a hand-spliced .value makes Ctrl-Z drop
  // everything typed before it. It also fires `input`, which is what regrows an
  // autoGrow textarea; the fallback has to do that itself.
  function insertAtCaret(field: HTMLElement, text: string): void {
    field.focus();
    if (document.execCommand("insertText", false, text) || !(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement)) return;
    const s = field.selectionStart ?? 0, e = field.selectionEnd ?? 0;
    field.setRangeText(text, s, e, "end");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }

  // replaceField swaps a field's whole content through the same undo-preserving path.
  function replaceField(field: HTMLTextAreaElement | HTMLInputElement, text: string): void {
    field.focus();
    field.setSelectionRange(0, field.value.length);
    if (!document.execCommand("insertText", false, text)) {
      field.value = text;
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }

  // The combining acute (U+0301) attaches to the character left of the caret, which
  // is the chgk convention for marking stress ("zAmok" as typed).
  ui.insStress.addEventListener("click", () => {
    const f = editField();
    if (f) insertAtCaret(f, "́");
  });

  // The typographer runs the WHOLE card — not just the focused field — through
  // chgksuite's typography pass (quotes → guillemets, hyphen runs → em dashes,
  // non-breaking spaces and hyphens, percent-escapes decoded back into the words a
  // pasted wiki link stands for). It runs in the browser (typo.ts), so it works
  // offline and no question text is posted anywhere; the draft is 4s either way,
  // so the fields and text views feed it the same thing and only the landing differs.
  ui.typo.addEventListener("click", () => {
    captureDraft();
    if (!draft.desc.trim()) return;
    // EVERY version, not just the one on screen: the button says "typographer", and
    // a wording you are not looking at has the same quotes the one you are does.
    // The pass runs per version and the card is reassembled, so the separators are
    // never handed to it.
    draft.desc = xyTypo.passVersions(draft.desc);
    // In the text view the user is looking at the raw 4s, so type it back into the
    // editor (undo intact); in the fields view the fields are a view of the draft,
    // so rebuild them.
    if (cardView === "text") replaceField(cardDescEl, versionDesc());
    else renderCardFields();
    // The tools change the draft by clicking, not by typing, so nothing has fired
    // the `input` that normally re-tests it against what is saved.
    refreshSaveState();
  });

  // →.4s runs the raw editor's content through the server's chgk text parser — the
  // .docx import pipeline minus the .docx — so a question pasted as plain prose
  // ("Question 1: … Answer: … Author: …") becomes marked-up 4s. The parse is a guess, so
  // it lands back in the editor for the user to check; nothing is saved until Save.
  // Online-only: the parser is the Go port on the server (it never keeps the text).
  ui.to4s.addEventListener("click", async () => {
    const ta = cardDescEl;
    const text = ta.value.trim();
    if (!text) return;
    if (!xySync.requireOnline(S.card.to4s.offline())) return;
    setStatus("saving");
    try {
      const res = await fetch("/api/import/text", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (!res.ok) throw new Error((await res.text()).trim() || `HTTP ${res.status}`);
      const { source } = (await res.json()) as { source: string };
      setStatus("saved");
      replaceField(ta, source);
    } catch (err) {
      setStatus("error");
      alert(S.card.to4s.failed(errMsg(err)));
    }
  });

  // ---- direct links (shareable URLs for a card and a comment) ----
  // A card link is /board/{id}?card={cardId}; a comment link adds &comment={eventId}
  // (the timeline event id), and the image editor's address &image={attachmentId}.
  // Opening such a URL deep-links straight to the card and, for a comment link,
  // scrolls to and flashes that comment, or for a picture opens the editor on it.
  function cardUrl(cardId: number): string { return `${location.origin}${location.pathname}?card=${cardId}`; }
  function commentUrl(cardId: number, eventId: number): string { return `${cardUrl(cardId)}&comment=${eventId}`; }

  // maybeOpenDeepLink runs once after the first successful board load: if the URL
  // names a card (and optionally a comment), open it. The bare board URL is put
  // back first, so the entry the card pushes has the board underneath it and
  // going back from a shared link lands there instead of leaving the app.
  let deepLinkDone = false;
  function maybeOpenDeepLink(): void {
    if (deepLinkDone) return;
    deepLinkDone = true;
    const params = new URLSearchParams(location.search);
    const cardId = Number(params.get("card"));
    if (!cardId) return;
    const card = state().cards.find((c) => c.id === cardId);
    if (!card) return;
    const commentId = Number(params.get("comment")) || null;
    const imageId = Number(params.get("image")) || null;
    history.replaceState(null, "", location.pathname);
    openCard(card).then(() => {
      if (commentId) void highlightComment(commentId);
      else if (imageId) void deps.attachments.openImage(imageId);
    }).catch(() => { /* the card did not open: the board stays as it is */ });
  }

  // highlightComment scrolls a comment into view and flashes it. The event node
  // carries id "tlev-{eventId}" — and only exists if the timeline's filter shows
  // comments at all, which is what ensureVisible settles first.
  async function highlightComment(eventId: number): Promise<void> {
    await deps.timeline.ensureVisible("comment");
    const node = ui.timeline.querySelector<HTMLElement>(`#tlev-${eventId}`);
    if (!node) return;
    node.scrollIntoView({ block: "center" });
    node.classList.add("tl-highlight");
    setTimeout(() => node.classList.remove("tl-highlight"), HIGHLIGHT_MS);
  }

  async function copyCardLink(): Promise<void> {
    if (openCardId == null) return;
    try { await copyText(cardUrl(openCardId)); showCopyMsg(S.card.copy.cardLink(), false); }
    catch (err) { showCopyMsg(S.card.copy.failed(errMsg(err)), true); }
  }

  async function copyCommentLink(eventId: number): Promise<void> {
    if (openCardId == null) return;
    try { await copyText(commentUrl(openCardId, eventId)); showCopyMsg(S.card.copy.commentLink(), false); }
    catch (err) { showCopyMsg(S.card.copy.failed(errMsg(err)), true); }
  }

  // fillCardEditor loads the card into the draft and the editor's own fields.
  function fillCardEditor(card: BoardCard): void {
    const openMeta = card.handoutMeta != null ? card.handoutMeta : null;
    const openAlias = card.alias != null ? card.alias : null;
    draft.open(card.desc, openMeta, openAlias);
    cancelAliasSave(); // the previous card's pending write is its own to make
    cardAliasEl.value = openAlias || "";
    cardDescEl.value = xyVersions.versionBody(card.desc, 0);
    cardMessageEl.textContent = "";
    cardKindEl.value = card.kind || KIND.question;
    cardKindEl.hidden = isPreamble() || isAppeal();
    const appeal = isAppeal() ? parseAppeal(card.desc) : null;
    ui.title.hidden = !isPreamble() && !appeal;
    ui.title.textContent = appeal ? appealHeading(appeal) : isPreamble() ? kindLabel(card.kind) ?? "" : "";
    // The "copy for testing" action only makes sense for question cards (it shares
    // the numbered, screen-mode question text); hide it otherwise.
    ui.copy.hidden = !numbered(card.kind);
    ui.copyMsg.hidden = true;
  }

  // showCardOverlay puts the card on screen and on the overlay stack.
  function showCardOverlay(card: BoardCard): void {
    // The exit says what it does: opened from a list preview, closing lands back
    // in that preview, so it is ← (back); opened from the board, it is × (close).
    const back = !!cardReturn;
    cardCloseBtn.replaceChildren(icon(back ? "arrow-left" : "x"));
    cardCloseBtn.title = back ? S.card.view.back() : S.card.view.close();
    cardCloseBtn.setAttribute("aria-label", cardCloseBtn.title);
    cardOverlay.hidden = false;
    cardOverlay.firstElementChild?.scrollTo(0, 0);
    // Opened from a list preview, the card takes that preview's place rather
    // than stacking on top of it — one step forward, so one back gets out.
    if (cardReturn) overlayStack.replace(previewOverlay, stackEntry, cardUrl(card.id));
    else if (!overlayStack.isTop(cardOverlay)) overlayStack.open(stackEntry, cardUrl(card.id));
    else overlayStack.replace(cardOverlay, stackEntry, cardUrl(card.id));
  }
  const stackEntry = { el: cardOverlay, close: hideCard, confirm: confirmLeaveCard };

  // followRealId keeps a card that was created offline open once the sync has
  // given it a real id. The draft on screen is left as it is.
  function followRealId(realIds: Record<number, number>): void {
    const card = openCardId != null && state().cards.find((c) => c.id === realIds[openCardId as number]);
    if (!card) return;
    openCardId = card.id;
    deps.onOpenCard?.(card.id);
    if (overlayStack.isTop(cardOverlay)) overlayStack.replace(cardOverlay, stackEntry, cardUrl(card.id));
    deps.renderLabelPicker(card);
    void deps.attachments.load(card.id);
    void deps.timeline.load(card.id);
  }

  async function openCard(card: BoardCard, opts: { returnTo?: CardReturn | null; fresh?: boolean } = {}): Promise<void> {
    stopReadTracking(); // tear down any timer/observer left over from a previous card
    freshCard = !!opts.fresh || !card.desc.trim();
    kindStub = "";
    versionIdx = 0;
    cardReturn = opts.returnTo || null;
    openCardId = card.id;
    deps.onOpenCard?.(card.id);
    cardView = "";
    cardFieldReaders = null;
    fillCardEditor(card);
    showCardOverlay(card);
    deps.renderLabelPicker(card);
    deps.paintLabels();
    lastEditView = fieldsAvailable() ? "fields" : "text";
    // Render the chosen view straight away so reopening a card never flashes the
    // previously-open card's content. The preview resolves its own images, so it
    // doesn't wait on the per-card loads below — which run in parallel, not
    // sequentially, to cut the total round-trip.
    // A card just created has nothing to preview, so it opens on the editor.
    setCardView(freshCard ? lastEditView : "preview");
    // Before the load: a card opens on the reader's own timeline default, whatever
    // the previously open card was narrowed to.
    deps.timeline.resetFilter();
    await Promise.all([restoreUnsaved(card), deps.attachments.load(card.id), deps.timeline.load(card.id)]);
    armReadTracking(card);
  }

  // stopReadTracking clears the content-dwell timer and disconnects the
  // comments IntersectionObserver — called before re-arming (openCard) and on
  // closeCard, so neither ever fires against a card that's no longer open.
  function stopReadTracking(): void {
    if (contentReadTimer) { clearTimeout(contentReadTimer); contentReadTimer = null; }
    if (commentsObserver) { commentsObserver.disconnect(); commentsObserver = null; }
  }

  // armReadTracking shows/clears the in-card unread dots and arms the read
  // triggers. Both content edits (desc_edit) and comments are recorded as entries
  // in the timeline — that's where a reader actually sees *what* changed —
  // so viewing the timeline clears whichever buckets are unread — but only those
  // the timeline's filter actually put on screen. Content also clears after a 10s
  // dwell on the card body itself (a secondary trigger, for the reader who studies
  // the question text without scrolling down to the timeline) — deliberately NOT
  // filter-aware: that dwell is on the new text, which is the edit's result.
  function armReadTracking(card: BoardCard): void {
    const u = state().unread[card.id] || {};
    ui.contentUnreadDot.hidden = !u.content;
    ui.commentsUnreadDot.hidden = !u.comments;
    ui.commentsUnreadDot.classList.toggle("unread-dot-mention", !!u.mentions);

    if (u.content) {
      contentReadTimer = setTimeout(() => {
        contentReadTimer = null;
        if (openCardId === card.id) void markCardRead(card.id, { content: true });
      }, CONTENT_DWELL_MS);
    }
    if (u.content || u.comments) watchTimelineDwell(card, u);
  }

  // watchTimelineDwell marks the card read once its timeline has been on screen
  // for a while, clearing only the buckets the timeline's filter showed.
  function watchTimelineDwell(card: BoardCard, u: UnreadFlags): void {
    let dwellTimer: ReturnType<typeof setTimeout> | null = null;
    const markSeen = (): void => {
      const seen = deps.timeline.readBuckets();
      if (openCardId === card.id) void markCardRead(card.id, { content: !!u.content && seen.content, comments: !!u.comments && seen.comments });
    };
    commentsObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting && entry.intersectionRatio > 0) {
          if (!dwellTimer) dwellTimer = setTimeout(markSeen, TIMELINE_DWELL_MS);
        } else if (dwellTimer) {
          clearTimeout(dwellTimer);
          dwellTimer = null;
        }
      }
    });
    commentsObserver.observe(ui.timeline);
  }

  // markCardRead advances the caller's read watermark(s) for a card to the
  // highest event id currently loaded in its timeline (captured by loadTimeline
  // into openCardEvents), then updates local state + the dots. Best-effort:
  // failures are swallowed (a missed watermark just means the dot lingers).
  async function markCardRead(cardId: number, { content = false, comments = false }: { content?: boolean; comments?: boolean } = {}): Promise<void> {
    if (!xySync.isOnline()) return;
    const events = deps.timeline.events() || [];
    // A reaction rides the bucket of its target: a comment's reaction clears
    // with the comments, a card-level one with the content (mirrors the
    // server's unread split).
    const inCommentBucket = (e: CardEvent): boolean =>
      e.type === "comment" || (e.type === "reaction" && e.reply_to_id != null);
    const maxId = (pred: (e: CardEvent) => boolean): number => events.filter(pred).reduce((m, e) => (e.id > m ? e.id : m), 0);
    const contentReadId = content ? maxId((e) => !inCommentBucket(e)) : 0;
    const commentReadId = comments ? maxId(inCommentBucket) : 0;
    // A card only made or moved has no content event to point at, yet reading
    // its content must still reach the server: that is what reads the move.
    if (!content && !commentReadId) return;
    try {
      await jpost(`/api/cards/${cardId}/read`, { content_read_id: contentReadId, comment_read_id: commentReadId });
    } catch (_) { return; }
    const st = state();
    const u: UnreadFlags = { ...(st.unread[cardId] || {}) };
    if (content) u.content = false;
    if (comments) { u.comments = false; u.mentions = false; }
    if (u.content || u.comments) st.unread[cardId] = u;
    else delete st.unread[cardId];
    if (content) ui.contentUnreadDot.hidden = true;
    if (comments) ui.commentsUnreadDot.hidden = true;
    deps.readMarkers.refreshCardUnreadDot(cardId);
    deps.readMarkers.renderNotifBadge();
  }

  // ---- clone a card (a copy right after it) and move it (same board → a
  // re-parent and re-rank; other board → client-side re-encryption). The move
  // dialog picks the board by its (decrypted) name, then the list and the
  // position. ----

  let moveCtx: MoveCtx | null = null;
  let movingCardId: number | null = null;
  // A transfer under way. A cross-board move takes seconds, and every click
  // during them used to start another copy.
  let moving = false;
  // The move dialog, made on first use: the kernel runs on pages and in tests
  // that have no such node until a card is moved.
  let moveModal: Modal | null = null;

  function setMoving(on: boolean): void {
    moving = on;
    (ui.move.btn as HTMLButtonElement).disabled = on;
    (ui.clone as HTMLButtonElement).disabled = on;
  }

  async function openMoveDialog(cardId: number): Promise<void> {
    movingCardId = cardId;
    ui.move.message.textContent = "";
    moveModal ??= modal("cardMove");
    moveModal.open();
    await populateMoveBoards();
  }

  async function populateMoveBoards(): Promise<void> {
    const sel = moveBoardSel;
    sel.replaceChildren();
    for (const b of await transfer.moveBoardOptions()) sel.append(el("option", { value: b.id, text: b.label }));
    sel.value = String(boardId);
    await onMoveBoardChange();
  }

  async function onMoveBoardChange(): Promise<void> {
    const listSel = moveListSel;
    const bid = Number(moveBoardSel.value);
    listSel.replaceChildren(el("option", { value: "", text: S.card.move.loading() }));
    try { moveCtx = await transfer.loadMoveBoard(bid); }
    catch (err) {
      moveCtx = null;
      listSel.replaceChildren(el("option", { value: "", text: errMsg(err) }));
      movePosSel.replaceChildren();
      return;
    }
    listSel.replaceChildren();
    for (const l of moveCtx.lists) listSel.append(el("option", { value: l.id, text: l.title || S.card.move.untitledList() }));
    if (!moveCtx.lists.length) listSel.append(el("option", { value: "", text: S.card.move.noLists() }));
    onMoveListChange();
  }

  // onMoveListChange fills the position <select> with the to-end slot + one slot per
  // existing card (the card being moved is excluded when staying on its board).
  function onMoveListChange(): void {
    const posSel = movePosSel;
    posSel.replaceChildren();
    if (!moveCtx) return;
    const listId = Number(moveListSel.value);
    const cards = (moveCtx.cardsByList.get(listId) || []).filter((c) => !(moveCtx && moveCtx.boardId === boardId && c.id === movingCardId));
    posSel.append(el("option", { value: "end", text: S.card.move.toEnd() }));
    for (let i = 1; i <= cards.length; i++) posSel.append(el("option", { value: String(i), text: S.card.move.position(String(i)) }));
    posSel.value = "end";
  }

  async function doMove(): Promise<void> {
    const card = state().cards.find((c) => c.id === movingCardId);
    if (moving || !card || !moveCtx) return;
    const targetListId = Number(moveListSel.value);
    if (!targetListId) return;
    const msg = ui.move.message;
    const sameBoard = moveCtx.boardId === boardId;
    const rank = rankForSlot(moveCtx.cardsByList.get(targetListId) || [], movePosSel.value, sameBoard ? card.id : undefined);
    // Within the board a move is a re-parent and a re-rank, and works offline.
    // To another board it re-encrypts and carries comments and attachments.
    if (!sameBoard && !xySync.requireOnline(S.card.move.offline(), msg)) return;
    msg.textContent = S.card.move.saving();
    setMoving(true);
    try {
      await transfer.transferCard(card, targetListId, moveCtx, true, rank, (line) => { msg.textContent = line; });
      msg.textContent = S.card.move.moved();
      moveModal?.close();
      if (!sameBoard && openCardId === card.id) dismissCard();
      deps.render();
    } catch (err) { msg.textContent = errMsg(err); }
    finally { setMoving(false); }
  }

  // cloneCard puts a copy of a card right after it in its list, with its
  // labels, tests, comments and attachments.
  async function cloneCard(cardId: number): Promise<void> {
    const card = state().cards.find((c) => c.id === cardId);
    if (moving || !card) return;
    const isOpen = openCardId === cardId;
    const msg = cardMessageEl;
    if (!xySync.requireOnline(S.card.move.cloneOffline(), isOpen ? msg : null)) return;
    const after = deps.cardsOf(card.listId).find((c) => c.rank > card.rank);
    let rank: string;
    try { rank = keyBetween(card.rank, after ? after.rank : null); } catch { rank = keyBetween(card.rank, null); }
    setMoving(true);
    setStatus("saving");
    try {
      const ctx = await transfer.loadMoveBoard(boardId);
      await transfer.transferCard(card, card.listId, ctx, false, rank, (line) => { msg.textContent = line; });
      msg.textContent = S.card.move.cloned();
      setStatus("saved");
      deps.render();
    } catch (err) { reportFailure(isOpen, err); }
    finally { setMoving(false); }
  }

  moveBoardSel.addEventListener("change", () => { void onMoveBoardChange(); });
  moveListSel.addEventListener("change", onMoveListChange);
  ui.move.btn.addEventListener("click", () => { void doMove(); });
  ui.move.open.addEventListener("click", () => { if (openCardId != null) void openMoveDialog(openCardId); });
  ui.clone.addEventListener("click", () => { if (openCardId != null) void cloneCard(openCardId); });

  // newCardText is what an untouched new card holds once it is of this kind.
  function newCardText(kind: string, listId: number): string {
    if (holdsTheme(kind)) return stubFor(kind, state().defaultAuthor);
    const thanks = kind === KIND.heading ? deps.testersLine(listId) : "";
    return thanks && composeHeading([], { title: null, editor: null, date: null, thanks, first: null });
  }

  // Change card kind after creation (edit mode only; create mode uses the same
  // selector but the value is applied on first save). Test cards never reach here
  // (their selector is hidden in openCard).
  cardKindEl.addEventListener("change", async () => {
    if (openCardId == null) return;
    const card = state().cards.find((c) => c.id === openCardId);
    if (!card) return;
    const kind = cardKindEl.value;
    const msg = cardMessageEl;
    try {
      await verbs.patch("patchCard", `/api/cards/${card.id}`, { kind });
      captureDraft();
      card.kind = kind;
      deps.render();
      const untouched = isBlankStub(draft.desc, state().defaultAuthor) || draft.desc.trim() === kindStub;
      if (freshCard && untouched) draft.desc = kindStub = newCardText(kind, card.listId);
      selectVersion(versionIdx); // the tabs and the fields are the new kind's
      msg.textContent = S.card.kind.changed();
    } catch (err) { msg.textContent = errMsg(err); }
  });

  // ---- copy a question to the clipboard for a test session ----
  // (questionNumberFor stays with the board's group-numbering logic; injected.)

  // copyText writes to the clipboard, falling back to a hidden textarea +
  // execCommand on insecure contexts / older browsers without the async API.
  async function copyText(text: string): Promise<void> {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const ta = el("textarea") as HTMLTextAreaElement;
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.append(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    if (!ok) throw new Error(S.card.error.clipboardUnavailable());
  }

  // showCopyMsg flashes the copy result right under the button (auto-hiding) so the
  // feedback is next to the action, not buried at the bottom of the panel.
  let copyMsgTimer: ReturnType<typeof setTimeout> | null = null;
  function showCopyMsg(text: string, isErr: boolean): void {
    const node = ui.copyMsg;
    node.textContent = text;
    if (isErr) node.setAttribute("data-err", ""); else node.removeAttribute("data-err");
    node.hidden = false;
    if (copyMsgTimer) clearTimeout(copyMsgTimer);
    copyMsgTimer = setTimeout(() => { node.hidden = true; }, HIGHLIGHT_MS);
  }

  // imagePng decrypts a handout picture and re-encodes it as PNG — the one image
  // type both Chrome and Firefox accept on the clipboard. The attachment is very
  // likely a WebP (that is what the upload offers), which neither will take.
  async function imagePng(name: string): Promise<Blob> {
    const card = openCardCard();
    if (!card) throw new Error(S.card.error.cardNotOpen());
    const blob = await deps.attachments.imageBlob(card.id, name);
    if (!blob) throw new Error(S.card.error.imageNotFound());
    if (blob.type === "image/png") return blob;
    const bmp = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    canvas.getContext("2d")!.drawImage(bmp, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error(S.card.error.reencodeFailed()))), "image/png");
    });
  }

  // runCopy performs one target. The image is written twice over because the
  // browsers disagree: Safari only honours a write issued in the click's own turn,
  // so the ClipboardItem gets a promise; Firefox refuses a promise outright, so the
  // retry hands it the decoded picture (its user activation is a time window, not
  // one task). Both failing reports the FIRST error — the real one.
  async function runCopy(t: CopyTarget): Promise<void> {
    if (!t.image) { await copyText(t.text || ""); return; }
    if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
      throw new Error(S.card.error.noImageCopySupport());
    }
    const png = imagePng(t.image);
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
    } catch (err) {
      const blob = await png; // an unusable picture raises its own error, which is the real one
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]).catch(() => { throw err; });
    }
  }

  function copyAndReport(t: CopyTarget): void {
    void runCopy(t)
      .then(() => showCopyMsg(S.card.copy.done(t.label.toLowerCase()), false))
      .catch((err) => showCopyMsg(S.card.copy.failed(errMsg(err)), true));
  }

  // One button, because a card usually has exactly one thing worth copying. When
  // it has more — a handout, or the legs of a blitz — they are separate pastes
  // (issue #45), so the button opens the list instead of guessing.
  ui.copy.addEventListener("click", () => {
    const card = openCardCard();
    if (!card) return;
    captureDraft(); // copy what is on screen, not what was last saved
    const targets = isTheme()
      ? themeCopyTargets(versionDesc(), deps.questionNumberFor(card))
      : chgk4s.copyTargets(versionDesc(), deps.questionNumberFor(card));
    if (targets.length === 1) { copyAndReport(targets[0]); return; }
    deps.popupMenu(ui.copy, targets.map((t) => ({ label: t.label, onClick: () => copyAndReport(t) })));
  });

  // themeCopyTargets is a theme's send order: the theme itself, then every written
  // question's own targets — handout first, blitz legs apart — each prefixed by
  // its rung so the list says what is being pasted. A theme is sent to testers a
  // question at a time, like everything else here.
  function themeCopyTargets(desc: string, number: string | null): CopyTarget[] {
    const t = splitTheme(desc);
    const label = chgkStrings.fsource.theme.defaultLabel(number ?? "", t.name);
    const out: CopyTarget[] = [{ label: S.card.slot.copyTheme(), text: label }];
    const whole: string[] = [label];
    for (const slot of t.slots) {
      if (!isFilled(slot)) continue;
      const head = S.card.slot.head(slot.number);
      for (const c of chgk4s.copyTargets(chgk4s.composeFields(slot.fields), slot.number)) {
        out.push({ ...c, label: `${head}: ${c.label}` });
      }
      whole.push(S.card.slot.copyQuestion(slot.number, chgk4s.screenText(slot.fields.question ?? "")));
    }
    out.push({ label: S.card.slot.copyWhole(), text: whole.join("\n\n") });
    return out;
  }

  // hideCard is the card's teardown, run by the overlay stack when the card is
  // dismissed — by ↩️, Escape, Android's back button or the backdrop, all of
  // which are the same gesture now. If the card was opened from a list preview,
  // that preview is restored (pushing its own stack entry) scrolled to the same
  // question, so going back once more leaves it for the board.
  async function hideCard(): Promise<void> {
    const ret = cardReturn; // capture before the reset below clears it
    stopReadTracking();
    cardOverlay.hidden = true;
    openCardId = null;
    deps.onOpenCard?.(null);
    freshCard = false;
    cardReturn = null;
    cardView = "";
    cardFieldReaders = null;
    if (!ret || ret.listId == null) return;
    const list = state().lists.find((l) => l.id === ret.listId);
    if (!list) return;
    await deps.preview.previewList(list, ret.group);
    if (previewOverlay.hidden) return; // guard against a close during the await
    const node = ui.listPreview.body.querySelector(`[data-card-id="${ret.cardId}"]`);
    if (node) node.scrollIntoView({ block: "center" });
  }

  // closeCard asks to dismiss; the stack runs hideCard once the unsaved-changes
  // gate (confirmLeaveCard) is satisfied.
  function closeCard(): void { overlayStack.pop(); }

  // dismissCard closes a card that no longer exists — deleted, or moved to
  // another board. There is nothing left to save, so the dirty gate is skipped.
  function dismissCard(): void {
    dropUnsaved();
    draft.open("", null, null); // clean baseline: nothing to prompt about
    openCardId = null; // and no alias flush onto a card that is gone
    deps.onOpenCard?.(null);
    overlayStack.pop();
  }

  // ---- leaving a dirty card ----
  // Every exit used to discard unsaved edits without a word. Now each one — ↩️,
  // Escape, Android back, the backdrop, and the ← / → walk — asks first. The
  // prompt is deliberately NOT on the overlay stack: it runs *during* the
  // stack's dismissal, and pushing it there would recurse.
  const dirtyOverlay = ui.dirty.overlay;
  let dirtyAnswer: ((leave: boolean) => void) | null = null;

  function settleDirty(leave: boolean): void {
    const answer = dirtyAnswer;
    dirtyAnswer = null;
    dirtyOverlay.hidden = true;
    if (leave) dropUnsaved();
    if (answer) answer(leave);
  }

  // confirmLeaveCard resolves true when the card may be left. A clean card never
  // prompts; a failed save keeps you on the card with the error showing.
  function confirmLeaveCard(): Promise<boolean> {
    captureDraft(); // the active view's edits count, even if the caret left it
    // A still-pending alias write goes out now, unawaited: its timer would fire
    // after the card closed, with nothing left to save against. Only when
    // pending — clicking ✕ blurs the input first, and that save is still in
    // flight, so its baseline has not moved and this would send it twice.
    if (aliasTimer) void saveAlias();
    // A typed-but-unsent comment is unsaved work too: leaving raises the same
    // prompt, where Save posts it.
    if (!isDirty() && !deps.timeline.commentDraft()) return Promise.resolve(true);
    ui.dirty.message.textContent = "";
    dirtyOverlay.hidden = false;
    return new Promise<boolean>((resolve) => { dirtyAnswer = resolve; });
  }

  ui.dirty.save.addEventListener("click", async () => {
    if (isDirty()) {
      const saved = await saveCard();
      if (!saved) { ui.dirty.message.textContent = S.card.dirty.saveFailed(); return; }
    }
    if (deps.timeline.commentDraft() && !(await deps.timeline.postComment())) {
      ui.dirty.message.textContent = S.card.dirty.commentFailed();
      return;
    }
    settleDirty(true);
  });
  ui.dirty.discard.addEventListener("click", () => { deps.timeline.clearCommentDraft(); settleDirty(true); });
  ui.dirty.cancel.addEventListener("click", () => { settleDirty(false); });
  dirtyOverlay.addEventListener("pointerdown", (e) => { if (e.target === dirtyOverlay) settleDirty(false); });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && dirtyAnswer) { e.stopPropagation(); settleDirty(false); }
  });

  // ---- walking the list with ← / → ----
  // Reviewing a package means opening each card in turn; the arrows do that
  // without going back to the board. They only fire when the caret is not in a
  // field, so typing is never hijacked — and an existing card opens in the
  // read-only preview view, where that is always true.
  function typingTarget(el: EventTarget | null): boolean {
    if (!(el instanceof HTMLElement)) return false;
    return el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
  }

  // walkScope is the run of cards the arrows move through: the open card's list,
  // or — when that list belongs to a group — the whole group in board order, the
  // same scope its numbering, preview and export already use.
  function walkScope(card: BoardCard): BoardCard[] {
    const list = state().lists.find((l) => l.id === card.listId);
    if (!list) return deps.cardsOf(card.listId);
    const lists = list.groupId != null
      ? state().lists.filter((l) => l.groupId === list.groupId && l.type !== "test").sort(byRank)
      : [list];
    return lists.flatMap((l) => deps.cardsOf(l.id));
  }

  async function walkCard(step: number): Promise<void> {
    const card = state().cards.find((c) => c.id === openCardId);
    if (!card) return;
    const scope = walkScope(card);
    const next = scope[scope.findIndex((c) => c.id === card.id) + step];
    if (!next) return; // the ends of the walk are ends, not wrap-arounds
    if (!(await confirmLeaveCard())) return;
    await openCard(next, { returnTo: cardReturn });
  }

  // e.code, not e.key: on a non-Latin layout the key is not "s".
  document.addEventListener("keydown", (e) => {
    if (cardOverlay.hidden || dirtyAnswer || e.code !== "KeyS" || !(e.metaKey || e.ctrlKey)) return;
    e.preventDefault();
    if (!cardSaveBtn.hidden && !cardSaveBtn.disabled) cardSaveBtn.click();
  });

  document.addEventListener("keydown", (e) => {
    if (cardOverlay.hidden || dirtyAnswer) return;
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    if (e.metaKey || e.ctrlKey || e.altKey || typingTarget(e.target)) return;
    e.preventDefault();
    void walkCard(e.key === "ArrowRight" ? 1 : -1);
  });

  cardCloseBtn.addEventListener("click", closeCard);
  ui.link.addEventListener("click", () => { void copyCardLink(); });
  // Like each field's tab in the fields view, it shows only while the editor holds the
  // caret or the pointer, so pressing it must not take the focus away.
  ui.copy4s.addEventListener("mousedown", (e) => { e.preventDefault(); });
  ui.copy4s.addEventListener("click", async () => {
    try { await copyText(cardDescEl.value); showCopyMsg(S.card.copy.text4s(), false); }
    catch (err) { showCopyMsg(S.card.copy.failed(errMsg(err)), true); }
  });
  cardOverlay.addEventListener("pointerdown", (e) => { if (e.target === cardOverlay) closeCard(); });

  cardSaveBtn.addEventListener("click", () => { void saveCard(); });
  ui.revert.addEventListener("click", () => {
    draft.revertContent();
    selectVersion(Math.min(versionIdx, versionCount() - 1));
  });
  ui.addSlot.addEventListener("click", () => themeAddSlot?.());

  // saveCard persists the open card's 4s content, reporting whether the write
  // landed so the unsaved-changes prompt knows not to leave on a failure.
  async function saveCard(): Promise<boolean> {
    captureDraft(); // fold the active view's edits into draft.desc / draft.meta
    const msg = cardMessageEl;
    const card = state().cards.find((c) => c.id === openCardId);
    if (!card) { msg.textContent = S.card.save.gone(); return false; }
    const newDesc = draft.desc;
    const newMeta = draft.normalizedMeta();
    // The alias is deliberately absent here — it autosaves (saveAlias).
    msg.textContent = "";
    try {
      await verbs.patch("patchCard", `/api/cards/${card.id}`, await saveBody(card, newDesc, newMeta));
      card.desc = newDesc;
      card.handoutMeta = newMeta;
      draft.commitContent(newDesc, newMeta);
      deps.render();
      await deps.timeline.load(card.id);
      cardDescEl.value = versionDesc();
      // The rendered preview is itself the confirmation that the edits landed.
      setCardView("preview");
      msg.textContent = S.card.save.saved();
    } catch (err) { msg.textContent = errMsg(err); return false; }
    return true;
  }

  // saveBody is the card PATCH: the description, a desc_edit entry when the text
  // changed, and the handout settings when they changed.
  async function saveBody(card: BoardCard, newDesc: string, newMeta: string | null): Promise<OpBody> {
    const dk = mustDK();
    const body: OpBody = { description: await xyCrypto.encField(dk, newDesc) };
    if (newDesc !== card.desc) {
      // An appeal's timeline diffs its verdict, which is all the jury edits.
      const shown = (d: string): string => { const a = isAppeal() ? parseAppeal(d) : null; return a ? verdictLines(a) : d; };
      body.desc_event = await sealPayload(dk, "desc_edit", { before: shown(card.desc), after: shown(newDesc), author: "" });
    }
    // Persist handout-gen settings (field #10) when they changed: "" clears them.
    if (newMeta !== (card.handoutMeta || null)) {
      body.handout_meta = newMeta ? await xyCrypto.encField(dk, newMeta) : "";
    }
    return body;
  }

  // Cmd/Ctrl-Enter saves from either edit view (textarea or structured fields).
  onCmdEnter(cardDescEl, () => cardSaveBtn.click());
  onCmdEnter(cardFieldsEl, () => cardSaveBtn.click());

  // Re-evaluate the save button on every edit. Typing fires "input"; the fields
  // view's +/× field pills and the tool buttons change the draft via clicks, which
  // bubble here after their own handlers have run.
  for (const node of [ui.desc, ui.fields]) {
    node.addEventListener("input", refreshSaveState);
    node.addEventListener("click", refreshSaveState);
  }

  // ---- the alias, which saves itself ----
  // Its own column, its own PATCH: coupling it to Save meant no alias
  // could be saved from the read-only preview view. "" clears it (optBlob).
  const ALIAS_SAVE_DELAY = 1000;
  let aliasTimer: ReturnType<typeof setTimeout> | null = null;
  function cancelAliasSave(): void {
    if (aliasTimer) clearTimeout(aliasTimer);
    aliasTimer = null;
  }

  async function saveAlias(): Promise<void> {
    cancelAliasSave();
    const card = openCardCard();
    if (!card) return;
    const next = normalizeAlias(cardAliasEl.value);
    if (!draft.aliasDirty(next)) return;
    setStatus("saving");
    try {
      const body: OpBody = { alias: next ? await xyCrypto.encField(mustDK(), next) : "" };
      await verbs.patch("patchCard", `/api/cards/${card.id}`, body);
      card.alias = next;
      // Only while this card is still the open one: an exit flush resolves after
      // the ←/→ walk has opened the next card, and the draft is that card's now.
      if (openCardId === card.id) draft.commitAlias(next);
      deps.render(); // the board card previews the alias
      setStatus("saved");
    } catch (err) {
      setStatus("error");
      cardMessageEl.textContent = errMsg(err);
    }
  }

  cardAliasEl.addEventListener("input", () => {
    cancelAliasSave();
    aliasTimer = setTimeout(() => { void saveAlias(); }, ALIAS_SAVE_DELAY);
  });
  cardAliasEl.addEventListener("blur", () => { void saveAlias(); });
  cardAliasEl.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    cardAliasEl.blur(); // saves via blur, and drops the on-screen keyboard
  });

  // A card that is not open has no message line of its own on screen.
  function reportFailure(isOpen: boolean, err: unknown): void {
    setStatus("error");
    if (isOpen) cardMessageEl.textContent = errMsg(err);
    else alert(errMsg(err));
  }

  async function deleteCard(cardId: number): Promise<void> {
    const card = state().cards.find((c) => c.id === cardId);
    if (!card || !confirm(S.card.delete.confirm())) return;
    const isOpen = openCardId === cardId;
    setStatus("saving");
    try {
      await verbs.del("deleteCard", `/api/cards/${card.id}`);
      const st = state();
      st.cards = st.cards.filter((c) => c.id !== card.id);
      deps.forgetCardLabels([card]);
      if (isOpen) dismissCard();
      setStatus("saved");
      deps.render();
    } catch (err) { reportFailure(isOpen, err); }
  }
  ui.del.addEventListener("click", () => { if (openCardId != null) void deleteCard(openCardId); });

  return {
    addCard,
    openCard,
    closeCard,
    openCardId: () => openCardId,
    followRealId,
    copyPlain: copyText,
    copyCardLink: (cardId) => copyText(cardUrl(cardId)),
    openMoveDialog,
    cloneCard,
    deleteCard,
    maybeOpenDeepLink,
    highlightComment,
    copyCommentLink,
  };
}
