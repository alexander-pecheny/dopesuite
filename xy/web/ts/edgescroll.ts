// edgescroll.ts: scrolls a wide box sideways while something is dragged near
// its left or right edge, faster the closer the pointer is to the edge.

const EDGE_PX = 80;
const TOP_SPEED_PX_PER_S = 1400;
const MS_PER_S = 1000;

// edgeSpeed is in pixels per second, negative to the left, 0 away from the edges.
export function edgeSpeed(box: { left: number; right: number }, x: number): number {
  const depth = (gap: number): number => Math.min(1, Math.max(0, 1 - gap / EDGE_PX));
  return TOP_SPEED_PX_PER_S * (depth(box.right - x) - depth(x - box.left));
}

export function scrollAtEdges(box: HTMLElement, isDragged: (e: DragEvent) => boolean): void {
  let x: number | null = null;
  let last = 0;
  let frame = 0;
  const step = (now: number): void => {
    frame = 0;
    const speed = x == null ? 0 : edgeSpeed(box.getBoundingClientRect(), x);
    if (!speed) return;
    box.scrollLeft += Math.round((speed * Math.max(0, now - last)) / MS_PER_S);
    last = now;
    frame = requestAnimationFrame(step);
  };
  const stop = (): void => { x = null; };
  document.addEventListener("dragover", (e) => {
    if (!isDragged(e)) return;
    x = e.clientX;
    if (frame) return;
    last = performance.now();
    frame = requestAnimationFrame(step);
  });
  document.addEventListener("dragleave", (e) => { if (!e.relatedTarget) stop(); });
  document.addEventListener("drop", stop, true);
  document.addEventListener("dragend", stop, true);
}
