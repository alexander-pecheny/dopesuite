// sync.ts — xy's offline sync engine. Turns every board mutation into an
// idempotent, replayable op: when online it goes straight to the server, when
// offline (or the request fails) it lands in an ordered outbox (store.ts) and is
// flushed on reconnect.
//
// Identity model. Server ids are positive autoincrement integers. An entity
// created offline can't have one yet, so the engine mints a **negative temp id**
// and hands it back to the caller immediately. Negative ids flow transparently
// through board.js (which treats ids as opaque numbers). On flush, each create's
// response yields temp→real, recorded in the idmap; every later op has its temp
// id references (in the URL path and JSON body) rewritten to the real id before
// it is sent. After a board's queue drains, the UI reloads a fresh snapshot. The
// idmap is kept after that, because a card opened under its temp id can still
// be on screen, and what it writes next has to reach the real card.
//
// The pure functions (substitute*, applyOpToSnapshot, pendingTimeline) carry the
// tricky logic and take no globals, so jstest can exercise them without IndexedDB.
import { xyStore } from "./store.js";
import { xyInstance } from "./instance.js";
import { fetchSnapshot as fetchSnapshotVia } from "./snapdelta.js";
import type { BoardSnapshot, OpBody, OutboxOp, Rejection, SnapshotCardLabel, SnapshotPlaying, StoredOp, TimelineEvent } from "./store.js";

const HTTP_NO_CONTENT = 204;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_REQUEST_TIMEOUT = 408;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR = 500;

const RETRY_FIRST_MS = 5_000;
const RETRY_MAX_MS = 300_000;
// A 500 can be the server failing on this one op for good, which would hold up
// everything queued behind it, so after this many tries it counts as refused.
const SERVER_ERROR_TRIES = 5;

// The server's JSON reply to a mutation, as far as the engine reads it.
interface MutationResult {
  id?: number | null;
}

// An HTTP error the server actively returned (non-2xx), tagged with its status.
export interface HttpError extends Error {
  httpStatus?: number;
}

export interface SyncStatus {
  online: boolean;
  pending: number;
  syncing: boolean;
  // What the queue waits for: the person to log in, or the server to recover.
  blocked: "login" | "server" | null;
  // Board id → how many of its things (cards, lists…) have refused edits.
  rejected: Record<number, number>;
}

// OfflineError marks a fetch that failed because the network is unreachable (vs.
// an HTTP error the server actively returned, which is a real failure).
export class OfflineError extends Error {
  constructor(msg: string) { super(msg); this.name = "OfflineError"; }
}

// ---- pure: id substitution ----

// substituteValue deep-clones v, replacing any negative integer that has a
// mapping in `idmap` with its real id. Positive numbers (player ids, ranks are
// strings) and other values pass through untouched.
function substituteValue(v: unknown, idmap: Record<number, number>): unknown {
  if (Array.isArray(v)) return v.map((x) => substituteValue(x, idmap));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) out[k] = substituteValue(val, idmap);
    return out;
  }
  if (typeof v === "number" && v < 0 && Object.prototype.hasOwnProperty.call(idmap, v)) {
    return idmap[v];
  }
  return v;
}

// substitutePath rewrites negative-id path segments (e.g. "/api/cards/-5") to
// their real ids using the idmap.
function substitutePath(path: string, idmap: Record<number, number>): string {
  return path
    .split("/")
    .map((seg) => (/^-\d+$/.test(seg) && Object.prototype.hasOwnProperty.call(idmap, seg) ? String(idmap[Number(seg)]) : seg))
    .join("/");
}

// ---- pure: apply an op to a cached snapshot ----

// pathIds extracts the numeric ids embedded in a "/api/.../{id}/..." path.
function pathIds(path: string): number[] {
  return path.split("/").filter((s) => /^-?\d+$/.test(s)).map(Number);
}

