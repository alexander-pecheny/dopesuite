// addlist.ts — the add-list entry in a list's ⋯ menu: a new list placed right
// after (or before) this one, so a board with many lists needs no trip to the
// add-list column at the far end and a drag back. createList is the one create
// step, shared with that column.

import S from "./i18nstrings.js";
import { xyApp } from "./app.js";
import { xyCrypto } from "./crypto.js";
import { xyRank } from "./rank.js";
import { byRank } from "./dragrank.js";
import { unitsOf } from "./listsmanage.js";
import { modal } from "./modal.js";
import type { Board, ListPanel } from "./panels.js";
import { type BoardList, listType } from "./unlock.js";

const { byId, errMsg } = xyApp;
const { keyBetween } = xyRank;

// createList encrypts the title, creates the list (offline-capable via the sync
// outbox) and adds it to the board's state. The caller renders.
export async function createList(board: Board, title: string, type: string, rank: string, meta?: string): Promise<BoardList> {
  const sealedTitle = await xyCrypto.encField(board.dk(), title);
  const body = { title: sealedTitle, rank, type, ...(meta ? { meta: await xyCrypto.encField(board.dk(), meta) } : {}) };
  const res = await board.verbs.create("createList", `/api/boards/${board.id}/lists`, body);
  const list: BoardList = { id: res.id as number, type, rank, groupId: null, title, commentFirst: false, meta: meta ?? null };
  board.state.lists.push(list);
  return list;
}

// slotNextTo is the ranks a new ungrouped list beside `anchor` goes between.
// A list in a group is passed by the whole group, before or after it, because
// a group's members stay consecutive. Null when the anchor is gone.
export function slotNextTo(lists: readonly BoardList[], anchor: BoardList, before: boolean): { prev: string | null; next: string | null } | null {
  const units = unitsOf([...lists].sort(byRank));
  const i = units.findIndex((u) => u.lists.some((l) => l.id === anchor.id));
  if (i < 0) return null;
  const lo = before ? units[i - 1] : units[i];
  const hi = before ? units[i] : units[i + 1];
  return { prev: lo ? lo.lists[lo.lists.length - 1].rank : null, next: hi ? hi.lists[0].rank : null };
}

// rankNextTo is the rank of a new ungrouped list beside `anchor` (slotNextTo).
function rankNextTo(lists: readonly BoardList[], anchor: BoardList, before: boolean): string | null {
  const slot = slotNextTo(lists, anchor, before);
  if (!slot) return null;
  const { prev, next } = slot;
  // Two lists can share a rank (two clients appending at once), and keyBetween
  // refuses an empty gap; then the new list goes right after `prev`.
  try { return keyBetween(prev, next); } catch { return keyBetween(prev, null); }
}

// An appeals list is not made here: its settings come first (appealspanel.ts),
// so `appeals` takes the name and the rank over.
export function createAddListPanel(board: Board, appeals: (title: string, rank: string) => void): ListPanel {
  const addListModal = modal("addList");
  const form = byId<HTMLFormElement>("addListForm");
  const nameInput = byId<HTMLInputElement>("addListName");
  const typeSelect = byId<HTMLSelectElement>("addListType");
  let anchor: BoardList | null = null;

  function open(list: BoardList): void {
    anchor = list;
    nameInput.value = "";
    typeSelect.value = listType(list);
    byId<HTMLInputElement>("addListAfter").checked = true;
    addListModal.open({ onClose: () => { anchor = null; } });
    nameInput.focus();
  }

  async function save(title: string, rank: string): Promise<void> {
    form.inert = true; // a second Enter would make a second list
    board.setStatus("saving");
    try {
      await createList(board, title, typeSelect.value, rank);
      board.setStatus("saved");
      addListModal.close();
      board.render();
    } catch (err) {
      board.setStatus("error");
      addListModal.message(S.board.list.addFailed(errMsg(err)));
    } finally { form.inert = false; }
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const list = anchor;
    const title = nameInput.value.trim();
    if (!list || !title || form.inert) return;
    const rank = rankNextTo(board.state.lists, list, byId<HTMLInputElement>("addListBefore").checked);
    if (rank == null) { addListModal.close(); return; }
    if (typeSelect.value === "appeals") { addListModal.close(); appeals(title, rank); return; }
    await save(title, rank);
  });

  return { id: "add-list", menu: "list", icon: "list-plus", label: S.board.list.addLabel(), open: (s) => open(s.list) };
}
