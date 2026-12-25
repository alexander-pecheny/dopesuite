// richlines.ts — a document as the lines it shows, which is how the editor
// changes lists. A Line is a line of the plain text, a line of a block or an
// item of a list; lines of one box in a row are one block or list again. The
// selection rides along as two EDGE atoms.
import type { AtomPiece, InlinePiece, Piece, TextPiece } from "./richtext.js";

export const EDGE = "\0edge";

export interface Box { kind: "block" | "list"; name: string; id: number; start?: number }
export interface Line { pieces: InlinePiece[]; box: Box | null }

export const isEdge = (p: Piece): p is AtomPiece => "atom" in p && p.atom === EDGE;
const isText = (p: Piece | undefined): p is TextPiece => !!p && "text" in p;

// splitLines cuts inline pieces at their newlines.
export function splitLines(pieces: InlinePiece[]): InlinePiece[][] {
  const out: InlinePiece[][] = [[]];
  for (const p of pieces) {
    if (!isText(p)) { out[out.length - 1].push(p); continue; }
    p.text.split("\n").forEach((t, i) => {
      if (i) out.push([]);
      if (t) out[out.length - 1].push({ text: t, marks: p.marks });
    });
  }
  return out;
}

// joinLines puts lines back together, one newline between each two.
export function joinLines(lines: InlinePiece[][]): InlinePiece[] {
  const out: InlinePiece[] = [];
  lines.forEach((line, i) => {
    if (i) push(out, { text: "\n", marks: [] });
    for (const p of line) push(out, p);
  });
  return out;
}

function push(out: InlinePiece[], p: InlinePiece): void {
  const last = out[out.length - 1];
  if (isText(p) && isText(last) && last.marks.join() === p.marks.join()) last.text += p.text;
  else if (!isText(p) || p.text) out.push(isText(p) ? { ...p } : p);
}

// toLines reads the text before a block or list as ending with its own newline,
// as the editor reads it, and an empty end after one as no line at all.
export function toLines(doc: Piece[]): Line[] {
  const out: Line[] = [];
  let flow: InlinePiece[] = [];
  let id = 0;
  const endFlow = (beforeBox: boolean): void => {
    const lines = flow.length ? splitLines(flow) : [];
    if (beforeBox && lines.length && !lines[lines.length - 1].length) lines.pop();
    for (const pieces of lines) out.push({ pieces, box: null });
    flow = [];
  };
  for (const p of doc) {
    if ("list" in p) {
      endFlow(true);
      const box: Box = { kind: "list", name: p.list, id: ++id, ...(p.start === undefined ? {} : { start: p.start }) };
      for (const item of p.items.length ? p.items : [[]]) out.push({ pieces: [...item], box });
    } else if ("block" in p) {
      endFlow(true);
      const box: Box = { kind: "block", name: p.block, id: ++id };
      for (const pieces of splitLines(p.pieces)) out.push({ pieces, box });
    } else flow.push(p);
  }
  endFlow(false);
  return out;
}

export function fromLines(lines: Line[]): Piece[] {
  const out: Piece[] = [];
  for (let i = 0; i < lines.length;) {
    const box = lines[i].box;
    let j = i;
    while (j < lines.length && lines[j].box?.id === box?.id) j++;
    const run = lines.slice(i, j).map((l) => l.pieces);
    if (!box) {
      const flow = joinLines(run);
      if (j < lines.length) push(flow, { text: "\n", marks: [] });
      for (const p of flow) push(out as InlinePiece[], p);
    } else if (box.kind === "list") out.push({ list: box.name, items: run, ...(box.start === undefined ? {} : { start: box.start }) });
    else out.push({ block: box.name, pieces: joinLines(run) });
    i = j;
  }
  return out;
}

export interface Spot { line: number; at: number }

// edgesOf finds the two ends of the selection.
export function edgesOf(lines: Line[]): [Spot, Spot] {
  const found: Spot[] = [];
  lines.forEach((l, line) => l.pieces.forEach((p, at) => { if (isEdge(p)) found.push({ line, at }); }));
  return [found[0], found[1]];
}

export const collapsed = (lines: Line[]): boolean => {
  const [a, b] = edgesOf(lines);
  return a.line === b.line && b.at === a.at + 1;
};

// deleteSelection drops what lies between the edges; the line the selection
// starts in takes the rest of the line it ends in.
export function deleteSelection(lines: Line[]): Line[] {
  const [a, b] = edgesOf(lines);
  const start = lines[a.line], end = lines[b.line];
  const pieces = [...start.pieces.slice(0, a.at + 1), ...end.pieces.slice(b.at)];
  return [...lines.slice(0, a.line), { pieces, box: start.box }, ...lines.slice(b.line + 1)];
}

const words = (l: Line): InlinePiece[] => l.pieces.filter((p) => !isEdge(p));