// applyOpToSnapshot mutates `snap` (a GET /api/boards/{id} payload) to reflect
// `op`, using `resultId` as the id of any newly-created entity. Keeps the local
// normalizePlayings folds the map-shaped mirror forward, same reason as below.
function normalizePlayings(raw: unknown): SnapshotPlaying[] {
  if (Array.isArray(raw)) return raw as SnapshotPlaying[];
  if (!raw || typeof raw !== "object") return [];
  const out: SnapshotPlaying[] = [];
  for (const [cardId, ids] of Object.entries(raw as Record<string, number[]>)) {
    for (const sessionId of ids || []) out.push({ card_id: Number(cardId), session_id: sessionId });
  }
  return out;
}

// normalizeCardLabels folds the pre-ADR-0004 mirror shape forward. A device that
// synced before labels could be scoped holds card_labels as {cardId: [labelId]};
// reading .filter on that throws and takes the whole outbox replay with it, so
// the shape is converted rather than assumed.
function normalizeCardLabels(raw: unknown): SnapshotCardLabel[] {
  if (Array.isArray(raw)) return raw as SnapshotCardLabel[];
  if (!raw || typeof raw !== "object") return [];
  const out: SnapshotCardLabel[] = [];
  for (const [cardId, ids] of Object.entries(raw as Record<string, number[]>)) {
    for (const labelId of ids || []) out.push({ card_id: Number(cardId), label_id: labelId, session_id: null });
  }
  return out;
}

// mirror current so a fresh offline open renders pending edits. Returns snap.
function applyOpToSnapshot(
  snap: BoardSnapshot | null | undefined,
  op: OutboxOp,
  resultId?: number | null,
): BoardSnapshot | null | undefined {
  if (!snap) return snap;
  const lists = (snap.lists = snap.lists || []);
  const cards = (snap.cards = snap.cards || []);
  const labels = (snap.labels = snap.labels || []);
  const cardLabels = (snap.card_labels = normalizeCardLabels(snap.card_labels));
  const cardSessions = (snap.card_sessions = normalizePlayings(snap.card_sessions));
  const body: OpBody = op.body || {};
  const ids = pathIds(op.path);
  switch (op.kind) {
    case "createList":
      lists.push({ id: resultId as number, type: body.type || "normal", title: body.title, rank: body.rank, ...(body.meta ? { meta: body.meta } : {}) });
      break;
    case "patchList": {
      const l = lists.find((x) => x.id === ids[0]);
      if (l) {
        if (body.title != null) l.title = body.title;
        if (body.rank != null) l.rank = body.rank;
        if (body.type != null) l.type = body.type;
        if (body.comment_first != null) l.comment_first = body.comment_first;
        if (body.meta != null) l.meta = body.meta || null;
      }
      break;
    }
    case "patchGroup": {
      const g = (snap.groups || []).find((x) => x.id === ids[0]);
      if (g && body.comment_first != null) g.comment_first = !!body.comment_first;
      break;
    }
    case "deleteList": {
      const lid = ids[0];
      snap.lists = lists.filter((x) => x.id !== lid);
      snap.cards = cards.filter((c) => c.list_id !== lid);
      break;
    }
    case "createCard":
      cards.push({
        id: resultId as number, list_id: ids[0], kind: body.kind || "normal",
        description: body.description, rank: body.rank,
        ...(body.handout_meta ? { handout_meta: body.handout_meta } : {}),
        ...(body.alias ? { alias: body.alias } : {}),
        ...(body.seen ? { seen: body.seen } : {}),
      });
      break;
    case "patchCard": {
      const c = cards.find((x) => x.id === ids[0]);
      if (c) {
        if (body.description != null) c.description = body.description;
        if (body.rank != null) c.rank = body.rank;
        if (body.list_id != null) c.list_id = body.list_id;
        if (body.kind != null) c.kind = body.kind;
        if (body.handout_meta != null) {
          if (body.handout_meta === "") delete c.handout_meta;
          else c.handout_meta = body.handout_meta;
        }
        if (body.alias != null) {
          if (body.alias === "") delete c.alias;
          else c.alias = body.alias;
        }
        if (body.seen != null) {
          if (body.seen === "") delete c.seen;
          else c.seen = body.seen;
        }
      }
      break;
    }
    case "deleteCard": {
      const cid = ids[0];
      snap.cards = cards.filter((x) => x.id !== cid);
      delete cardLabels[cid];
      break;
    }
    case "createLabel":
      labels.push({ id: resultId as number, name: body.name, color: body.color });
      break;
    case "patchLabel": {
      const l = labels.find((x) => x.id === ids[0]);
      if (l) { if (body.name != null) l.name = body.name; if (body.color != null) l.color = body.color; }
      break;
    }
    case "deleteLabel": {
      const lid = ids[0];
      snap.labels = labels.filter((x) => x.id !== lid);
      snap.card_labels = cardLabels.filter((a) => a.label_id !== lid);
      break;
    }
    case "setCardLabels": {
      const cid = ids[0];
      snap.card_labels = cardLabels.filter((a) => a.card_id !== cid).concat(
        (body.labels || []).map((a) => ({ card_id: cid, label_id: a.label_id, session_id: a.session_id ?? null })),
      );
      break;
    }
    case "setCardSessions": {
      const cid = ids[0];
      const keep = new Set(body.session_ids || []);
      snap.card_sessions = cardSessions.filter((p) => p.card_id !== cid)
        .concat([...keep].map((sid) => ({ card_id: cid, session_id: sid })));
      // A label scoped to a playing the card just walked away from cannot be
      // read, so the mirror drops it the way the server does.
      snap.card_labels = cardLabels.filter((a) =>
        a.card_id !== cid || a.session_id == null || keep.has(a.session_id));
      break;
    }
    case "setTourDeclaration": {
      // The board id is in the path, the tour in the body; one row per tour.
      const decls = (Array.isArray(snap.tour_declarations) ? snap.tour_declarations : []) as Array<Record<string, unknown>>;
      const listId = body.list_id ?? null, groupId = body.group_id ?? null;
      snap.tour_declarations = decls
        .filter((d) => (d.list_id ?? null) !== listId || (d.group_id ?? null) !== groupId)
        .concat([{ list_id: listId, group_id: groupId, names: body.names }]);
      break;
    }
    case "patchBoard":
      if (body.name != null) snap.name = body.name;
      if (body.rating_token != null) snap.rating_token = body.rating_token || null;
      if (body.settings != null) snap.settings = body.settings || null;
      break;
    default:
      break; // comment / no snapshot effect
  }
  return snap;
}

