// richtext4s.ts — 4s for dopecore's visual editor (dopecore/web/ts/richtext.ts):
// the Syntax that reads inline 4s into pieces and writes it back, and the
// plugins for what 4s can hold. Only types come from dopecore, so this module
// adds no dependency to a page that has no editor.
import type { AtomPiece, AtomPlugin, InlinePiece as Piece, RichPlugin, Syntax } from "../../../dopecore/web/ts/richtext.js";
import type { stockMark } from "../../../dopecore/web/ts/richmarks.js";
import { chgk4s, namedLinks, scanDirectives, underscoreStyle, urlSpans } from "./chgk.js";
import S from "./i18nstrings.js";

// Stand-ins of the same length as what they cover, so that an offset in the
// masked text is an offset in the source.
const ESCAPED_UNDERSCORE = "\uE000\uE001";
const ESCAPED_TILDE = "\uE002\uE003";
const COVERED = "\uE004";

const UNDERSCORE_MARKS = ["bold", "italic", "underline"];
const UNDERSCORE_COUNTS = [1, 2, 3, 4, 5, 6, 7]; // sloplint: ignore[dense-magic-numbers] a row of counts, not constants
const MARKER_COUNT = new Map(UNDERSCORE_COUNTS.map((n) => [marksOfStyle(underscoreStyle(n)).join(), n]));

function marksOfStyle(style: string): string[] { return UNDERSCORE_MARKS.filter((m) => style.includes(m)); }

function cover(s: string, spans: Array<[number, number]>): string {
  for (const [a, b] of spans) s = s.slice(0, a) + s.slice(a, b).replace(/[_~]/g, COVERED) + s.slice(b);
  return s;
}

const unescape = (s: string): string => s.replace(/\\([_~])/g, "$1");

// directive reads a whole segment as an atom, or null when it is plain text.
function directive(raw: string): AtomPiece | null {
  if (raw === "(LINEBREAK)") return { atom: "linebreak", data: {} };
  if (raw === "(PAGEBREAK)") return { atom: "pagebreak", data: {} };
  const m = /^\((img|screen)(?:\s([^]*))?\)$/.exec(raw);
  if (!m) return null;
  const body = m[2] ?? "";
  if (m[1] === "img") return { atom: "img", data: { body } };
  const bar = body.indexOf("|");
  const [print, screen] = bar < 0 ? [body, ""] : [body.slice(0, bar), body.slice(bar + 1)];
  return { atom: "screen", data: { print: unescape(print), screen: unescape(screen) } };
}

// Paired brackets stand as they are; one without a pair would end the directive.
function escapeBrackets(s: string): string {
  let depth = 0, paired = true;
  for (const ch of s) {
    if (ch === "(") depth++;
    else if (ch === ")" && --depth < 0) paired = false;
  }
  return paired && !depth ? s : s.replace(/[()]/g, "\\$&");
}

// An address as "(url …|…)" can hold it: with its scheme, and with what would
// end the directive %-escaped.
function linkAddress(typed: string): string {
  const url = typed.trim();
  if (!url) return "";
  const full = (/^https?:\/\//.test(url) ? url : `https://${url}`).replace(/[\s|]/g, encodeURIComponent);
  return escapeBrackets(full) === full ? full : full.replace(/\(/g, "%28").replace(/\)/g, "%29");
}

function writeAtom({ atom, data }: AtomPiece): string {
  switch (atom) {
    case "img": return `(img ${data.body})`;
    case "screen": return `(screen ${data.print}|${data.screen})`;
    case "link": return `(url ${escapeBrackets(data.text)}|${data.url})`;
    case "comment": return `(hidden-comment ${data.text})`;
    default: return `(${atom.toUpperCase()})`;
  }
}

const LATIN = /[A-Za-z0-9]/;

// strayFences are the underscores and tildes that prose means as they are: in
// my_file.png, in "~50 or ~30", and in a blank.
function strayFences(s: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const m of s.matchAll(/([A-Za-z0-9])_+(?=[A-Za-z0-9])|(^|\s)_+(?=\s|$)/g)) {
    out.push([m.index + (m[1] ?? m[2]).length, m.index + m[0].length]);
  }
  const tildes = [...s.matchAll(/~/g)].map((m) => m.index);
  for (let i = 0; i < tildes.length; i++) {
    const [a, b] = [tildes[i], tildes[i + 1]];
    if (b && /^\S(?:.*\S)?$/.test(s.slice(a + 1, b))) i++;
    else out.push([a, a + 1]);
  }
  return out;
}

type Kind = "question" | "meta" | "prose";

