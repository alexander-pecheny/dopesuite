// chgk.ts — minimal client-side parser for the chgksuite "4s" markup, used to
// derive readable card previews (question text + number, headings, meta) from a
// card's raw description. Mirrors chgksuite's line-leading markers
// (see chgksuite/common.py `types_mapping`). Display-only: the editor keeps the
// raw 4s source; this module never rewrites it.
//
// ES module.

import { MARKERS, type MarkerType } from "./markers_gen.js";
import S from "./i18nstrings.js";
import { counter, gameOf, isTheme, KIND, restartsThemes, setsBase } from "./cardkind.js";
export type { MarkerType };

// The block types produced by the line-leading markers, plus "pre" for leading
// lines before any marker.
export type BlockType = MarkerType | "pre";

export interface Block { type: BlockType; text: string }

// A card as this module needs to see it: its kind + raw 4s description.
export interface ChgkCard { kind: string; desc: string }

// The line-leading markers are fsource's table (markers_gen.ts), longest first
// so "№№" wins over "№" and "###" over "#". A marker matches a line that equals
// it or starts with "<marker> ".
function matchMarker(line: string): { type: MarkerType; rest: string } | null {
  for (const [marker, type] of MARKERS) {
    if (line === marker) return { type, rest: "" };
    if (line.startsWith(marker + " ")) return { type, rest: line.slice(marker.length + 1) };
  }
  return null;
}

const MARKER_SET = new Set<string>(MARKERS.map(([m]) => m));
const DECIMAL = 10;

// A line whose first word is a marker behind backslashes is text, not a new
// field: parse_4s drops one backslash, and composing adds it back.
const ESCAPED_HEAD = /^(\s*)(\\*)(\S+)/;
function unescapeMarker(line: string): string {
  const m = ESCAPED_HEAD.exec(line);
  return m && m[2] && MARKER_SET.has(m[3]) ? m[1] + m[2].slice(1) + line.slice(m[1].length + m[2].length) : line;
}
export function escapeMarkers(value: string): string {
  return value.split("\n").map((line, i) => {
    const m = ESCAPED_HEAD.exec(line);
    return i > 0 && m && MARKER_SET.has(m[3]) ? m[1] + "\\" + line.slice(m[1].length) : line;
  }).join("\n");
}

// The fields after a question's text, in the order a tour shows them. A tour
// may put the comment before the answer (ListScope.commentFirst).
const AFTER_QUESTION = ["answer", "zachet", "nezachet", "comment", "source", "author"] as const;
const COMMENT_FIRST = ["comment", "answer", "zachet", "nezachet", "source", "author"] as const;
export type AfterQuestionField = (typeof AFTER_QUESTION)[number];
export function fieldOrder(commentFirst: boolean): readonly AfterQuestionField[] {
  return commentFirst ? COMMENT_FIRST : AFTER_QUESTION;
}

// startsBlock reports whether a line opens a new 4s element rather than
// continuing the one before it.
export function startsBlock(line: string): boolean {
  return matchMarker(line) !== null;
}

// opensQuestion reports whether a line opens a new question of a ladder — a `№`
// rung or a `№№` counter reset. fsource ends a question at a BLANK LINE, so the
// blank before one of these is the only thing that keeps the rungs apart
// (export.ts's foldBlankLines).
export function opensQuestion(line: string): boolean {
  const m = matchMarker(line);
  return !!m && (m.type === "number" || m.type === "setcounter");
}

// splitMarker cuts a 4s line into its leading marker (with the whitespace that
// follows it) and the text after — the port of fsource.SplitMarker, and the
// vocabulary lives here, so callers that must not touch a marker (the typography
// pass) borrow this rather than keeping a second list. A bare leading "-" counts:
// it is a list item, not a stray hyphen, which is the whole reason the pass
// cannot be let loose on raw source.
function splitMarker(line: string): { prefix: string; rest: string } {
  const first = line.trim().split(/\s+/)[0] || "";
  if (first === "") return { prefix: "", rest: line };
  let head = first;
  if (!MARKER_SET.has(first)) {
    if (!line.replace(/^[ \t]+/, "").startsWith("-")) return { prefix: "", rest: line };
    head = "-";
  }
  const idx = line.indexOf(head) + head.length;
  const rest = line.slice(idx);
  const lead = rest.length - rest.replace(/^[ \t]+/, "").length;
  return { prefix: line.slice(0, idx) + rest.slice(0, lead), rest: rest.slice(lead) };
}

// parseBlocks splits a raw description into [{type, text}] blocks. Lines without
// a marker continue the current block (multi-line questions/answers). Leading
// lines before any marker form a "pre" block (a question card whose author
// didn't prefix "? ").
// `keepVersionLines` is for the legacy converter alone, which has to read a name
// that the old scheme wrote inside the question text.
export function parseBlocks(desc: string | null | undefined, keepVersionLines = false): Block[] {
  const lines = (desc || "").split(/\r?\n/);
  const blocks: Block[] = [];
  let cur: Block | null = null;
  for (const line of lines) {
    // A version separator is xy's own metadata, not 4s content: dropping it here
    // is what keeps every reader but the card editor — previews, numbering,
    // handouts, copy-for-testers — seeing a versioned card as its version 1.
    if (!keepVersionLines && versionLineName(line) !== null) continue;
    const m = matchMarker(line);
    if (m) {
      cur = { type: m.type, text: m.rest };
      blocks.push(cur);
    } else if (cur) {
      cur.text += "\n" + unescapeMarker(line);
    } else {
      cur = { type: "pre", text: unescapeMarker(line) };
      blocks.push(cur);
    }
  }
  for (const b of blocks) b.text = b.text.trim();
  return blocks.filter((b) => b.text !== "" || b.type !== "pre");
}

// numberDirective returns the explicit number directive of a question, if any:
// {value, base} where base=true for "№№" (sets the auto-numbering base) and
// false for a plain "№".
function numberDirective(blocks: Block[]): { value: string; base: boolean } | null {
  for (const b of blocks) {
    if (b.type === "setcounter") return { value: b.text, base: true };
    if (b.type === "number") return { value: b.text, base: false };
  }
  return null;
}

// questionText returns the displayable question text (the "? " block, or the
// preamble, or the whole description) — never including the "? " marker.
export function questionText(desc: string | null | undefined): string {
  const blocks = parseBlocks(desc);
  const q = blocks.find((b) => b.type === "question");
  if (q) return q.text;
  const pre = blocks.find((b) => b.type === "pre");
  if (pre) return pre.text;
  return (desc || "").trim();
}

// blockText returns the first block of `type`, falling back to preamble / whole
// text. Used for meta (# ) and heading (### ) cards.
export function blockText(desc: string | null | undefined, type: BlockType): string {
  const blocks = parseBlocks(desc);
  const b = blocks.find((x) => x.type === type);
  if (b) return b.text;
  const pre = blocks.find((x) => x.type === "pre");
  if (pre) return pre.text;
  return (desc || "").trim();
}

// answerText returns the "! " block of a question, or "" when it has none. Kept
// separate from blockText, whose preamble/whole-text fallback is right for meta
// and heading cards but would make an answerless question preview as its own
// question text under a heading that says "answer".
function answerText(desc: string | null | undefined): string {
  const b = parseBlocks(desc).find((x) => x.type === "answer");
  return b ? b.text : "";
}

// previewText returns the marker-stripped text used to derive a card title for a
// given kind (number prefix for questions is added by the caller, since it needs
// the card's position in the list). `mode` is the reader's card-title preference
// (users.card_title): "answer" previews a question by its answer, which is often
// the faster way to recognize it. An answerless question falls back to its text —
// a blank card is worse than the old default.
function previewText(kind: string, desc: string | null | undefined, mode: string | null | undefined): string {
  let text = dropHidden(titleSource(kind, desc, mode));
  if (kind !== KIND.question) text = unwrapLinks(text);
  else if (mode !== "answer" || answerText(desc) === "") text = skipLead(text);
  return text.replace(/\\([_~[\]])/g, "$1");
}

// A question's lead-in: «Внимание» as a word, in any letter case.
const ATTENTION_LEAD = /^внимание(?![а-яё])/i;
// Looser than isHandoutBody, which decides what the exports print.
const HANDOUT_LEAD = /^\s*раздат/i;

// skipLead drops what opens a question before the question itself: a handout
// bracket and a «Внимание, …» sentence (a replacement notice, a blitz
// announcement), in either order and as many as there are, so the card's
// preview starts with the question's own words (issue #98). A question that is
// nothing but its lead keeps it: some text beats an empty card.
function skipLead(text: string): string {
  let t = text.trim();
  for (;;) {
    let next = t;
    if (t.startsWith("[")) {
      const end = findMatchingBracket(t, 0);
      if (end !== -1 && HANDOUT_LEAD.test(t.slice(1, end))) next = t.slice(end + 1).trim();
    } else if (ATTENTION_LEAD.test(t)) {
      // the sentence ends at its first . ! ? or …, or at the end of its line
      const m = /[.!?…](?=\s|$)|\n/.exec(t);
      next = m ? t.slice(m.index + 1).trim() : "";
    }
    if (next === t) return t;
    if (next === "") return text.trim();
    t = next;
  }
}

