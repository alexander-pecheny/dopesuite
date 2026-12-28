// richtext.ts — a small visual editor over any plain-text markup. The core knows
// documents, not markup: a Syntax turns source text into Pieces and back, and
// plugins say which Marks (bold, italic…), Atoms (a picture, a pill with fields)
// and Blocks (a quote) a document may hold. The source text stays the only thing stored.
//
//   const ed = createRichEditor({ syntax, plugins, onChange: (source) => … });
//   ed.value = source; form.append(ed.node); bar.append(createRichToolbar(plugins));

export type AtomData = Record<string, string>;
export interface TextPiece { text: string; marks: string[] }
export interface AtomPiece { atom: string; data: AtomData }
export type InlinePiece = TextPiece | AtomPiece;
// A block stands on lines of its own: text before it ends with a newline, and
// text after it starts the next line.
export interface BlockPiece { block: string; pieces: InlinePiece[] }
export type Piece = InlinePiece | BlockPiece;

export interface Syntax {
  parse(source: string): Piece[];
  write(pieces: Piece[]): string;
}

// icon is SVG markup for a 24×24 box, drawn in the text's colour instead of the label.
export interface PluginButton { label: string; title: string; icon?: string }

export interface MarkPlugin {
  kind: "mark";
  name: string;
  // The elements that mean this mark; the first is the one it is drawn as.
  tags: string[];
  // The execCommand that toggles it. Without one the core rewrites the selection.
  command?: string;
  // Reads the mark off an inline style: null when the style says nothing.
  css?(style: CSSStyleDeclaration): boolean | null;
  // Marks this one cannot be combined with.
  excludes?: string[];
  hotkey?: string; // KeyboardEvent.code, pressed with Ctrl or Cmd
  button?: PluginButton;
}

export interface AtomPlugin {
  kind: "atom";
  name: string;
  face(data: AtomData): Node | string;
  // The fields a chevron on the pill opens for editing.
  fields?: Array<{ key: string; label: string }>;
  // The data of a new atom made out of the selected text.
  create?(selected: string): AtomData;
  // The text left behind when the atom is erased; without it nothing is left.
  unwrap?(data: AtomData): string;
  // Tidies what was typed into the fields into what the markup can hold.
  normalize?(data: AtomData): AtomData;
  // Reads the atom off an element of a pasted page.
  fromElement?(n: HTMLElement): AtomData | null;
  hotkey?: string;
  button?: PluginButton;
}

export interface BlockPlugin {
  kind: "block";
  name: string;
  tag: string; // the element it is drawn as, one of BLOCKS
  pasted?: string; // the selector of the same thing on a pasted page
  perLine?: boolean; // every line is a block of its own, as an item of a list is
  numbered?: boolean; // neighbours are counted, in data-n
  typed?: RegExp; // what a line holds when a space after it makes the block
  hotkey?: string;
  button?: PluginButton;
}

export type RichPlugin = MarkPlugin | AtomPlugin | BlockPlugin;

export interface RichOptions {
  syntax: Syntax;
  plugins: RichPlugin[];
  onChange?(source: string): void;
  label?: string; // the accessible name
  placeholder?: string;
  class?: string; // extra classes for the editable box
  fieldClass?: string; // and for the inputs of an atom's popup
}

export interface RichEditor {
  node: HTMLElement;
  value: string;
  focus(): void;
  run(plugin: RichPlugin): void;
  isActive(plugin: RichPlugin): boolean;
  // insert puts pieces at the caret; spaced keeps them a space away from words.
  insert(pieces: Piece[], opts?: { spaced?: boolean }): void;
}

const CLIPBOARD_TYPE = "application/x-richtext";
const BLOCKS = new Set(["ADDRESS", "ARTICLE", "BLOCKQUOTE", "DD", "DIV", "DL", "DT", "FIGURE", "H1", "H2", "H3", "H4", "H5", "H6", "LI", "OL", "P", "PRE", "SECTION", "TABLE", "TR", "UL"]);
const SILENT = new Set(["HEAD", "META", "SCRIPT", "STYLE", "TEMPLATE", "TITLE"]);
const POPUP_GAP = 4;
// An end of the selection, while the document is read and drawn again around it.
const EDGE = "\0edge";
const EDGE_TAG = "rt-edge";

const isAtom = (p: Piece): p is AtomPiece => "atom" in p;
const isBlock = (p: Piece): p is BlockPiece => "block" in p;
const isText = (p: Piece | undefined): p is TextPiece => !!p && "text" in p;
const sameMarks = (a: string[], b: string[]): boolean => a.length === b.length && a.every((m) => b.includes(m));

// flat is the pieces without their blocks, whose lines stay lines.
export function flat(pieces: Piece[]): InlinePiece[] {
  const out: InlinePiece[] = [];
  const lines = (): boolean => { const last = out[out.length - 1]; return !last || (isText(last) && last.text.endsWith("\n")); };
  pieces.forEach((p, i) => {
    if (!isBlock(p)) { out.push(p); return; }
    if (!lines()) out.push({ text: "\n", marks: [] });
    out.push(...p.pieces);
    if (i < pieces.length - 1) out.push({ text: "\n", marks: [] });
  });
  return out;
}

