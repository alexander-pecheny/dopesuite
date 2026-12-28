// unlock.ts — the board's boot + unlock + snapshot-load flow, lifted out of
// board.js. Owns the whole path from page open to a decrypted BoardState:
// requireLogin → cached-DK fast path or the passphrase overlay → fetch (or
// mirror) the ciphertext snapshot → decrypt every field → hand the state to the
// board via onState. Everything it touches outside that path is injected
// (UnlockDeps) — including the crypto/sync/network singletons, so tests run on
// plain-object fakes with no DOM and no IndexedDB.
import { xySizes } from "./app.js";
import type { AuthMe, Sizes } from "./app.js";
import type { SyncStatus } from "./sync.js";
import S from "./i18nstrings.js";
import { parseDeclaration } from "./seen.js";
import type { Tester } from "./sessions.js";
import { parseVote, type Vote } from "./appeals.js";
import type { FontFamily } from "./xyimagefonts.js";
import { type BoardSettings, parseSettings } from "./boardsettings.js";

// Structural mirrors of crypto.ts's DataKey/BoardKeymeta. Deliberately not
// imported: crypto.ts pulls the vendored scrypt, and this module's whole point
// is that its dependency graph stays fake-able (tests import the built file
// under node with no vendor chain, no IndexedDB, no DOM).
export interface DataKey {
  key: CryptoKey | null;
  raw: Uint8Array<ArrayBuffer>;
}
// What a member may read before holding a key: /meta answers the overlay's one
// question — who am I here, and what is this board called.
export interface BoardMeta {
  role: string;
  name: string;
}
export interface BoardKeymeta {
  kdf_salt: string;
  kdf_params: string;
  wrapped_key: string;
  verify_token: string;
}

// ---- the decrypted board state load() produces ----
// Exactly what board.js's load() built onto `state`; render()/cardsOf consume
// these fields. (members/memberNames/me are NOT here — boardmembers.js owns
// them and merges its roster onto the board's state object separately.)
export interface BoardList {
  id: number;
  type: string;
  rank: string;
  groupId: number | null;
  title: string;
  commentFirst: boolean;
  // The tour's handout page setup as JSON (handoutpage.ts), or null for
  // chgksuite's defaults. A grouped list follows its group's.
  handoutPage?: string | null;
  // The decrypted lists.meta: an appeals list's settings (appeals.ts).
  meta?: string | null;
}
// listType is what a list holds as the type pickers spell it: "si" or
// "troika" for themes, "brain" for brain questions, "appeals" for a
// tournament's appeals, "normal" for anything else (an older or unknown type
// included).
const LIST_TYPES = ["si", "troika", "brain", "appeals"] as const;
export function listType(list: Pick<BoardList, "type">): (typeof LIST_TYPES)[number] | "normal" {
  return LIST_TYPES.find((t) => t === list.type) ?? "normal";
}
// tourCommentFirst is a list's field order, which belongs to its tour: a
// grouped list follows its group.
export function tourCommentFirst(state: Pick<BoardState, "groups">, list: BoardList): boolean {
  const g = list.groupId != null ? state.groups.find((x) => x.id === list.groupId) : undefined;
  return g ? g.commentFirst : list.commentFirst;
}
// tourHandoutPage is a list's handout page setup, which belongs to its tour as
// the field order does.
export function tourHandoutPage(state: Pick<BoardState, "groups">, list: BoardList): string | null {
  const g = list.groupId != null ? state.groups.find((x) => x.id === list.groupId) : undefined;
  return (g ? g.handoutPage : list.handoutPage) ?? null;
}
export interface BoardGroup {
  id: number;
  name: string;
  commentFirst: boolean;
  handoutPage?: string | null;
}
export interface BoardCard {
  id: number;
  listId: number;
  kind: string;
  rank: string;
  desc: string;
  handoutMeta: string | null;
  alias: string | null;
  // The decrypted cards.seen: hand corrections to who saw it (seen.ts).
  // Absent or null means none.
  seen?: string | null;
  createdAt: string | null;
}
export interface BoardLabel {
  id: number;
  name: string;
  color: string;
}

// BoardFont is an uploaded Font Family (ADR-0025): its encrypted meta read,
// with the row's id and the size of its zip.
export interface BoardFont extends FontFamily {
  id: number;
  size: number;
}

// One label ASSIGNMENT. sessionId null = the author's own view of the question;
// set = what the testers thought at that sitting (ADR-0004). The same label may
// appear on one card twice, once each way.
export interface CardLabel {
  cardId: number;
  labelId: number;
  sessionId: number | null;
}

