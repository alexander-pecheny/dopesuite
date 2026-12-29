import S from "./i18nstrings.js";

// store.ts — xy's offline persistence layer (IndexedDB). Mirrors board
// ciphertext snapshots, the board list, per-card timelines and attachment bytes
// so a board can be opened and edited with no network, plus an ordered mutation
// **outbox** and the temp-id ↔ real-id map the sync engine (sync.ts) replays on
// reconnect. Everything stored here is the same bytes the server holds — ciphertext
// envelopes from crypto.ts, plus plaintext board names (the one un-encrypted field);
// no encrypted *content* is persisted in the clear.
//
// This module owns one IndexedDB database ("xy-offline"); crypto.ts owns a
// separate one ("xy-keys") for the cached data keys.

// ---- persisted record shapes ----

// The JSON body a queued mutation carries. Only the fields the sync engine
// itself inspects are named; anything else rides along untouched.
export interface OpBody {
  type?: string;
  title?: string;
  rank?: string;
  kind?: string;
  description?: string;
  handout_meta?: string;
  alias?: string;
  seen?: string;
  list_id?: number | null;
  group_id?: number | null;
  name?: string;
  color?: string;
  labels?: Array<{ label_id: number; session_id?: number | null }>;
  session_ids?: number[];
  payload?: string;
  reply_to_id?: number | null;
  desc_event?: string;
  events?: Array<{ type: string; payload: string }>;
  meta?: string;
  rating_token?: string;
  settings?: string;
  value?: string;
  [key: string]: unknown;
}

// A queued mutation op. board.js supplies {kind, method, path, body, board,
// mint}; enqueue stamps tempId/ts, and IndexedDB assigns seq on add.
export interface OutboxOp {
  kind: string;
  method: string;
  path: string;
  body?: OpBody | null;
  board?: number;
  mint?: boolean;
  tempId?: number;
  ts?: string;
  seq?: number;
  rejected?: Rejection;
}

// Why the server refused a queued op. The op stays in the outbox with this set,
// is skipped by every sync, and waits for the person to decide. status is null
// when the op was never sent, because the create it depends on was refused.
export interface Rejection {
  status: number | null;
  error: string;
  at: string;
}

// An op read back from the outbox always carries its autoIncrement key.
export type StoredOp = OutboxOp & { seq: number };

// Board snapshot (GET /api/boards/{id} shape), typed as far as the sync engine
// manipulates it; the rest of the payload rides through the index signature.
export interface SnapshotList {
  id: number;
  type?: string;
  title?: string;
  rank?: string;
  [key: string]: unknown;
}
export interface SnapshotCard {
  id: number;
  list_id?: number;
  kind?: string;
  description?: string;
  rank?: string;
  handout_meta?: string | null;
  alias?: string | null;
  seen?: string | null;
  [key: string]: unknown;
}
export interface SnapshotLabel {
  id: number;
  name?: string;
  color?: string;
  [key: string]: unknown;
}

// One label ASSIGNMENT in the mirror — see unlock.ts#CardLabel. session_id null
// = the author's own view, set = the testers' at that sitting.
export interface SnapshotCardLabel {
  card_id: number;
  label_id: number;
  session_id?: number | null;
}

// One Playing in the mirror — same flat shape as the assignment above.
export interface SnapshotPlaying {
  card_id: number;
  session_id: number;
}
export interface BoardSnapshot {
  name?: string;
  lists?: SnapshotList[];
  groups?: Array<{ id: number; name: string; comment_first?: boolean }>;
  cards?: SnapshotCard[];
  labels?: SnapshotLabel[];
  card_labels?: SnapshotCardLabel[];
  card_sessions?: SnapshotPlaying[];
  [key: string]: unknown;
}

// Timeline event DTO (server shape; sync.ts synthesizes negative-id ones for
// pending ops).
export interface TimelineEvent {
  id: number;
  type: string;
  author_user_id: number | null;
  // The author's name as the server knows it, mirrored offline with the rest of
  // the event so a cached timeline names its authors too (timeline.ts#eventAuthor).
  author_username?: string | null;
  created_at: string;
  reply_to_id?: number | null;
  payload?: string;
  [key: string]: unknown;
}

export interface AttachmentRecord {
  mime?: string;
  rev?: number;
  bytes: Uint8Array<ArrayBuffer>;
}