// ---- pure: synthesize pending timeline events from queued ops ----

// pendingTimeline builds timeline-event DTOs (matching the server's shape) for a
// card from queued ops that carry payloads, so the card view shows un-synced
// comments/edits/label changes. Ids are negative and ordered after server events.
function pendingTimeline(ops: OutboxOp[], cardId: number): TimelineEvent[] {
  const out: TimelineEvent[] = [];
  let n = -1;
  for (const op of ops) {
    const ids = pathIds(op.path);
    if (ids[0] !== cardId) continue;
    const body: OpBody = op.body || {};
    const when = op.ts || "";
    if (op.kind === "comment" && body.payload) {
      // reply_to_id is always a REAL (synced) id — a reply can only be composed
      // from a rendered thread, and un-synced comments have no thread affordance
      // — so it needs no temp-id remapping and is carried through as-is.
      out.push({
        id: n--, type: "comment", author_user_id: null, created_at: when,
        reply_to_id: body.reply_to_id != null ? body.reply_to_id : undefined,
        payload: body.payload,
      });
    } else if (op.kind === "patchCard" && body.desc_event) {
      out.push({ id: n--, type: "desc_edit", author_user_id: null, created_at: when, payload: body.desc_event });
    } else if (op.kind === "setCardLabels" && Array.isArray(body.events)) {
      for (const ev of body.events) {
        out.push({ id: n--, type: ev.type, author_user_id: null, created_at: when, payload: ev.payload });
      }
    }
  }
  return out;
}

// ---- network ----