function parse(source: string, kind: Kind): Piece[] {
  const links = kind !== "question" ? namedLinks(source) : [];
  let masked = source.replaceAll("\\_", ESCAPED_UNDERSCORE).replaceAll("\\~", ESCAPED_TILDE);
  for (const l of links) masked = masked.slice(0, l.start) + COVERED.repeat(l.end - l.start) + masked.slice(l.end);
  masked = cover(masked, urlSpans(masked));
  if (kind === "prose") masked = cover(masked, strayFences(masked));
  const { topart, hidden } = scanDirectives(masked);
  const cuts = [...new Set([0, ...topart, source.length])].sort((a, b) => a - b);
  const out: Piece[] = [];
  const push = (text: string, marks: string[]): void => {
    const last = out[out.length - 1];
    if (last && "text" in last && last.marks.join() === marks.join()) last.text += text;
    else if (text) out.push({ text, marks });
  };
  cuts.slice(0, -1).forEach((from, k) => {
    let start = from, end = cuts[k + 1];
    const raw = source.slice(start, end);
    const seg = masked.slice(start, end);
    const comment = hidden.find((h) => h.start === from);
    if (comment) {
      // The directive takes one space with it, which stays in the text here.
      push(/^\s/.exec(raw)?.[0] ?? "", []);
      out.push({ atom: "comment", data: { text: raw.trim().slice("(hidden-comment".length, -1).trim() } });
      push(/\s$/.exec(raw)?.[0] ?? "", []);
      return;
    }
    let marks: string[] = [];
    if (/^_[^]*[^_][^]*_$/.test(seg)) {
      let n = 1;
      while (seg[n] === "_" && seg[seg.length - n - 1] === "_") n++;
      marks = marksOfStyle(underscoreStyle(n));
      start += n;
      end -= n;
    } else if (/^~[^]+~$/.test(seg)) {
      marks = ["strike"];
      start++;
      end--;
    }
    const atom = directive(source.slice(start, end));
    if (atom) { out.push(atom); return; }
    for (const l of links) {
      if (l.start < start || l.end > end) continue;
      push(unescape(source.slice(start, l.start)), marks);
      out.push({ atom: "link", data: { text: l.text, url: l.url } });
      start = l.end;
    }
    push(unescape(source.slice(start, end)), marks);
  });
  return out;
}

// literalSpans are the links and the directives somebody typed out: 4s reads no
// emphasis inside them, and an escape there would be part of them.
function literalSpans(text: string, withLinks: boolean): Array<[number, number]> {
  const { topart, hidden } = scanDirectives(text.replace(/[_~]/g, COVERED));
  const cuts = [...topart, text.length].sort((a, b) => a - b);
  const typed = cuts.slice(0, -1).map((a, k): [number, number] => [a, cuts[k + 1]]).filter(([a, b]) => directive(text.slice(a, b)));
  const named = withLinks ? namedLinks(text).map((l): [number, number] => [l.start, l.end]) : [];
  return [...urlSpans(text), ...named, ...typed, ...hidden.map((h): [number, number] => [h.start, h.end])];
}

interface Char { ch: string; mark: string; literal: boolean }

function charsOf(pieces: Piece[], kind: Kind): Char[] {
  const chars: Char[] = [];
  for (const p of pieces) {
    if ("atom" in p) { for (const ch of writeAtom(p).split("")) chars.push({ ch, mark: "", literal: true }); continue; }
    const mark = p.marks.includes("strike") ? "strike" : UNDERSCORE_MARKS.filter((m) => p.marks.includes(m)).join();
    const run = p.text.split("").map((ch): Char => ({ ch, mark, literal: false }));
    chars.push(...run);
  }
  const text = chars.map((c) => c.ch).join("");
  for (const [a, b] of literalSpans(text, kind !== "question")) for (const c of chars.slice(a, b)) { c.literal = true; c.mark = ""; }
  // Every "- …" item is read by itself, so no mark spans a line or its dash.
  for (const m of text.matchAll(/\n|^-\s+/gm)) for (const c of chars.slice(m.index, m.index + m[0].length)) c.mark = "";
  // Inside a Latin word an underscore is a letter of it, so no mark ends there.
  if (kind === "prose") chars.forEach((c, i) => {
    const prev = chars[i - 1];
    if (prev && !c.literal && !prev.literal && LATIN.test(c.ch) && LATIN.test(prev.ch)) c.mark = prev.mark;
  });
  trimMarks(chars);
  trimMarks(chars.reverse());
  return chars.reverse();
}

// trimMarks takes the mark off white space that follows unmarked text.
function trimMarks(chars: Char[]): void {
  let before = "";
  for (const c of chars) {
    if (!before && /\s/.test(c.ch)) c.mark = "";
    before = c.mark;
  }
}

function spell(chars: Char[], escape: boolean): string {
  let out = "", mark = "";
  const fence = (m: string): string => (m === "strike" ? "~" : "_".repeat(MARKER_COUNT.get(m) ?? 0));
  for (const c of chars) {
    if (c.mark !== mark) { out += fence(mark) + fence(c.mark); mark = c.mark; }
    out += escape && !c.literal && (c.ch === "_" || c.ch === "~") ? `\\${c.ch}` : c.ch;
  }
  return out + fence(mark);
}

