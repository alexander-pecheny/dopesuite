// movelist.ts — "Move list…" and "Clone list". Within the board a move is a
// plain re-rank; a copy to another board, a move there, and a clone right after
// the list itself go out as a Bundle and back in through applyBundle
// (ADR-0014), so a list that travels carries what an exported one carries:
// cards, labels, playings, comments, edit history and attachments. The dialog
// copies only to another board: a copy on this one is the clone, which needs
// no dialog. The destination board is chosen by its (decrypted) name and the
// insertion position among its lists is selectable.

import S from "./i18nstrings.js";
import { xyApp } from "./app.js";
import { xyCrypto } from "./crypto.js";
import { xySync } from "./sync.js";
import { rankForSlot, slotBounds } from "./dragrank.js";
import { modal } from "./modal.js";
import type { MoveCtx } from "./carddetail.js";
import type { Transfer } from "./transfer.js";
import { buildBundle } from "./bundleexport.js";
import { applyBundle } from "./bundleapply.js";
import type { Board, ListPanel } from "./panels.js";
import type { BoardList } from "./unlock.js";
import { slotNextTo } from "./addlist.js";

// How long the "moved"/"copied" note stays up before the modal closes itself.
const CLOSE_AFTER_SUCCESS_MS = 700;

const { fetchJSON, jdelete, el, byId, errMsg } = xyApp;

interface MoveBoardItem { id: number; name?: string }

// landList copies `src` onto the board `ctx` describes, between the ranks
// `prev` and `next`, under `title` when one is given.
async function landList(board: Board, src: BoardList, ctx: MoveCtx, prev: string | null, next: string | null, log: (line: string) => void, title?: string): Promise<void> {
  const { bundle, bytesOf } = await buildBundle(board, [src.id], log);
  if (title !== undefined) for (const l of bundle.lists) l.title = title;
  const result = await applyBundle(bundle, {
    boardId: ctx.boardId,
    dk: ctx.boardId === board.id ? board.dk() : ctx.dk,
    append: {
      labels: ctx.labels.map((l) => ({ id: l.id, name: l.name, color: l.color })),
      sessions: ctx.sessions.map((x) => ({ id: x.id, meta: x.meta })),
      fontHashes: ctx.fontHashes,
      lastRank: prev,
      nextRank: next,
      sourceName: board.state.name,
    },
  }, bytesOf, log);
  if (result.failed) throw new Error(result.units.find((u) => u.error)!.error);
}

// createCloneListPanel: "Clone list", a copy of the list right after it (past
// its whole group, which the copy does not join) named "<title> (copy)".
export function createCloneListPanel(board: Board, transfer: Pick<Transfer, "loadMoveBoard">): ListPanel {
  let busy = false;
  async function clone(src: BoardList): Promise<void> {
    if (busy || !xySync.requireOnline(S.board.movelist.cloneOffline())) return;
    const slot = slotNextTo(board.state.lists, src, false);
    if (!slot) return;
    busy = true;
    board.setStatus("saving");
    try {
      const ctx = await transfer.loadMoveBoard(board.id);
      await landList(board, src, ctx, slot.prev, slot.next, () => {}, S.board.movelist.cloneTitle(src.title));
      await board.reload();
      board.render();
      board.setStatus("saved");
    } catch (err) {
      board.setStatus("error");
      alert(S.board.movelist.cloneFailed(errMsg(err)));
    } finally { busy = false; }
  }
  return {
    id: "clone-list", menu: "list", icon: "copy",
    label: S.board.movelist.cloneLabel(),
    open: (scope) => { void clone(scope.list); },
  };
}