// One Playing: this question was played at that test. Same flat shape as
// CardLabel because both mirror their table.
export interface Playing {
  cardId: number;
  sessionId: number;
}

// One session named by one tour's Declaration. listId xor groupId, matching
// exportScope: a grouped list's tour is its whole group.
// sessionId null is the marker that the tour declared and names nobody —
// distinct from having no Declaration at all, which falls back to the custom.
export interface TourTester {
  listId: number | null;
  groupId: number | null;
  sessionId: number | null;
}

// One tour's Declaration since schema v26: the people its Tester List names.
// An empty list still declares. A tour with one of these ignores its
// TourTester rows, which only a client from before v26 writes now.
export interface TourDeclaration {
  listId: number | null;
  groupId: number | null;
  names: Tester[];
}

// A Test Session as the board holds it: the decrypted meta, parsed lazily by
// whoever needs it (sessions.ts#parseSession).
export interface BoardSession {
  id: number;
  meta: string;
  createdAt: string | null;
}
export interface UnreadFlags {
  content?: boolean;
  comments?: boolean;
  // An unread comment mentions me (an @ or a reply to my comment) — the red
  // rung of the same ladder, always a subset of comments.
  mentions?: boolean;
}
export interface BoardState {
  role: string;
  name: string;
  lists: BoardList[];
  groups: BoardGroup[];
  cards: BoardCard[];
  labels: BoardLabel[];
  fonts: BoardFont[];
  sessions: BoardSession[];
  cardLabels: CardLabel[];
  cardSessions: Playing[];
  tourTesters: TourTester[];
  tourDeclarations: TourDeclaration[];
  unread: Record<string, UnreadFlags>;
  // Each card's live comments, by card id; a card with none is absent.
  commentCounts: Record<string, number>;
  sizes: Sizes;
  defaultAuthor: string;
  cardTitle: string;
  // Which kind of feed entry an opened card starts on — the reader's own
  // choice (users.feed_default, /profile). "" is the default, "all".
  feedDefault: string;
  timezone: string;
  announceCities: unknown;
  // Which form a session's derived name takes — the reader's own choice, per
  // issue #8. "date-title" | "title" | "date"; "" is the default.
  sessionTitleMode: string;
  // Every vote on the board's appeal cards, decrypted (ADR-0021).
  votes: Vote[];
  // The board's rating site API token, decrypted; "" for none.
  ratingToken: string;
  // The board settings, decrypted (boardsettings.ts).
  settings: BoardSettings;
}

// ---- the ciphertext snapshot (GET /api/boards/{id} shape, as load reads it) ----
export interface Snapshot {
  role?: string;
  name?: string;
  sizes?: unknown;
  default_author?: string;
  card_title?: string;
  feed_default?: string;
  card_labels?: Array<{ card_id: number; label_id: number; session_id?: number | null }>;
  unread?: Record<string, UnreadFlags>;
  comment_counts?: Record<string, number>;
  lists?: Array<{ id: number; type: string; rank: string; group_id?: number | null; title: string; comment_first?: boolean; handout_page?: string | null; meta?: string | null }>;
  groups?: Array<{ id: number; name: string; comment_first?: boolean; handout_page?: string | null }>;
  cards?: Array<{
    id: number; list_id: number; kind: string; rank: string;
    description: string; handout_meta?: string | null; alias?: string | null; seen?: string | null;
    created_at?: string | null;
  }>;
  labels?: Array<{ id: number; name: string; color: string }>;
  fonts?: Array<{ id: number; meta: string; size: number }>;
  card_sessions?: Array<{ card_id: number; session_id: number }>;
  tour_testers?: Array<{ list_id?: number | null; group_id?: number | null; session_id: number | null }>;
  tour_declarations?: Array<{ list_id?: number | null; group_id?: number | null; names: string }>;
  sessions?: Array<{ id: number; meta: string; created_at?: string | null }>;
  timezone?: string;
  announce_cities?: unknown;
  session_title_mode?: string;
  votes?: Array<{ card_id: number; user_id: number; value: string }>;
  rating_token?: string | null;
  settings?: string | null;
  [key: string]: unknown;
}