// write escapes the underscores of the text only when leaving them bare would
// change what the 4s means, so that snake_case and ___ stay as they are typed.
function write(pieces: Piece[], kind: Kind): string {
  // A link that has no address yet is only its text.
  const done = pieces.map((p) => ("atom" in p && p.atom === "link" && !p.data.url ? { text: p.data.text, marks: [] } : p));
  const chars = charsOf(done, kind);
  const bare = spell(chars, false), escaped = spell(chars, true);
  return JSON.stringify(parse(bare, kind)) === JSON.stringify(parse(escaped, kind)) ? bare : escaped;
}

// A sheet of paper, a diagonal, a monitor.
const PAPER_OR_SCREEN = '<path d="M3 1.5h4l2.5 2.5v7H3a1 1 0 0 1-1-1v-7.5a1 1 0 0 1 1-1zM4.5 5.5h2M4.5 8h2.5M20.5 3.5l-17 17"/><rect x="13" y="13.5" width="9.5" height="6" rx="1"/><path d="M17.75 19.5v3M15.5 22.5h4.5"/>';

const LINK = '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>';

interface InlineSyntax extends Syntax { parse(source: string): Piece[]; write(pieces: Piece[]): string }
const syntax = (kind: Kind): InlineSyntax => ({ parse: (s) => parse(s, kind), write: (p) => write(p, kind) });
export const syntax4s = syntax("question");
// syntax4sMeta is for the fields about the package, the only ones with named links.
export const syntax4sMeta = syntax("meta");
// syntax4sProse is 4s emphasis and links in ordinary writing, such as a comment.
export const syntax4sProse = syntax("prose");

export interface Plugins4sOptions {
  // drawImage draws an attached picture by its name; without it the name shows.
  drawImage?(name: string): Node | string;
  links?: boolean; // adds the named link, for a field with syntax4sMeta or syntax4sProse
}

// plugins4s is everything 4s can hold. The stock marks are passed in because
// only the page that has an editor loads dopecore's modules.
export function plugins4s(mark: typeof stockMark, opts: Plugins4sOptions = {}): RichPlugin[] {
  const atom = (name: string, face: AtomPlugin["face"], more: Partial<AtomPlugin> = {}): AtomPlugin => ({ kind: "atom", name, face, ...more });
  const image = (body: string): string => chgk4s.imgName(` ${body}`);
  return [
    mark("bold", { label: S.richtext.mark.bold(), title: S.richtext.mark.boldTitle() }),
    mark("italic", { label: S.richtext.mark.italic(), title: S.richtext.mark.italicTitle() }),
    mark("underline", { label: S.richtext.mark.underline(), title: S.richtext.mark.underlineTitle() }),
    mark("strike", { label: S.richtext.mark.strike(), title: S.richtext.mark.strikeTitle() }, { excludes: UNDERSCORE_MARKS }),
    atom("screen", (d) => d.print || d.screen || "…", {
      fields: [{ key: "print", label: S.richtext.screen.forPrint() }, { key: "screen", label: S.richtext.screen.forScreen() }],
      create: (selected) => ({ print: selected, screen: selected }),
      unwrap: (d) => d.print || d.screen,
      button: { label: S.richtext.screen.label(), title: S.richtext.screen.title(), icon: PAPER_OR_SCREEN },
    }),
    ...(opts.links ? [atom("link", (d) => d.text || d.url || "…", {
      fields: [{ key: "text", label: S.richtext.link.text() }, { key: "url", label: S.richtext.link.url() }],
      create: (selected) => (/^https?:\/\/\S+$/.test(selected) ? { text: "", url: selected } : { text: selected, url: "" }),
      normalize: (d) => {
        const url = linkAddress(d.url);
        return { text: d.text.replace(/\s+/g, " ").trim() || url, url };
      },
      fromElement: (n) => {
        const url = n.tagName === "A" ? n.getAttribute("href") ?? "" : "";
        const text = (n.textContent ?? "").replace(/\s+/g, " ").trim();
        return /^https?:/.test(url) && text && text !== url ? { text, url: linkAddress(url) } : null;
      },
      unwrap: (d) => d.text || d.url,
      hotkey: "KeyK",
      button: { label: S.richtext.link.label(), title: S.richtext.link.title(), icon: LINK },
    })] : []),
    atom("img", (d) => opts.drawImage?.(image(d.body)) ?? image(d.body)),
    atom("comment", (d) => d.text, { fields: [{ key: "text", label: S.richtext.atom.comment() }] }),
    atom("linebreak", () => S.richtext.atom.linebreak()),
    atom("pagebreak", () => S.richtext.atom.pagebreak()),
  ];
}
