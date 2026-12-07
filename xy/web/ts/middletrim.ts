// middletrim.ts — a name too long for its line, shortened in the middle so
// both its start and its end stay readable: "belzima2026_pecheny…final_tour".
// The cut prefers the name's own word boundaries (a space, _, - or .), and
// goes mid-word only when no boundary is near enough. `fits` is the caller's
// measure of a candidate; nothing here knows about the DOM.

const ELLIPSIS = "…";
const BOUNDARY = /[\s_.\-]/;
// How far back from its budget a half may give up characters to end on a
// boundary: past this share of the half, the cut goes mid-word instead.
const SNAP_SHARE = 0.4;

// halves is the candidate keeping `keep` characters: the head ends just
// before a boundary and the tail starts just after one, when either is near.
function halves(text: string, keep: number): string {
  const headLen = Math.ceil(keep / 2);
  const tailLen = keep - headLen;
  let head = text.slice(0, headLen);
  for (let i = head.length - 1; i >= Math.floor(headLen * (1 - SNAP_SHARE)); i--) {
    if (BOUNDARY.test(head[i])) { head = head.slice(0, i); break; }
  }
  let tail = tailLen > 0 ? text.slice(text.length - tailLen) : "";
  for (let i = 0; i < Math.ceil(tailLen * SNAP_SHARE) && i < tail.length; i++) {
    if (BOUNDARY.test(tail[i])) { tail = tail.slice(i + 1); break; }
  }
  return head + ELLIPSIS + tail;
}

// middleTrim is `text` as it is when it fits, else the longest candidate
// that does, else the shortest one there is.
export function middleTrim(text: string, fits: (candidate: string) => boolean): string {
  if (fits(text)) return text;
  let lo = 2, hi = text.length - 1;
  let best = halves(text, 2);
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = halves(text, mid);
    if (fits(c)) { best = c; lo = mid + 1; } else hi = mid - 1;
  }
  return best;
}
