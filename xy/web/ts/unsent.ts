// unsent.ts — the ☰ panel of edits the server refused when they were synced.
// Each entry is one card, list or label with everything refused for it. They
// are kept on this device, encrypted, until the person sends or deletes them.
import S from "./i18nstrings.js";
import { isAppeals } from "./appealspanel.js";
import { xyApp } from "./app.js";
import { forListType } from "./chgk/cardkind.js";
import { xyCrypto } from "./crypto.js";
import type { DataKey } from "./crypto.js";
import { byRank } from "./dragrank.js";
import { openPayload, sealPayload } from "./eventpayload.js";
import type { Board, BoardPanel, PanelShell } from "./panels.js";
import { xyRank } from "./rank.js";
import type { OpBody, Rejection, StoredOp } from "./store.js";
import { xySync } from "./sync.js";
import { createUnsavedText, type UnsavedText } from "./unsavedtext.js";

const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_TOO_LARGE = 413;

const { deriveTitle, el, errMsg } = xyApp;

export interface UnsentEntry {
  what: "cards" | "lists" | "labels" | "sessions" | "board";
  id: number;
  ops: StoredOp[];
  // Every field the ops set, the last write winning.
  fields: OpBody;
}

const CREATES: Record<string, UnsentEntry["what"]> = {
  createCard: "cards", createList: "lists", createLabel: "labels", createSession: "sessions",
};

// groupUnsent folds refused ops into one entry per thing they are about.
export function groupUnsent(ops: StoredOp[]): UnsentEntry[] {
  const out = new Map<string, UnsentEntry>();
  for (const op of ops) {
    const key = xySync.entityKey(op);
    const m = /^\/api\/(cards|lists|labels|sessions)\/(-?\d+)/.exec(op.path);
    const entry = out.get(key) ?? {
      what: CREATES[op.kind] ?? (m ? m[1] as UnsentEntry["what"] : "board"),
      id: op.tempId ?? Number(m?.[2] ?? 0), ops: [], fields: {},
    };
    entry.ops.push(op);
    if (op.kind !== "comment") Object.assign(entry.fields, op.body);
    out.set(key, entry);
  }
  return [...out.values()];
}

function reasonText(r: Rejection): string {
  if (r.status === null) return S.board.unsent.reasonParent();
  if (r.status === HTTP_NOT_FOUND) return S.board.unsent.reasonGone();
  if (r.status === HTTP_FORBIDDEN) return S.board.unsent.reasonForbidden();
  if (r.status === HTTP_TOO_LARGE) return S.board.unsent.reasonTooLarge();
  return S.board.unsent.reasonOther(r.error);
}

function nameOf(e: UnsentEntry): string {
  switch (e.what) {
    case "cards": return e.id < 0 ? S.board.unsent.newCard() : S.board.unsent.card();
    case "lists": return S.board.unsent.list();
    case "labels": return S.board.unsent.label();
    case "sessions": return S.board.unsent.session();
    case "board": return S.board.unsent.board();
  }
}

// changesOf names the changes that have no text to show.
function changesOf(e: UnsentEntry): string[] {
  const has = (...kinds: string[]): boolean => e.ops.some((o) => kinds.includes(o.kind));
  const f = e.fields;
  return [
    e.ops.some((o) => o.method === "DELETE") && S.board.unsent.changeDelete(),
    has("setCardLabels") && S.board.unsent.changeLabels(),
    has("setCardSessions") && S.board.unsent.changeSessions(),
    e.id > 0 && (f.rank != null || f.list_id != null) && S.board.unsent.changeMove(),
    (f.handout_meta != null || f.meta != null || f.settings != null || f.color != null) && S.board.unsent.changeSettings(),
  ].filter((x): x is string => !!x);
}