// ---- injected seams ----
// The unlock overlay's nodes, passed as elements (structural types, so tests
// fake them as plain objects).
export interface UnlockUI {
  overlay: { hidden: boolean | string };
  form: { addEventListener(type: "submit", handler: (e: { preventDefault(): void }) => void): void };
  pass: { value: string; focus(): void };
  message: { textContent: string | null };
  // The forgot-passphrase button and what it reveals: one danger button whose verb depends
  // on the role, which nothing on the page knows before a key exists.
  forgot: { hidden: boolean | string; addEventListener(type: "click", handler: () => void): void };
  exit: { hidden: boolean | string };
  exitBtn: { textContent: string | null; addEventListener(type: "click", handler: () => void): void };
}
// The slices of xyCrypto / xySync / xyApp the flow uses. Injected rather than
// imported so the tests need neither the vendored scrypt nor IndexedDB; the
// orchestrator passes the real singletons.
export interface UnlockCrypto {
  loadCachedDK(boardId: number): Promise<DataKey | null>;
  unlockBoard(passphrase: string, keymeta: BoardKeymeta): Promise<DataKey>;
  cacheDK(boardId: number, dk: DataKey): Promise<void>;
  decField(dk: DataKey, b64: string): Promise<string>;
}
export interface UnlockSync {
  start(): void;
  onStatus(cb: (st: SyncStatus) => void): unknown;
  onBoardSynced(cb: (boardId: number) => void): unknown;
  isOnline(): boolean;
  pendingCountForBoard(boardId: number): Promise<number>;
  realIds(): Promise<Record<number, number>>;
  saveSnapshot(boardId: number, snap: Snapshot): Promise<void>;
  // fetchSnapshot downloads the board, as a delta when the device has it
  // already (snapdelta.ts). Typed unknown for the same reason as loadSnapshot.
  fetchSnapshot(boardId: number, fetchJSON: (url: string) => Promise<unknown>): Promise<unknown>;
  // Typed unknown (the mirror stores whatever shape sync.ts models); load()
  // casts back to Snapshot at this one boundary.
  loadSnapshot(boardId: number): Promise<unknown>;
}
export interface UnlockNet {
  requireLogin(): Promise<AuthMe | { offline: true } | null>;
  fetchJSON(url: string): Promise<unknown>;
  jpost(url: string, body: unknown): Promise<unknown>;
}
// The header badge combines a transient per-action state (set) with the
// persistent sync state (onSync); board.js's refreshBadge merges the two.
export interface UnlockStatus {
  set(op: "saving" | "saved" | "error"): void;
  onSync(st: SyncStatus): void;
}
export interface UnlockDeps {
  boardId: number;
  ui: UnlockUI;
  crypto: UnlockCrypto;
  sync: UnlockSync;
  net: UnlockNet;
  status: UnlockStatus;
  applySizes(sizes: Sizes): void;
  // "cached": the key came out of IndexedDB and nobody typed anything — the
  // board is readable by a device whose owner may have forgotten the words.
  // "passphrase": they were just typed, correctly, on the overlay.
  onDK(dk: DataKey, from: "cached" | "passphrase"): void;
  // The way off a board this device cannot open. board.js owns both acts (the
  // call plus everything the device must forget); the overlay only asks who the
  // caller is and offers the matching verb.
  exit: {
    deleteBoard(name: string): Promise<void>;
    leaveBoard(name: string): Promise<void>;
  };
  // The name, the moment /meta hands it over: until then a locked board's header
  // reads the generic "Board", and it is the board about to be deleted.
  onName(name: string): void;
  // offline: the state was rendered from the local mirror, not a fresh server
  // snapshot. Covers render + notif badge + members roster + deep link.
  onState(state: BoardState, info: { offline: boolean; realIds: Record<number, number> }): void;
  // No snapshot and no network: board.js hides the kanban and titles the page
  // "Board unavailable offline" (status.set("error") has already fired).
  onUnavailable(): void;
}

export interface Unlock {
  boot(): Promise<void>;
  load(): Promise<void>;
  showUnlock(): void;
}

// decryptSnapshot turns a ciphertext snapshot into the BoardState render() draws,
// under a key the caller already holds. load() below is one caller; the list
// page's copy flow (copyfromlist.ts) reuses it to read a board this device never
// opened — the same GET /api/boards/{id}, a held DK, and buildBundle needs no
// board page.
// decryptFonts reads each Family's meta. One that does not read (damaged, or
// written by a newer xy) is left out rather than failing the board.
export async function decryptFonts(crypto: Pick<UnlockCrypto, "decField">, key: DataKey, rows: NonNullable<Snapshot["fonts"]>): Promise<BoardFont[]> {
  const out: BoardFont[] = [];
  for (const r of rows) {
    try {
      const m = JSON.parse(await crypto.decField(key, r.meta)) as Partial<FontFamily>;
      if (typeof m.hash === "string" && typeof m.name === "string" && Array.isArray(m.faces)) {
        out.push({ id: r.id, size: r.size, hash: m.hash, name: m.name, faces: m.faces });
      }
    } catch { /* skipped: see above */ }
  }
  return out;
}