// splitLine cuts the caret's line in two; the caret starts the second.
function splitLine(lines: Line[]): Line[] {
  const [a] = edgesOf(lines);
  const l = lines[a.line];
  return [...lines.slice(0, a.line), { pieces: l.pieces.slice(0, a.at), box: l.box }, { pieces: l.pieces.slice(a.at), box: l.box }, ...lines.slice(a.line + 1)];
}

const inList = (l: Line | undefined): boolean => l?.box?.kind === "list";

// enterItem is Enter in a list: a new item, or out of the list from an empty one.
export function enterItem(lines: Line[]): Line[] | null {
  lines = deleteSelection(lines);
  const [a] = edgesOf(lines);
  const l = lines[a.line];
  if (!inList(l)) return null;
  if (!words(l).length) return lines.map((x) => (x === l ? { ...x, box: null } : x));
  return splitLine(lines);
}

// backspaceItem is Backspace at the start of an item, which takes the item out
// of its list, or at the start of the line below a list, which joins the last item.
export function backspaceItem(lines: Line[]): Line[] | null {
  if (!collapsed(lines)) return null;
  const [a] = edgesOf(lines);
  if (a.at !== 0) return null;
  const l = lines[a.line], above = lines[a.line - 1];
  if (inList(l)) return lines.map((x) => (x === l ? { ...x, box: null } : x));
  if (l.box || !inList(above)) return null;
  const joined = { pieces: [...above.pieces, ...l.pieces], box: above.box };
  return [...lines.slice(0, a.line - 1), joined, ...lines.slice(a.line + 1)];
}

const freshId = (lines: Line[]): number => Math.max(0, ...lines.map((l) => l.box?.id ?? 0)) + 1;

// boxLines puts the lines the selection touches into a box of this kind; the
// box joins the same kind of box right above or below.
export function boxLines(lines: Line[], kind: Box["kind"], name: string): Line[] {
  const [a, b] = edgesOf(lines);
  const same = (l: Line | undefined): Box | null => (l?.box?.kind === kind && l.box.name === name ? l.box : null);
  const box = same(lines[a.line - 1]) ?? same(lines[b.line + 1]) ?? { kind, name, id: freshId(lines) };
  const below = same(lines[b.line + 1]);
  return lines.map((l, i) => (i >= a.line && i <= b.line) || (below && l.box === below) ? { ...l, box } : l);
}

// unboxLines takes the lines the selection touches out of their boxes.
export function unboxLines(lines: Line[]): Line[] {
  const [a, b] = edgesOf(lines);
  return lines.map((l, i) => (i >= a.line && i <= b.line ? { ...l, box: null } : l));
}

// toggleList switches the touched lines to a list of this kind and back; a
// caret alone in a list of another kind changes that whole list.
export function toggleList(lines: Line[], name: string): Line[] {
  const [a, b] = edgesOf(lines);
  const touched = lines.slice(a.line, b.line + 1);
  if (touched.every((l) => l.box?.kind === "list" && l.box.name === name)) return unboxLines(lines);
  const old = lines[a.line].box;
  if (collapsed(lines) && old?.kind === "list") {
    const box: Box = { kind: "list", name, id: old.id };
    return lines.map((l) => (l.box === old ? { ...l, box } : l));
  }
  return boxLines(lines, "list", name);
}

// pasteLines puts pasted pieces at the caret. Its plain lines take the box of
// the caret's line, so pasted lines are items in a list; a pasted list in a
// list adds its items.
export function pasteLines(lines: Line[], pasted: Piece[]): Line[] {
  lines = deleteSelection(lines);
  const [a] = edgesOf(lines);
  const here = lines[a.line];
  const base = freshId(lines);
  const adopt = (l: Line): Line => {
    if (!l.box || (l.box.kind === "list" && inList(here))) return { pieces: l.pieces, box: here.box };
    return { pieces: l.pieces, box: { ...l.box, id: l.box.id + base } };
  };
  const added = toLines(pasted).map(adopt);
  if (!added.length) return lines;
  const before = { pieces: here.pieces.slice(0, a.at), box: here.box };
  const after = { pieces: here.pieces.slice(a.at), box: here.box };
  const first = added[0], last = added[added.length - 1];
  const head = first.box === here.box ? [{ pieces: [...before.pieces, ...first.pieces], box: here.box }] : [...(before.pieces.length ? [before] : []), first];
  if (added.length === 1 && first.box === here.box) return [...lines.slice(0, a.line), { pieces: [...head[0].pieces, ...after.pieces], box: here.box }, ...lines.slice(a.line + 1)];
  const middle = added.slice(1, -1);
  const tail = last.box === here.box ? [{ pieces: [...last.pieces, ...after.pieces], box: here.box }] : [last, after];
  return [...lines.slice(0, a.line), ...head, ...middle, ...(added.length > 1 ? tail : [after]), ...lines.slice(a.line + 1)];
}
