// dragrank.ts — the drag/rank kernel lifted out of board.js: drag-position
// geometry (which sibling the dragged node lands before) and fractional-rank
// recompute for drops. The decisions are pure functions over rects and id
// lists; dragAfterIn/dragAfterInX are the only DOM-aware adapters.

import { xyRank } from "./rank.js";
import { DECIMAL_RADIX } from "./app.js";

const { keyBetween, nKeysBetween } = xyRank;

export interface Ranked { rank: string }
export interface RankedCard extends Ranked { id: number }

// byRank orders board entities by their fractional-index rank string.
export const byRank = (a: Ranked, b: Ranked): number =>
  a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0;

// boardOrder walks lists in board order and cards by rank within them — the
// order the reader sees, which a preview, an index or a bulk move must keep.
export function boardOrder<C extends Ranked & { listId: number }>(lists: ReadonlyArray<Ranked & { id: number }>, cards: ReadonlyArray<C>): C[] {
  const order = new Map([...lists].sort(byRank).map((l, i) => [l.id, i]));
  return [...cards].sort((a, b) => (order.get(a.listId) ?? 0) - (order.get(b.listId) ?? 0) || byRank(a, b));
}

export interface VExtent { top: number; height: number }
export interface HExtent { left: number; width: number }

// dragAfterIndex returns the index of the rect the dragged node should be
// inserted before, given the pointer's y (null = append at the end): the
// nearest rect whose midline is still below the pointer.
export function dragAfterIndex(rects: readonly VExtent[], y: number): number | null {
  let closest: number | null = null, closestOffset = -Infinity;
  rects.forEach((r, i) => {
    const offset = y - r.top - r.height / 2;
    if (offset < 0 && offset > closestOffset) { closestOffset = offset; closest = i; }
  });
  return closest;
}

// dragAfterIndexX is dragAfterIndex for a horizontal row of columns.
export function dragAfterIndexX(rects: readonly HExtent[], x: number): number | null {
  return dragAfterIndex(rects.map((r) => ({ top: r.left, height: r.width })), x);
}

// dragAfterIn returns which of `els` the dragged node should be inserted
// before, given the pointer's y (null = append at the end).
export function dragAfterIn(els: readonly Element[], y: number): Element | null {
  const i = dragAfterIndex(els.map((c) => c.getBoundingClientRect()), y);
  return i === null ? null : els[i];
}

// dragAfterInX is dragAfterIn for a horizontal row of columns.
export function dragAfterInX(els: readonly Element[], x: number): Element | null {
  const i = dragAfterIndexX(els.map((c) => c.getBoundingClientRect()), x);
  return i === null ? null : els[i];
}

// placeBlock puts a run of neighbours before `anchor` (null = at the end). A
// block already there is left alone: dragover asks for that dozens of times a
// second, and every insert lays the page out again.
export function placeBlock(parent: Element, block: readonly Element[], anchor: Element | null): void {
  if (block.every((n, i) => n.parentElement === parent && n.nextElementSibling === (block[i + 1] ?? anchor))) return;
  for (const n of block) parent.insertBefore(n, anchor);
}

// inRankOrder returns the longest run of `order`, gaps allowed, whose ranks
// already ascend.
function inRankOrder<T extends Ranked>(order: readonly T[]): T[] {
  const ending: T[][] = [];
  let longest: T[] = [];
  order.forEach((x, i) => {
    let before: T[] = [];
    for (let j = 0; j < i; j++) if (order[j].rank < x.rank && ending[j].length > before.length) before = ending[j];
    ending.push([...before, x]);
    if (ending[i].length > longest.length) longest = ending[i];
  });
  return longest;
}

// reranks returns the new ranks that put the entities in this order, for as few
// of them as possible, because each one is a request.
export function reranks<T extends Ranked>(order: readonly T[]): Array<[T, string]> {
  const out: Array<[T, string]> = [];
  let prev: string | null = null, run: T[] = [];
  const close = (next: string | null): void => {
    nKeysBetween(prev, next, run.length).forEach((rank, i) => out.push([run[i], rank]));
    run = [];
  };
  const kept = new Set(inRankOrder(order));
  for (const x of order) {
    if (!kept.has(x)) { run.push(x); continue; }
    close(x.rank);
    prev = x.rank;
  }
  close(null);
  return out;
}

// rankAfterMove recomputes a dropped card's rank from the target list's new
// order: `order` is the list's card ids as they appear after the drop (moved
// id included), rankOf resolves a neighbour id to its current rank (null =
// unknown → open end). Stale out-of-order neighbour ranks drop the next
// bound; an unrepresentable gap falls back to appending after prev.
export function rankAfterMove(
  order: readonly number[],
  movedId: number,
  rankOf: (id: number) => string | null,
): string {
  const idx = order.indexOf(movedId);
  const prevId = order[idx - 1], nextId = order[idx + 1];
  const prev = prevId ? rankOf(prevId) : null;
  let next = nextId ? rankOf(nextId) : null;
  if (prev !== null && next !== null && prev >= next) next = null; // guard
  try { return keyBetween(prev, next); } catch { return keyBetween(prev, null); }
}

// slotBounds: the ranks a 1-based slot sits between ("end"/"" appends);
// excludeId drops the moving row from the neighbour set. What a single insert
// asks keyBetween for, and what a run of inserts walks along.
export function slotBounds(cards: readonly RankedCard[], posValue: string, excludeId?: number): { prev: string | null; next: string | null } {
  const arr = cards.filter((c) => c.id !== excludeId).sort(byRank);
  let prev: RankedCard | undefined, next: RankedCard | undefined;
  if (posValue === "end" || posValue === "") {
    prev = arr.length ? arr[arr.length - 1] : undefined;
  } else {
    const k = parseInt(posValue, DECIMAL_RADIX);
    prev = k >= 2 ? arr[k - 2] : undefined;
    next = k - 1 < arr.length ? arr[k - 1] : undefined;
  }
  return { prev: prev ? prev.rank : null, next: next ? next.rank : null };
}

export function rankForSlot(cards: readonly RankedCard[], posValue: string, excludeId?: number): string {
  const { prev, next } = slotBounds(cards, posValue, excludeId);
  try { return keyBetween(prev, next); }
  catch { return keyBetween(prev, null); }
}

export const xyDragRank = {
  byRank, boardOrder, dragAfterIndex, dragAfterIndexX, dragAfterIn, dragAfterInX, rankAfterMove, rankForSlot, slotBounds, placeBlock, reranks,
};