export async function decryptSnapshot(
  key: DataKey,
  snap: Snapshot,
  crypto: UnlockCrypto,
): Promise<{ state: BoardState; name: string }> {
  const name = snap.name ?? "";
  const state: BoardState = {
    role: snap.role || "editor",
    name,
    cardLabels: (snap.card_labels || []).map((a) => ({
      cardId: a.card_id, labelId: a.label_id, sessionId: a.session_id != null ? a.session_id : null,
    })),
    cardSessions: (snap.card_sessions || []).map((p) => ({ cardId: p.card_id, sessionId: p.session_id })),
    tourTesters: (snap.tour_testers || []).map((d) => ({
      listId: d.list_id ?? null, groupId: d.group_id ?? null, sessionId: d.session_id ?? null,
    })),
    tourDeclarations: await Promise.all((snap.tour_declarations || []).map(async (d) => ({
      listId: d.list_id ?? null, groupId: d.group_id ?? null,
      names: parseDeclaration(await crypto.decField(key, d.names)),
    }))),
    unread: snap.unread || {},
    commentCounts: snap.comment_counts || {},
    sizes: xySizes.sanitize(snap.sizes),
    defaultAuthor: snap.default_author || "",
    cardTitle: snap.card_title || "question",
    feedDefault: snap.feed_default || "all",
    timezone: snap.timezone || "",
    sessionTitleMode: snap.session_title_mode || "",
    announceCities: snap.announce_cities ?? null,
    lists: await Promise.all((snap.lists || []).map(async (l) => ({
      id: l.id, type: l.type, rank: l.rank, groupId: l.group_id != null ? l.group_id : null,
      title: await crypto.decField(key, l.title), commentFirst: !!l.comment_first, handoutPage: l.handout_page ?? null,
      meta: l.meta ? await crypto.decField(key, l.meta) : null,
    }))),
    groups: await Promise.all((snap.groups || []).map(async (g) => ({
      id: g.id, name: await crypto.decField(key, g.name), commentFirst: !!g.comment_first, handoutPage: g.handout_page ?? null,
    }))),
    cards: await Promise.all((snap.cards || []).map(async (c) => ({
      id: c.id, listId: c.list_id, kind: c.kind, rank: c.rank,
      desc: await crypto.decField(key, c.description),
      handoutMeta: c.handout_meta ? await crypto.decField(key, c.handout_meta) : null,
      alias: c.alias ? await crypto.decField(key, c.alias) : null,
      seen: c.seen ? await crypto.decField(key, c.seen) : null,
      createdAt: c.created_at || null,
    }))),
    labels: await Promise.all((snap.labels || []).map(async (l) => ({
      id: l.id,
      name: await crypto.decField(key, l.name),
      color: await crypto.decField(key, l.color),
    }))),
    fonts: await decryptFonts(crypto, key, snap.fonts || []),
    sessions: await Promise.all((snap.sessions || []).map(async (s) => ({
      id: s.id, meta: await crypto.decField(key, s.meta), createdAt: s.created_at || null,
    }))),
    votes: await Promise.all((snap.votes || []).map(async (v) => ({
      cardId: v.card_id, userId: v.user_id, ...parseVote(await crypto.decField(key, v.value)),
    }))),
    ratingToken: snap.rating_token ? await crypto.decField(key, snap.rating_token) : "",
    settings: parseSettings(snap.settings ? await crypto.decField(key, snap.settings) : ""),
  };
  return { state, name };
}

