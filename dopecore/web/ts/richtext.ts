// richtext.ts — a small visual editor over any plain-text markup. The core knows
// documents, not markup: a Syntax turns source text into Pieces and back, and
// plugins say which Marks (bold, italic…) and Atoms (a picture, a pill with
// fields) a document may hold. The source text stays the only thing stored.
//
//   const ed = createRichEditor({ syntax, plugins, onChange: (source) => … });
//   ed.value = source; form.append(ed.node); bar.append(createRichToolbar(plugins));

export type AtomData = Record<string, string>;
export interface TextPiece { text: string; marks: string[] }
export interface AtomPiece { atom: string; data: AtomData }
export type Piece = TextPiece | AtomPiece;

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

export type RichPlugin = MarkPlugin | AtomPlugin;

export interface RichOptions {
  syntax: Syntax;
  plugins: RichPlugin[];
  onChange?(source: string): void;
  label?: string; // the accessible name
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

const isAtom = (p: Piece): p is AtomPiece => "atom" in p;
const sameMarks = (a: string[], b: string[]): boolean => a.length === b.length && a.every((m) => b.includes(m));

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
  const text = make("div", `rt-text ${opts.class ?? ""}`.trim());
  text.contentEditable = "true";
  text.spellcheck = false;
  text.setAttribute("role", "textbox");
  text.setAttribute("aria-multiline", "true");
  if (opts.label) text.setAttribute("aria-label", opts.label);
  const node = make("div", "rt", text);
  let caret: Range | null = null;
  let popup: { atom: HTMLElement; close(): void; dismiss(): void } | null = null;

  // ---- pieces → DOM ----

  function drawAtom(piece: AtomPiece): Node {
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
      let n: Node = document.createTextNode(p.text);
      for (const m of marks) if (p.marks.includes(m.name)) n = make(m.tags[0], "", n);
      frag.append(n);
    }
    return frag;
  }

  function show(pieces: Piece[]): void {
    popup?.close();
    text.replaceChildren(draw(pieces));
    // A last line that is empty, or ends in an atom, needs a <br> to hold a
    // caret; stripFiller takes it off again.
    const last = pieces[pieces.length - 1];
    if (last && (isAtom(last) || last.text.endsWith("\n"))) text.append(document.createElement("br"));
  }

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
      if (last && !isAtom(last) && sameMarks(last.marks, on)) last.text += t;
      else if (t) out.push({ text: t, marks: on });
    };
    const flush = (): void => { if (newLine && out.length) push("\n", []); newLine = false; };
    const walk = (parent: Node, on: string[]): void => {
      for (const n of parent.childNodes) {
        if (n instanceof Text) {
          const pre = !foreign || (n.parentElement?.style.whiteSpace ?? "").startsWith("pre");
          const t = pre ? n.data : n.data.replace(/[ \t\r\n]+/g, " ");
          if (!t || (!pre && t === " " && (newLine || !out.length))) continue;
          flush();
          push(t, on);
          continue;
        }
        if (!(n instanceof HTMLElement) || SILENT.has(n.tagName)) continue;
        const atom = atomOf(n);
        if (atom) { flush(); out.push(atom); continue; }
        const known = foreign ? foreignAtom(n) : null;
        if (known) { flush(); out.push(known); continue; }
        if (n.tagName === "BR") {
          flush();
          const filler = n.parentNode !== root && n === n.parentNode?.lastChild && BLOCKS.has(n.parentElement?.tagName ?? "");
          if (!filler) push("\n", on);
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
    if (last && !isAtom(last) && last.text.endsWith("\n")) {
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
  const source = (): string => syntax.write(stripFiller(read(text)).filter((p) => !isBlank(p)));
  const changed = (): void => { opts.onChange?.(source()); };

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
    const box = document.createElement("div");
    box.append(draw(pieces));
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

  function toggleMark(m: MarkPlugin): void {
    for (const other of marks) if ((m.excludes?.includes(other.name) || other.excludes?.includes(m.name)) && isActive(other)) toggleMark(other);
    if (m.command) { document.execCommand(m.command); return; }
    const r = selected();
    if (!r || r.collapsed) return;
    const pieces = piecesIn(r);
    const on = pieces.every((p) => isAtom(p) || p.marks.includes(m.name));
    insertDrawn(pieces.map((p) => (isAtom(p) ? p : { text: p.text, marks: on ? p.marks.filter((x) => x !== m.name) : [...p.marks, m.name] })));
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
    const sel = document.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(whole);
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
    else insertAtom(plugin);
  }

  function isActive(plugin: RichPlugin): boolean {
    if (plugin.kind === "atom") return false;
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
    if (e.inputType === "insertParagraph" && document.execCommand("insertLineBreak")) e.preventDefault();
    if (/^deleteContent(Back|For)ward$/.test(e.inputType) && eraseBeside(e.inputType === "deleteContentBackward")) e.preventDefault();
  });
  text.addEventListener("keydown", (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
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
// whichever editor has the focus, so one bar serves a whole form.
export function createRichToolbar(plugins: RichPlugin[], buttonClass = ""): HTMLElement {
  const bar = make("div", "rt-toolbar");
  bar.setAttribute("role", "toolbar");
  // A button reached by the keyboard has taken the focus from its editor.
  const target = (): RichEditor | null => (bar.contains(document.activeElement) ? current : activeEditor());
  const refreshers: Array<() => void> = [];
  for (const plugin of plugins) {
    if (!plugin.button) continue;
    const face = plugin.button.icon ? drawIcon(plugin.button.icon) : plugin.kind === "mark" ? make(plugin.tags[0], "", plugin.button.label) : plugin.button.label;
    const b = make("button", buttonClass, face) as HTMLButtonElement;
    b.type = "button";
    b.title = plugin.button.title;
    b.setAttribute("aria-label", plugin.button.title);
    b.addEventListener("mousedown", (e) => e.preventDefault());
    b.addEventListener("click", () => { target()?.run(plugin); refresh(); });
    refreshers.push(() => {
      const ed = target();
      b.disabled = !ed;
      if (plugin.kind === "mark") b.setAttribute("aria-pressed", String(!!ed?.isActive(plugin)));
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
