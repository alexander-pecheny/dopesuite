// A server-rendered list whose rows a host drags into order (the fest
// dashboard's Games): [data-reorder="url"] on the list, [data-reorder-id] on
// each row and [data-reorder-handle] on the control a row is dragged by.
// Pointer events carry a mouse and a finger alike; the row moves among its
// siblings as the pointer passes their middles, and the order is posted as
// {ids} once it is dropped. ArrowUp and ArrowDown on a focused handle move
// its row by one. A refused save says data-reorder-failed and puts the rows
// back.

function rowsOf(list: HTMLElement): HTMLElement[] {
  return [...list.children].filter((el): el is HTMLElement => el instanceof HTMLElement && el.hasAttribute("data-reorder-id"));
}

function orderOf(list: HTMLElement): string[] {
  return rowsOf(list).map((row) => row.dataset.reorderId || "");
}

function restore(list: HTMLElement, order: string[]): void {
  const byID = new Map(rowsOf(list).map((row) => [row.dataset.reorderId || "", row]));
  for (const id of order) {
    const row = byID.get(id);
    if (row) list.appendChild(row);
  }
}

async function save(list: HTMLElement, before: string[]): Promise<void> {
  const order = orderOf(list);
  if (order.join() === before.join()) return;
  try {
    const response = await fetch(list.dataset.reorder || "", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({ids: order.map(Number)}),
    });
    if (!response.ok) throw new Error(String(response.status));
  } catch {
    restore(list, before);
    window.alert(list.dataset.reorderFailed || "");
  }
}

function bindList(list: HTMLElement): void {
  for (const handle of list.querySelectorAll<HTMLElement>("[data-reorder-handle]")) {
    const row = handle.closest<HTMLElement>("[data-reorder-id]");
    if (!row || row.parentElement !== list) continue;
    let pointer: number | null = null;
    let before: string[] = [];
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      pointer = event.pointerId;
      before = orderOf(list);
      handle.setPointerCapture(event.pointerId);
      row.classList.add("is-dragging");
    });
    handle.addEventListener("pointermove", (event) => {
      if (pointer !== event.pointerId) return;
      event.preventDefault();
      for (const other of rowsOf(list)) {
        if (other === row) continue;
        const box = other.getBoundingClientRect();
        const middle = box.top + box.height / 2;
        const above = (row.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_PRECEDING) !== 0;
        if (above && event.clientY < middle) {
          list.insertBefore(row, other);
          break;
        }
        if (!above && event.clientY > middle) other.after(row);
      }
    });
    const drop = (event: PointerEvent) => {
      if (pointer !== event.pointerId) return;
      pointer = null;
      row.classList.remove("is-dragging");
      void save(list, before);
    };
    handle.addEventListener("pointerup", drop);
    handle.addEventListener("pointercancel", drop);
    handle.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      event.preventDefault();
      const start = orderOf(list);
      const rows = rowsOf(list);
      const at = rows.indexOf(row);
      if (event.key === "ArrowUp" && at > 0) list.insertBefore(row, rows[at - 1]);
      if (event.key === "ArrowDown" && at < rows.length - 1) rows[at + 1].after(row);
      handle.focus();
      void save(list, start);
    });
  }
}

export function bindReorderLists(root: ParentNode = document): void {
  for (const list of root.querySelectorAll<HTMLElement>("[data-reorder]")) bindList(list);
}