export function createMoveListPanel(board: Board, transfer: Pick<Transfer, "loadMoveBoard">): ListPanel {

  let listMoveSrc: BoardList | null = null;  // the list being moved/copied
  let listMoveCtx: MoveCtx | null = null;  // destination board ctx (from loadMoveBoard)
  let busy = false;  // a copy or move is under way

  const moveListModal = modal("moveList");

  function openMoveList(list: BoardList): void {
    listMoveSrc = list;
    moveListModal.open();
    void populateMoveListBoards();
  }

  // populateMoveListBoards fills the board <select> with decrypted board names
  // (current board first/default), then loads the chosen board's list positions.
  async function populateMoveListBoards(): Promise<void> {
    const sel = byId<HTMLSelectElement>("moveListBoard");
    sel.replaceChildren();
    let boards: MoveBoardItem[] = [];
    try { boards = (await fetchJSON("/api/boards")) as MoveBoardItem[]; } catch (_) {}
    if (!boards.some((b) => b.id === board.id)) boards.unshift({ id: board.id });
    for (const b of boards) {
      let label = S.board.transfer.boardNumber(String(b.id));
      if (b.id === board.id) label = (board.state.name || label) + S.board.transfer.thisBoard();
      else label = b.name || label; // plaintext name, no key needed
      sel.append(el("option", { value: b.id, text: label }));
    }
    sel.value = String(board.id);
    await onMoveListBoardChange();
  }

  // onMoveListBoardChange loads the destination board (prompting for its password
  // when it isn't unlocked — see loadMoveBoard->ensureDK) and rebuilds the position
  // <select> with one slot per existing list ("to the end" appends).
  async function onMoveListBoardChange(): Promise<void> {
    const posSel = byId<HTMLSelectElement>("moveListPos");
    const bid = Number(byId<HTMLSelectElement>("moveListBoard").value);
    listMoveCtx = null;
    syncButtons();
    posSel.replaceChildren(el("option", { value: "", text: S.board.movelist.loading() }));
    try { listMoveCtx = await transfer.loadMoveBoard(bid); }
    catch (err) {
      listMoveCtx = null;
      posSel.replaceChildren(el("option", { value: "", text: errMsg(err) }));
      return;
    }
    const ctx = listMoveCtx, src = listMoveSrc;
    const lists = ctx.lists.filter((l) => !(ctx.boardId === board.id && src && l.id === src.id));
    posSel.replaceChildren(el("option", { value: "end", text: S.board.movelist.toEnd() }));
    for (let i = 1; i <= lists.length; i++) posSel.append(el("option", { value: String(i), text: S.board.movelist.position(String(i)) }));
    posSel.value = "end";
    syncButtons();
  }

  // syncButtons: both buttons wait for the destination and for a running
  // copy, and Copy is for another board only.
  function syncButtons(): void {
    const ready = listMoveCtx != null && !busy;
    byId<HTMLButtonElement>("moveListMoveBtn").disabled = !ready;
    byId<HTMLButtonElement>("moveListCopyBtn").disabled = !ready || listMoveCtx!.boardId === board.id;
  }

  async function doMoveListCopy(remove: boolean): Promise<void> {
    const src = listMoveSrc, ctx = listMoveCtx;
    if (!src || !ctx) return;
    // A cross-board copy re-encrypts every card, comment and attachment — seconds
    // during which the modal stays open; a second click used to start a second
    // copy and leave a duplicated list on the target board.
    if (busy || (!remove && ctx.boardId === board.id)) return;
    busy = true;
    syncButtons();
    try {
      await moveListCopyLocked(remove, src, ctx);
    } finally {
      busy = false;
      syncButtons();
    }
  }

  async function moveListCopyLocked(remove: boolean, src: BoardList, ctx: MoveCtx): Promise<void> {
    const targetBid = ctx.boardId;
    const sameBoard = targetBid === board.id;
    const msg = byId("moveListMessage");
    const slot = byId<HTMLSelectElement>("moveListPos").value;

    // A grouped list must stay consecutive with its group, so reordering it on the
    // same board goes through "Manage lists" (which moves the whole group as
    // a unit). Copying it, or moving it to another board, is still fine.
    if (sameBoard && remove && src.groupId != null) {
      msg.textContent = S.board.movelist.grouped();
      return;
    }

    // Same-board move is just a re-rank (no re-encryption needed).
    if (sameBoard && remove) {
      const rank = rankForSlot(ctx.lists, slot, src.id);
      src.rank = rank;
      board.setStatus("saving");
      try {
        await board.verbs.patch("patchList", `/api/lists/${src.id}`, { rank });
        board.setStatus("saved"); board.render(); moveListModal.close();
      } catch (err) { board.setStatus("error"); msg.textContent = errMsg(err); void board.reload(); }
      return;
    }

    // Anything that leaves the board carries every card's history and
    // attachments and is online-only; only the intra-board move above works offline.
    if (!xySync.requireOnline(S.board.movelist.offline(), msg)) return;
    msg.textContent = S.board.movelist.reencrypting();
    const log = (line: string): void => { msg.textContent = line; };
    try {
      // The list becomes a Bundle and lands through applyBundle, the one write
      // path a Transfer takes (ADR-0014) — the same code an archive arrives by.
      const bounds = slotBounds(ctx.lists, slot);
      await landList(board, src, ctx, bounds.prev, bounds.next, log);
      if (remove) {
        await jdelete(`/api/lists/${src.id}`);
        board.state.lists = board.state.lists.filter((l) => l.id !== src.id);
        board.state.cards = board.state.cards.filter((c) => c.listId !== src.id);
      }
      if (remove) await board.reload();
      board.render();
      msg.textContent = remove ? S.board.movelist.moved() : S.board.movelist.copied();
      setTimeout(moveListModal.close, CLOSE_AFTER_SUCCESS_MS);
    } catch (err) { msg.textContent = errMsg(err); }
  }

  byId("moveListBoard").addEventListener("change", () => { void onMoveListBoardChange(); });
  byId("moveListCopyBtn").addEventListener("click", () => { void doMoveListCopy(false); });
  byId("moveListMoveBtn").addEventListener("click", () => { void doMoveListCopy(true); });


  return {
    id: "move-list", menu: "list", icon: "arrow-left-right",
    label: S.board.movelist.menuLabel(),
    open: (scope) => openMoveList(scope.list),
  };
}
