// richmarkdown.ts — markdown for richtext.ts: CommonMark as goldmark renders it
// with Linkify, Strikethrough and hard wraps (a single newline is a line
// break). The Syntax reads bold, italic, strikethrough, code, inline links,
// quotes and bulleted and numbered lists; what it has no piece for (a heading,
// a picture, raw HTML, code blocks) stays a "raw" atom holding its source. A
// bare URL stays text, as the renderer links it by itself.
//
// write keeps the spelling of every line that the editor did not change: the
// syntax remembers what it last read and copies those lines through, so source
// nobody touched comes back byte for byte. What is new is written plainly, with
// a backslash only where a character would otherwise turn into markup.
import { stockList, stockMark, stockQuote } from "./richmarks.js";
import { joinLines, splitLines, toLines, fromLines, type Box, type Line } from "./richlines.js";
import type { AtomPiece, AtomPlugin, InlinePiece, Piece, PluginButton, RichPlugin, Syntax, TextPiece } from "./richtext.js";

export const MD_LINK = "link";
export const MD_RAW = "raw";
const QUOTE = "quote";
const BULLETS = "bullets";
const NUMBERS = "numbers";
const MARKS = ["bold", "italic", "strike", "code"];
// Source lines at most this many units long on both sides are matched line by line.
const MATCH_CELLS = 1_000_000;
// write remembers this many of the documents it read, the largest ones.
const REMEMBERED = 4;

const isText = (p: Piece | undefined): p is TextPiece => !!p && "text" in p;
const isAtom = (p: Piece | undefined): p is AtomPiece => !!p && "atom" in p;
const raw = (source: string): AtomPiece => ({ atom: MD_RAW, data: { source } });
const blank = (s: string): boolean => /^[ \t]*$/.test(s);

// ---- characters ----