// textOf decrypts what a person typed into the entry's things. Text typed into
// a card that is gone, and never saved, is newer than the refused edit.
export async function textOf(dk: DataKey, e: UnsentEntry, unsaved: UnsavedText | null): Promise<string> {
  const f = e.fields;
  const sealed = [f.title, f.name, f.alias, unsaved ? null : f.description];
  const parts = (await Promise.all(sealed.map((x) => (x ? xyCrypto.decField(dk, x) : "")))).concat(unsaved?.desc ?? "");
  for (const op of e.ops) {
    if (op.kind !== "comment" && op.kind !== "addSessionNote") continue;
    const p = await openPayload(dk, "comment", op.body?.payload);
    if (p.kind === "comment") parts.push(S.board.unsent.comment(p.text));
  }
  return parts.filter((x) => x.trim()).join("\n\n");
}

// recreateCard makes the entry's card again at the end of a list, then repeats
// the rest of its edits on the new card. Each edit leaves the refused ones as
// soon as it is sent, so a failure half way loses nothing.
export async function recreateCard(board: Board, e: UnsentEntry, listId: number, unsaved: UnsavedText | null): Promise<void> {
  const { description, handout_meta, alias, seen, kind } = e.fields;
  const list = board.state.lists.find((l) => l.id === listId);
  const last = board.cardsOf(listId).slice(-1)[0];
  const text = unsaved ? await xyCrypto.encField(board.dk(), unsaved.desc) : description;
  const res = await board.verbs.create("createCard", `/api/lists/${listId}/cards`, {
    description: text, kind: kind ?? forListType(list?.type), rank: xyRank.keyBetween(last?.rank ?? null, null),
    ...(handout_meta ? { handout_meta } : {}), ...(alias ? { alias } : {}), ...(seen ? { seen } : {}),
  });
  const rest = e.ops.filter((o) => ["setCardLabels", "setCardSessions", "comment"].includes(o.kind));
  await xySync.dropRejected(e.ops.filter((o) => !rest.includes(o)).map((o) => o.seq));
  if (unsaved) await xySync.putUnsaved(e.id, null);
  const session = (id: number | null | undefined): boolean => id == null || board.state.sessions.some((s) => s.id === id);
  for (const op of rest) {
    const body: OpBody = { ...op.body };
    if (op.kind === "comment") {
      const p = await openPayload(board.dk(), "comment", body.payload);
      // Pictures and replies point at what stayed with the old card.
      if (p.kind === "comment") body.payload = await sealPayload(board.dk(), "comment", { text: p.text, images: [] });
      delete body.reply_to_id;
      await board.verbs.post(op.kind, `/api/cards/${res.id}/comments`, body);
    } else if (op.kind === "setCardLabels") {
      body.labels = body.labels?.filter((a) => session(a.session_id) && board.state.labels.some((l) => l.id === a.label_id));
      await board.verbs.put(op.kind, `/api/cards/${res.id}/labels`, body);
    } else {
      body.session_ids = body.session_ids?.filter(session);
      await board.verbs.put(op.kind, `/api/cards/${res.id}/sessions`, body);
    }
    await xySync.dropRejected([op.seq]);
  }
}

export interface UnsentDeps {
  copyPlain(text: string): Promise<void>;
  refreshMenu(): void;
}