function make(tag: string, cls: string, ...kids: Array<Node | string>): HTMLElement {
  const n = document.createElement(tag);
  n.className = cls;
  n.append(...kids);
  return n;
}

// adoptStyles sets the inline styles again through the CSSOM. A page whose CSP
// forbids them ignores the ones that came as markup, and the browser writes some
// itself when a second mark is switched on while typing.
function adoptStyles(root: ParentNode): void {
  for (const n of root.querySelectorAll<HTMLElement>("[style]")) n.style.cssText = n.getAttribute("style") ?? "";
}

// leaveAtom moves a caret out of a pill, where nothing can be typed. A click
// beside the pill can put it there, and so can inserting one.
function leaveAtom(sel: Selection): boolean {
  const at = sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement;
  const pill = sel.isCollapsed ? at?.closest(".rt-text .rt-atom") : null;
  if (!pill?.parentNode) return false;
  sel.setPosition(pill.parentNode, [...pill.parentNode.childNodes].indexOf(pill) + 1);
  return true;
}

// The one selectionchange listener of the page: it keeps each editor's last
// caret, which a click on a button or a popup would otherwise lose.
const carets = new WeakMap<Element, (r: Range) => void>();
let current: RichEditor | null = null;
let watching = false;
function watchSelection(): void {
  if (watching) return;
  watching = true;
  document.addEventListener("selectionchange", () => {
    const sel = document.getSelection();
    if (!sel?.rangeCount) return;
    const at = sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement;
    if (leaveAtom(sel)) return;
    const box = at?.closest(".rt-text");
    if (box) carets.get(box)?.(sel.getRangeAt(0));
  });
}

// activeEditor is the editor that has the focus, in its text or in a popup.
export function activeEditor(): RichEditor | null {
  return current?.node.contains(document.activeElement) ? current : null;
}

// watchFocus calls back when the focus has landed somewhere, or nowhere.
export function watchFocus(moved: () => void): void {
  document.addEventListener("focusin", moved);
  document.addEventListener("focusout", (e) => { if (!e.relatedTarget) moved(); });
}