// rawSend issues the actual HTTP request. Throws OfflineError when the fetch
// itself fails (no network); throws a normal Error with .httpStatus on a non-2xx
// response (the server rejected it).
async function rawSend(method: string, path: string, body: unknown): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: body != null ? { "Content-Type": "application/json" } : undefined,
      body: body != null ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new OfflineError((e instanceof Error && e.message) || "network error");
  }
  if (!res.ok) {
    const text = (await res.text()).trim();
    const err: HttpError = new Error(text || `HTTP ${res.status}`);
    err.httpStatus = res.status;
    throw err;
  }
  if (res.status === HTTP_NO_CONTENT) return null;
  const ct = res.headers.get("Content-Type") || "";
  return ct.includes("json") ? res.json() : null;
}

// sendOp sends one op with every temp id it mentions replaced by the real one.
async function sendOp(op: OutboxOp, idmap: Record<number, number>): Promise<MutationResult | null> {
  return (await rawSend(op.method, substitutePath(op.path, idmap), substituteValue(op.body, idmap))) as MutationResult | null;
}

// ---- status broadcasting ----

const listeners = new Set<(st: SyncStatus) => void>();
let pending = 0; // outbox length (cached for synchronous status reads)
let rejected: Record<number, number> = {};
let blocked: SyncStatus["blocked"] = null;

// direct is a local xy, which runs in the same app as the page: every write
// lands on its disk at once, so there is no outbox and no mirror to keep.
function direct(): boolean { return !xyInstance.offers("offline"); }

function isOnline(): boolean {
  if (direct()) return true;
  return typeof navigator === "undefined" ? true : navigator.onLine !== false;
}
function status(): SyncStatus {
  return { online: isOnline(), pending, syncing: flushing, blocked, rejected };
}
function onStatus(cb: (st: SyncStatus) => void): () => void {
  listeners.add(cb); cb(status()); return () => listeners.delete(cb);
}
function emit(): void { const st = status(); for (const cb of listeners) { try { cb(st); } catch (_) {} } }

// ---- the engine ----

let flushing = false;
const boardListeners = new Set<(boardId: number) => void>(); // notified (with boardId) when a board's queue drains

function onBoardSynced(cb: (boardId: number) => void): () => void {
  boardListeners.add(cb); return () => boardListeners.delete(cb);
}
function emitBoardSynced(boardId: number): void { for (const cb of boardListeners) { try { cb(boardId); } catch (_) {} } }

// applyToMirror updates the cached snapshot for op.board, if one exists.
async function applyToMirror(op: OutboxOp, resultId?: number | null): Promise<void> {
  if (!op.board || direct()) return;
  const snap = await xyStore.getSnapshot(op.board);
  if (!snap) return;
  applyOpToSnapshot(snap, op, resultId);
  await xyStore.putSnapshot(op.board, snap);
}

// enqueue persists an op, allocating a temp id for create ops. Returns the temp
// id (or null). Updates the local mirror so reloads stay consistent.
async function enqueue(op: OutboxOp): Promise<number | null> {
  let tempId: number | null = null;
  if (op.mint) { tempId = await xyStore.nextTempId(); op.tempId = tempId; }
  op.ts = op.ts || nowISO();
  await xyStore.addOp(op);
  await recount();
  await applyToMirror(op, tempId);
  emit();
  scheduleFlush();
  return tempId;
}

// nowISO returns an ISO timestamp; the engine never depends on it for ordering
// (the outbox seq does that) — only for displaying pending timeline events.
function nowISO(): string {
  try { return new Date().toISOString(); } catch (_) { return ""; }
}