function titleSource(kind: string, desc: string | null | undefined, mode: string | null | undefined): string {
  if (kind === KIND.question && mode === "answer") {
    const a = answerText(desc);
    if (a !== "") return a;
  }
  if (kind === KIND.question) return questionText(desc);
  // A тема is shown by its name; the questions inside it are the card's content,
  // not its title.
  if (isTheme(kind)) return themeTitle(blockText(desc, "theme"));
  if (kind === KIND.meta) return blockText(desc, "meta");
  // A Заголовок stands for a `##` section, though a `###` one is a heading too.
  if (kind === KIND.heading) return blockText(desc, parseBlocks(desc).some((b) => b.type === "section") ? "section" : "heading");
  if (kind === KIND.battle) return blockText(desc, "battle");
  return (desc || "").trim();
}

// NUMBERED_THEME is fsource's reThemeLabel: a theme line that carries its own
// number, «Тема 5 (2 балла). Звуки», as a troika's do. chgksuite prints such a
// line as it is and gives any other «Тема N. » in front.
const NUMBERED_THEME = /^тема\s+\d+(\s*\([^)]+\))?\.\s*(.+)/i;

// themeLabel is the heading a theme is printed under, as numberThemes writes it.
export function themeLabel(name: string, number: string): string {
  return NUMBERED_THEME.test(name.trim()) ? name.trim() : S.fsource.theme.defaultLabel(number, name);
}

// themeTitle is a theme's name without the number its line may carry, which
// the board puts in front of it anyway: «Звуки (2 балла)».
function themeTitle(name: string): string {
  const m = NUMBERED_THEME.exec(name.trim());
  if (!m) return name;
  return m[1] ? `${m[2]} ${m[1].trim()}` : m[2];
}

// isZeroNumber mirrors chgksuite's is_zero: a number that starts with "0" or
// isn't an integer (e.g. a warm-up "0" or "razminka") — it's shown verbatim and
// does not advance the auto-counter.
function isZeroNumber(value: string | number): boolean {
  const s = String(value).trim();
  return s.startsWith("0") || !/^\d+$/.test(s);
}

// numberQuestionCards assigns a display number to each card in list order.
// Question cards auto-number 1,2,3…; a "№ N" sets an explicit number and a
// "№№ N" resets the running base (matching chgksuite). Heading and meta cards
// carry no number of their own, but a standalone "№№ N" on them resets the base
// for the questions that follow (chgksuite's setcounter). "Other" and test cards
// are ignored entirely. Returns an array aligned with `cards`.
// questionNumber is a question card's display number, and the auto-counter
// value the card leaves behind for the next one.
function questionNumber(desc: string, next: number): { num: string; next: number } {
  const dir = numberDirective(parseBlocks(desc));
  if (!dir || dir.value === "") return { num: String(next), next: next + 1 };
  const n = parseInt(dir.value, DECIMAL);
  if (dir.base) {
    return Number.isNaN(n) ? { num: dir.value, next } : { num: String(n), next: n + 1 };
  }
  return { num: dir.value, next: isZeroNumber(dir.value) ? next : n + 1 };
}

// baseReset is the counter a heading or meta card's standalone "№№ N" sets, or
// `next` unchanged when it has none.
function baseReset(desc: string, next: number): number {
  const dir = numberDirective(parseBlocks(desc));
  if (!dir || !dir.base || dir.value === "") return next;
  const n = parseInt(dir.value, DECIMAL);
  return Number.isNaN(n) ? next : n;
}

export function numberQuestionCards(cards: ReadonlyArray<ChgkCard>): Array<string | null> {
  let next = 1;
  // Темы СИ run a sequence of their own — «Тема 3» is the third theme, whatever
  // ЧГК questions sit beside it — and a Заголовок or a Бой restarts it, mirroring
  // chgksuite's reset on a battle or a section (fsource.numberThemes). In a
  // brain game those restart the questions too, as parse_4s does.
  const brain = gameOf(cards) === "brain";
  let nextTheme = 1;
  const out: Array<string | null> = [];
  for (const c of cards) {
    const seq = counter(c.kind);
    if (seq === "theme") {
      out.push(String(nextTheme));
      nextTheme++;
      continue;
    }
    if (restartsThemes(c.kind)) {
      nextTheme = 1;
      if (brain) next = 1;
    }
    if (seq === "question") {
      const r = questionNumber(c.desc, next);
      next = r.next;
      out.push(r.num);
      continue;
    }
    if (setsBase(c.kind)) next = baseReset(c.desc, next);
    out.push(null);
  }
  return out;
}

// ── "screen mode" transforms (ported from chgksuite composer_common.py) ──────
// chgksuite's screen export strips two things that are meant for the host but not
// the players: combining stress accents (́) and the contents of square
// brackets (reading instructions). Square brackets whose body begins with the
// handout stem (see HANDOUT_SHORT) are *handout* markers — players DO see
// those, so they (and accents inside them) are preserved. Used by the "copy
// for testing" action.

// handout_short regex from chgksuite (regexes_ru.json): a bracket body that
// begins with "Razdat" (in any letter case) is a handout, not a host note.
const HANDOUT_SHORT = /^Р[Аа][Зз][Дд][Аа][Тт]/;

function isEscapedBracket(s: string, i: number): boolean {
  return s[i] === "\\" && i + 1 < s.length && (s[i + 1] === "[" || s[i + 1] === "]");
}

// findMatchingBracket returns the index of the "]" closing the "[" at `i`
// (respecting nesting and escaped brackets), or -1 if unbalanced.
function findMatchingBracket(s: string, i: number): number {
  if (i >= s.length || s[i] !== "[") return -1;
  let depth = 0;
  while (i < s.length) {
    if (isEscapedBracket(s, i)) { i += 2; continue; }
    if (s[i] === "[") depth++;
    else if (s[i] === "]") { depth--; if (depth === 0) return i; }
    i++;
  }
  return -1;
}

// bracketSpans yields [start, endExclusive, body] for each top-level "[...]"
// span, skipping escaped brackets (\[ \]).
export function* bracketSpans(s: string): Generator<[number, number, string]> {
  let i = 0;
  while (i < s.length) {
    if (isEscapedBracket(s, i)) { i += 2; continue; }
    if (s[i] !== "[") { i++; continue; }
    const end = findMatchingBracket(s, i);
    if (end === -1) { i++; continue; }
    yield [i, end + 1, s.slice(i + 1, end)];
    i = end + 1;
  }
}

export const isHandoutBody = (body: string): boolean => HANDOUT_SHORT.test(body);

// removeAccents strips combining stress marks everywhere except inside handout
// brackets (which are shown verbatim to players).
function removeAccents(s: string): string {
  let result = "", prev = 0;
  for (const [start, end] of bracketSpans(s)) {
    if (!isHandoutBody(s.slice(start + 1, end - 1))) continue;
    result += s.slice(prev, start).replace(/\u0301/g, "");
    result += s.slice(start, end); // keep the handout span verbatim
    prev = end;
  }
  result += s.slice(prev).replace(/\u0301/g, "");
  return result;
}

// removeSquareBrackets drops host-only "[...]" notes; handout brackets are kept,
// escaped brackets (\[ \]) are unescaped to literal brackets. A note set in
// italics on its own, "_[note]_", goes with its underscores; and when the note is
// followed by a space, the spaces before it go too (inline.RemoveSquareBrackets).
function removeSquareBrackets(s: string): string {
  const notes: Array<[number, number]> = [];
  for (const [start, end, body] of bracketSpans(s)) if (!isHandoutBody(body)) notes.push([start, end]);
  const unescape = (t: string) => t.replace(/\\\[/g, "[").replace(/\\\]/g, "]");
  if (!notes.length) return unescape(s);
  const styled = s.includes("_") ? italicNoteSpans(s, notes) : new Map<string, [number, number]>();
  const spaces = " \u00a0\u2009\u202f";
  const trimEnd = (t: string, chars: string) => {
    let n = t.length;
    while (n > 0 && chars.includes(t[n - 1])) n--;
    return t.slice(0, n);
  };
  let result = "", prev = 0;
  for (const note of notes) {
    const [start, noteEnd] = styled.get(note.join()) ?? note;
    let end = noteEnd;
    let preceding = s.slice(prev, start);
    if (end < s.length && spaces.includes(s[end])) {
      preceding = trimEnd(preceding, spaces);
      while (end + 1 < s.length && spaces.includes(s[end + 1])) end++;
    } else {
      preceding = trimEnd(preceding, " ");
    }
    result += preceding;
    prev = end;
  }
  return unescape((result + s.slice(prev)).trim());
}