export function createRichEditor(opts: RichOptions): RichEditor {
  const { syntax, plugins } = opts;
  const marks = plugins.filter((p): p is MarkPlugin => p.kind === "mark");
  const atoms = new Map(plugins.filter((p): p is AtomPlugin => p.kind === "atom").map((p) => [p.name, p]));
  const blocks = plugins.filter((p): p is BlockPlugin => p.kind === "block");
  const text = make("div", `rt-text ${opts.class ?? ""}`.trim());
  text.contentEditable = "true";
  text.spellcheck = false;
  text.setAttribute("role", "textbox");
  text.setAttribute("aria-multiline", "true");
  if (opts.label) text.setAttribute("aria-label", opts.label);
  if (opts.placeholder) text.dataset.placeholder = opts.placeholder;
  const node = make("div", "rt", text);
  let caret: Range | null = null;
  let popup: { atom: HTMLElement; close(): void; dismiss(): void } | null = null;

  const blockNamed = (name: string | null | undefined): BlockPlugin | undefined => blocks.find((b) => b.name === name);

  // ---- pieces → DOM ----

  function drawAtom(piece: AtomPiece): Node {
    if (piece.atom === EDGE) return document.createElement(EDGE_TAG);
    const plugin = atoms.get(piece.atom);
    if (!plugin) return document.createTextNode(syntax.write([piece]));
    const pill = make("span", "rt-atom", make("span", "rt-face", plugin.face(piece.data)));
    pill.contentEditable = "false";
    pill.dataset.atom = piece.atom;
    pill.dataset.atomData = JSON.stringify(piece.data);
    if (plugin.fields) {
      // A real <button> here makes Chrome's select-all take the whole page.
      const open = make("span", "rt-open");
      open.setAttribute("role", "button");
      open.setAttribute("aria-label", plugin.fields.map((f) => f.label).join(" / "));
      pill.append(open);
    }
    return pill;
  }

  function draw(pieces: Piece[]): DocumentFragment {
    const frag = document.createDocumentFragment();
    for (const p of pieces) {
      if (isAtom(p)) { frag.append(drawAtom(p)); continue; }
      if (isBlock(p)) {
        const box = make(blockNamed(p.block)?.tag ?? "div", "", draw(p.pieces));
        box.dataset.block = p.block;
        if (!p.pieces.length || needsFiller(p.pieces)) box.append(document.createElement("br"));
        frag.append(box);
        continue;
      }
      let n: Node = document.createTextNode(p.text);
      for (const m of marks) if (p.marks.includes(m.name)) n = make(m.tags[0], "", n);
      frag.append(n);
    }
    return frag;
  }

  // A last line that is empty, or ends in an atom, needs a <br> to hold a caret;
  // stripFiller takes it off again.
  function needsFiller(pieces: Piece[]): boolean {
    const last = pieces[pieces.length - 1];
    return !!last && (isAtom(last) || (isText(last) && last.text.endsWith("\n")));
  }

  function show(pieces: Piece[]): void {
    popup?.close();
    text.replaceChildren(draw(pieces));
    if (needsFiller(pieces)) text.append(document.createElement("br"));
    count();
    markEmpty();
  }

  // count numbers the neighbouring blocks that are numbered.
  function count(): void {
    for (const box of text.querySelectorAll<HTMLElement>("[data-block]")) {
      if (!blockNamed(box.dataset.block)?.numbered) continue;
      const prev = box.previousSibling;
      const follows = prev instanceof HTMLElement && prev.dataset.block === box.dataset.block;
      box.dataset.n = String(follows ? Number(prev.dataset.n) + 1 : 1);
    }
  }

  const markEmpty = (): void => { text.classList.toggle("rt-empty", !stripFiller(read(text)).length); };

  // ---- DOM → pieces ----

  function marksOf(n: HTMLElement, inherited: string[]): string[] {
    const on = new Set(inherited);
    for (const m of marks) {
      if (m.tags.includes(n.tagName.toLowerCase())) on.add(m.name);
      const styled = m.css?.(n.style);
      if (styled === true) on.add(m.name);
      else if (styled === false) on.delete(m.name);
    }
    return marks.filter((m) => on.has(m.name)).map((m) => m.name);
  }

  function marksAt(n: Node): string[] {
    const path: HTMLElement[] = [];
    for (let p: Node | null = n; p && p !== text; p = p.parentNode) if (p instanceof HTMLElement) path.unshift(p);
    return path.reduce<string[]>((on, p) => marksOf(p, on), []);
  }

  function atomOf(n: HTMLElement): AtomPiece | null {
    const plugin = atoms.get(n.dataset.atom ?? "");
    if (!plugin) return null;
    try {
      const data = JSON.parse(n.dataset.atomData ?? "") as unknown;
      if (!data || typeof data !== "object") return null;
      return { atom: plugin.name, data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)])) };
    } catch { return null; }
  }

  function foreignAtom(n: HTMLElement): AtomPiece | null {
    for (const plugin of atoms.values()) {
      const data = plugin.fromElement?.(n);
      if (data) return { atom: plugin.name, data };
    }
    return null;
  }

  // read takes any DOM, the editor's own or a pasted page's. foreign HTML has its
  // white space collapsed, as a browser would show it.
  function read(root: Node, base: string[] = [], foreign = false): Piece[] {
    const out: Piece[] = [];
    let newLine = false;
    const push = (t: string, on: string[]): void => {
      const last = out[out.length - 1];
      if (isText(last) && sameMarks(last.marks, on)) last.text += t;
      else if (t) out.push({ text: t, marks: on });
    };
    const afterBlock = (): boolean => !!out.length && isBlock(out[out.length - 1]);
    const flush = (): void => { if (newLine && out.length && !afterBlock()) push("\n", []); newLine = false; };
    const walk = (parent: Node, on: string[]): void => {
      for (const n of parent.childNodes) {
        if (n instanceof Text) {
          const pre = !foreign || (n.parentElement?.style.whiteSpace ?? "").startsWith("pre");
          const t = pre ? n.data : n.data.replace(/[ \t\r\n]+/g, " ");
          if (!t || (!pre && t === " " && (newLine || !out.length || afterBlock()))) continue;
          flush();
          push(t, on);
          continue;
        }
        if (!(n instanceof HTMLElement) || SILENT.has(n.tagName)) continue;
        const atom = n.localName === EDGE_TAG ? { atom: EDGE, data: {} } : atomOf(n);
        if (atom) { flush(); out.push(atom); continue; }
        const known = foreign ? foreignAtom(n) : null;
        if (known) { flush(); out.push(known); continue; }
        if (n.tagName === "BR") {
          flush();
          const filler = n.parentNode !== root && n === n.parentNode?.lastChild && BLOCKS.has(n.parentElement?.tagName ?? "");
          if (!filler) push("\n", on);
          continue;
        }
        const plugin = blockNamed(n.dataset.block) ?? (foreign ? blocks.find((b) => b.pasted && n.matches(b.pasted)) : undefined);
        if (plugin) {
          const last = out[out.length - 1];
          newLine = !!last && !(isText(last) && last.text.endsWith("\n"));
          flush();
          out.push({ block: plugin.name, pieces: flat(stripFiller(read(n, marksOf(n, on), foreign))) });
          continue;
        }
        const block = BLOCKS.has(n.tagName);
        if (block) newLine = true;
        walk(n, marksOf(n, on));
        if (block) newLine = true;
      }
    };
    walk(root, base);
    return out;
  }

  // The last newline of an editable box never shows: it only holds the caret.
  function stripFiller(pieces: Piece[]): Piece[] {
    const last = pieces[pieces.length - 1];
    if (isText(last) && last.text.endsWith("\n")) {
      last.text = last.text.slice(0, -1);
      if (!last.text) pieces.pop();
    }
    return pieces;
  }

  // An atom whose every field is empty says nothing, so it is never stored.
  const isBlank = (p: Piece | null): boolean => {
    const fields = p && isAtom(p) ? atoms.get(p.atom)?.fields : undefined;
    return !!fields && !!p && isAtom(p) && fields.every((f) => !p.data[f.key]?.trim());
  };
  const source = (): string => syntax.write(stripFiller(read(text)).filter((p) => !isBlank(p))
    .map((p) => (isBlock(p) ? { ...p, pieces: p.pieces.filter((q) => !isBlank(q)) } : p)));
  const changed = (): void => { count(); markEmpty(); opts.onChange?.(source()); };

  // ---- editing ----

  function focus(): void {
    if (document.activeElement === text) return;
    const at = caret;
    text.focus();
    const sel = document.getSelection();
    if (!sel) return;
    if (at && text.contains(at.startContainer)) { sel.removeAllRanges(); sel.addRange(at); }
    else sel.selectAllChildren(text), sel.collapseToEnd();
  }

  function selected(): Range | null {
    const sel = document.getSelection();
    return sel?.rangeCount && text.contains(sel.anchorNode) ? sel.getRangeAt(0) : null;
  }

  const piecesIn = (r: Range): Piece[] => read(r.cloneContents(), marksAt(r.commonAncestorContainer));

  function insertDrawn(pieces: Piece[]): void {
    if (!blockAt() && pieces.some(isBlock)) { insertBlocks(pieces); return; }
    const box = document.createElement("div");
    box.append(draw(blockAt() ? flat(pieces) : pieces));
    document.execCommand("insertHTML", false, box.innerHTML);
    const sel = document.getSelection();
    if (sel) leaveAtom(sel);
  }

  function insert(pieces: Piece[], { spaced = false } = {}): void {
    focus();
    const r = selected();
    if (spaced && r) {
      const before = document.createRange();
      before.setStart(text, 0);
      before.setEnd(r.startContainer, r.startOffset);
      const after = document.createRange();
      after.selectNodeContents(text);
      after.setStart(r.endContainer, r.endOffset);
      const pad = (touching: boolean): Piece[] => (touching ? [{ text: " ", marks: [] }] : []);
      pieces = [...pad(/\S$/.test(before.toString())), ...pieces, ...pad(/^\S/.test(after.toString()))];
    }
    insertDrawn(pieces);
  }

  // toggleMark leaves only a caret's mark to the browser: its commands toggle
  // half of a selection of mixed styles (Safari).
  function toggleMark(m: MarkPlugin): void {
    const clashes = marks.filter((o) => m.excludes?.includes(o.name) || o.excludes?.includes(m.name));
    const r = selected();
    if (!r) return;
    if (r.collapsed) {
      for (const o of clashes) if (o.command && isActive(o)) document.execCommand(o.command);
      if (m.command) document.execCommand(m.command);
      return;
    }
    const off = isActive(m) ? [m] : clashes;
    const flip = (on: string[]): string[] => {
      const kept = on.filter((x) => x !== m.name && !off.some((o) => o.name === x));
      return off[0] === m ? kept : [...kept, m.name];
    };
    let inside = false;
    const walk = (p: InlinePiece): InlinePiece => {
      if (isAtom(p)) { if (p.atom === EDGE) inside = !inside; return p; }
      return inside ? { text: p.text, marks: flip(p.marks) } : p;
    };
    redraw(readWithEdges(r).map((p): Piece => (isBlock(p) ? { ...p, pieces: p.pieces.map(walk) } : walk(p))));
  }

  // ---- changes the browser has no command for ----

  // redraw shows pieces that have their EDGEs, and selects what is between them.
  function redraw(pieces: Piece[]): void {
    const nodes = drawnNodes(pieces);
    swap([...text.childNodes], nodes, () => {
      const [from, to] = text.querySelectorAll(EDGE_TAG);
      const at = document.createRange();
      at.setStartAfter(from);
      at.setEndBefore(to);
      from.remove();
      to.remove();
      return at;
    });
  }

  // readWithEdges reads the whole document with an EDGE atom at both ends of r.
  function readWithEdges(r: Range): Piece[] {
    const copy = text.cloneNode(true);
    const twin = (n: Node): Node => (n === text ? copy : twin(n.parentNode as Node).childNodes[[...(n.parentNode as Node).childNodes].indexOf(n as ChildNode)]);
    const start = document.createRange(), end = document.createRange();
    start.setStart(twin(r.startContainer), r.startOffset);
    end.setStart(twin(r.endContainer), r.endOffset);
    end.insertNode(document.createElement(EDGE_TAG));
    start.insertNode(document.createElement(EDGE_TAG));
    return stripFiller(read(copy));
  }

  function drawnNodes(pieces: Piece[]): ChildNode[] {
    const frag = draw(pieces);
    if (needsFiller(pieces)) frag.append(document.createElement("br"));
    return [...frag.childNodes];
  }

  // The browser's undo knows nothing of a swap, so undoSwap stands in: it puts the
  // same nodes back, which keeps the browser's older steps valid.
  interface Swap { out: ChildNode[]; into: ChildNode[]; html: string; caret: [Node, number, Node, number] | null }
  const swaps: Swap[] = [];

  // swap puts nodes in the place of others and selects what place returns.
  function swap(out: ChildNode[], into: ChildNode[], place: () => Range): void {
    const r = selected();
    const was: Swap["caret"] = r && [r.startContainer, r.startOffset, r.endContainer, r.endOffset];
    out[0].before(...into);
    for (const n of out) n.remove();
    const at = place();
    count();
    swaps.push({ out, into: into.filter((n) => n.parentNode === text), html: text.innerHTML, caret: was });
    select(at);
    changed();
  }

  function undoSwap(): boolean {
    const last = swaps[swaps.length - 1];
    if (!last || last.html !== text.innerHTML || last.into.some((n) => n.parentNode !== text)) return false;
    swaps.pop();
    last.into[0].before(...last.out);
    for (const n of last.into) n.remove();
    if (last.caret) {
      const at = document.createRange();
      at.setStart(last.caret[0], last.caret[1]);
      at.setEnd(last.caret[2], last.caret[3]);
      select(at);
    }
    changed();
    return true;
  }

  // ---- blocks ----

  // blockAt is the block the caret, or the start of the selection, is in.
  function blockAt(): HTMLElement | null {
    const at = (selected() ?? caret)?.startContainer;
    const box = (at instanceof Element ? at : at?.parentElement)?.closest<HTMLElement>("[data-block]");
    return box && text.contains(box) ? box : null;
  }

  function select(r: Range): void {
    const sel = document.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
  }

  function rangeOf(n: Node): Range {
    const r = document.createRange();
    r.selectNode(n);
    return r;
  }

  interface Line { block: string | null; pieces: InlinePiece[] }

  function toLines(pieces: Piece[]): Line[] {
    const out: Line[] = [];
    const add = (block: string | null, run: InlinePiece[]): void => {
      let line: Line = { block, pieces: [] };
      out.push(line);
      for (const p of run) {
        if (!isText(p)) { line.pieces.push(p); continue; }
        p.text.split("\n").forEach((t, i) => {
          if (i) out.push(line = { block, pieces: [] });
          if (t) line.pieces.push({ text: t, marks: p.marks });
        });
      }
    };
    let run: InlinePiece[] = [];
    for (const p of pieces) {
      if (!isBlock(p)) { run.push(p); continue; }
      if (run.length) add(null, stripFiller(run) as InlinePiece[]);
      run = [];
      add(p.block, p.pieces);
    }
    if (run.length || !out.length) add(null, run);
    return out;
  }

  function fromLines(lines: Line[]): Piece[] {
    const out: Piece[] = [];
    lines.forEach(({ block, pieces }, i) => {
      const last = out[out.length - 1];
      if (!block) out.push(...pieces, ...(i < lines.length - 1 ? [{ text: "\n", marks: [] }] : []));
      else if (last && isBlock(last) && last.block === block && !blockNamed(block)?.perLine) last.pieces.push({ text: "\n", marks: [] }, ...pieces);
      else out.push({ block, pieces: [...pieces] });
    });
    return out;
  }

  const isEdge = (p: Piece): boolean => isAtom(p) && p.atom === EDGE;

  // toggleBlock turns the selected lines into the block, or back into text. One
  // line of a block that holds many stands for all of them.
  function toggleBlock(plugin: BlockPlugin): void {
    const r = selected();
    if (!r) return;
    const lines = toLines(readWithEdges(r));
    const marked = lines.flatMap((l, i) => (l.pieces.some(isEdge) ? [i] : []));
    let from = marked[0], to = marked[marked.length - 1];
    if (to > from && isEdge(lines[to].pieces[0])) to--;
    const on = lines.slice(from, to + 1).every((l) => l.block === plugin.name);
    if (on && !plugin.perLine) {
      while (lines[from - 1]?.block === plugin.name) from--;
      while (lines[to + 1]?.block === plugin.name) to++;
    }
    for (const l of lines.slice(from, to + 1)) l.block = on ? null : plugin.name;
    redraw(fromLines(lines));
  }

  // splitItem starts the next item at the caret.
  function splitItem(): boolean {
    if (!blockNamed(blockAt()?.dataset.block)?.perLine) return false;
    if (!selected()?.collapsed) document.execCommand("delete");
    const r = selected();
    if (!r) return false;
    redraw(fromLines(toLines(readWithEdges(r).map((p): Piece => {
      if (!isBlock(p)) return p;
      const at = p.pieces.findIndex(isEdge);
      return at < 0 ? p : { ...p, pieces: [...p.pieces.slice(0, at), { text: "\n", marks: [] }, ...p.pieces.slice(at)] };
    }))));
    blockAt()?.scrollIntoView({ block: "nearest" });
    return true;
  }

  // typedBlock makes the block whose sign, such as "-", is all its line holds so far.
  function typedBlock(): boolean {
    const r = selected();
    if (!r?.collapsed || !blocks.some((b) => b.typed) || blockAt()) return false;
    const lines = toLines(readWithEdges(r));
    const line = lines.find((l) => l.pieces.some(isEdge));
    const [sign, edge] = line?.pieces ?? [];
    const plugin = isText(sign) && edge && isEdge(edge) ? blocks.find((b) => b.typed?.test(sign.text)) : undefined;
    if (!line || !plugin) return false;
    line.block = plugin.name;
    line.pieces.shift();
    redraw(fromLines(lines));
    return true;
  }

  function insertBlocks(pieces: Piece[]): void {
    if (!selected()?.collapsed) document.execCommand("delete");
    const r = selected();
    if (!r) return;
    const all = readWithEdges(r);
    const at = all.findIndex(isEdge);
    redraw(fromLines(toLines(at < 0 ? all : [...all.slice(0, at), ...pieces, ...all.slice(at)])));
  }

  const lineAfter = (box: HTMLElement): ChildNode => (box.nextSibling ? document.createTextNode("\n") : document.createElement("br"));

  function before(n: Node): Range {
    const r = document.createRange();
    r.setStartBefore(n);
    return r;
  }

  function unwrapBlock(box: HTMLElement, caretTo: "start" | "end"): void {
    const nodes = [...draw(stripFiller(read(box))).childNodes, lineAfter(box)];
    swap([box], nodes, () => before(nodes[caretTo === "start" ? 0 : nodes.length - 1]));
  }

  // edgeOfBlock is the block whose first place, or whose empty last line, holds the caret.
  function edgeOfBlock(edge: "start" | "end"): HTMLElement | null {
    const box = blockAt(), r = selected();
    if (!box || !r?.collapsed) return null;
    const before = rangeOf(box), after = rangeOf(box);
    before.setStart(box, 0);
    before.setEnd(r.startContainer, r.startOffset);
    after.setStart(r.startContainer, r.startOffset);
    after.setEnd(box, box.childNodes.length);
    const head = read(before.cloneContents()), last = head[head.length - 1];
    if (edge === "start") return head.length ? null : box;
    if (stripFiller(read(after.cloneContents())).length) return null;
    return !last || (isText(last) && last.text.endsWith("\n")) ? box : null;
  }

  // leaveBlock ends a block at its empty last line and goes on below it.
  function leaveBlock(): boolean {
    const box = edgeOfBlock("end");
    if (!box) return false;
    const pieces = stripFiller(read(box));
    if (!pieces.length) { unwrapBlock(box, "start"); return true; }
    const shorter = box.cloneNode() as HTMLElement;
    shorter.append(draw(stripFiller(pieces)));
    const line = lineAfter(box);
    swap([box], [shorter, line], () => before(line));
    return true;
  }

  function insertAtom(plugin: AtomPlugin): void {
    if (!plugin.create) return;
    const before = new Set(text.querySelectorAll(".rt-atom"));
    insertDrawn([{ atom: plugin.name, data: plugin.create(selected()?.toString() ?? "") }]);
    const made = [...text.querySelectorAll<HTMLElement>(".rt-atom")].find((n) => !before.has(n));
    if (made && plugin.fields) openPopup(made);
  }

  // atomBeside is the atom the caret touches on one side, if there is one.
  function atomBeside(r: Range, back: boolean): HTMLElement | null {
    let n: Node = r.startContainer, at = r.startOffset;
    for (;;) {
      const end = back ? 0 : n instanceof Text ? n.length : n.childNodes.length;
      if (at !== end) {
        if (n instanceof Text) return null;
        n = n.childNodes[back ? at - 1 : at];
        if (n instanceof HTMLElement && n.matches(".rt-atom")) return n;
        if (n.nodeName === "BR" && n !== text.lastChild) return null; // a last <br> only holds the caret
        at = !back ? 0 : n instanceof Text ? n.length : n.childNodes.length;
        continue;
      }
      if (n === text || !n.parentNode) return null;
      at = [...n.parentNode.childNodes].indexOf(n as ChildNode) + (back ? 0 : 1);
      n = n.parentNode;
    }
  }

  function selectAtom(atom: HTMLElement): void {
    const whole = document.createRange();
    whole.selectNode(atom);
    select(whole);
  }

  // eraseBeside erases the atom beside the caret, down to its text if it leaves one.
  function eraseBeside(back: boolean): boolean {
    const r = selected();
    const atom = r?.collapsed ? atomBeside(r, back) : null;
    if (!atom) return false;
    const left = erase(atom);
    const sel = document.getSelection();
    if (!back && sel?.anchorNode instanceof Text) sel.collapse(sel.anchorNode, Math.max(0, sel.anchorOffset - left.length));
    return true;
  }

  // erase replaces an atom with the text it leaves, which it returns.
  function erase(atom: HTMLElement): string {
    const piece = atomOf(atom);
    const left = (piece && atoms.get(piece.atom)?.unwrap?.(piece.data)) ?? "";
    selectAtom(atom);
    if (left) insertDrawn([{ text: left, marks: [] }]);
    else document.execCommand("delete");
    return left;
  }

  function run(plugin: RichPlugin): void {
    focus();
    if (plugin.kind === "mark") toggleMark(plugin);
    else if (plugin.kind === "block") toggleBlock(plugin);
    else insertAtom(plugin);
  }

  function isActive(plugin: RichPlugin): boolean {
    if (plugin.kind === "atom") return false;
    if (plugin.kind === "block") return blockAt()?.dataset.block === plugin.name;
    const r = selected();
    if (r && !r.collapsed) {
      const words = flat(piecesIn(r)).filter((p): p is TextPiece => isText(p) && /\S/.test(p.text));
      return words.length > 0 && words.every((p) => p.marks.includes(plugin.name));
    }
    if (plugin.command) return document.queryCommandState(plugin.command);
    return !!caret && marksAt(caret.startContainer).includes(plugin.name);
  }

  // ---- an atom's popup ----

  // survives says whether the markup can hold this atom: a stray bracket in a
  // field could end a directive early.
  function survives(piece: AtomPiece): boolean {
    const [back, ...rest] = syntax.parse(syntax.write([piece]));
    return !!back && !rest.length && isAtom(back) && back.atom === piece.atom && Object.entries(piece.data).every(([k, v]) => back.data[k] === v);
  }

  function openPopup(atom: HTMLElement): void {
    const again = popup?.atom === atom;
    popup?.dismiss();
    const piece = atomOf(atom);
    const plugin = piece && atoms.get(piece.atom);
    if (again || !piece || !plugin?.fields) return;
    const box = make("div", "rt-popup");
    const inputs = plugin.fields.map((f) => {
      const input = make("textarea", `rt-field ${opts.fieldClass ?? ""}`.trim()) as HTMLTextAreaElement;
      input.rows = 1;
      input.value = piece.data[f.key] ?? "";
      box.append(make("label", "rt-field-label", f.label, input));
      return { key: f.key, input };
    });
    const apply = (): void => {
      const typed = { ...piece.data, ...Object.fromEntries(inputs.map(({ key, input }) => [key, input.value])) };
      const data = plugin.normalize?.(typed) ?? typed;
      const ok = survives({ atom: piece.atom, data });
      for (const { input } of inputs) input.setAttribute("aria-invalid", String(!ok));
      if (!ok) return;
      atom.dataset.atomData = JSON.stringify(data);
      atom.querySelector(".rt-face")?.replaceChildren(plugin.face(data));
      changed();
    };
    const outside = (e: Event): void => {
      if (!box.contains(e.target as Node) && !atom.contains(e.target as Node)) popup?.dismiss();
    };
    const close = (): void => {
      popup = null;
      document.removeEventListener("pointerdown", outside, true);
      box.remove();
    };
    // dismiss also drops an atom that was left empty or unfinished.
    const dismiss = (): void => {
      if (box.contains(document.activeElement)) focus();
      close();
      const left = text.contains(atom) ? atomOf(atom) : null;
      if (!left || (!isBlank(left) && survives(left))) return;
      text.focus();
      erase(atom);
    };
    box.addEventListener("input", apply);
    box.addEventListener("keydown", (e) => {
      const done = e.key === "Escape" || (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey);
      if (!done) return;
      e.preventDefault();
      e.stopPropagation();
      dismiss();
      if (!atom.isConnected) return;
      const after = document.createRange();
      after.setStartAfter(atom);
      caret = after;
      focus();
    });
    document.addEventListener("pointerdown", outside, true);
    popup = { atom, close, dismiss };
    node.append(box);
    const pill = [...atom.getClientRects()].pop() ?? atom.getBoundingClientRect();
    const home = node.getBoundingClientRect();
    box.style.top = `${pill.bottom - home.top + POPUP_GAP}px`;
    box.style.left = `${Math.max(0, Math.min(pill.left - home.left, home.width - box.offsetWidth))}px`;
    const { input } = inputs.find((f) => !f.input.value) ?? inputs[0];
    input.focus();
    input.select();
  }

  // ---- events ----

  text.addEventListener("input", () => {
    adoptStyles(text);
    if (popup && !popup.atom.isConnected) popup.close();
    changed();
  });
  // What was typed as markup, and marks the markup cannot hold, show as they
  // will be stored once the field is left.
  text.addEventListener("blur", () => {
    if (popup) return;
    const now = stripFiller(read(text));
    const stored = syntax.parse(source());
    if (JSON.stringify(now) !== JSON.stringify(stored)) show(stored);
  });
  text.addEventListener("beforeinput", (e) => {
    if (e.inputType === "historyUndo" && undoSwap()) { e.preventDefault(); return; }
    const newLine = e.inputType === "insertParagraph" || e.inputType === "insertLineBreak";
    if ((e.inputType === "insertParagraph" && leaveBlock()) || (newLine && splitItem())) { e.preventDefault(); return; }
    if (e.inputType === "insertText" && e.data === " " && typedBlock()) { e.preventDefault(); return; }
    if (e.inputType === "deleteContentBackward") {
      const box = edgeOfBlock("start");
      if (box) { e.preventDefault(); unwrapBlock(box, "start"); return; }
    }
    if (e.inputType === "insertParagraph" && document.execCommand("insertLineBreak")) e.preventDefault();
    if (/^deleteContent(Back|For)ward$/.test(e.inputType) && eraseBeside(e.inputType === "deleteContentBackward")) e.preventDefault();
  });
  text.addEventListener("keydown", (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    if (e.code === "KeyZ" && undoSwap()) { e.preventDefault(); return; }
    const plugin = plugins.find((p) => p.hotkey === e.code);
    if (!plugin) return;
    e.preventDefault();
    run(plugin);
  });
  text.addEventListener("click", (e) => {
    const open = (e.target as Element).closest(".rt-open");
    const atom = open?.closest<HTMLElement>(".rt-atom");
    if (atom) { e.preventDefault(); openPopup(atom); }
  });
  for (const type of ["copy", "cut"] as const) {
    text.addEventListener(type, (e) => {
      const r = selected();
      if (!r || r.collapsed || !e.clipboardData) return;
      e.preventDefault();
      const pieces = piecesIn(r);
      e.clipboardData.setData("text/plain", syntax.write(pieces));
      e.clipboardData.setData(CLIPBOARD_TYPE, JSON.stringify(pieces));
      if (type === "cut") document.execCommand("delete");
    });
  }
  text.addEventListener("paste", (e) => {
    const from = e.clipboardData;
    if (!from) return;
    const pieces = pasted(from);
    e.preventDefault();
    if (pieces.length) insertDrawn(pieces);
  });

  // pasted reads a clipboard: another editor's pieces, a page's formatting, or
  // plain text, which is taken as the markup it may well be.
  function pasted(from: DataTransfer): Piece[] {
    const own = from.getData(CLIPBOARD_TYPE);
    if (own) {
      const page = document.createElement("div");
      page.append(draw(JSON.parse(own) as Piece[]));
      return read(page);
    }
    const html = from.getData("text/html");
    if (html) {
      const page = document.importNode(new DOMParser().parseFromString(html, "text/html").body, true);
      adoptStyles(page);
      return read(page, [], true);
    }
    return syntax.parse(from.getData("text/plain").replace(/\r\n?/g, "\n"));
  }

  const editor: RichEditor = {
    node,
    get value() { return source(); },
    set value(v: string) { show(syntax.parse(v)); },
    focus,
    run,
    isActive,
    insert,
  };
  carets.set(text, (r) => { caret = r.cloneRange(); current = editor; });
  watchSelection();
  return editor;
}