// mutate is the single entry point board.js uses for every board mutation.
//   { kind, method, path, body, board, mint }
// Returns { id } — a real id when sent immediately, a negative temp id when
// queued. Non-create ops return { id: null }.
async function mutate(op: OutboxOp): Promise<{ id: number | null }> {
  // Preserve ordering: if anything is already queued we must queue too, even
  // when online, so dependent ops never overtake their creates.
  if (direct()) {
    const res = (await rawSend(op.method, op.path, op.body)) as MutationResult | null;
    return { id: res && res.id != null ? res.id : null };
  }
  const queued = pending > 0 || (await xyStore.countOps()) > 0;
  if (isOnline() && !queued) {
    try {
      const res = await sendOp(op, await xyStore.allIdMap());
      await applyToMirror(op, res && res.id);
      return { id: res && res.id != null ? res.id : null };
    } catch (e) {
      if (!(e instanceof OfflineError)) throw e; // real server error → surface to caller
      // fell offline mid-request → fall through to enqueue
    }
  }
  const tempId = await enqueue(op);
  return { id: tempId };
}

let flushScheduled = false;
function scheduleFlush(): void {
  if (flushScheduled || retryTimer) return;
  flushScheduled = true;
  Promise.resolve().then(() => { flushScheduled = false; flush(); });
}

// ---- refused ops ----

// mentions: whether an op's path or body names the id.
function mentions(op: OutboxOp, id: number): boolean {
  const inBody = (v: unknown): boolean =>
    v === id || (!!v && typeof v === "object" && Object.values(v).some(inBody));
  return pathIds(op.path).includes(id) || inBody(op.body);
}

// entityKey names the card, list or label an op is about, so that the refused
// edits of one card are shown together.
function entityKey(op: StoredOp): string {
  if (op.tempId != null) return `new:${op.tempId}`;
  const m = /^\/api\/(cards|lists|labels|sessions)\/(-?\d+)/.exec(op.path);
  if (!m) return `op:${op.seq}`;
  return Number(m[2]) < 0 ? `new:${m[2]}` : `${m[1]}:${m[2]}`;
}

// rejectedOps returns a board's refused ops, under real ids where there are any.
async function rejectedOps(board: number): Promise<StoredOp[]> {
  if (direct()) return [];
  const idmap = await xyStore.allIdMap();
  return (await xyStore.rejectedOps()).filter((o) => o.board === board).map((o) => ({
    ...o, path: substitutePath(o.path, idmap), body: substituteValue(o.body, idmap) as OpBody,
  }));
}

async function recount(): Promise<void> {
  pending = await xyStore.countOps();
  const keys = new Map<number, Set<string>>();
  for (const o of await xyStore.rejectedOps()) {
    if (o.board != null) keys.set(o.board, (keys.get(o.board) ?? new Set()).add(entityKey(o)));
  }
  rejected = Object.fromEntries([...keys].map(([b, k]) => [b, k.size]));
}

// retryRejected queues refused ops again, in their old places, along with the
// refused creates they depend on. A create always precedes its dependents.
async function retryRejected(seqs: number[]): Promise<void> {
  const ops = await xyStore.rejectedOps();
  const picked = new Set(seqs);
  for (const op of [...ops].reverse()) {
    if (!picked.has(op.seq)) continue;
    for (const o of ops) if (o.tempId != null && mentions(op, o.tempId)) picked.add(o.seq);
  }
  for (const { rejected: _, ...op } of ops) if (picked.has(op.seq)) await xyStore.putOp(op);
  await recount();
  emit();
  await flush();
}

async function dropRejected(seqs: number[]): Promise<void> {
  for (const seq of seqs) await xyStore.deleteOp(seq);
  await recount();
  emit();
}

// forgetBoard drops everything unsent for a board the person deleted or left.
async function forgetBoard(board: number): Promise<void> {
  if (direct()) return;
  const ops = [...await xyStore.allOps(), ...await xyStore.rejectedOps()];
  await dropRejected(ops.filter((o) => o.board === board).map((o) => o.seq));
}

let failing: { seq: number; times: number } | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
function retryLater(): void {
  const wait = Math.min(RETRY_FIRST_MS * 2 ** ((failing?.times ?? 1) - 1), RETRY_MAX_MS);
  retryTimer = setTimeout(() => { retryTimer = null; void flush(); }, wait);
}