// italicNoteSpans maps each note ("start,end") that is all an italic run holds
// to the run, underscores included. Underscores that are not markup are masked
// first: the notes', escaped ones, and those in links and in (img …), (aud …),
// (screen …) and (hidden-comment …).
function italicNoteSpans(s: string, notes: Array<[number, number]>): Map<string, [number, number]> {
  const chars = s.split("");
  for (const [start, end] of notes) for (let i = start; i < end; i++) chars[i] = " ";
  const text = chars.join("").replace(/\\_/g, "  ");
  const masked = text.split("");
  const mask = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (masked[i] === "_") masked[i] = "x";
  };
  for (const [start, end] of urlSpans(text)) mask(start, end);
  for (const m of text.matchAll(/\((?:img|aud|screen|hidden-comment)(?=\s|\))/g)) {
    const end = findMatchingParen(text, m.index);
    if (end !== -1) mask(m.index, end + 1);
  }
  const out = new Map<string, [number, number]>();
  for (const m of masked.join("").matchAll(/(?<!_)(_+)(?!_)([\s\S]*?)\1/g)) {
    const body = m[2];
    if (body && !body.trim()) {
      const bodyStart = m.index + m[1].length;
      out.set([bodyStart, bodyStart + body.length].join(), [m.index, m.index + m[0].length]);
    }
  }
  return out;
}

// findMatchingParen is typotools.find_matching_closing_bracket for "(": the
// index of the ")" closing the "(" at i, nesting counted, or -1.
function findMatchingParen(s: string, i: number): number {
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === "(") depth++;
    else if (s[j] === ")" && --depth === 0) return j;
  }
  return -1;
}

// ── inline 4s directive parser (ported from chgksuite composer_common
// `_parse_4s_elem` + `backtick_replace`) ─────────────────────────────────────
// Splits a single 4s text element into [type, value] runs so the directives that
// aren't just leading-line markers — (LINEBREAK), (PAGEBREAK), (screen a|b),
// (img …), (sc …), _italic_/**bold**/~strike~, hyperlinks, %-encoding, \_ \. and
// backtick stress — are handled when composing the "copy for testing" text,
// instead of leaking through verbatim. value is a string except for "screen"
// runs, which carry {for_print, for_screen}.

export interface ScreenValue { for_print: string; for_screen: string }
// href is a named link's address; the value is then what the link shows.
export type Run = [type: string, value: string | ScreenValue, href?: string];

const UNDERSCORE_PLACEHOLDER = "UNDERSCORE";
const TILDE_PLACEHOLDER = "TILDE";

// backtickReplace: a backtick before a Cyrillic letter is shorthand for a
// combining stress accent on that letter (chgksuite `backtick_replace`).
function backtickReplace(el: string): string {
  while (el.includes("`")) {
    const idx = el.indexOf("`");
    if (idx + 1 >= el.length) { el = el.replace("`", ""); continue; }
    const ch = el[idx + 1];
    if (/[а-яё]/.test(ch)) {
      el = el.slice(0, idx) + ch + "́" + el.slice(idx + 2);
    } else if (/[А-ЯЁ]/.test(ch)) {
      el = el.slice(0, idx) + ch + "́" + el.slice(idx + 2);
    } else {
      el = el.slice(0, idx) + el.slice(idx + 1);
    }
  }
  return el;
}

// iterHttpUrlSpans yields [start, end) spans of bare http(s) URLs, so their
// underscores aren't mistaken for italic markers (chgksuite `_iter_http_url_spans`).
function* iterHttpUrlSpans(s: string): Generator<[number, number]> {
  let i = 0;
  while (i < s.length) {
    if (s.startsWith("http://", i) || s.startsWith("https://", i)) {
      const j = linkEnd(s, i);
      const end = [",", ".", ";"].includes(s[j - 1]) ? j - 1 : j;
      yield [i, end];
      i = j;
    } else i++;
  }
}

// RE_URL is chgksuite's re_url (typotools), as chgksuite/typo spells it: a
// scheme, a www host, or a bare domain with a path — what a link looks like
// when nobody typed the "https://". A source pasted out of somebody else's
// document is full of those.
const RE_URL = /(?:[a-z][\w-]+:(?:\/{1,3}|[a-z0-9%])|www\d{0,3}[.]|[a-z0-9.\-]+[.][a-z]{2,4}\/)[^\s()<>]*/g;

// A link typed without "https://": a www host, or a domain with a path. It is
// still a link, and the preview and the exports point it at https.
const BARE_LINK = /^(?:www\d{0,3}[.]|[a-z0-9.\-]+[.][a-z]{2,4}\/)/;
const HTTP_LINK = /^https?:\/\//;
function isLink(s: string): boolean { return HTTP_LINK.test(s) || BARE_LINK.test(s); }
export function linkHref(s: string): string { return HTTP_LINK.test(s) ? s : "https://" + s; }

// linkEnd is where a link starting at i runs out: at whitespace or at a ")"
// that closes a bracket opened before the link.
function linkEnd(s: string, i: number): number {
  let j = i + 1, bracketLevel = 0;
  while (j < s.length && !(/\s/.test(s[j]) || (s[j] === ")" && bracketLevel === 0))) {
    if (s[j] === "(") bracketLevel++;
    else if (s[j] === ")" && bracketLevel > 0) bracketLevel--;
    j++;
  }
  return j;
}

// urlSpans ports iter_url_spans: the http scan merged with the RE_URL matches,
// sorted and overlapping ones welded together. Everything that treats a link as
// one indivisible thing — the italic markers, the nbsp gluing — reads this, so
// that en.wikipedia.org/wiki/Dawes_Road_Cemetery keeps its underscores instead
// of turning the middle word italic (#82).
export function urlSpans(s: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [...iterHttpUrlSpans(s)];
  for (const m of s.matchAll(RE_URL)) spans.push([m.index, m.index + m[0].length]);
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of spans) {
    if (start >= end) continue;
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

// findMatchingClosingBracket: index of the ")" closing the bracket at `index`.
function findMatchingClosingBracket(s: string, index: number): number | null {
  const ob = s[index];
  const cb = ob === "(" ? ")" : ob === "[" ? "]" : ob === "{" ? "}" : null;
  if (cb === null) return null;
  let counter = 0;
  for (let i = index; i < s.length; i++) {
    if (s[i] === ob) counter++;
    if (s[i] === cb) { counter--; if (counter === 0) return i; }
  }
  return null;
}

function findNextUnescaped(ss: string, index: number, length: number): number {
  let j = index + length;
  while (j < ss.length) {
    if (ss[j] === "\\" && j + 2 < ss.length) j += 2;
    if (ss.slice(j, j + length) === ss.slice(index, index + length)) return j;
    j++;
  }
  return -1;
}

function partition(s: string, indices: number[]): string[] {
  const bounds = [0, ...indices, s.length];
  const out: string[] = [];
  for (let k = 0; k < bounds.length - 1; k++) out.push(s.slice(bounds[k], bounds[k + 1]));
  return out;
}

const HIDDEN_COMMENT = "(hidden-comment";

// startsHiddenComment: the keyword must end the bracket or be followed by a
// space, so a question about a "(hidden-commentary)" is not swallowed.
function startsHiddenComment(s: string, i: number): boolean {
  if (!s.startsWith(HIDDEN_COMMENT, i)) return false;
  const nxt = s[i + HIDDEN_COMMENT.length];
  return nxt === undefined || nxt === ")" || /\s/.test(nxt);
}

// A hidden comment's span in the source, brackets and the one whitespace
// character it takes with it included.
export interface HiddenSpan { start: number; end: number; body: string }

// scanDirectives walks a 4s element once and reports every index the tokenizer
// must cut at, plus where the hidden comments are. The two callers need the same
// walk: parse4sElem builds runs from it, and the version-name helpers edit the
// raw source with it — a second scanner would be a second set of bugs.
export function scanDirectives(s: string): { topart: number[]; hidden: HiddenSpan[] } {
  const topart: number[] = [];
  const hidden: HiddenSpan[] = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === "_" || s[i] === "~") {
      let j = i + 1;
      while (j < s.length && s[j] === s[i]) j++;
      const length = j - i;
      topart.push(i);
      const nxt = findNextUnescaped(s, i, length);
      if (nxt !== -1) {
        topart.push(nxt + length);
        i = nxt + length; // the next run may start right here: _a___b__
        continue;
      }
    }
    if (s[i] === "(" && s.startsWith("(img", i)) {
      topart.push(i);
      const close = findMatchingClosingBracket(s, i);
      if (close !== null) { topart.push(close + 1); i = close; }
    }
    if (s[i] === "(" && s.startsWith("(screen", i)) {
      topart.push(i);
      const close = findMatchingClosingBracket(s, i);
      if (close !== null) { topart.push(close + 1); i = close; }
    }
    if (startsHiddenComment(s, i)) {
      // Unterminated, it stays literal: eating the rest of the field would hide
      // more than the editor meant to hide.
      const close = findMatchingClosingBracket(s, i);
      if (close !== null) {
        let start = i, end = close + 1;
        if (start > 0 && /\s/.test(s[start - 1])) start--;
        else if (end < s.length && /\s/.test(s[end])) end++;
        hidden.push({ start, end, body: s.slice(i + HIDDEN_COMMENT.length, close).trim() });
        topart.push(start, end);
        i = close;
      }
    }
    if (s.startsWith("(PAGEBREAK)", i)) {
      topart.push(i);
      topart.push(i + "(PAGEBREAK)".length);
    }
    if (s.startsWith("(LINEBREAK)", i)) {
      topart.push(i);
      topart.push(i + "(LINEBREAK)".length);
    }
    const http = s.startsWith("http://", i) || s.startsWith("https://", i);
    if (http || (/[a-z0-9]/.test(s[i]) && !(i > 0 && /[\p{L}\p{N}._@/\\-]/u.test(s[i - 1])))) {
      const j = linkEnd(s, i);
      if (http || BARE_LINK.test(s.slice(i, j))) {
        topart.push(i, [",", ".", ";"].includes(s[j - 1]) ? j - 1 : j);
        i = j;
      }
    }
    i++;
  }
  return { topart, hidden };
}

