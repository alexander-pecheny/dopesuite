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

const ARROW_STEPS: Record<string, number | undefined> = {ArrowUp: -1, ArrowDown: 1};

// dragTo moves a row among its siblings to where the pointer is: above a
// sibling once the pointer passes that sibling's middle going up, below it
// going down.
function dragTo(list: HTMLElement, row: HTMLElement, y: number): void {
  for (const other of rowsOf(list)) {
    if (other === row) continue;
    const box = other.getBoundingClientRect();
    const middle = box.top + box.height / 2;
    const above = (row.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_PRECEDING) !== 0;
    if (above && y < middle) {
      list.insertBefore(row, other);
      return;
    }
    if (!above && y > middle) other.after(row);
  }
}

// step moves a row one place up (-1) or down (1).
function step(list: HTMLElement, row: HTMLElement, by: number): void {
  const rows = rowsOf(list);
  const at = rows.indexOf(row);
  const other = rows[at + by];
  if (!other) return;
  if (by < 0) list.insertBefore(row, other);
  else other.after(row);
}

function bindHandle(list: HTMLElement, row: HTMLElement, handle: HTMLElement): void {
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
    dragTo(list, row, event.clientY);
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
    const by = ARROW_STEPS[event.key];
    if (!by) return;
    event.preventDefault();
    const start = orderOf(list);
    step(list, row, by);
    handle.focus();
    void save(list, start);
  });
}

function bindList(list: HTMLElement): void {
  for (const handle of list.querySelectorAll<HTMLElement>("[data-reorder-handle]")) {
    const row = handle.closest<HTMLElement>("[data-reorder-id]");
    if (row?.parentElement === list) bindHandle(list, row, handle);
  }
}

export function bindReorderLists(root: ParentNode = document): void {
  for (const list of root.querySelectorAll<HTMLElement>("[data-reorder]")) bindList(list);
}