// TgTarget is where a board was last published: the channel the person typed,
// and the id Telegram turned it into.
export interface TgTarget {
  channel: string;
  channelId?: string;
}

const DB_NAME = "xy-offline";
// v3: field names lost their _enc suffix (server schema v29); see LEGACY_NAMES.
const DB_VERSION = 3;

// LEGACY_NAMES maps the field names from before server schema v29 to the
// current ones. The outbox may hold writes queued under the old names, and the
// mirror holds snapshots and timelines read under them.
const LEGACY_NAMES: Record<string, string> = {
  description_enc: "description", handout_meta_enc: "handout_meta", alias_enc: "alias", seen_enc: "seen",
  title_enc: "title", name_enc: "name", color_enc: "color", payload_enc: "payload", filename_enc: "filename",
  meta_enc: "meta", names_enc: "names", event_payload_enc: "event_payload", desc_event_enc: "desc_event",
};

// renameLegacyFields returns a copy of v with every old field name, at any
// depth, replaced by its new one. Where both are present the new name wins.
export function renameLegacyFields<T>(v: T): T {
  if (Array.isArray(v)) return v.map(renameLegacyFields) as T;
  if (!v || typeof v !== "object" || ArrayBuffer.isView(v)) return v;
  const out: Record<string, unknown> = {};
  const entries = Object.entries(v as Record<string, unknown>);
  for (const [k, x] of entries) if (!(k in LEGACY_NAMES)) out[k] = renameLegacyFields(x);
  for (const [k, x] of entries) {
    const name = LEGACY_NAMES[k];
    if (name && !(name in out)) out[name] = renameLegacyFields(x);
  }
  return out as T;
}

// The stores whose records carry wire field names. Rewritten, not dropped:
// a board with queued edits must still open offline from its mirror.
const RENAMED_STORES = ["outbox", "snapshots", "timeline", "boardlist"];

function renameStoredFields(t: IDBTransaction): void {
  for (const name of RENAMED_STORES) {
    const cursor = t.objectStore(name).openCursor();
    cursor.onsuccess = () => {
      const c = cursor.result;
      if (!c) return;
      c.update(renameLegacyFields(c.value));
      c.continue();
    };
  }
}

// Object stores:
//   snapshots  key=boardId(number)   → board snapshot (GET /api/boards/{id} shape)
//   boardlist  key="boards"          → array of board summaries (GET /api/boards)
//   timeline   key=cardId(number)    → array of timeline event DTOs (ciphertext)
//   attachments key=attId(number)    → { mime, bytes:Uint8Array, rev }
//   outbox     keyPath="seq" auto    → queued mutation op
//   idmap      key=tempId(number<0)  → realId(number)
//   meta       key=string            → scalar (tempCounter, the telegram target…),
//                                       and "base:<boardId>" → a snapshot's delta base
//   searchindex key=boardId(number)  → one board's Search Index, PLAINTEXT (ADR-0008)
const STORES = ["snapshots", "boardlist", "timeline", "attachments", "outbox", "idmap", "meta", "searchindex"];