// holdQueue decides what a failed send means. True: the op stays first in the
// queue and the sync stops here. False: the server refused the op itself.
function holdQueue(op: StoredOp, e: unknown): boolean {
  const code = (e as HttpError).httpStatus;
  if (code === HTTP_UNAUTHORIZED) { blocked = "login"; return true; }
  const offline = e instanceof OfflineError;
  const busy = code === HTTP_REQUEST_TIMEOUT || code === HTTP_TOO_MANY_REQUESTS || (code ?? 0) >= HTTP_SERVER_ERROR;
  blocked = busy ? "server" : null;
  if (!offline && !busy) return false;
  failing = { seq: op.seq, times: failing?.seq === op.seq ? failing.times + 1 : 1 };
  if (code === HTTP_SERVER_ERROR && failing.times >= SERVER_ERROR_TRIES) { blocked = null; return false; }
  if (isOnline()) retryLater();
  return true;
}

// refusalOf returns why the server refused an op, or null when the op is done:
// deleting what is already gone has nothing left to do.
function refusalOf(op: StoredOp, e: unknown): Rejection | null {
  const status = (e as HttpError).httpStatus ?? null;
  if (op.method === "DELETE" && status === HTTP_NOT_FOUND) return null;
  return { status, error: e instanceof Error ? e.message : String(e), at: nowISO() };
}

// flush drains the outbox in order while online, remapping temp ids as creates
// resolve. It stops when the network, the server or the login fails, and tries
// again later. An op the server refuses is marked and set aside with everything
// that depends on it, so it cannot hold up the queue.
async function flush(): Promise<void> {
  if (flushing || !isOnline()) return;
  flushing = true;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  emit();
  const drainedBoards = new Set<number>();
  try {
    const idmap = await xyStore.allIdMap();
    while (isOnline()) {
      const ops = await xyStore.allOps();
      if (!ops.length) break;
      const op = ops[0];
      let res: MutationResult | null = null;
      let refusal: Rejection | null = null;
      if ((await xyStore.rejectedOps()).some((r) => r.tempId != null && mentions(op, r.tempId))) {
        refusal = { status: null, error: "", at: nowISO() };
      } else {
        try {
          res = await sendOp(op, idmap);
          blocked = null;
        } catch (e) {
          if (holdQueue(op, e)) break;
          refusal = refusalOf(op, e);
        }
      }
      if (op.mint && res && res.id != null && op.tempId != null) {
        idmap[op.tempId] = res.id;
        await xyStore.putIdMap(op.tempId, res.id);
        const unsaved = op.kind === "createCard" && await xyStore.getUnsaved(op.tempId);
        if (unsaved) {
          await xyStore.putUnsaved(res.id, unsaved);
          await xyStore.putUnsaved(op.tempId, null);
        }
      }
      if (refusal) await xyStore.putOp({ ...op, rejected: refusal });
      else await xyStore.deleteOp(op.seq);
      if (op.board) drainedBoards.add(op.board);
      await recount();
      emit();
    }
  } finally {
    flushing = false;
    emit();
  }
  // Tell the UI which boards fully reconciled, so it can reload real ids.
  if (pending === 0) for (const b of drainedBoards) emitBoardSynced(b);
}

// ---- snapshot mirror helpers (used by board.js) ----

async function saveSnapshot(boardId: number | string, snap: BoardSnapshot): Promise<void> {
  if (!direct()) await xyStore.putSnapshot(boardId, snap);
}
async function loadSnapshot(boardId: number | string): Promise<BoardSnapshot | undefined> {
  return direct() ? undefined : xyStore.getSnapshot(boardId);
}
// fetchSnapshot downloads a board's snapshot from the server, as a delta when
// this device holds the board already (snapdelta.ts). A local xy keeps no base,
// so it always reads the board whole, from its own disk.
async function fetchSnapshot(boardId: number, fetchJSON: (url: string) => Promise<unknown>): Promise<BoardSnapshot> {
  return fetchSnapshotVia(boardId, {
    fetchJSON,
    getBase: (b) => (direct() ? Promise.resolve(undefined) : xyStore.getSnapshotBase(b)),
    putBase: async (b, snap) => { if (!direct()) await xyStore.putSnapshotBase(b, snap); },
  });
}
async function pendingCount(): Promise<number> {
  if (!direct()) await recount();
  return pending;
}
async function pendingCountForBoard(board: number): Promise<number> {
  if (direct()) return 0;
  const ops = await xyStore.allOps();
  return ops.filter((o) => o.board === board).length;
}
async function pendingOps(): Promise<OutboxOp[]> { return direct() ? [] : xyStore.allOps(); }

