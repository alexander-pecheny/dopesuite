// columncache.ts: keeps a list's column on the board while nothing it shows has
// changed, so saving one card of a big board redraws one list and not all of them.

export interface ColumnCache {
  // column returns the list's column drawn earlier from equal inputs, or draws one.
  column(listId: number, inputs: unknown, draw: () => HTMLElement): HTMLElement;
  // forget makes the next column() draw the list anew, or every list without an id.
  forget(listId?: number): void;
}

export function createColumnCache(): ColumnCache {
  const drawn = new Map<number, { inputs: string; node: HTMLElement }>();
  return {
    column(listId, inputs, draw) {
      const key = JSON.stringify(inputs);
      const hit = drawn.get(listId);
      if (hit?.inputs === key) return hit.node;
      const node = draw();
      drawn.set(listId, { inputs: key, node });
      return node;
    },
    forget(listId) {
      if (listId == null) drawn.clear();
      else drawn.delete(listId);
    },
  };
}

// placeChildren makes nodes the children of parent, in order. A node already in
// its place is not touched, which keeps its layout and its scroll position.
export function placeChildren(parent: Element, nodes: readonly Element[]): void {
  const keep = new Set(nodes);
  for (const child of [...parent.children]) if (!keep.has(child)) child.remove();
  nodes.forEach((node, i) => {
    const at = parent.children[i];
    if (at !== node) parent.insertBefore(node, at ?? null);
  });
}

// rowsByCard indexes flat per-card rows, such as label assignments.
export function rowsByCard<T extends { cardId: number }>(rows: readonly T[]): Map<number, T[]> {
  const out = new Map<number, T[]>();
  for (const row of rows) {
    const of = out.get(row.cardId);
    if (of) of.push(row);
    else out.set(row.cardId, [row]);
  }
  return out;
}