function drawIcon(markup: string): Element {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "rt-icon");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = markup;
  return svg;
}

// createRichToolbar draws a button per plugin that has one. It works on
// whichever editor has the focus, so one bar serves a whole form; serves narrows
// it to the editors that are its own.
export function createRichToolbar(plugins: RichPlugin[], buttonClass = "", serves: (ed: RichEditor) => boolean = () => true): HTMLElement {
  const bar = make("div", "rt-toolbar");
  bar.setAttribute("role", "toolbar");
  // A button reached by the keyboard has taken the focus from its editor.
  const target = (): RichEditor | null => {
    const ed = bar.contains(document.activeElement) ? current : activeEditor();
    return ed && serves(ed) ? ed : null;
  };
  const refreshers: Array<() => void> = [];
  for (const plugin of plugins) {
    if (!plugin.button) continue;
    const face = plugin.button.icon ? drawIcon(plugin.button.icon) : plugin.kind === "mark" ? make(plugin.tags[0], "", plugin.button.label) : plugin.button.label;
    const b = make("button", buttonClass, face) as HTMLButtonElement;
    b.type = "button";
    b.title = plugin.button.title;
    b.setAttribute("aria-label", plugin.button.title);
    b.addEventListener("mousedown", (e) => e.preventDefault());
    const press = (): void => { target()?.run(plugin); refresh(); };
    b.addEventListener("click", press);
    // iOS may take a tap for a hover and never send its click.
    b.addEventListener("touchend", (e) => {
      const { clientX, clientY } = e.changedTouches[0];
      if (!e.cancelable || !b.contains(document.elementFromPoint(clientX, clientY))) return;
      e.preventDefault();
      press();
    });
    refreshers.push(() => {
      const ed = target();
      b.disabled = !ed;
      if (plugin.kind !== "atom") b.setAttribute("aria-pressed", String(!!ed?.isActive(plugin)));
    });
    bar.append(b);
  }
  const refresh = (): void => { for (const r of refreshers) r(); };
  watchSelection();
  document.addEventListener("selectionchange", refresh);
  watchFocus(refresh);
  refresh();
  return bar;
}