export function createUnsentPanel(board: Board, shell: PanelShell, deps: UnsentDeps): BoardPanel {
  const body = el("div", { class: "u-col u-gap-sm" });
  const unsavedText = createUnsavedText(() => board.dk());
  let isOpen = false;
  let draws = 0;
  let count = 0;
  let login = false;

  const button = (text: string, run: () => Promise<unknown>, cls = "btn btn-ghost btn-small"): HTMLElement => {
    const b = el("button", { class: cls, type: "button", text }) as HTMLButtonElement;
    b.addEventListener("click", () => {
      b.disabled = true;
      shell.message("");
      run().catch((err: unknown) => shell.message(errMsg(err))).finally(() => { b.disabled = false; });
    });
    return b;
  };

  function recreateRow(e: UnsentEntry, unsaved: UnsavedText | null): HTMLElement {
    const lists = [...board.state.lists].filter((l) => !isAppeals(l)).sort(byRank);
    const pick = el("select", { class: "input u-grow", "aria-label": S.board.fields.list() },
      ...lists.map((l) => el("option", { value: l.id, text: l.title }))) as HTMLSelectElement;
    const from = e.ops.find((o) => o.kind === "createCard")?.path.split("/")[3];
    pick.value = String(lists.find((l) => String(l.id) === from)?.id ?? lists[0].id);
    return el("div", { class: "u-row u-gap-sm u-align-center" }, pick, button(S.board.unsent.recreate(), async () => {
      try { await recreateCard(board, e, Number(pick.value), unsaved); }
      finally { await board.reload(); await draw(); }
      shell.message(S.board.unsent.recreated());
    }));
  }

  async function row(e: UnsentEntry): Promise<HTMLElement> {
    const seqs = e.ops.map((o) => o.seq);
    const refusal = e.ops[0].rejected as Rejection;
    const card = e.what === "cards" ? board.state.cards.find((c) => c.id === e.id) : undefined;
    const unsaved = e.what === "cards" && !card ? await unsavedText.read(e.id) : null;
    const text = await textOf(board.dk(), e, unsaved).catch(() => S.board.unsent.unreadable());
    const changes = changesOf(e);
    const lost = e.what === "cards" && !card && (unsaved || e.fields.description);
    return el("div", { class: "invite-row" }, el("div", { class: "u-col u-gap-sm" },
      el("div", { class: "invite-head" },
        el("span", { class: "invite-label", text: card ? `${nameOf(e)} · ${deriveTitle(card.desc)}` : nameOf(e) }),
        el("span", { class: "invite-facts", text: new Date(refusal.at).toLocaleString("ru-RU") })),
      el("div", { class: "hint hint-danger", text: reasonText(refusal) }),
      text ? el("div", { class: "tl-comment", text }) : null,
      changes.length ? el("div", { class: "hint", text: S.board.unsent.changes(changes.join(", ")) }) : null,
      lost && board.state.lists.some((l) => !isAppeals(l)) ? recreateRow(e, unsaved) : null,
      el("div", { class: "invite-actions" },
        text ? button(S.board.actions.copyText(), () => deps.copyPlain(text)) : null,
        button(S.board.unsent.retry(), async () => {
          if (!xySync.requireOnline(S.board.unsent.offline())) return;
          await xySync.retryRejected(seqs);
        }),
        button(S.board.unsent.delete(), async () => {
          if (!confirm(S.board.unsent.confirmDelete())) return;
          if (unsaved) unsavedText.drop(e.id);
          await xySync.dropRejected(seqs);
        }))));
  }

  async function draw(): Promise<void> {
    const mine = ++draws;
    const rows = await Promise.all(groupUnsent(await xySync.rejectedOps(board.id)).map(row));
    if (mine !== draws) return;
    if (login) {
      rows.unshift(el("div", { class: "u-row u-gap-sm u-align-center" },
        el("p", { class: "hint u-grow", text: S.board.unsent.login(String(xySync.status().pending)) }),
        el("a", { class: "btn btn-primary", href: `/login?next=/board/${board.id}`, text: S.board.unsent.loginButton() })));
    }
    body.replaceChildren(...(rows.length ? rows : [el("p", { class: "hint", text: S.board.unsent.empty() })]));
  }

  xySync.onStatus((st) => {
    const n = st.rejected[board.id] ?? 0;
    const out = st.blocked === "login";
    if (n === count && out === login) return;
    count = n;
    login = out;
    deps.refreshMenu();
    if (isOpen) void draw();
  });

  return {
    id: "unsent", menu: "board", icon: "cloud-upload", title: S.board.unsent.title(),
    label: () => count ? S.board.unsent.menu(String(count)) : S.board.unsent.title(),
    offered: () => count > 0 || login,
    open() {
      isOpen = true;
      void draw().catch((err: unknown) => shell.message(errMsg(err)));
      shell.open({ icon: "cloud-upload", title: S.board.unsent.title(), body, onClose: () => { isOpen = false; } });
    },
  };
}