// realIds maps every temp id this device has synced to its real id.
async function realIds(): Promise<Record<number, number>> { return direct() ? {} : xyStore.allIdMap(); }

// A card's unsaved text is kept under its real id as soon as it has one.
async function getUnsaved(cardId: number): Promise<string | undefined> {
  return direct() ? undefined : xyStore.getUnsaved((await realIds())[cardId] ?? cardId);
}
async function putUnsaved(cardId: number, sealed: string | null): Promise<void> {
  if (!direct()) await xyStore.putUnsaved((await realIds())[cardId] ?? cardId, sealed);
}

// timelineFor returns the cached server timeline for a card merged with any
// pending (un-synced) events derived from the outbox, oldest→newest.
async function timelineFor(cardId: number | string): Promise<TimelineEvent[]> {
  if (direct()) return pageTimelines.get(String(cardId)) ?? [];
  const cached = (await xyStore.getTimeline(cardId)) || [];
  const ops = await xyStore.allOps();
  return cached.concat(pendingTimeline(ops, Number(cardId)));
}
async function cacheTimeline(cardId: number | string, events: TimelineEvent[]): Promise<void> {
  if (direct()) pageTimelines.set(String(cardId), events);
  else await xyStore.putTimeline(cardId, events);
}

// A local xy hands the timeline it just fetched back to the reader through
// this page's memory, and keeps no copy past the page.
const pageTimelines = new Map<string, TimelineEvent[]>();

// The mirror's other halves, the attachment bytes and the board list, which a
// local xy keeps nowhere but on its server.
const getAttachment: typeof xyStore.getAttachment = (id) => direct() ? Promise.resolve(undefined) : xyStore.getAttachment(id);
const putAttachment: typeof xyStore.putAttachment = (id, rec) => direct() ? Promise.resolve(id) : xyStore.putAttachment(id, rec);
const getBoardList: typeof xyStore.getBoardList = () => direct() ? Promise.resolve(undefined) : xyStore.getBoardList();
const putBoardList: typeof xyStore.putBoardList = (boards) => direct() ? Promise.resolve(0) : xyStore.putBoardList(boards);

// requireOnline gates actions the outbox can't queue (cross-board copy,
// exports, attachment bytes, board rename…): true when online; offline it
// shows `message` — in messageNode when given, else as an alert — and returns
// false. One gate, one reporting path, instead of per-call-site ritual.
function requireOnline(message: string, messageNode?: { textContent: string | null } | null): boolean {
  if (isOnline()) return true;
  if (messageNode) messageNode.textContent = message;
  else alert(message);
  return false;
}

// ---- lifecycle ----

let started = false;
function start(): void {
  if (started || typeof window === "undefined" || direct()) return;
  started = true;
  window.addEventListener("online", () => { emit(); flush(); });
  window.addEventListener("offline", () => emit());
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") void flush(); });
  pendingCount().then(emit);
  flush();
}

export const xySync = {
  mutate, flush, start,
  isOnline, requireOnline, status, onStatus, onBoardSynced,
  saveSnapshot, loadSnapshot, fetchSnapshot, pendingCount, pendingCountForBoard, pendingOps, rejectedOps, retryRejected, dropRejected, forgetBoard, entityKey, realIds, getUnsaved, putUnsaved,
  timelineFor, cacheTimeline,
  getAttachment, putAttachment, getBoardList, putBoardList,
  // pure helpers (exported for tests)
  _substituteValue: substituteValue, _substitutePath: substitutePath,
  _applyOpToSnapshot: applyOpToSnapshot, _pendingTimeline: pendingTimeline,
  OfflineError,
};
