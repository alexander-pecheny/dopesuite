// popup.ts — one owner for a transient popup mounted on <body>.
//
// A popup opened from inside a scrolling container (the list ⋯ menu in the
// kanban, the colour palette in a modal) is clipped if positioned there, so it
// floats on <body> at a fixed spot. These stay OFF the overlay stack: they claim
// Escape in the CAPTURE phase, closing before whatever they were opened from.

// Keep the popup this far from the viewport edges.
const VIEWPORT_MARGIN = 8;
// Space between the anchor and the popup.
const ANCHOR_GAP = 4;

export interface AnchoredPopup {
  close(): void;
}

interface PopupDeps {
  // Also counts as "inside", so a second click on the trigger toggles.
  anchor?: HTMLElement;
  // Which edge of the anchor the popup lines up with: a menu hangs off the right
  // edge of its ⋯ button, a typing hint off the left edge of its field.
  align?: "start" | "end";
  onClose?(): void;
}

// What a popup is placed against: a node, or the point of a right click.
export type Anchor = Pick<Element, "getBoundingClientRect">;

export function place(node: HTMLElement, anchor: Anchor, align: "start" | "end" = "end"): void {
  const r = anchor.getBoundingClientRect();
  const pad = VIEWPORT_MARGIN;
  const want = align === "start" ? r.left : r.right - node.offsetWidth;
  const left = Math.max(pad, Math.min(want, window.innerWidth - node.offsetWidth - pad));
  let top = r.bottom + ANCHOR_GAP;
  if (top + node.offsetHeight > window.innerHeight - pad) top = Math.max(pad, r.top - node.offsetHeight - ANCHOR_GAP);
  node.style.left = left + "px";
  node.style.top = top + "px";
}

export function anchorPopup(node: HTMLElement, anchor: Anchor, deps: PopupDeps = {}): AnchoredPopup {
  document.body.append(node);
  place(node, anchor, deps.align);

  function close(): void {
    node.remove();
    document.removeEventListener("pointerdown", onOutside, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("scroll", close, true);
    window.removeEventListener("resize", close);
    if (deps.onClose) deps.onClose();
  }
  function inside(t: EventTarget | null): boolean {
    return t instanceof Node && (node.contains(t) || !!(deps.anchor && deps.anchor.contains(t)));
  }
  function onOutside(e: PointerEvent): void { if (!inside(e.target)) close(); }
  function onKey(e: KeyboardEvent): void {
    if (e.key !== "Escape") return;
    e.stopImmediatePropagation();
    close();
  }

  document.addEventListener("pointerdown", onOutside, true);
  document.addEventListener("keydown", onKey, true);
  window.addEventListener("scroll", close, true);
  window.addEventListener("resize", close);
  return { close };
}