// dropHiddenComments removes the hidden-comment runs and welds the plain text
// back together, so the space a directive took with it is not counted twice.
function dropHiddenComments(parts: Run[]): Run[] {
  const result: Run[] = [];
  let justDropped = false;
  for (const part of parts) {
    const prev = result[result.length - 1];
    if (part[0] === "hidden-comment") { justDropped = true; continue; }
    if (justDropped && part[0] === "" && prev && prev[0] === "") prev[1] = String(prev[1]) + String(part[1]);
    else result.push(part);
    justDropped = false;
  }
  return result;
}

// parse4sElem drops hidden comments, as every renderer wants; parse4sElemKeep
// returns them as "hidden-comment" runs for a caller reading them as directives
// (chgksuite's keep_hidden_comments=True).
function parse4sElem(s: string): Run[] {
  return dropHiddenComments(parse4sElemKeep(s));
}

// The run style a word wrapped in N underscores takes. Six and more are all
// three, except seven, which is the one pair the Python tool could not write.
const UNDERSCORE_STYLES = ["italic", "bold", "underline", "italicbold", "boldunderline", "italicboldunderline", "italicunderline"];
const ALL_STYLES = 6;
export function underscoreStyle(marks: number): string { return UNDERSCORE_STYLES[(marks > UNDERSCORE_STYLES.length ? ALL_STYLES : marks) - 1]; }
const IMG_OPEN = "(img";
const SCREEN_OPEN = "(screen";
const SC_OPEN = "(sc";

// percentDecode decodes each run of %-escapes, longest first so a short one
// can't split a long one.
export function percentDecode(s: string): string {
  const grs = [...new Set(s.match(/(%[0-9a-fA-F]{2})+/g) || [])].sort((a, b) => b.length - a.length);
  for (const gr of grs) {
    try { s = s.split(gr).join(decodeURIComponent(gr)); } catch (_) { /* leave as-is */ }
  }
  return s;
}

function parse4sElemKeep(s: string): Run[] {
  s = s.replace(/\\_/g, UNDERSCORE_PLACEHOLDER).replace(/\\~/g, TILDE_PLACEHOLDER);

  // protect underscores/tildes inside URLs — every URL, not only the ones that
  // spell out http:// (chgksuite's iter_url_spans)
  {
    let res = "", last = 0;
    for (const [start, end] of urlSpans(s)) {
      res += s.slice(last, start);
      res += s.slice(start, end).replace(/_/g, UNDERSCORE_PLACEHOLDER).replace(/~/g, TILDE_PLACEHOLDER);
      last = end;
    }
    res += s.slice(last);
    s = res;
  }

  // percent-decode outside links: a link decoded here could gain a space and
  // end there, so it keeps its escapes and is decoded only for showing
  {
    let res = "", last = 0;
    for (const [start, end] of urlSpans(s)) {
      if (!isLink(s.slice(start, end))) continue;
      res += percentDecode(s.slice(last, start)) + s.slice(start, end);
      last = end;
    }
    s = res + percentDecode(s.slice(last));
  }

  const { topart, hidden } = scanDirectives(s);
  const hiddenStarts = new Set(hidden.map((h) => h.start));

  topart.sort((a, b) => a - b);
  // A segment is marked by the offset it starts at, which is how chgksuite tells
  // a hidden comment from the text around it.
  const starts = [0, ...topart];
  const parts: Run[] = partition(s, topart)
    .map((x, k): Run => [hiddenStarts.has(starts[k]) ? "hidden-comment" : "", x.replace(/敥/g, "")]);

  const process = (str: unknown): string => String(str)
    .replace(/\\_/g, "_")
    .replace(/\\\./g, ".")
    .split(UNDERSCORE_PLACEHOLDER).join("_")
    .split(TILDE_PLACEHOLDER).join("~");

  for (const part of parts) {
    if (typeof part[1] !== "string" || !part[1]) continue;
    try {
      if (part[0] === "hidden-comment") {
        const body = part[1].trim();
        part[1] = process(body.slice(HIDDEN_COMMENT.length, -1).trim());
        continue;
      }
      // A run of bare underscores is a blank to fill in, ___ed, and no emphasis.
      if (part[1].startsWith("_") && part[1].endsWith("_") && /[^_]/.test(part[1])) {
        let j = 1;
        while (j < part[1].length && part[1][j] === "_" && part[1][part[1].length - j - 1] === "_") j++;
        part[1] = part[1].slice(j, part[1].length - j);
        part[0] = underscoreStyle(j);
      }
      if (part[1].startsWith("~") && part[1].endsWith("~")) {
        part[0] = "strike";
        part[1] = part[1].slice(1, -1);
      }
      if (part[1] === "(PAGEBREAK)") { part[0] = "pagebreak"; part[1] = ""; }
      if (part[1] === "(LINEBREAK)") { part[0] = "linebreak"; part[1] = ""; }
      if (part[1].length > IMG_OPEN.length && part[1].slice(0, IMG_OPEN.length) === IMG_OPEN) {
        if (part[1][part[1].length - 1] !== ")") part[1] += ")";
        part[1] = part[1].slice(IMG_OPEN.length, -1);
        part[0] = "img";
      }
      if (part[1].length > SCREEN_OPEN.length && part[1].slice(0, SCREEN_OPEN.length) === SCREEN_OPEN) {
        if (part[1][part[1].length - 1] !== ")") part[1] += ")";
        // Past the opener and the space after it.
        const [forPrint, forScreen] = part[1].slice(SCREEN_OPEN.length + 1, -1).split("|");
        part[1] = { for_print: process(forPrint), for_screen: process(forScreen) };
        part[0] = "screen";
        continue;
      }
      if (isLink(part[1])) part[0] = "hyperlink";
      // chgksuite compares four characters with this three-character opener,
      // so the branch never fires; kept as it is for parity.
      if (part[1].length > SC_OPEN.length && part[1].slice(0, SC_OPEN.length + 1) === SC_OPEN) {
        if (part[1][part[1].length - 1] !== ")") part[1] += ")";
        part[1] = part[1].slice(SC_OPEN.length, -1);
        part[0] = "sc";
      }
      part[1] = process(part[1]);
    } catch (_) { /* leave the run as plain text */ }
  }

  return parts;
}

// ── named links: "(url text|address)", in metadata only ────────────────────────
// The browser's copy of chgksuite/inline/links.go, held to its testdata.
export interface NamedLink { start: number; end: number; text: string; url: string }