const ASCII_PUNCT = /^[!-/:-@[-`{-~]$/;
const isSpace = (c: string | undefined): boolean => c === undefined || /\s/u.test(c);
const isPunct = (c: string | undefined): boolean => c !== undefined && /[\p{P}\p{S}]/u.test(c);

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", shy: "\u00ad", copy: "\u00a9", reg: "\u00ae", trade: "\u2122",
  laquo: "\u00ab", raquo: "\u00bb", mdash: "\u2014", ndash: "\u2013", hellip: "\u2026", bull: "\u2022", middot: "\u00b7", deg: "\u00b0",
  times: "\u00d7", minus: "\u2212", plusmn: "\u00b1", euro: "\u20ac", lsquo: "\u2018", rsquo: "\u2019", ldquo: "\u201c", rdquo: "\u201d", bdquo: "\u201e", numero: "\u2116",
};

function entity(s: string, i: number): [string, number] | null {
  const m = /^&(?:#[xX]([0-9a-fA-F]{1,6})|#(\d{1,7})|([A-Za-z][A-Za-z0-9]{1,31}));/.exec(s.slice(i, i + 40));
  if (!m) return null;
  if (m[3]) return m[3] in ENTITIES ? [ENTITIES[m[3]], m[0].length] : null;
  const code = Number.parseInt(m[1] ?? m[2], m[1] ? 16 : 10);
  return [code && code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd", m[0].length];
}

const unescape = (s: string): string => s.replace(/\\([!-/:-@[-`{-~])/g, "$1").replace(/&[#A-Za-z0-9]+;/g, (e) => entity(e, 0)?.[0] ?? e);

// The renderer's Linkify, with its own expressions and the way it trims a link's end.
const URL_RE = /^(?:https?|ftp):\/\/[-a-zA-Z0-9@:%._+~#=]{1,256}\.[a-z]+(?::\d+)?(?:[/#?][-a-zA-Z0-9@:%_+.~#$!?&/=();,'">^{}[\]`]*)?/;
const WWW_RE = /^www\.[-a-zA-Z0-9@:%._+~#=]{1,256}\.[a-z]+(?:[/#?][-a-zA-Z0-9@:%_+.~#!?&/=();,'">^{}[\]`]*)?/;
const LINKIFY_AFTER = " *_~(\n";

function linkified(s: string, i: number): number {
  if (i > 0 && !LINKIFY_AFTER.includes(s[i - 1])) return 0;
  const rest = s.slice(i);
  const m = URL_RE.exec(rest) ?? WWW_RE.exec(rest);
  if (!m) return 0;
  let end = m[0].length;
  while (end > 0 && "?!.,:*_~".includes(m[0][end - 1])) end--;
  const url = m[0].slice(0, end);
  if (url.endsWith(")")) end -= Math.max(0, (url.match(/\)/g) ?? []).length - (url.match(/\(/g) ?? []).length);
  else if (url.endsWith(";")) {
    const amp = /&[A-Za-z0-9]+;$/.exec(url);
    if (amp) end -= amp[0].length;
  }
  return end;
}

const TAG_NAME = "[A-Za-z][A-Za-z0-9-]*";
const ATTRIBUTE = `(?:\\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\\s*=\\s*(?:[^\\s"'=<>\`]+|'[^']*'|"[^"]*"))?)`;
const OPEN_TAG = `<${TAG_NAME}${ATTRIBUTE}*\\s*/?>`;
const CLOSE_TAG = `</${TAG_NAME}\\s*>`;
const INLINE_HTML = new RegExp(`^(?:${OPEN_TAG}|${CLOSE_TAG}|<!--[^]*?-->|<\\?[^]*?\\?>|<![A-Za-z][^>]*>|<!\\[CDATA\\[[^]*?\\]\\]>)`);
const AUTOLINK = /^<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*)>/;
const EMAIL = /^<([a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*)>/;
const SCHEME_URL = /^[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*$/;
const AUTO_EMAIL = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*$/;

const label = (s: string): string => s.trim().replace(/\s+/g, " ").toLowerCase();

// ---- inline ----

type Tok =
  | { k: "text"; s: string; bracket?: true }
  | { k: "code"; s: string }
  | { k: "atom"; p: AtomPiece }
  | { k: "br"; line: number }
  | { k: "delim"; ch: string; len: number; orig: number; open: boolean; close: boolean; live: boolean };

interface Pair { o: number; c: number; mark: string }
interface Bracket { tok: number; src: number; image: boolean; live: boolean }

// A break between two lines of the output: the source line it ends, and
// whether a mark runs across it.
export interface Break { line: number; joined: boolean }

function delimiter(s: string, i: number, ch: string, n: number): Tok {
  const before = i > 0 ? s[i - 1] : undefined, after = s[i + n];
  const left = !isSpace(after) && (!isPunct(after) || isSpace(before) || isPunct(before));
  const right = !isSpace(before) && (!isPunct(before) || isSpace(after) || isPunct(after));
  const open = ch === "_" ? left && (!right || isPunct(before)) : left;
  const close = ch === "_" ? right && (!left || isPunct(after)) : right;
  return { k: "delim", ch, len: n, orig: n, open, close, live: true };
}

function emphasis(toks: Tok[], from: number, pairs: Pair[]): void {
  const ds = toks.map((t, i) => (i >= from && t.k === "delim" && t.live ? i : -1)).filter((i) => i >= 0);
  ds.forEach((ci, cn) => {
    const c = toks[ci] as Extract<Tok, { k: "delim" }>;
    while (c.close && c.len > 0) {
      let on = -1;
      for (let j = cn - 1; j >= 0; j--) {
        const o = toks[ds[j]] as Extract<Tok, { k: "delim" }>;
        if (!o.live || !o.open || o.len === 0 || o.ch !== c.ch) continue;
        if (c.ch !== "~" && (o.close || c.open) && (o.orig + c.orig) % 3 === 0 && !(o.orig % 3 === 0 && c.orig % 3 === 0)) continue;
        on = j;
        break;
      }
      if (on < 0) break;
      const o = toks[ds[on]] as Extract<Tok, { k: "delim" }>;
      const use = c.ch === "~" ? Math.min(o.len, c.len) : o.len >= 2 && c.len >= 2 ? 2 : 1;
      pairs.push({ o: ds[on], c: ci, mark: c.ch === "~" ? "strike" : use === 2 ? "bold" : "italic" });
      for (let j = on + 1; j < cn; j++) (toks[ds[j]] as Extract<Tok, { k: "delim" }>).live = false;
      o.len -= use;
      c.len -= use;
    }
  });
  for (const i of ds) (toks[i] as Extract<Tok, { k: "delim" }>).live = false;
}

function plainOf(toks: Tok[]): string {
  return toks.map((t) => {
    if (t.k === "text" || t.k === "code") return t.s;
    if (t.k === "br") return " ";
    if (t.k === "delim") return t.ch.repeat(t.len);
    return t.p.data.text ?? t.p.data.source ?? "";
  }).join("");
}

// destination reads "(url "title")" from i, the place after "]".
function destination(s: string, i: number): { url: string; title: string; end: number } | null {
  if (s[i] !== "(") return null;
  let p = i + 1;
  const skip = (): void => { while (p < s.length && /[ \t\n]/.test(s[p])) p++; };
  skip();
  let url = "";
  if (s[p] === "<") {
    const end = s.indexOf(">", p);
    const inner = end < 0 ? null : s.slice(p + 1, end);
    if (inner === null || /[<\n]/.test(inner)) return null;
    url = inner;
    p = end + 1;
  } else {
    const start = p;
    let depth = 0;
    for (; p < s.length; p++) {
      const ch = s[p];
      if (ch === "\\" && ASCII_PUNCT.test(s[p + 1] ?? "")) { p++; continue; }
      if (/[\s\0-\x1f]/.test(ch)) break;
      if (ch === "(") depth++;
      if (ch === ")" && depth-- === 0) break;
    }
    if (depth > 0) return null;
    url = s.slice(start, p);
  }
  const beforeTitle = p;
  skip();
  let title = "";
  const quote = s[p];
  if (p > beforeTitle && (quote === '"' || quote === "'" || quote === "(")) {
    const close = quote === "(" ? ")" : quote;
    let q = p + 1;
    for (; q < s.length && s[q] !== close; q++) if (s[q] === "\\") q++;
    if (q >= s.length) return null;
    title = s.slice(p + 1, q);
    p = q + 1;
    skip();
  }
  if (s[p] !== ")") return null;
  return { url: unescape(url), title: unescape(title), end: p + 1 };
}

// inline reads a paragraph whose lines have lost their indent.
export function inline(s: string, defs: ReadonlySet<string> = new Set()): { pieces: InlinePiece[]; breaks: Break[] } {
  const toks: Tok[] = [];
  const brackets: Bracket[] = [];
  let line = 0;
  const text = (t: string): void => {
    const last = toks[toks.length - 1];
    if (last?.k === "text" && !last.bracket) last.s += t;
    else toks.push({ k: "text", s: t });
  };
  for (let i = 0; i < s.length;) {
    const c = s[i];
    const url = c === "h" || c === "f" || c === "w" ? (brackets.length ? 0 : linkified(s, i)) : 0;
    if (url) { text(s.slice(i, i + url)); i += url; continue; }
    if (c === "\\") {
      if (s[i + 1] === "\n") { toks.push({ k: "br", line: line++ }); i += 2; continue; }
      if (ASCII_PUNCT.test(s[i + 1] ?? "")) { text(s[i + 1]); i += 2; continue; }
      text(c);
      i++;
      continue;
    }
    if (c === "\n") {
      const last = toks[toks.length - 1];
      if (last?.k === "text") last.s = last.s.replace(/[ \t]+$/, "");
      toks.push({ k: "br", line: line++ });
      i++;
      while (s[i] === " " || s[i] === "\t") i++;
      continue;
    }
    if (c === "`") {
      const n = /^`+/.exec(s.slice(i))![0].length;
      const close = new RegExp(`(?<!\`)\`{${n}}(?!\`)`, "g");
      close.lastIndex = i + n;
      const m = close.exec(s);
      if (!m) { text("`".repeat(n)); i += n; continue; }
      let code = s.slice(i + n, m.index);
      line += (code.match(/\n/g) ?? []).length;
      code = code.replace(/\n/g, " ");
      if (/^ [^]*[^ ][^]* $/.test(code)) code = code.slice(1, -1);
      toks.push({ k: "code", s: code });
      i = m.index + n;
      continue;
    }
    if (c === "&") {
      const e = entity(s, i);
      if (e) { text(e[0]); i += e[1]; continue; }
    }
    if (c === "<") {
      const rest = s.slice(i);
      const auto = AUTOLINK.exec(rest), mail = EMAIL.exec(rest), html = INLINE_HTML.exec(rest);
      if (auto || mail) {
        const m = (auto ?? mail)!;
        toks.push({ k: "atom", p: { atom: MD_LINK, data: { text: m[1], url: auto ? m[1] : `mailto:${m[1]}` } } });
        i += m[0].length;
        continue;
      }
      if (html) {
        line += (html[0].match(/\n/g) ?? []).length;
        toks.push({ k: "atom", p: raw(html[0]) });
        i += html[0].length;
        continue;
      }
    }
    if (c === "[" || (c === "!" && s[i + 1] === "[")) {
      const image = c === "!";
      brackets.push({ tok: toks.length, src: i, image, live: true });
      toks.push({ k: "text", s: image ? "![" : "[", bracket: true });
      i += image ? 2 : 1;
      continue;
    }
    if (c === "]") {
      const b = brackets.pop();
      if (!b || !b.live) { text("]"); i++; continue; }
      const dest = destination(s, i + 1);
      let end = dest?.end ?? -1;
      if (!dest) {
        const ref = /^\[((?:[^[\]\\]|\\.){0,999})\]/.exec(s.slice(i + 1));
        const inner = s.slice(b.src + (b.image ? 2 : 1), i);
        const name = ref && ref[1] ? ref[1] : inner;
        if (defs.has(label(name)) && !/^\[[^\]]*$/.test(s.slice(i + 1))) end = i + 1 + (ref ? ref[0].length : 0);
      }
      if (end < 0) { text("]"); i++; continue; }
      const inside: Pair[] = [];
      emphasis(toks, b.tok + 1, inside);
      const words = plainOf(toks.slice(b.tok + 1));
      const atom = dest && !b.image ? { atom: MD_LINK, data: { text: words, url: dest.url, ...(dest.title ? { title: dest.title } : {}) } } : raw(s.slice(b.src, end));
      line += (s.slice(i, end).match(/\n/g) ?? []).length;
      toks.splice(b.tok, toks.length - b.tok, { k: "atom", p: atom });
      if (!b.image) for (const o of brackets) if (!o.image) o.live = false;
      i = end;
      continue;
    }
    if (c === "*" || c === "_" || c === "~") {
      const n = new RegExp(`^\\${c}+`).exec(s.slice(i))![0].length;
      if (c === "~" && n > 2) text(c.repeat(n));
      else toks.push(delimiter(s, i, c, n));
      i += n;
      continue;
    }
    text(c);
    i++;
  }
  const pairs: Pair[] = [];
  emphasis(toks, 0, pairs);
  const pieces: InlinePiece[] = [];
  const breaks: Break[] = [];
  const marksAt = (i: number): string[] => sortMarks(pairs.filter((p) => p.o < i && i < p.c).map((p) => p.mark));
  toks.forEach((t, i) => {
    if (t.k === "br") { breaks.push({ line: t.line, joined: marksAt(i).length > 0 }); pushPiece(pieces, { text: "\n", marks: [] }); return; }
    if (t.k === "atom") { pieces.push(t.p); return; }
    const words = t.k === "delim" ? t.ch.repeat(t.len) : t.s;
    pushPiece(pieces, { text: words, marks: t.k === "code" ? sortMarks([...marksAt(i), "code"]) : marksAt(i) });
  });
  return { pieces, breaks };
}

function sortMarks(marks: string[]): string[] {
  return MARKS.filter((m) => marks.includes(m));
}

function pushPiece(out: InlinePiece[], p: InlinePiece): void {
  const last = out[out.length - 1];
  if (isText(p) && !p.text) return;
  if (isText(p) && isText(last) && last.marks.join() === p.marks.join()) last.text += p.text;
  else out.push(isText(p) ? { text: p.text, marks: [...p.marks] } : p);
}

// ---- blocks ----

const indentOf = (s: string): number => {
  let n = 0;
  for (const ch of s) {
    if (ch === " ") n++;
    else if (ch === "\t") n += 4 - (n % 4);
    else break;
  }
  return n;
};

// stripIndent takes n columns of indent off a line.
function stripIndent(s: string, n: number): string {
  let col = 0, i = 0;
  while (i < s.length && col < n && (s[i] === " " || s[i] === "\t")) {
    col += s[i] === "\t" ? 4 - (col % 4) : 1;
    i++;
  }
  return " ".repeat(Math.max(0, col - n)) + s.slice(i);
}

const HTML6 = "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul";
const HTML_STARTS: Array<[RegExp, RegExp | null]> = [
  [/^<(?:script|pre|style|textarea)(?:\s|>|$)/i, /<\/(?:script|pre|style|textarea)>/i],
  [/^<!--/, /-->/],
  [/^<\?/, /\?>/],
  [/^<![A-Za-z]/, />/],
  [/^<!\[CDATA\[/, /\]\]>/],
  [new RegExp(`^</?(?:${HTML6})(?:\\s|/?>|$)`, "i"), null],
];
const HTML7 = new RegExp(`^(?:${OPEN_TAG}|${CLOSE_TAG})\\s*$`);

type Start = "heading" | "hr" | "fence" | "quote" | "list" | "html" | "code" | "def";

interface Marker { indent: number; bullet: string; number: number; width: number; rest: string }

function marker(line: string): Marker | null {
  const indent = indentOf(line);
  if (indent > 3) return null;
  const t = stripIndent(line, indent);
  const m = /^([-+*]|(\d{1,9})([.)]))(?:([ \t]+)(.*)|$)/.exec(t);
  if (!m) return null;
  const spaces = m[4] ? indentOf(m[4]) : 0;
  const rest = m[5] ?? "";
  const gap = !rest || spaces > 4 ? 1 : spaces;
  return { indent, bullet: m[3] ?? m[1], number: m[2] ? Number(m[2]) : -1, width: indent + m[1].length + gap, rest: spaces > 4 ? " ".repeat(spaces - 1) + rest : rest };
}

const HR = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const SETEXT = /^ {0,3}(?:=+|-+)[ \t]*$/;
const DEF = /^ {0,3}\[((?:[^[\]\\]|\\.){1,999})\]:[ \t]*\S/;

// startOf says which block a line opens; inside a paragraph (cont) fewer can.
function startOf(line: string, cont: boolean): Start | null {
  if (blank(line)) return null;
  const indent = indentOf(line);
  if (indent >= 4) return cont ? null : "code";
  const t = stripIndent(line, indent);
  if (/^#{1,6}(?:[ \t]|$)/.test(t)) return "heading";
  if (HR.test(line)) return "hr";
  if (/^(?:`{3,}[^`]*$|~{3,})/.test(t)) return "fence";
  if (t.startsWith(">")) return "quote";
  const m = marker(line);
  if (m && !(cont && (!m.rest.trim() || (m.number >= 0 && m.number !== 1)))) return "list";
  if (HTML_STARTS.some(([re]) => re.test(t)) || (!cont && HTML7.test(t))) return "html";
  if (!cont && DEF.test(line)) return "def";
  return null;
}

const sameList = (a: Marker, b: Marker): boolean => a.bullet === b.bullet && (a.number < 0) === (b.number < 0);

interface Unit { line: Line; from: number; to: number; group: number; marker?: string }
interface ListStyle { bullet: string; same: boolean }

interface ReadState { defs: Set<string>; group: number; styles: Map<number, ListStyle>; nextBox: number }

// blocks reads lines; src are their numbers in the whole source. In a quote or
// an item (nested) a block that could not be held there stays raw.
function blocks(lines: string[], src: number[], nested: boolean, st: ReadState): Unit[] {
  const out: Unit[] = [];
  let para: number[] = [];
  let absorb = false;
  const unit = (pieces: InlinePiece[], from: number, to: number, box: Box | null = null, extra: Partial<Unit> = {}): void => {
    out.push({ line: { pieces, box }, from: src[from], to: src[to], group: ++st.group, ...extra });
  };
  const flush = (): void => {
    if (!para.length) return;
    const text = para.map((i, k) => (k === para.length - 1 ? lines[i].replace(/^[ \t]+|[ \t]+$/g, "") : lines[i].replace(/^[ \t]+/, ""))).join("\n");
    const { pieces, breaks } = inline(text, st.defs);
    const parts = splitLines(pieces);
    let first = 0, group = ++st.group;
    parts.forEach((p, k) => {
      const last = k < breaks.length ? breaks[k].line : para.length - 1;
      out.push({ line: { pieces: p, box: null }, from: src[para[first]], to: src[para[last]], group });
      if (k < breaks.length && !breaks[k].joined) group = ++st.group;
      first = last + 1;
    });
    para = [];
  };
  const rawUnit = (from: number, to: number, body: string[] = lines.slice(from, to + 1)): void => {
    unit([raw(body.join("\n"))], from, to);
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (blank(line)) {
      flush();
      if (absorb) absorb = false;
      else unit([], i, i);
      i++;
      continue;
    }
    absorb = false;
    const cont = para.length > 0;
    if (cont && SETEXT.test(line)) {
      const from = para[0];
      para = [];
      rawUnit(from, i);
      i++;
      continue;
    }
    const start = startOf(line, cont);
    if (!start) { para.push(i); i++; continue; }
    flush();
    const t = stripIndent(line, indentOf(line));
    if (start === "heading" || start === "hr" || start === "def") { rawUnit(i, i); i++; continue; }
    if (start === "fence") {
      const fence = /^(`{3,}|~{3,})/.exec(t)![1];
      let j = i + 1;
      while (j < lines.length && !new RegExp(`^ {0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}[ \\t]*$`).test(lines[j])) j++;
      const end = Math.min(j, lines.length - 1);
      rawUnit(i, end);
      i = end + 1;
      continue;
    }
    if (start === "html") {
      const close = HTML_STARTS.find(([re]) => re.test(t))?.[1];
      let j = i;
      if (close) while (j < lines.length - 1 && !close.test(lines[j])) j++;
      else while (j + 1 < lines.length && !blank(lines[j + 1])) j++;
      rawUnit(i, j);
      i = j + 1;
      continue;
    }
    if (start === "code") {
      let j = i;
      for (let k = i + 1; k < lines.length; k++) {
        if (indentOf(lines[k]) >= 4) j = k;
        else if (!blank(lines[k])) break;
      }
      rawUnit(i, j);
      i = j + 1;
      continue;
    }
    if (start === "quote") {
      const body: string[] = [], at: number[] = [];
      let inPara = false, j = i;
      for (; j < lines.length; j++) {
        const m = /^ {0,3}> ?(.*)$/.exec(lines[j]);
        if (m) {
          inPara = !blank(m[1]) && (inPara ? !startOf(m[1], true) : !startOf(m[1], false));
          body.push(m[1]);
        } else if (inPara && !blank(lines[j]) && !startOf(lines[j], true)) body.push(lines[j]);
        else break;
        at.push(j);
      }
      if (nested) rawUnit(i, j - 1);
      else {
        const box: Box = { kind: "block", name: QUOTE, id: ++st.nextBox };
        for (const u of blocks(body, at.map((k) => src[k]), true, st)) out.push({ ...u, line: { ...u.line, box } });
        absorb = true;
      }
      i = j;
      continue;
    }
    // A list.
    let m = marker(line)!;
    if (nested) {
      const end = listEnd(lines, i, m);
      rawUnit(i, end - 1);
      i = end;
      continue;
    }
    const box: Box = { kind: "list", name: m.number < 0 ? BULLETS : NUMBERS, id: ++st.nextBox, ...(m.number >= 0 && m.number !== 1 ? { start: m.number } : {}) };
    const numbers: number[] = [];
    for (;;) {
      const end = itemEnd(lines, i, m);
      const body = [m.rest, ...lines.slice(i + 1, end).map((l) => (indentOf(l) >= m.width ? stripIndent(l, m.width) : l.replace(/^[ \t]+/, "")))];
      const at = body.map((_, k) => src[i + k]);
      if (body.length > 1 && blank(body[0])) { body.shift(); at.shift(); }
      const inner = blocks(body, at, true, st);
      const pieces = joinLines(inner.map((u) => u.line.pieces));
      out.push({ line: { pieces, box }, from: src[i], to: src[end - 1], group: ++st.group, marker: lines[i] });
      numbers.push(m.number);
      let k = end;
      while (k < lines.length && blank(lines[k])) k++;
      const next = k < lines.length && !HR.test(lines[k]) ? marker(lines[k]) : null;
      if (!next || !sameList(m, next)) { i = end; break; }
      i = k;
      m = next;
    }
    st.styles.set(box.id, { bullet: m.bullet, same: numbers.length > 1 && numbers.every((n) => n === numbers[0]) });
    absorb = true;
  }
  flush();
  return out;
}

// itemEnd is the line after the last one of the item that starts at i.
function itemEnd(lines: string[], i: number, m: Marker): number {
  let j = i + 1, inPara = !blank(m.rest) && !startOf(m.rest, false);
  while (j < lines.length) {
    const l = lines[j];
    if (blank(l)) {
      let k = j;
      while (k < lines.length && blank(lines[k])) k++;
      if (blank(m.rest) && j === i + 1) return j;
      if (k < lines.length && indentOf(lines[k]) >= m.width) { j = k; inPara = false; continue; }
      return j;
    }
    if (indentOf(l) >= m.width) {
      const c = stripIndent(l, m.width);
      inPara = inPara ? !startOf(c, true) : !startOf(c, false);
      j++;
      continue;
    }
    const next = HR.test(l) ? null : marker(l);
    if (next) return j;
    if (inPara && !startOf(l, true) && !SETEXT.test(l)) { j++; continue; }
    return j;
  }
  return j;
}

function listEnd(lines: string[], i: number, m: Marker): number {
  for (;;) {
    const end = itemEnd(lines, i, m);
    let k = end;
    while (k < lines.length && blank(lines[k])) k++;
    const next = k < lines.length && !HR.test(lines[k]) ? marker(lines[k]) : null;
    if (!next || !sameList(m, next)) return end;
    i = k;
    m = next;
  }
}

// ---- a document read ----

interface Doc {
  lines: string[];
  units: Unit[];
  keys: string[];
  tail: string;
  crlf: boolean;
  styles: Map<number, ListStyle>;
  pieces: Piece[];
}

function read(source: string): Doc {
  const crlf = /\r\n/.test(source) && !/(^|[^\r])\n/.test(source);
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const defs = new Set<string>();
  lines.forEach((l, i) => {
    const m = DEF.exec(l);
    if (m && (i === 0 || blank(lines[i - 1]) || DEF.test(lines[i - 1]))) defs.add(label(m[1]));
  });
  const st: ReadState = { defs, group: 0, styles: new Map(), nextBox: 0 };
  const units = blocks(lines, lines.map((_, i) => i), false, st);
  // Empty lines after the last block cannot be pieces: they are the tail.
  let last = units.length;
  while (last > 0 && !units[last - 1].line.box && !units[last - 1].line.pieces.length) last--;
  if (last > 0 && units[last - 1].line.box) units.length = last;
  const end = units.length ? units[units.length - 1].to : -1;
  const tail = end >= 0 && end < lines.length - 1 ? `\n${lines.slice(end + 1).join("\n")}` : "";
  const pieces = fromLines(units.map((u) => u.line));
  return { lines, units, keys: units.map((u) => keyOf(u.line)), tail, crlf, styles: st.styles, pieces };
}

// ---- what markdown can hold ----

function normalLine(pieces: InlinePiece[]): InlinePiece[] {
  const out: InlinePiece[] = [];
  for (const row of splitLines(pieces)) {
    if (out.length) pushPiece(out, { text: "\n", marks: [] });
    const kept = row.flatMap((p): InlinePiece[] => {
      if (isText(p)) return [{ text: p.text, marks: sortMarks(p.marks) }];
      if (p.atom === MD_LINK && !p.data.url?.trim()) return p.data.text ? [{ text: p.data.text, marks: [] }] : [];
      if (p.atom === MD_RAW && !p.data.source) return [];
      return [p];
    });
    // Marks keep off the spaces at their ends, and a line off its own.
    const flatText: InlinePiece[] = [];
    for (const p of kept) {
      if (!isText(p) || !p.marks.length || p.marks.includes("code")) { flatText.push(p); continue; }
      const m = /^(\s*)([^]*?)(\s*)$/.exec(p.text)!;
      flatText.push({ text: m[1], marks: [] }, { text: m[2], marks: p.marks }, { text: m[3], marks: [] });
    }
    const solid = (p: InlinePiece): boolean => !isText(p) || p.marks.includes("code") || !blank(p.text);
    const first = flatText.findIndex(solid);
    const last = flatText.length - 1 - [...flatText].reverse().findIndex(solid);
    if (first < 0) continue;
    flatText.slice(first, last + 1).forEach((p, k, all) => {
      if (!isText(p) || p.marks.includes("code")) { if (!isText(p) || p.text) out.push(p); return; }
      let t = p.text;
      if (k === 0) t = t.replace(/^[ \t]+/, "");
      if (k === all.length - 1) t = t.replace(/[ \t]+$/, "");
      pushPiece(out, { text: t, marks: p.marks });
    });
  }
  return out;
}

function keyOf(line: Line): string {
  return `${line.box ? `${line.box.kind}:${line.box.name}` : "flow"}${JSON.stringify(normalLine(line.pieces))}`;
}

function normalize(pieces: Piece[]): Line[] {
  return toLines(pieces).map((l) => ({ pieces: normalLine(l.pieces), box: l.box }));
}

// ---- writing ----

const CANDIDATES = new Set(["\\", "*", "_", "~", "[", "]", "<", "&", "`", "!"]);

type Seg = { lit: string } | { ch: string; forced?: boolean };

// spellLine is a line of pieces as segments: the characters that may need a
// backslash, and what is written as it is.
function spellLine(pieces: InlinePiece[]): Seg[] {
  const segs: Seg[] = [];
  const open: string[] = [];
  const delim = (m: string, opening: boolean, k: number): string => {
    if (m === "bold") return "**";
    if (m === "strike") return "~~";
    const near = opening ? textAt(pieces, k, -1) : textAt(pieces, k, 1);
    return /[\p{L}\p{N}]/u.test(near) ? "*" : "_";
  };
  const opened = new Map<string, string>();
  const close = (until: (m: string) => boolean, k: number): void => {
    while (open.length && open.some(until)) {
      const m = open.pop()!;
      segs.push({ lit: opened.get(m) ?? delim(m, false, k) });
    }
  };
  pieces.forEach((p, k) => {
    const marks = isText(p) ? p.marks.filter((m) => m !== "code") : [];
    close((m) => !marks.includes(m), k);
    const ends = (m: string): number => { let j = k; while (j + 1 < pieces.length && isText(pieces[j + 1]) && (pieces[j + 1] as TextPiece).marks.includes(m)) j++; return j; };
    for (const m of marks.filter((x) => !open.includes(x)).sort((a, b) => ends(b) - ends(a))) {
      const d = delim(m, true, k);
      opened.set(m, d === "_" && /[\p{L}\p{N}]/u.test(textAt(pieces, ends(m), 1)) ? "*" : d);
      segs.push({ lit: opened.get(m)! });
      open.push(m);
    }
    if (!isText(p)) { segs.push(...spellAtom(p)); return; }
    if (p.marks.includes("code")) { segs.push({ lit: codeSpan(p.text) }); return; }
    for (const ch of p.text) segs.push({ ch });
  });
  close(() => true, pieces.length);
  return segs;
}

function textAt(pieces: InlinePiece[], k: number, side: -1 | 1): string {
  const p = pieces[k + side];
  if (!p) return "";
  if (!isText(p)) return "x";
  return side < 0 ? p.text.slice(-1) : p.text.slice(0, 1);
}

function codeSpan(code: string): string {
  const longest = Math.max(0, ...(code.match(/`+/g) ?? []).map((r) => r.length));
  const fence = "`".repeat(longest + 1);
  const pad = code.startsWith("`") || code.endsWith("`") || /^ [^]*[^ ][^]* $/.test(code) ? " " : "";
  return `${fence}${pad}${code}${pad}${fence}`;
}

function spellAtom(p: AtomPiece): Seg[] {
  if (p.atom === MD_RAW) return [{ lit: p.data.source ?? "" }];
  if (p.atom !== MD_LINK) return [];
  const { text = "", url = "", title = "" } = p.data;
  if (!title && text === url && SCHEME_URL.test(url)) return [{ lit: `<${url}>` }];
  if (!title && url === `mailto:${text}` && AUTO_EMAIL.test(text)) return [{ lit: `<${text}>` }];
  const bare = /^[^\s<>]*$/.test(url) && !/\\$/.test(url) && balanced(url);
  const dest = bare && url ? url : `<${url.replace(/[<>\n]/g, encodeURIComponent)}>`;
  const titled = title ? ` "${title.replace(/["\\]/g, "\\$&")}"` : "";
  return [{ lit: "[" }, ...[...text].map((ch): Seg => ({ ch })), { lit: `](${dest}${titled})` }];
}

function balanced(s: string): boolean {
  let depth = 0;
  for (const ch of s) {
    if (ch === "(") depth++;
    else if (ch === ")" && --depth < 0) return false;
  }
  return depth === 0;
}

const render = (segs: Seg[], esc: boolean[]): string => segs.map((s, i) => ("lit" in s ? s.lit : esc[i] ? `\\${s.ch}` : s.ch)).join("");

// lineStartEscape marks the character that keeps a line from opening a block.
function lineStartEscape(segs: Seg[], cont: boolean): void {
  const bare = render(segs, []);
  const start = startOf(bare, cont);
  if ((!start && !(cont && SETEXT.test(bare))) || start === "code") return;
  const first = segs.findIndex((s) => "ch" in s && /\S/.test(s.ch));
  if (first < 0 || !("ch" in segs[first])) return;
  let at = first;
  if (start === "list" && /\d/.test((segs[first] as { ch: string }).ch)) at = segs.findIndex((s, i) => i > first && "ch" in s && /[.)]/.test(s.ch));
  if (start === "html" && (segs[first] as { ch: string }).ch !== "<") return;
  if (at >= 0) (segs[at] as { ch: string; forced?: boolean }).forced = true;
}

// paragraph writes lines that are read together: escaping as little as keeps
// them reading as these pieces.
function paragraph(rows: InlinePiece[][]): string[] {
  for (let tries = 0; ; tries++) {
    const lineSegs = rows.map((r) => spellLine(r));
    lineSegs.forEach((segs, k) => lineStartEscape(segs, k > 0));
    const segs: Seg[] = lineSegs.flatMap((s, k) => (k ? [{ lit: "\n" }, ...s] : s));
    const want = JSON.stringify(joinLines(rows));
    const forced = segs.map((s) => "ch" in s && !!s.forced);
    const reads = (esc: boolean[]): boolean => JSON.stringify(inline(render(segs, esc)).pieces) === want;
    const all = segs.map((s, i) => forced[i] || ("ch" in s && CANDIDATES.has(s.ch)));
    // Each line by itself, as a raw atom may hold newlines of its own.
    const byLine = (esc: boolean[]): string[] => {
      let at = 0;
      return lineSegs.map((line, k) => {
        at += k ? 1 : 0;
        const text = render(line, esc.slice(at, at + line.length));
        at += line.length;
        return text;
      });
    };
    if (reads(forced)) return byLine(forced);
    if (reads(all)) {
      const esc = [...all];
      for (let i = 0; i < segs.length; i++) {
        if (!esc[i] || forced[i]) continue;
        esc[i] = false;
        if (!reads(esc)) esc[i] = true;
      }
      return byLine(esc);
    }
    // Marks the markup cannot hold here go, line by line.
    const got = splitLines(inline(render(segs, all)).pieces);
    const bad = rows.findIndex((r, k) => JSON.stringify(r) !== JSON.stringify(got[k] ?? []));
    if (tries > rows.length || bad < 0) return byLine(all);
    rows = rows.map((r, k) => (k === bad ? normalLine(r.map((p) => (isText(p) ? { text: p.text, marks: p.marks.filter((m) => m === "code") } : p))) : r));
  }
}

// blockText writes rows that belong together (a paragraph of a line run, a
// quote, an item), splitting them into paragraphs at their empty lines.
function blockText(rows: InlinePiece[][]): string[] {
  const out: string[] = [];
  let run: InlinePiece[][] = [];
  const flush = (): void => { if (run.length) out.push(...paragraph(run)); run = []; };
  for (const r of rows) {
    if (r.length) { run.push(r); continue; }
    flush();
    out.push("");
  }
  flush();
  return out;
}

interface Written { text: string[]; marker?: string }

// canonical writes every line as new, with the list styles given.
function canonical(lines: Line[], styles: (box: Box) => ListStyle): Written[] {
  const out: Written[] = [];
  for (let i = 0; i < lines.length;) {
    const box = lines[i].box;
    let j = i;
    while (j < lines.length && lines[j].box?.id === box?.id && (box || lines[j].pieces.length)) j++;
    if (!box && j === i) { out.push({ text: [""] }); i++; continue; }
    const run = lines.slice(i, j);
    if (!box) {
      const text = blockText(run.map((l) => l.pieces));
      for (const t of text) out.push({ text: [t] });
    } else if (box.kind === "block") {
      const text = blockText(run.map((l) => l.pieces));
      for (const t of text) out.push({ text: [t ? `> ${t}` : ">"] });
    } else {
      const style = styles(box);
      run.forEach((l, k) => {
        const n = (box.start ?? 1) + (style.same ? 0 : k);
        const mark = style.bullet === "." || style.bullet === ")" ? `${n}${style.bullet}` : style.bullet;
        const body = blockText(splitLines(l.pieces));
        const pad = " ".repeat(mark.length + 1);
        const text = body.length && body[0] ? [`${mark} ${body[0]}`, ...body.slice(1).map((t) => (t ? pad + t : ""))] : [mark, ...body.slice(1).map((t) => (t ? pad + t : ""))];
        out.push({ text, marker: `${mark} ` });
      });
    }
    i = j;
  }
  return out;
}

// separator is what stands between two lines written anew.
function separator(a: Line, b: Line): string {
  if (a.box && a.box.id === b.box?.id) return "\n";
  if (a.box) return "\n\n";
  return "\n";
}

// lcs pairs the new lines with the old ones that have the same key.
function lcs(old: string[], now: string[]): number[] {
  const match = now.map(() => -1);
  let a = 0, b = 0, ea = old.length, eb = now.length;
  while (a < ea && b < eb && old[a] === now[b]) match[b++] = a++;
  while (ea > a && eb > b && old[ea - 1] === now[eb - 1]) match[--eb] = --ea;
  const n = ea - a, m = eb - b;
  if (!n || !m || n * m > MATCH_CELLS) return match;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    dp[i][j] = old[a + i] === now[b + j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  }
  for (let i = 0, j = 0; i < n && j < m;) {
    if (old[a + i] === now[b + j]) { match[b + j] = a + i; i++; j++; } else if (dp[i + 1][j] >= dp[i][j + 1]) i++; else j++;
  }
  return match;
}

const DEFAULT_STYLE: Record<string, ListStyle> = { [BULLETS]: { bullet: "-", same: false }, [NUMBERS]: { bullet: ".", same: false } };
const OTHER_BULLET: Record<string, string> = { "-": "*", "*": "-", "+": "-", ".": ")", ")": "." };

function assemble(lines: Line[], doc: Doc | null): string {
  const keys = lines.map(keyOf);
  const match = doc ? lcs(doc.keys, keys) : lines.map(() => -1);
  // A mark across lines holds them together: they are copied all or none.
  if (doc) {
    const groups = new Map<number, number[]>();
    match.forEach((k, j) => { if (k >= 0) groups.set(doc.units[k].group, [...(groups.get(doc.units[k].group) ?? []), j]); });
    for (const [g, js] of groups) {
      const all = doc.units.flatMap((u, k) => (u.group === g ? [k] : []));
      const whole = js.length === all.length && js.every((j, x) => match[j] === all[x] && (x === 0 || j === js[x - 1] + 1));
      if (!whole) for (const j of js) match[j] = -1;
    }
  }
  // A list right after one of its kind, with only empty lines between, would
  // run on in it unless its markers differ.
  const styleOf = new Map<number, ListStyle>();
  lines.forEach((l, j) => {
    const box = l.box;
    if (box?.kind !== "list" || styleOf.has(box.id)) return;
    const k = lines.findIndex((x, y) => y >= j && x.box?.id === box.id && match[y] >= 0);
    const old = doc && k >= 0 ? doc.units[match[k]].line.box : null;
    let style = (old && doc?.styles.get(old.id)) || DEFAULT_STYLE[box.name] || DEFAULT_STYLE[BULLETS];
    let p = j - 1;
    while (p >= 0 && !lines[p].box && !lines[p].pieces.length) p--;
    const before = lines[p]?.box;
    const near = before?.kind === "list" && before.name === box.name ? styleOf.get(before.id) : undefined;
    if (near?.bullet === style.bullet) style = { ...style, bullet: OTHER_BULLET[style.bullet] };
    styleOf.set(box.id, style);
  });
  const fresh = canonical(lines, (box) => styleOf.get(box.id) ?? DEFAULT_STYLE[BULLETS]);
  let out = "";
  const counts = new Map<number, number>();
  lines.forEach((l, j) => {
    const k = match[j];
    if (j > 0) {
      const p = match[j - 1];
      out += doc && k >= 0 && p >= 0 && k === p + 1 ? sepOf(doc, p) : separator(lines[j - 1], l);
    }
    let text = k >= 0 && doc ? unitText(doc, k) : fresh[j].text.join("\n");
    if (l.box?.kind === "list") {
      const n = counts.get(l.box.id) ?? 0;
      counts.set(l.box.id, n + 1);
      const style = styleOf.get(l.box.id)!;
      const oldMarker = k >= 0 && doc ? doc.units[k].marker ?? "" : "";
      if (k >= 0 && l.box.name === NUMBERS) {
        const want = (l.box.start ?? 1) + (style.same ? 0 : n);
        const num = /^(\s*)(\d+)/.exec(oldMarker);
        if (num && Number(num[2]) !== want) text = `${num[1]}${want}${text.slice(num[0].length)}`;
      }
    }
    out += text;
  });
  const last = match[lines.length - 1];
  if (doc && last === doc.units.length - 1 && last >= 0) out += doc.tail;
  return doc?.crlf ? out.replace(/\n/g, "\r\n") : out;
}

function unitText(doc: Doc, k: number): string {
  const u = doc.units[k];
  return doc.lines.slice(u.from, u.to + 1).join("\n");
}

function sepOf(doc: Doc, k: number): string {
  const a = doc.units[k], b = doc.units[k + 1];
  return `\n${doc.lines.slice(a.to + 1, b.from).map((l) => `${l}\n`).join("")}`;
}

const same = (a: Line[], b: Line[]): boolean => JSON.stringify(a.map((l) => [keyOf(l), l.box?.kind ?? "", l.box && "start" in l.box ? l.box.start : 0])) === JSON.stringify(b.map((l) => [keyOf(l), l.box?.kind ?? "", l.box && "start" in l.box ? l.box.start : 0]));


export interface MarkdownSyntax extends Syntax {
  // canonical writes pieces with no regard to what was read before.
  canonical(pieces: Piece[]): string;
}

export function markdownSyntax(): MarkdownSyntax {
  const docs: Doc[] = [];
  const remember = (d: Doc): void => {
    docs.push(d);
    if (docs.length <= REMEMBERED) return;
    let small = 0;
    for (let i = 1; i < docs.length - 1; i++) if (docs[i].units.length < docs[small].units.length) small = i;
    docs.splice(small, 1);
  };
  const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  const canonicalOf = (pieces: Piece[]): string => assemble(normalize(pieces), null);
  return {
    parse(source: string): Piece[] {
      const d = read(source);
      if (same(toLines(d.pieces), d.units.map((u) => u.line))) remember(d);
      return clone(d.pieces);
    },
    write(pieces: Piece[]): string {
      const lines = normalize(pieces);
      const keys = new Set(lines.map(keyOf));
      let best: Doc | null = null, score = 0;
      for (const d of [...docs].reverse()) {
        const s = d.keys.filter((k) => keys.has(k)).length;
        if (s > score || (s === score && best && d.units.length > best.units.length)) { best = d; score = s; }
      }
      const kept = best ? assemble(lines, best) : null;
      if (kept !== null && same(normalize(read(kept).pieces), lines)) return kept;
      return assemble(lines, null);
    },
    canonical: canonicalOf,
  };
}

// ---- plugins ----

export interface MarkdownWords {
  bold: PluginButton;
  italic: PluginButton;
  strike: PluginButton;
  link: PluginButton;
  quote: PluginButton;
  bullets: PluginButton;
  numbers: PluginButton;
  linkText: string; // the labels of a link's fields
  linkUrl: string;
  raw: string; // the label of the source of what the editor cannot show
}

const LINK_ICON = '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>';
const UNSAFE_URL = /^\s*(?:javascript|vbscript|data):/i;

// linkAddress is what was typed as an address: a bare domain gets https://,
// anything else (a path, a placeholder) stays as it is.
function linkAddress(typed: string): string {
  const url = typed.trim().replace(/\s/g, encodeURIComponent);
  return /^[\w-]+(?:\.[\w-]+)+(?:[/?#:]|$)/.test(url) && !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(url) ? `https://${url}` : url;
}

export function markdownLink(words: Pick<MarkdownWords, "link" | "linkText" | "linkUrl">): AtomPlugin {
  return {
    kind: "atom",
    name: MD_LINK,
    face: (d) => d.text || d.url || "…",
    fields: [{ key: "text", label: words.linkText }, { key: "url", label: words.linkUrl }],
    create: (selected) => (/^https?:\/\/\S+$/.test(selected) ? { text: "", url: selected } : { text: selected, url: "" }),
    normalize: (d) => {
      const url = linkAddress(d.url ?? "");
      return { ...d, text: (d.text ?? "").replace(/\s+/g, " ").trim() || url, url };
    },
    fromElement: (n) => {
      const url = n.tagName === "A" ? (n.getAttribute("href") ?? "").trim() : "";
      const text = (n.textContent ?? "").replace(/\s+/g, " ").trim();
      return url && url !== "#" && !UNSAFE_URL.test(url) && text ? { text, url } : null;
    },
    unwrap: (d) => d.text || d.url,
    button: { icon: LINK_ICON, ...words.link },
  };
}

// markdownPlugins is everything markdownSyntax reads, in the order its marks
// are kept. Code has no button: it comes from the source or a paste.
export function markdownPlugins(words: MarkdownWords): RichPlugin[] {
  return [
    stockMark("bold", words.bold),
    stockMark("italic", words.italic),
    stockMark("strike", words.strike),
    { ...stockMark("code", { label: "", title: "" }), button: undefined },
    markdownLink(words),
    { kind: "atom", name: MD_RAW, face: (d) => d.source ?? "", fields: [{ key: "source", label: words.raw }] },
    stockQuote(words.quote),
    stockList(BULLETS, words.bullets),
    stockList(NUMBERS, words.numbers),
  ];
}