export function createUnlock(deps: UnlockDeps): Unlock {
  const { boardId, ui, crypto, sync, net, status } = deps;
  let dk: DataKey | null = null;
  let loading = false;
  let visitPinged = false;

  // ---- boot + unlock ----
  async function boot(): Promise<void> {
    if (!(await net.requireLogin())) return;
    sync.start();
    sync.onStatus((st) => status.onSync(st));
    // When a board's queued edits fully reconcile with the server, reload so the
    // temp ids in view are replaced by the authoritative server ids.
    sync.onBoardSynced((b) => { if (b === boardId) void load(); });
    try {
      dk = await crypto.loadCachedDK(boardId);
    } catch (_) {}
    if (!dk) {
      showUnlock();
      return;
    }
    deps.onDK(dk, "cached");
    await load();
  }

  function showUnlock(): void {
    ui.overlay.hidden = false;
    ui.pass.focus();
  }

  ui.form.addEventListener("submit", async (e) => {
    e.preventDefault();
    ui.message.textContent = "";
    try {
      const keymeta = (await net.fetchJSON(`/api/boards/${boardId}/keymeta`)) as BoardKeymeta;
      dk = await crypto.unlockBoard(ui.pass.value, keymeta);
      await crypto.cacheDK(boardId, dk);
      ui.overlay.hidden = true;
      deps.onDK(dk, "passphrase");
      await load();
    } catch (err) {
      ui.message.textContent = err instanceof Error ? err.message : String(err);
    }
  });

  // The forgot-passphrase button. /meta is asked on the click rather than at boot so an
  // ordinary unlock still costs one request, and so the keymeta an attacker
  // would grind offline stays where it is: behind the submit.
  let exitAct: (() => Promise<void>) | null = null;
  ui.forgot.addEventListener("click", () => {
    void (async () => {
      ui.message.textContent = "";
      try {
        const meta = (await net.fetchJSON(`/api/boards/${boardId}/meta`)) as BoardMeta;
        const owner = meta.role === "owner";
        ui.exitBtn.textContent = owner ? S.passphrase.exit.delete() : S.passphrase.exit.leave();
        exitAct = () => (owner ? deps.exit.deleteBoard(meta.name) : deps.exit.leaveBoard(meta.name));
        if (meta.name) deps.onName(meta.name);
        ui.forgot.hidden = true;
        ui.exit.hidden = false;
      } catch (err) {
        ui.message.textContent = err instanceof Error ? err.message : String(err);
      }
    })();
  });
  ui.exitBtn.addEventListener("click", () => { void exitAct?.(); });

  // ---- load + decrypt snapshot ----
  // Source of truth: when online with an empty outbox, fetch the authoritative
  // snapshot and refresh the mirror. With local edits queued (or offline), render
  // the mirror, which the sync engine keeps current (server snapshot + applied
  // pending ops). After the queue drains, onBoardSynced reloads with real ids.
  async function load(): Promise<void> {
    if (loading) return; // dedupe overlapping refreshes (e.g. visibility + online)
    loading = true;
    status.set("saving");
    try {
      let snap: Snapshot | null | undefined;
      let fromMirror = false;
      const pending = await sync.pendingCountForBoard(boardId);
      if (sync.isOnline() && pending === 0) {
        try {
          snap = (await sync.fetchSnapshot(boardId, net.fetchJSON)) as Snapshot;
          await sync.saveSnapshot(boardId, snap);
        } catch (_) {
          snap = (await sync.loadSnapshot(boardId)) as Snapshot | null | undefined;
          fromMirror = true;
        }
      } else {
        snap = (await sync.loadSnapshot(boardId)) as Snapshot | null | undefined;
        fromMirror = true;
        if (!snap && sync.isOnline()) {
          snap = (await sync.fetchSnapshot(boardId, net.fetchJSON)) as Snapshot;
          await sync.saveSnapshot(boardId, snap);
          fromMirror = false;
        }
      }
      if (!snap) {
        status.set("error");
        deps.onUnavailable();
        return;
      }
      const key = dk as DataKey;
      const { state } = await decryptSnapshot(key, snap, crypto);
      // The caller's per-user display prefs (same on every board); absent (never
      // set) → defaults. Apply now so the board renders at the user's saved sizes.
      deps.applySizes(state.sizes);
      deps.onState(state, { offline: fromMirror, realIds: await sync.realIds() });
      status.set("saved");
      pingVisit(); // stamp last-visit so the board list can order by it (online-only, once)
    } catch (e) {
      status.set("error");
      console.error(e);
    } finally {
      loading = false;
    }
  }

  // pingVisit stamps this board as most-recently-visited (for the board-list
  // ordering). Online-only best-effort, fired once per page session.
  function pingVisit(): void {
    if (visitPinged || !sync.isOnline()) return;
    visitPinged = true;
    net.jpost(`/api/boards/${boardId}/visit`, {}).catch(() => {});
  }

  return { boot, load, showUnlock };
}