export function namedLinks(s: string): NamedLink[] {
  const out: NamedLink[] = [];
  for (const m of s.matchAll(/\(url\s/g)) {
    if (m.index < (out[out.length - 1]?.end ?? 0)) continue;
    let depth = 0, bar = -1, end = -1;
    for (let j = m.index; j < s.length && end < 0; j++) {
      if (s[j] === "\\") j++;
      else if (s[j] === "|") bar = j;
      else if (s[j] === "(") depth++;
      else if (s[j] === ")" && --depth === 0) end = j;
    }
    if (end < 0 || bar < 0) continue;
    const text = s.slice(m.index + m[0].length, bar).trim(), url = s.slice(bar + 1, end).trim();
    if (text && /^https?:\/\/\S+$/.test(url)) out.push({ start: m.index, end: end + 1, text: text.replace(/\\([()|_~])/g, "$1"), url });
  }
  return out;
}

function replaceLinks(s: string, put: (l: NamedLink, i: number) => string): string {
  let out = "", last = 0;
  namedLinks(s).forEach((l, i) => { out += s.slice(last, l.start) + put(l, i); last = l.end; });
  return out + s.slice(last);
}

// unwrapLinks leaves each named link as its text, for a place that is no rich text.
export function unwrapLinks(s: string): string { return replaceLinks(s, (l) => l.text); }

const LINK_MASK = /\u0000URL(\d+)\u0000/;

// parseWithLinks is parse4sElem that reads named links too.
function parseWithLinks(s: string): Run[] {
  const found = namedLinks(s);
  const unmask = (t: string): string => t.split(LINK_MASK).map((x, k) => (k % 2 ? s.slice(found[+x].start, found[+x].end) : x)).join("");
  return parse4sElem(replaceLinks(s, (_, i) => `\u0000URL${i}\u0000`)).flatMap(([type, val]): Run[] => {
    if (typeof val !== "string") return [[type, { for_print: unmask(val.for_print), for_screen: unmask(val.for_screen) }]];
    if (type === "img") return [[type, unmask(val)]];
    return val.split(LINK_MASK).map((x, k): Run => (k % 2 ? ["hyperlink", found[+x].text, found[+x].url] : [type, x]));
  });
}

// dropHidden removes every hidden comment from raw 4s, markup and all. The
// renderers get this for free from the tokenizer; this is for the places that
// show a card's source text unrendered, like the board's card titles.
export function dropHidden(s: string | null | undefined): string {
  const src = s || "";
  let out = "", last = 0;
  for (const h of scanDirectives(src).hidden) { out += src.slice(last, h.start); last = h.end; }
  return out + src.slice(last);
}

// renderRunsForScreen flattens parsed runs to the plain text players see (screen
// mode): the for_screen side of (screen …), (LINEBREAK) → newline, images and
// page breaks dropped, all other runs as their stripped text (chgksuite docx
// screen-mode `token_text`).
function renderRunsForScreen(runs: Run[]): string {
  let res = "";
  for (const [type, val] of runs) {
    if (type === "linebreak") res += "\n";
    else if (type === "pagebreak" || type === "img") continue;
    else if (type === "screen") res += typeof val === "string" ? val : val.for_screen;
    else if (type === "hyperlink") res += percentDecode(val as string);
    else res += val;
  }
  return res;
}

// screenText applies the screen-mode transforms (accents first, then brackets,
// matching chgksuite's order), resolves backtick stress, then parses inline
// directives and composes the player-facing plain text.
function screenText(s: string | null | undefined): string {
  s = removeSquareBrackets(removeAccents(s || ""));
  s = backtickReplace(s);
  return renderRunsForScreen(parse4sElem(s));
}

// applyOverride detects a chgksuite "!!Label " override at the start of a field
// value: if the first space-separated token begins with "!!", that token (minus
// the "!!", with "~" → space) replaces the field's printed label, and is stripped
// from the value. Mirrors chgksuite_parser's OVERRIDE_PREFIX handling (applies to
// question/answer/zachet/nezachet/comment/source/author). Returns {label, text}
// with label === null when there is no override.
function applyOverride(text: string | null | undefined): { label: string | null; text: string } {
  const s = text || "";
  const idx = s.indexOf(" ");
  if (idx === -1) return { label: null, text: s };
  const first = s.slice(0, idx);
  if (!first.startsWith("!!")) return { label: null, text: s };
  return { label: first.slice(2).replace(/~/g, " "), text: s.slice(idx + 1) };
}

// The per-field screen-mode switches renderRuns takes (see below).
export interface RenderRunsOpts { accents?: boolean; brackets?: boolean; links?: boolean }

// renderRuns prepares a 4s text element for HTML rendering and returns its inline
// directive runs. Mirrors format_docx_element's preamble: optionally strip stress
// accents and/or host-only square brackets (screen mode), else unescape \[ \]
// (replace_escaped), then resolve backtick stress and parse. opts.accents /
// opts.brackets follow the per-field screen-mode rules (e.g. answers/zachet keep
// brackets even on screen). Used by the in-app list preview.
function renderRuns(text: string | null | undefined, opts: RenderRunsOpts = {}): Run[] {
  let s = text || "";
  if (opts.accents) s = removeAccents(s);
  if (opts.brackets) s = removeSquareBrackets(s);
  else s = s.replace(/\\\[/g, "[").replace(/\\\]/g, "]"); // replace_escaped
  s = backtickReplace(s);
  return opts.links ? parseWithLinks(s) : parse4sElem(s);
}

// printRuns is the host/print-mode shorthand (keeps accents and host brackets).
function printRuns(text: string | null | undefined): Run[] {
  return renderRuns(text, { accents: false, brackets: false });
}

// ── non-breaking spaces / hyphens (port of typotools.replace_no_break) ───────
// Glues short prepositions/conjunctions to the following word, trailing particles
// and dashes to the preceding word (→ U+00A0), and hyphenates short hyphenated
// words with a non-breaking hyphen (→ U+2011) — so lines never break in ugly
// places. URLs are skipped. Applied to question/answer/comment/etc. text (not
// sources, which carry links/citations).
const NBSP = " ";
const NB_HYPHEN = "‑";
const NB_RIGHT = ["а", "без", "в", "во", "где", "для", "же", "за", "и", "или", "из", "из-за",
  "к", "как", "на", "над", "не", "ни", "но", "о", "от", "по", "под", "при", "с", "со", "то", "у", "что", "перед"];
const NB_LEFT = ["бы", "ли", "же", "—", "–"];

function reEscape(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
function capFirst(w: string): string { return w ? w.charAt(0).toUpperCase() + w.slice(1) : w; }

function nbSegment(s: string): string {
  for (const w of NB_RIGHT) {
    for (const v of new Set([w, capFirst(w)])) {
      s = s.replace(new RegExp("(^|[ \\u00a0])" + reEscape(v) + " ", "g"), "$1" + v + NBSP);
    }
  }
  for (const w of NB_LEFT) {
    for (const v of new Set([w, capFirst(w)])) {
      s = s.replace(new RegExp(" " + reEscape(v) + "([ \\u00a0]|$)", "g"), NBSP + v + "$1");
    }
  }
  // short hyphenated words ("iz-za", "chto-to", "kto-to"…): require a letter on each side
  // so a stray spaced "-" can't turn every hyphen non-breaking.
  const re = /(^|[^а-яё])([а-яё]{1,3}-[а-яё]{1,3})([^а-яё]|$)/i;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const word = m[2];
    s = s.split(word).join(word.replace(/-/g, NB_HYPHEN));
  }
  return s;
}

// replaceNoBreak applies nbSegment to every non-URL span of the text. A link is
// left alone whole — gluing inside one would put a non-breaking hyphen in a
// path — and that holds for a link written without its protocol too.
function replaceNoBreak(text: string | null | undefined): string {
  const s = text || "";
  const spans = urlSpans(s);
  if (!spans.length) return nbSegment(s);
  let out = "", pos = 0;
  for (const [start, end] of spans) {
    if (start < pos) continue;
    out += nbSegment(s.slice(pos, start));
    out += s.slice(start, end);
    pos = end;
  }
  out += nbSegment(s.slice(pos));
  return out;
}

// splitList ports chgksuite's process_list: lines beginning with "-" become list
// items (rendered as a numbered 1./2./… list); any text before the first "-" is a
// preamble. A lone "-" item is NOT a list (the marker is just stripped). Returns
// { preamble, items } with items === null when there is no multi-item list.
function splitList(text: string | null | undefined): { preamble: string; items: string[] | null } {
  const s = text || "";
  if (!s.includes("-")) return { preamble: s, items: null };
  const sp = s.split("\n");
  const markers: number[] = [];
  for (let i = 0; i < sp.length; i++) if (sp[i].startsWith("-")) markers.push(i);
  if (!markers.length) return { preamble: s, items: null };
  const items: string[] = [];
  for (let n = 0; n < markers.length; n++) {
    const end = n + 1 < markers.length ? markers[n + 1] : sp.length;
    // drop the leading "-" then any spaces after it (chgksuite slices [1:] + rew)
    items.push(sp.slice(markers[n], end).join("\n").slice(1).replace(/^ +/, ""));
  }
  if (items.length === 1) {
    return { preamble: s.replace(/(^|\n)- +/g, "$1"), items: null };
  }
  return { preamble: sp.slice(0, markers[0]).join("\n"), items };
}

// ---- Trello import clean-up -------------------------------------------------
// Trello's new editor litters exported card descriptions with artefacts: double
// line breaks between every paragraph, markdown-escaped chgksuite markers
// (\#, \@, \-, \`), stray ``` fences and "smart link" cards that serialise as
// `[https://…](https://… )`. fixTrelloFormatting undoes all of this, mirroring
// chgksuite's `fix_trello_new_editor` cleanup (chgksuite/trello.py) so the
// chgksuite markers survive and smart links collapse to plain URLs.
function fixTrelloFormatting(s: string | null | undefined): string {
  s = String(s || "");
  s = s.replace(/\n\n/g, "\n").replace(/\\@/g, "@");
  s = s.replace(/\n +/g, "\n");
  s = s.replace(/\n\\-/g, "\n-");
  s = s.replace(/\\#/g, "#");
  s = s.replace(/```/g, "");
  s = s.replace(/\\`/g, "`");
  return fixTrelloLinks(s);
}

const URL_SCHEME = "http";

// parseTrelloLink locates the `[text](target)` span whose `](` is at index i,
// walking out to the matching `[` and `)` (bracket-aware, like chgksuite's
// find_and_parse_link). Returns the span bounds + the bare URL when both the
// text and the target start with "http" (a Trello smart-link), else null link.
function parseTrelloLink(s: string, i: number): { start: number; end: number; link: string | null } | null {
  let mvr = i, level = 0, found = false;
  while (mvr > 0) {
    mvr -= 1;
    if (s[mvr] === "]") level += 1;
    else if (s[mvr] === "[") { if (level) level -= 1; else { found = true; break; } }
  }
  if (!found || s[mvr] !== "[") return null;
  const start = mvr;
  const firstPart = s.slice(start, i + 1); // "[ … ]"
  let j = i + 1, lvl = 0; found = false;
  while (j < s.length - 1) {
    j += 1;
    if (s[j] === "(") lvl += 1;
    else if (s[j] === ")") { if (lvl) lvl -= 1; else { found = true; break; } }
  }
  if (!found || s[j] !== ")") return null;
  const secondPart = s.slice(i + 1, j + 1); // "( … )"
  const scheme = (part: string): string => part.slice(1, 1 + URL_SCHEME.length);
  const link = (scheme(firstPart) === URL_SCHEME && scheme(secondPart) === URL_SCHEME)
    ? firstPart.slice(1, -1) : null;
  return { start, end: j, link };
}

// fixTrelloLinks collapses every Trello smart-link `[url](url)` to the bare url.
function fixTrelloLinks(desc: string): string {
  let result = "";
  let idx = desc.indexOf("](");
  while (idx !== -1) {
    const parsed = parseTrelloLink(desc, idx);
    if (parsed && parsed.link) {
      result += desc.slice(0, parsed.start) + parsed.link;
      desc = desc.slice(parsed.end + 1);
    } else {
      result += desc.slice(0, idx + 2);
      desc = desc.slice(idx + 2);
    }
    idx = desc.indexOf("](");
  }
  return result + desc;
}


// ── the version separator ──────────────────────────────────────────────────
// A Version (versions.ts, ADR-0007) is introduced by a standalone
// (hidden-comment xy-version: name) line. That line is xy's own metadata: every
// reader but the card editor drops it, so parseBlocks sees version 1 only.
const VERSION_LINE = /^\(hidden-comment\s+xy-version:([^()]*)\)$/;

// versionLineName reads a separator line's name: "" when it is the unnamed form,
// null when the line is no separator at all. An ordinary hidden comment is a
// note, and a note never splits a card.
export function versionLineName(line: string): string | null {
  const m = VERSION_LINE.exec(line.trim());
  return m ? m[1].trim() : null;
}
// ── what a card offers to copy ──────────────────────────────────────────────
// One button used to copy handout-and-question together, which is not how a
// tester receives them: the handout goes out first, on its own, and a
// duplet/blitz goes out a leg at a time (issue #45). copyTargets is that list —
// what THIS card has, in the order it would be sent.
export interface CopyTarget {
  label: string;
  // Exactly one of these. `image` names an attachment, for a handout that is a
  // picture: the tester needs the picture, not its filename.
  text?: string;
  image?: string;
}

// The captions chgksuite prints (resources/labels_ru.toml, question_labels).
// The list preview prints the same ones, and so does a copied question.
const QUESTION_LABELS: Readonly<Record<string, string>> = {
  answer: S.chgk.label.answer(), zachet: S.chgk.label.zachet(),
  nezachet: S.chgk.label.nezachet(), comment: S.chgk.label.comment(),
  source: S.chgk.label.source(), author: S.chgk.label.author(),
  handout: S.chgk.label.handout(), editor: S.chgk.label.editor(),
  date: S.chgk.label.date(),
};

// A picture cannot ride along in a text paste, so the whole-question copy says
// where it is and leaves the copying of it to the handout target above.

// The fields chgksuite lets a "!!Label " override rename (OVERRIDE_PREFIX).
const OVERRIDABLE: ReadonlySet<string> = new Set(
  ["question", "answer", "zachet", "nezachet", "comment", "source", "author"]);

// fieldCaption resolves what one field is printed under: an override in the 4s
// wins, and a source that turned into a list pluralises. Shared by the preview
// and the copy targets so they cannot drift apart.
function fieldCaption(field: string, text: string): { label: string; text: string } {
  const ov = OVERRIDABLE.has(field) ? applyOverride(text) : { label: null, text };
  const plural = field === "source" && splitList(ov.text).items;
  return { label: ov.label || (plural ? S.chgk.label.sourcePlural() : QUESTION_LABELS[field] || field), text: ov.text };
}

// Screen mode drops host-only [ … ] notes — except in an answer or a zachet
// (accepted answer), where a bracketed alternative IS part of the answer
// (as chgksuite's docx has it).
function fieldKeepsBrackets(field: string): boolean {
  return field === "answer" || field === "zachet";
}

function fieldScreenText(field: string, text: string): string {
  return renderRunsForScreen(renderRuns(text, { accents: true, brackets: !fieldKeepsBrackets(field) }));
}

// fieldLine prints one "Answer: …" line the way the preview renders it, with a
// "- …" list numbered under its caption. Empty when the field is a bare marker.
function fieldLine(field: string, text: string): string {
  const cap = fieldCaption(field, text);
  const lst = splitList(fieldScreenText(field, cap.text));
  const lead = lst.preamble.trim();
  if (!lst.items) return lead ? `${cap.label}: ${lead}` : "";
  const items = lst.items.map((it, i) => `${i + 1}. ${it.trim()}`).join("\n");
  return `${cap.label}:${lead ? " " + lead : ""}\n${items}`;
}

// answerBlock is everything a question carries besides the question itself, in
// the order the exports print it. Empty when the card is a bare question.
function answerBlock(f: CardFields): string[] {
  const out: string[] = [];
  for (const field of ["answer", "zachet", "nezachet", "comment"] as const) {
    const line = f[field] === null ? "" : fieldLine(field, f[field] as string);
    if (line) out.push(line);
  }
  const srcs = (f.sources || []).map((s) => fieldScreenText("source", s).trim()).filter(Boolean);
  if (srcs.length === 1) out.push(`${S.chgk.label.source()}: ${srcs[0]}`);
  else if (srcs.length) out.push(`${S.chgk.label.sourcePlural()}:\n` + srcs.map((s, i) => `${i + 1}. ${s}`).join("\n"));
  const authors = (f.authors || []).map((a) => fieldScreenText("author", a).trim()).filter(Boolean);
  if (authors.length) out.push(`${f.authorLabel || S.chgk.label.author()}: ${authors.join(", ")}`);
  return out;
}

// copyTargets enumerates a question card's copyable pieces. `desc` is one
// version's body — the caller passes the one being looked at. The blitz rule: the
// lead-in ("Blitz:") rides with the first leg and is not repeated, because the
// legs are pasted into one conversation in order. A card with more than one piece
// also offers all of them as a single paste, for a chat where the question is one
// message rather than three.
function handoutCopyTarget(h: Handout | null): CopyTarget | null {
  if (!h) return null;
  return h.kind === "image" ? { label: S.chgk.copy.handout(), image: h.name }
    : { label: S.chgk.copy.handout(), text: `${S.chgk.label.handout()}:\n${screenText(h.text)}` };
}

// questionPieces is the question as one paste, or as one per leg of a blitz.
function questionPieces(q: string, head: string): CopyTarget[] {
  const lst = splitList(q);
  if (!lst.items) return [{ label: S.chgk.copy.question(), text: head + q }];
  const lead = lst.preamble.trim();
  return lst.items.map((item, i) => {
    const line = `${i + 1}. ${item.trim()}`;
    return { label: S.chgk.copy.questionPiece(String(i + 1)), text: i === 0 ? head + (lead ? lead + "\n" : "") + line : line };
  });
}

function copyTargets(desc: string | null | undefined, number: string | number | null | undefined): CopyTarget[] {
  const f = splitFields(desc);
  const out: CopyTarget[] = [];
  const handoutTarget = handoutCopyTarget(f.handout);
  // A picture is not pastable text, so the aggregates carry the note instead.
  const handout = !handoutTarget ? "" : handoutTarget.text || S.chgk.copy.imageHandoutNote(S.chgk.label.handout());
  if (handoutTarget) out.push(handoutTarget);
  // splitFields lifts an inline handout out of the question and leaves the bare
  // anchor where it stood; that marks a position, and has no business in a paste.
  const q = screenText(f.question ?? "").split(HANDOUT_ANCHOR).join("").trim();
  const head = number ? S.chgk.copy.questionNumbered(String(number)) : "";
  const pieces = questionPieces(q, head);
  const body = pieces.map((p) => p.text).join("\n");
  const whole = handout ? handout + "\n\n" + body : body;
  out.push(...pieces);
  if (head) out.push({ label: S.chgk.copy.questionUnnumbered(), text: body.slice(head.length) });
  if (handout || pieces.length > 1) out.push({ label: S.chgk.copy.questionWhole(), text: whole });
  const tail = answerBlock(f);
  if (tail.length) out.push({ label: S.chgk.copy.questionWithAnswer(), text: whole + "\n\n" + tail.join("\n") });
  return out;
}

// ── structured fields (semi-WYSIWYG) ────────────────────────────────────────
// splitFields/composeFields convert between a raw 4s question description and a
// flat field record so the card editor can offer one input per field while the
// stored form stays the 4s source. Each field is `null` when its marker is
// ABSENT and a value (possibly "") when the marker is PRESENT but empty — the UI
// renders the absent state as a "+" pill and the present state as an input.

// A question's handout: an image attachment reference or free text.
export type Handout = { kind: "image"; name: string } | { kind: "text"; text: string };

// The flat field record splitFields produces and composeFields consumes.
export interface CardFields {
  preMarkup: string | null;
  handout: Handout | null;
  question: string | null;
  answer: string | null;
  zachet: string | null;
  nezachet: string | null;
  comment: string | null;
  sources: string[] | null;
  authors: string[] | null;
  // The "@" line's chgksuite "!!Label" override, decoded ("~" → space), or null
  // for the default caption. Its own field because it is a property of the
  // caption, not of any name: "Authorka Maria" is one author with a gendered
  // label, not an author called "!!Authorka" (issue #44).
  authorLabel: string | null;
  extra: string | null;
}

// Reverse of MARKERS: block type → its leading marker (first/most-specific win).
const TYPE_MARKER: Partial<Record<BlockType, string>> = (() => {
  const m: Partial<Record<BlockType, string>> = {};
  for (const [marker, type] of MARKERS) if (!(type in m)) m[type] = marker;
  return m;
})();

// Block types that, when they precede the question, are "pre-markup" (numbering
// directives / meta / headings hosted before the question — field #1).
const PRE_TYPES = new Set<BlockType>(["setcounter", "number", "meta", "section", "heading", "ljheading", "editor", "preamble", "date"]);

// isZeroQuestion is whether a question carries `№ 0`, a warm-up's number.
export function isZeroQuestion(desc: string): boolean {
  return parseBlocks(desc).some((b) => b.type === "number" && /^0+$/.test(b.text));
}

// withZeroNumber makes a question a zero one, or gives it back to the count.
export function withZeroNumber(desc: string, zero: boolean): string {
  const rest = desc.split("\n").filter((l) => matchMarker(l)?.type !== "number");
  return [...(zero ? [`${TYPE_MARKER.number} 0`] : []), ...rest].join("\n");
}

// rawLine reconstructs the 4s source of a parsed block (marker + text). A block's
// continuation lines are plain, so a multi-line text round-trips verbatim.
function rawLine(b: Block): string {
  const marker = TYPE_MARKER[b.type];
  if (!marker) return b.text;
  return b.text ? marker + " " + b.text : marker;
}

// imgName extracts the referenced filename from an (img …) run value: whatever
// follows the leading w=/h=/big/inline options, spaces and all (inline.ParseImg).
function imgName(val: unknown): string {
  const name = String(val).trim().replace(/^(?:(?:big|inline|[wh]=\S*|inline=\S*)\s+)*/, "");
  return name.replace(/^["']+|["']+$/g, "");
}

// imgInText returns the first (img …) filename referenced in a string, or null.
export function imgInText(s: string | null | undefined): string | null {
  return imgRefs(s)[0] ?? null;
}

// imgRefs collects every (img …) filename a 4s text references, in order of
// first appearance. It reads through the inline tokenizer — the same bracket
// matching fsource uses — so a ")" inside a filename does not end the directive
// early, and an image inside a hidden comment is not a reference (it is not
// rendered).
function imgRefs(source: string | null | undefined): string[] {
  const out: string[] = [];
  for (const [type, val] of parse4sElem(source || "")) {
    if (type !== "img") continue;
    const name = imgName(val);
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

// imageRefs collects the (img …) filenames referenced across the cards.
function imageRefs(cards: ReadonlyArray<{ desc: string }>): Set<string> {
  return new Set(cards.flatMap((c) => imgRefs(c.desc)));
}

// parseHandoutBlock classifies a "> …" handout block as an image (a single
// (img …) directive) or free text.
function parseHandoutBlock(text: string | null | undefined): Handout {
  const name = imgInText(text);
  if (name) return { kind: "image", name };
  return { kind: "text", text: text || "" };
}

// handoutBracketContent: the text after the handout label's colon, "" for a
// label-only bracket — which is the position ANCHOR the pair of functions
// below uses to keep a mid-question handout in its place.
function handoutBracketContent(body: string): string {
  const idx = body.indexOf(":");
  return idx >= 0 ? body.slice(idx + 1).trim() : "";
}

const HANDOUT_ANCHOR = `[${S.chgk.label.handout()}]`;

// extractInlineHandout pulls the first inline handout bracket out of question
// text → { handout, rest } or null. A LEADING bracket (only host-note brackets
// like [For the host: …] may precede it — those stay in the text) is removed
// outright; a mid-question bracket is replaced by the bare HANDOUT_ANCHOR (the
// handout label in brackets), so the spot survives question edits and the
// compose side can put the handout back exactly where the author had it.
export function extractInlineHandout(q: string | null | undefined): { handout: Handout; rest: string } | null {
  const t = q || "";
  let cursor = 0, leading = true;
  for (const [start, end, body] of bracketSpans(t)) {
    if (t.slice(cursor, start).trim() !== "") leading = false;
    if (!isHandoutBody(body)) { cursor = end; continue; }
    const text = handoutBracketContent(body);
    const name = imgInText(text);
    const handout: Handout = name ? { kind: "image", name } : { kind: "text", text };
    let rest: string;
    if (leading) {
      const before = t.slice(0, start).replace(/\s+$/, "");
      const after = t.slice(end).replace(/^\s+/, "");
      rest = [before, after].filter((s) => s !== "").join("\n");
    } else {
      rest = t.slice(0, start) + HANDOUT_ANCHOR + t.slice(end);
    }
    return { handout, rest };
  }
  return null;
}

// insertInlineHandout is the compose-side mirror: an anchor in the question
// marks the handout's home and is swapped for the real bracket (or tidied away
// when the field was removed); with no anchor the bracket lands after any
// leading host-note brackets, before the question text itself.
function insertInlineHandout(q: string | null | undefined, h: Handout | null | undefined): string {
  const t = q || "";
  for (const [start, end, body] of bracketSpans(t)) {
    if (!isHandoutBody(body) || handoutBracketContent(body) !== "") continue;
    const inline = composeInlineHandout(h, !ownsLine(t, start, end));
    if (inline) return t.slice(0, start) + inline + t.slice(end);
    return (t.slice(0, start).replace(/[ \t]+$/, "") + t.slice(end)).replace(/^\s+/, "");
  }
  const inline = composeInlineHandout(h, false);
  if (!inline) return t;
  let cut = 0; // insertion point: after the leading host-note run
  for (const [start, end, body] of bracketSpans(t)) {
    if (t.slice(cut, start).trim() !== "" || isHandoutBody(body)) break;
    cut = end;
  }
  const head = t.slice(0, cut).replace(/\s+$/, "");
  const tail = t.slice(cut).replace(/^\s+/, "");
  return [head, inline, tail].filter((s) => s !== "").join("\n");
}

// ownsLine says whether t[start:end] has its line to itself: nothing but
// whitespace between it and the line breaks on either side.
function ownsLine(t: string, start: number, end: number): boolean {
  const lineStart = t.lastIndexOf("\n", start - 1) + 1;
  const nl = t.indexOf("\n", end);
  const lineEnd = nl === -1 ? t.length : nl;
  return t.slice(lineStart, start).trim() === "" && t.slice(end, lineEnd).trim() === "";
}

// A stretch of question text, or a handout cut out of it.
export type HandoutPiece = { kind: "text"; text: string } | { kind: "handout"; label: string; text: string };

// splitHandouts cuts question text at the handouts that stand on lines of their
// own (chgksuite's split_handouts, inline.SplitHandouts in Go): the exports set
// such a handout apart as a captioned box, and so does the preview. One in the
// middle of a sentence stays text, and so does a bracket with nothing after its
// label. The text pieces lose only the line breaks that separated them from
// the handouts; text with no such handout comes back as the one piece it is.
export function splitHandouts(s: string): HandoutPiece[] {
  const pieces: HandoutPiece[] = [];
  let prev = 0;
  for (const [start, end, body] of bracketSpans(s)) {
    const colon = body.indexOf(":");
    if (!isHandoutBody(body) || colon < 0 || !ownsLine(s, start, end)) continue;
    const text = body.slice(colon + 1).trim();
    if (!text) continue;
    pieces.push({ kind: "text", text: s.slice(prev, start) }, { kind: "handout", label: body.slice(0, colon).trim(), text });
    prev = end;
  }
  if (!pieces.length) return [{ kind: "text", text: s }];
  pieces.push({ kind: "text", text: s.slice(prev) });
  const out: HandoutPiece[] = [];
  pieces.forEach((p, i) => {
    if (p.kind === "handout") { out.push(p); return; }
    let t = p.text;
    if (i > 0) t = t.replace(/^[ \t]*\n/, "");
    if (i < pieces.length - 1) t = t.replace(/\n[ \t]*$/, "");
    if (t.trim()) out.push({ kind: "text", text: t });
  });
  return out;
}

// composeInlineHandout renders the handout field as the inline question-text
// bracket. A handout on its own line takes the block form, label and closing
// bracket each on a line of their own, which is how the exporters set it apart
// from the question; one in the middle of a sentence stays on one line there.
// "" for an empty handout: unlike the other fields there is no bare-marker
// form, so present-but-empty does not survive a recompose.
function composeInlineHandout(h: Handout | null | undefined, midLine: boolean): string {
  if (!h) return "";
  const text = h.kind === "image" ? (h.name ? `(img ${h.name})` : "") : h.text;
  if (!text) return "";
  return midLine && !text.includes("\n")
    ? `[${S.chgk.label.handout()}: ${text}]`
    : `[${S.chgk.label.handout()}:\n${text}\n]`;
}

// sourcesFromBlock is a "^" block's "- " items. A block that is no such list is
// one source, line breaks and all, as the preview and the exports show it. An
// empty block yields [""] (present-empty).
function sourcesFromBlock(text: string | null | undefined): string[] {
  const { preamble, items } = splitList((text || "").trim());
  if (!items) return [preamble.trim()];
  return [preamble, ...items].map((s) => s.trim()).filter((s) => s !== "");
}

// authorsFromText splits an "@" author block into individual names on commas
// (the conventional separator), so the tag UI can manage them.
function authorsFromText(text: string | null | undefined): string[] {
  return (text || "").split(",").map((s) => s.trim()).filter((s) => s !== "");
}

// The captions the Fields dropdown offers. chgksuite prints "Author" and never
// pluralises (composer/docx.py#get_label_standalone does that for sources only),
// so every caption but the first is spelled out as an override — anything else
// would promise a label the export won't print.
const AUTHOR_LABELS = [
  S.chgk.author.default(), S.chgk.author.feminine(), S.chgk.author.plural(), S.chgk.author.femininePlural(),
] as const;

// The 4s override token is space-delimited, so a caption with a space in it is
// written with "~" and read back as a space (applyOverride decodes it).
const encodeLabel = (s: string): string => s.trim().replace(/\s+/g, "~");

// authorBlock splits an "@" block into its caption override and its names.
function authorBlock(text: string | null | undefined): { label: string | null; names: string[] } {
  const ov = applyOverride(text);
  if (ov.label) return { label: ov.label, names: authorsFromText(ov.text) };
  // Repair pass for the importer's output: both chgksuite's parser and our port
  // of it glue the caption straight onto the name ("!!AuthorkaMaria"), which
  // applyOverride cannot split because there is no space to split on. Only the
  // captions we know are recovered — anything else stays verbatim rather than
  // being guessed at.
  const s = (text || "").trim();
  for (const lab of AUTHOR_LABELS) {
    if (lab !== AUTHOR_LABELS[0] && s.startsWith("!!" + lab)) {
      return { label: lab, names: authorsFromText(s.slice(2 + lab.length)) };
    }
  }
  return { label: null, names: authorsFromText(s) };
}

// composeAuthors is authorBlock's inverse: "@ !!Authorka Maria Petrova".
function composeAuthors(names: ReadonlyArray<string>, label: string | null): string {
  const clean = names.map((s) => s.trim()).filter((s) => s !== "");
  const enc = label ? encodeLabel(label) : "";
  const head = enc && enc !== AUTHOR_LABELS[0] ? `!!${enc}` : "";
  const body = [head, clean.join(", ")].filter(Boolean).join(" ");
  return body ? `@ ${body}` : "@";
}

interface FieldScan {
  res: CardFields;
  preLines: string[];
  extraLines: string[];
  authorList: string[];
  seenQuestion: boolean;
  sawAuthor: boolean;
}

// takeQuestion files the first question block, lifting an inline handout out
// of it when the card has no handout block of its own.
function takeQuestion(st: FieldScan, text: string): void {
  let q = text;
  const ih = st.res.handout === null ? extractInlineHandout(q) : null;
  if (ih) { st.res.handout = ih.handout; q = ih.rest; }
  st.res.question = q;
  st.seenQuestion = true;
}

function takeAuthor(st: FieldScan, text: string): void {
  st.sawAuthor = true;
  const ab = authorBlock(text);
  if (ab.label && st.res.authorLabel === null) st.res.authorLabel = ab.label;
  st.authorList.push(...ab.names);
}

function scanFieldBlock(st: FieldScan, b: Block): void {
  const t = b.type, res = st.res;
  // "> " blocks are legacy (they never reached the exporters — see
  // composeFields); still read so old cards surface their handout.
  if (t === "handout" && res.handout === null) res.handout = parseHandoutBlock(b.text);
  else if ((t === "question" || t === "pre") && !st.seenQuestion) takeQuestion(st, b.text);
  else if ((t === "answer" || t === "zachet" || t === "nezachet" || t === "comment") && res[t] === null) res[t] = b.text;
  else if (t === "source" && res.sources === null) res.sources = sourcesFromBlock(b.text);
  else if (t === "author") takeAuthor(st, b.text);
  else if (!st.seenQuestion && PRE_TYPES.has(t)) st.preLines.push(rawLine(b));
  else st.extraLines.push(rawLine(b));
}

export function splitFields(desc: string | null | undefined): CardFields {
  const st: FieldScan = {
    res: {
      preMarkup: null, handout: null, question: null, answer: null, zachet: null,
      nezachet: null, comment: null, sources: null, authors: null, authorLabel: null, extra: null,
    },
    preLines: [], extraLines: [], authorList: [], seenQuestion: false, sawAuthor: false,
  };
  for (const b of parseBlocks(desc)) scanFieldBlock(st, b);
  const res = st.res;
  if (st.sawAuthor) res.authors = st.authorList;
  if (st.preLines.length) res.preMarkup = st.preLines.join("\n");
  if (st.extraLines.length) res.extra = st.extraLines.join("\n");
  return res;
}

// composeSources renders the source field: a single "^ x", or a "^" list of
// "- x" items when there are several, or a bare "^" when present-empty.
function composeSources(arr: ReadonlyArray<string> | null | undefined): string {
  const items = (arr || []).map((s) => s.trim()).filter((s) => s !== "");
  if (items.length === 0) return "^";
  if (items.length === 1) return `^ ${escapeMarkers(items[0])}`;
  return "^\n" + items.map((s) => `- ${escapeMarkers(s)}`).join("\n");
}

// composeFields rebuilds a 4s description from a field record in canonical order.
// Fields whose value is null are omitted; present-but-empty fields keep their
// bare marker. Unrecognized content captured in `extra` is appended verbatim so
// the round-trip is lossless for anything the structured editor doesn't model.
export function composeFields(f: Partial<CardFields>): string {
  const out: string[] = [];
  const marker = (m: string, v: string): void => { out.push(v ? `${m} ${escapeMarkers(v)}` : m); };
  if (f.preMarkup && f.preMarkup.trim()) out.push(f.preMarkup.trim());
  // The handout rides INSIDE the question text as the chgksuite-style inline
  // handout bracket. The old standalone "> " block sat
  // before the "?" marker, where parse_4s reads it as a loose doc element that
  // never reaches the exported Question — docx/PDF silently dropped it.
  const q = insertInlineHandout(f.question, f.handout);
  if (q || (f.question !== null && f.question !== undefined)) marker("?", q);
  if (f.answer !== null && f.answer !== undefined) marker("!", f.answer);
  if (f.zachet !== null && f.zachet !== undefined) marker("=", f.zachet);
  if (f.nezachet !== null && f.nezachet !== undefined) marker("!=", f.nezachet);
  if (f.comment !== null && f.comment !== undefined) marker("/", f.comment);
  if (f.sources !== null && f.sources !== undefined) out.push(composeSources(f.sources));
  if (f.authors !== null && f.authors !== undefined) {
    out.push(composeAuthors(f.authors, f.authorLabel ?? null));
  }
  if (f.extra && f.extra.trim()) out.push(f.extra.trim());
  return out.join("\n");
}

export const chgk4s = {
  parseBlocks, splitMarker, startsBlock, fieldOrder, opensQuestion, numberDirective, questionText, answerText, blockText, previewText, imgName, imgRefs, imageRefs,
  isZeroNumber, numberQuestionCards, themeLabel,
  removeAccents, removeSquareBrackets, screenText, parse4sElem, percentDecode, linkHref,
  printRuns, renderRuns, splitList, applyOverride, replaceNoBreak,
  fixTrelloFormatting,
  splitFields, composeFields, parseHandoutBlock, authorBlock, composeAuthors, AUTHOR_LABELS,
  copyTargets, QUESTION_LABELS, fieldCaption, fieldKeepsBrackets, splitHandouts,
};