let dbPromise: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (ev?: IDBVersionChangeEvent) => {
      const d = req.result;
      for (const name of STORES) {
        if (d.objectStoreNames.contains(name)) continue;
        if (name === "outbox") d.createObjectStore(name, { keyPath: "seq", autoIncrement: true });
        else d.createObjectStore(name);
      }
      const old = ev?.oldVersion ?? 0;
      if (old > 0 && old < 3 && req.transaction) renameStoredFields(req.transaction);
    };
    // A version bump only upgrades once every other tab has let go. Without
    // these two the app hangs on the second tab of an older build: the open
    // blocks and neither handler below ever fires. onversionchange makes THIS
    // tab step aside for a newer one; onblocked says so rather than waiting
    // forever, since a rejected promise surfaces as an error the reader can act
    // on and a pending one looks like a spinner that never ends.
    req.onblocked = () => reject(new Error(S.chrome.store.upgradeBlocked()));
    req.onsuccess = () => {
      req.result.onversionchange = () => { req.result.close(); dbPromise = null; };
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

// tx runs fn(store) inside a transaction and resolves with fn's return value
// once the transaction completes.
async function tx<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => T | Promise<T>,
): Promise<T> {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(storeName, mode);
    const store = t.objectStore(storeName);
    let result!: T;
    Promise.resolve(fn(store)).then((r) => { result = r; }).catch(reject);
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

// req wraps an IDBRequest as a promise (for use inside a tx fn).
function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

// ---- snapshots ----
const getSnapshot = (boardId: number | string): Promise<BoardSnapshot | undefined> =>
  tx("snapshots", "readonly", (s) => req<BoardSnapshot | undefined>(s.get(Number(boardId))));
const putSnapshot = (boardId: number | string, snap: BoardSnapshot): Promise<IDBValidKey> =>
  tx("snapshots", "readwrite", (s) => req(s.put(snap, Number(boardId))));
const deleteSnapshot = (boardId: number | string): Promise<undefined> =>
  tx("snapshots", "readwrite", (s) => req(s.delete(Number(boardId))));
// The base is the last snapshot exactly as the server sent it, which a delta
// is merged onto (snapdelta.ts). It lives apart from the snapshot above,
// because that one also carries the edits still waiting in the outbox.
const baseKey = (boardId: number | string): string => "base:" + Number(boardId);
const getSnapshotBase = (boardId: number | string): Promise<BoardSnapshot | undefined> =>
  tx("meta", "readonly", (s) => req<BoardSnapshot | undefined>(s.get(baseKey(boardId))));
const putSnapshotBase = (boardId: number | string, snap: BoardSnapshot): Promise<IDBValidKey> =>
  tx("meta", "readwrite", (s) => req(s.put(snap, baseKey(boardId))));
const deleteSnapshotBase = (boardId: number | string): Promise<undefined> =>
  tx("meta", "readwrite", (s) => req(s.delete(baseKey(boardId))));

// ---- search index (PLAINTEXT — see searchindex.ts and ADR-0008) ----
const getIndex = (boardId: number | string): Promise<unknown | undefined> =>
  tx("searchindex", "readonly", (s) => req<unknown>(s.get(Number(boardId))));
const putIndex = (boardId: number | string, idx: unknown): Promise<IDBValidKey> =>
  tx("searchindex", "readwrite", (s) => req(s.put(idx, Number(boardId))));
const deleteIndex = (boardId: number | string): Promise<undefined> =>
  tx("searchindex", "readwrite", (s) => req(s.delete(Number(boardId))));
const allIndexes = (): Promise<Array<{ board: number; index: unknown }>> =>
  tx("searchindex", "readonly", async (s) => {
    const keys = await req(s.getAllKeys());
    const vals = await req<unknown[]>(s.getAll());
    return keys.map((k, i) => ({ board: Number(k), index: vals[i] }));
  });

// ---- board list ----
const getBoardList = (): Promise<unknown[] | undefined> =>
  tx("boardlist", "readonly", (s) => req<unknown[] | undefined>(s.get("boards")));
const putBoardList = (boards: unknown[]): Promise<IDBValidKey> =>
  tx("boardlist", "readwrite", (s) => req(s.put(boards, "boards")));

// ---- timeline ----
const getTimeline = (cardId: number | string): Promise<TimelineEvent[] | undefined> =>
  tx("timeline", "readonly", (s) => req<TimelineEvent[] | undefined>(s.get(Number(cardId))));
const putTimeline = (cardId: number | string, events: TimelineEvent[]): Promise<IDBValidKey> =>
  tx("timeline", "readwrite", (s) => req(s.put(events, Number(cardId))));

// ---- attachments (cached bytes for offline read) ----
const getAttachment = (attId: number | string): Promise<AttachmentRecord | undefined> =>
  tx("attachments", "readonly", (s) => req<AttachmentRecord | undefined>(s.get(Number(attId))));
const putAttachment = (attId: number | string, rec: AttachmentRecord): Promise<IDBValidKey> =>
  tx("attachments", "readwrite", (s) => req(s.put(rec, Number(attId))));

// ---- outbox ----
function addOp(op: OutboxOp): Promise<IDBValidKey> {
  return tx("outbox", "readwrite", (s) => req(s.add(op)));
}
function storedOps(): Promise<StoredOp[]> {
  return tx("outbox", "readonly", (s) => req<StoredOp[]>(s.getAll())); // sorted by seq (the key)
}
const allOps = async (): Promise<StoredOp[]> => (await storedOps()).filter((o) => !o.rejected);
const rejectedOps = async (): Promise<StoredOp[]> => (await storedOps()).filter((o) => o.rejected);
function deleteOp(seq: number): Promise<undefined> {
  return tx("outbox", "readwrite", (s) => req(s.delete(seq)));
}
function putOp(op: StoredOp): Promise<IDBValidKey> {
  return tx("outbox", "readwrite", (s) => req(s.put(op)));
}
async function countOps(): Promise<number> {
  return (await allOps()).length;
}

// ---- idmap (temp → real) ----
const putIdMap = (tempId: number, realId: number): Promise<IDBValidKey> =>
  tx("idmap", "readwrite", (s) => req(s.put(Number(realId), Number(tempId))));
const allIdMap = (): Promise<Record<number, number>> =>
  tx("idmap", "readonly", async (s) => {
    const keys = await req(s.getAllKeys());
    const vals = await req<number[]>(s.getAll());
    const m: Record<number, number> = {};
    for (let i = 0; i < keys.length; i++) m[keys[i] as number] = vals[i];
    return m;
  });

// ---- members (plaintext roster, per board) ----
// Cached so an offline card open still resolves author names and @-mentions;
// membership is server-visible metadata, so caching it leaks nothing new.
const getMembers = (boardId: number | string): Promise<unknown[] | undefined> =>
  tx("meta", "readonly", (s) => req<unknown[] | undefined>(s.get("members:" + Number(boardId))));
const putMembers = (boardId: number | string, members: unknown[]): Promise<IDBValidKey> =>
  tx("meta", "readwrite", (s) => req(s.put(members, "members:" + Number(boardId))));

// ---- unsaved card text (one envelope per card, see unsavedtext.ts) ----
const unsavedKey = (cardId: number): string => "unsaved:" + cardId;
const getUnsaved = (cardId: number): Promise<string | undefined> =>
  tx("meta", "readonly", (s) => req<string | undefined>(s.get(unsavedKey(cardId))));
const putUnsaved = (cardId: number, sealed: string | null): Promise<unknown> =>
  tx("meta", "readwrite", async (s): Promise<unknown> =>
    sealed ? req(s.put(sealed, unsavedKey(cardId))) : req(s.delete(unsavedKey(cardId))));

// ---- telegram publishing (per device) ----
// The bot is one per device and the target is one per board, so they are two
// keys rather than one record: a person publishes several packages through the
// same bot, into a channel each. Both are what the modal fills in, and the ids
// come back resolved so the next export skips the conversation.
const getTgBot = (): Promise<string | undefined> =>
  tx("meta", "readonly", (s) => req<string | undefined>(s.get("tg:bot")));
const putTgBot = (token: string): Promise<IDBValidKey> =>
  tx("meta", "readwrite", (s) => req(s.put(token, "tg:bot")));
const getTgTarget = (boardId: number | string): Promise<TgTarget | undefined> =>
  tx("meta", "readonly", (s) => req<TgTarget | undefined>(s.get("tg:" + Number(boardId))));
const putTgTarget = (boardId: number | string, target: TgTarget): Promise<IDBValidKey> =>
  tx("meta", "readwrite", (s) => req(s.put(target, "tg:" + Number(boardId))));

// ---- meta / temp-id counter ----
async function nextTempId(): Promise<number> {
  return tx("meta", "readwrite", async (s) => {
    const cur = (await req<number | undefined>(s.get("tempCounter"))) || 0;
    const next = cur - 1; // temp ids are negative, descending
    await req(s.put(next, "tempCounter"));
    return next;
  });
}

export const xyStore = {
  getSnapshot, putSnapshot, deleteSnapshot,
  getSnapshotBase, putSnapshotBase, deleteSnapshotBase,
  getBoardList, putBoardList,
  getIndex, putIndex, deleteIndex, allIndexes,
  getTimeline, putTimeline,
  getMembers, putMembers,
  getUnsaved, putUnsaved,
  getTgBot, putTgBot, getTgTarget, putTgTarget,
  getAttachment, putAttachment,
  addOp, allOps, rejectedOps, deleteOp, putOp, countOps,
  putIdMap, allIdMap,
  nextTempId, renameLegacyFields,
};
