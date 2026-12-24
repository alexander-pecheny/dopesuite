// preview.ts — the one screen rendering of a question: a 4s card as the docx
// export would set it. renderPreviewCard turns a card into DOM — a numbered
// question with its answer, zachet (accepted answer) and the rest, or a
// heading/meta block — over
// renderRich, which walks chgk's inline runs (bold, italic, links, (screen …),
// line and page breaks, images) in print or screen mode. xy's list preview, card
// editor and import preview draw through it, and so does qy's nomination form.
import { el } from "./dom.js";
import { chgk4s } from "./chgk.js";
import { splitTheme } from "./themes.js";
import S from "./i18nstrings.js";
import { exportMarker, isTheme, KIND } from "./cardkind.js";
import { describe, printable } from "./fontcoverage.js";
import type { HandoutPiece, ScreenValue } from "./chgk.js";

export interface PvCard { id: number; kind: string; desc: string; listId?: number }
const PV_LABELS = chgk4s.QUESTION_LABELS;

// fillPreviewImages swaps the image-missing placeholders inside an already
// rendered preview for the images that have since resolved.
export function fillPreviewImages(root: ParentNode, imgMap: Map<string, string>): void {
  for (const ph of root.querySelectorAll<HTMLElement>(".pv-img-missing")) {
    const url = imgMap.get(ph.dataset.img || "");
    if (url) ph.replaceWith(el("img", { class: "pv-img", src: url, alt: ph.dataset.img }));
  }
}

// fieldOpts returns the render options for a field given the screen-mode toggle.
// Meta/headings are never screen-transformed. `nbsp` (non-breaking spaces/
// hyphens) applies everywhere except sources and handouts, like docx.
// links reads named links, which only metadata may hold.
export interface RichOpts { accents?: boolean; brackets?: boolean; nbsp?: boolean; links?: boolean }
const META_OPTS: RichOpts = { nbsp: true, links: true };
function fieldOpts(field: string, screen: boolean): RichOpts {
  const nbsp = field !== "source" && field !== "handout";
  const links = field === "editor" || field === "date";
  if (!screen) return { accents: false, brackets: false, nbsp, links };
  return { accents: true, brackets: !chgk4s.fieldKeepsBrackets(field), nbsp, links };
}

// renderRich turns a 4s text element into DOM, mirroring the docx render: inline
// bold/italic/underline/strike/small-caps, links, (screen …), explicit
// (LINEBREAK)/(PAGEBREAK), and (img …) handouts (shown inline). opts.{accents,
// brackets} select print vs. screen mode; opts.nbsp glues non-breaking
// spaces/hyphens into plain text. Styling is applied via the CSSOM (.style.*) to
// stay within the strict CSP.
export function renderRich(text: string, imgMap: Map<string, string>, opts: RichOpts = {}): DocumentFragment {
  const screenSide = !!(opts.accents || opts.brackets);
  const nb = (t: string): string => (opts.nbsp ? chgk4s.replaceNoBreak(t) : t);
  const frag = document.createDocumentFragment();
  // An image renders as a block, so it already ends its line; under pre-wrap the
  // source's own newline right after "(img …)" would add a second, empty one.
  let afterImg = false;
  for (let [type, val, href] of chgk4s.renderRuns(text, opts)) {
    if (afterImg) {
      afterImg = false;
      if (!type && typeof val === "string" && val.startsWith("\n")) val = val.slice(1);
    }
    if (type === "linebreak") { frag.append(el("br")); continue; }
    if (type === "pagebreak") { frag.append(el("hr", { class: "pv-pagebreak" })); continue; }
    if (type === "img") {
      const name = chgk4s.imgName(val);
      const url = imgMap.get(name);
      if (url) frag.append(el("img", { class: "pv-img", src: url, alt: name }));
      else frag.append(el("span", { class: "pv-img-missing", dataset: { img: name }, text: S.chgk.preview.imageMissing(name) }));
      afterImg = true;
      continue;
    }
    if (type === "screen") {
      const sv = val as ScreenValue;
      frag.append(document.createTextNode(nb((screenSide ? sv.for_screen : sv.for_print) || "")));
      continue;
    }
    if (type === "hyperlink") {
      frag.append(el("a", { class: "pv-link", href: href ?? chgk4s.linkHref(val as string), target: "_blank", rel: "noopener noreferrer", text: href ? val as string : chgk4s.percentDecode(val as string) }));
      continue;
    }
    if (!type) { frag.append(markUnprintable(nb(val as string))); continue; }
    const span = el("span");
    span.append(markUnprintable(nb(val as string)));
    if (type.includes("italic")) span.style.fontStyle = "italic";
    if (type.includes("bold")) span.style.fontWeight = "bold";
    if (type.includes("underline")) span.style.textDecoration = "underline";
    if (type === "strike") span.style.textDecoration = "line-through";
    if (type === "sc") span.classList.add("pv-sc");
    frag.append(span);
  }
  return frag;
}

// markUnprintable is text as DOM, with every character the PDF export has no
// face for marked: the browser draws it, so the author would never learn it
// prints as a box.
function markUnprintable(text: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  let plain = "";
  for (const ch of text) {
    if (printable(ch)) { plain += ch; continue; }
    if (plain) frag.append(document.createTextNode(plain));
    plain = "";
    frag.append(el("span", { class: "pv-unprintable", title: S.chgk.preview.unprintable(describe([ch])), text: ch }));
  }
  if (plain) frag.append(document.createTextNode(plain));
  return frag;
}

// renderFieldBody renders a field value, turning a chgksuite "- …" list into a
// numbered 1./2./… list (with an optional preamble) — this is also how blitz /
// duplet questions and multi-part answers render. Otherwise a plain rich run.
// Works for every field (question, answer, source, comment, …), not just sources.
export function renderFieldBody(text: string, imgMap: Map<string, string>, opts: RichOpts): DocumentFragment {
  const frag = document.createDocumentFragment();
  const lst = chgk4s.splitList(text);
  if (lst.items) {
    if (lst.preamble.trim()) frag.append(renderRich(lst.preamble, imgMap, opts));
    const box = el("div", { class: "pv-list" });
    lst.items.forEach((it, i) => {
      const li = el("div", { class: "pv-list-item" }, el("span", { class: "pv-list-num", text: `${i + 1}.` }));
      const body = el("div", { class: "pv-list-body" });
      body.append(renderRich(it, imgMap, opts));
      li.append(body);
      box.append(li);
    });
    frag.append(box);
  } else {
    frag.append(renderRich(lst.preamble, imgMap, opts));
  }
  return frag;
}

// pvSmallCls: sources and authors are set smaller, like the docx/PDF exports
// (12pt body → 10pt).
function pvSmallCls(field: string): string {
  return field === "source" || field === "author" ? "pv-small" : "";
}

// pvField renders a "Label: value" line, numbering any "- …" list. The caption
// rules (a "!!Label" override, the plural source label) are chgk4s's, shared with
// the copy targets.
function pvField(field: string, text: string, imgMap: Map<string, string>, screen: boolean, cls: string): HTMLElement {
  const cap = chgk4s.fieldCaption(field, text);
  const node = el("div", { class: "pv-field" + (cls ? " " + cls : "") },
    el("strong", { class: "pv-label", text: cap.label + ": " }));
  node.append(renderFieldBody(cap.text, imgMap, fieldOpts(field, screen)));
  return node;
}

// pvHandoutBox is a handout set apart from its question, as the exports set it:
// a small caption over the handout in a frame, flush with its left edge. A
// handout of one line gets a frame only as wide as it or its caption, and sits
// centred in it; a longer one takes the full width, set from the left.
function pvHandoutBox(label: string, text: string, imgMap: Map<string, string>, screen: boolean): HTMLElement {
  const oneLine = !text.includes("\n") && !/\((?:LINEBREAK|PAGEBREAK)\)/.test(text);
  const body = el("span", { class: "pv-handout-body" });
  body.append(renderFieldBody(text, imgMap, fieldOpts("handout", screen)));
  return el("div", { class: "pv-handout-box u-col" + (oneLine ? " pv-handout-line" : "") },
    el("div", { class: "pv-handout-caption", text: label }),
    el("div", { class: "pv-handout-frame" }, body));
}

// renderPreviewCard renders one card the way the docx export would: a question
// card becomes a numbered question with its answer/zachet/etc.; meta/heading/
// section/editor/date cards become their corresponding paragraphs/headings.
// `edit` builds the ✏️ jump-to-editor button — only the list preview passes
// one; the card-detail preview (already inside the editor) leaves it off.
// pvQuestion renders one question — a whole OD card, or one rung of a SI theme,
// where `number` is the rung's point value rather than a position in the tour.
function pvQuestion<C extends PvCard>(card: C, desc: string, number: string | null, imgMap: Map<string, string>, screen: boolean, opts: PreviewOpts<C>, bareNumber?: boolean): HTMLElement {
  const { edit } = opts;
  const find = (t: string): { type: string; text: string } | undefined => chgk4s.parseBlocks(desc).find((b) => b.type === t);
  const wrap = el("article", { class: "pv-q", dataset: { cardId: card.id } });
  // Question line: small inline ✏️ (edit lists only) + bold "Question N." label
  // (overridable) + question text (which may itself be a blitz/duplet list).
  const qov = chgk4s.applyOverride(chgk4s.questionText(desc));
  // A rung of a theme is labelled by its bare point value, the way si_mode sets
  // it; an OD question by its «question N» label.
  const qLabel = bareNumber ? "" : qov.label || S.chgk.label.question();
  let qline = el("div", { class: "pv-q-text" });
  if (edit) qline.append(edit(card));
  qline.append(el("strong", { class: "pv-label", text: `${qLabel}${number ? (qLabel ? " " : "") + number : ""}. ` }));
  wrap.append(qline);
  // The handouts are set apart as the exports set them (question_pieces): the
  // legacy "> " field first, then the ones the text holds on lines of their own.
  const pieces: HandoutPiece[] = [];
  const handout = find("handout");
  if (handout) pieces.push({ kind: "handout", label: S.chgk.label.handout(), text: handout.text });
  pieces.push(...chgk4s.splitHandouts(qov.text));
  let fresh = false; // qline holds only the label: the text after a box opens a new one
  for (const p of pieces) {
    if (p.kind === "handout") {
      wrap.append(pvHandoutBox(p.label, p.text, imgMap, screen));
      qline = el("div", { class: "pv-q-text" });
      fresh = true;
      continue;
    }
    if (fresh) { wrap.append(qline); fresh = false; }
    qline.append(renderFieldBody(p.text, imgMap, fieldOpts("question", screen)));
  }
  const fields = opts.fold ?? wrap;
  for (const f of chgk4s.fieldOrder(!!opts.commentFirst)) {
    const b = find(f);
    if (b) fields.append(pvField(f, b.text, imgMap, screen, pvSmallCls(f)));
  }
  return wrap;
}

// markedDesc is a card as its export reads it: a heading, meta or battle card
// written as plain text gets the marker its kind stands for (listexport.ts).
function markedDesc(card: PvCard): string {
  const marker = exportMarker(card.kind);
  if (!marker || !card.desc.trim() || chgk4s.startsBlock(card.desc.trimStart().split("\n")[0])) return card.desc;
  return `${marker} ${card.desc.trimStart()}`;
}

export interface PreviewOpts<C extends PvCard = PvCard> {
  edit?: (card: C) => HTMLElement;
  commentFirst?: boolean;
  // fold takes a question's fields (answer, zachet, … author) instead of the
  // card, which then holds the question alone: qy's pages keep them behind a
  // «show the answer» disclosure.
  fold?: ParentNode;
}

export function renderPreviewCard<C extends PvCard>(card: C, number: string | null, imgMap: Map<string, string>, screen: boolean, opts: PreviewOpts<C> = {}): HTMLElement {
  const { edit } = opts;
  const blocks = chgk4s.parseBlocks(markedDesc(card));
  const find = (t: string) => blocks.find((b) => b.type === t);

  // A theme is a heading and a ladder of questions, each labelled by its bare
  // number — the layout chgksuite's si_mode sets, which is what the .docx and
  // the .pdf of this card will look like.
  if (isTheme(card.kind) || find("theme")) {
    const t = splitTheme(card.desc);
    const wrap = el("div", { class: "pv-theme", dataset: { cardId: card.id } });
    const head = el("h3", { class: "pv-section" });
    if (edit) head.append(edit(card));
    head.append(renderRich(chgk4s.themeLabel(t.name, number ?? ""), imgMap, META_OPTS));
    wrap.append(head);
    if (t.author !== null) wrap.append(pvField("author", t.author, imgMap, screen, ""));
    if (t.comment !== null) wrap.append(pvField("comment", t.comment, imgMap, screen, pvSmallCls("comment")));
    for (const slot of t.slots) {
      wrap.append(pvQuestion(card, chgk4s.composeFields(slot.fields), slot.number, imgMap, screen, { commentFirst: opts.commentFirst }, true));
    }
    return wrap;
  }

  if (card.kind === KIND.question || find("question")) {
    return pvQuestion(card, card.desc, number, imgMap, screen, opts);
  }

  // Non-question card: render each block by type (never screen-transformed).
  const wrap = el("div", { class: "pv-block", dataset: { cardId: card.id } });
  for (const b of blocks) {
    if (b.type === "number" || b.type === "setcounter") continue; // numbering directive only
    if (b.type === "heading" || b.type === "ljheading" || b.type === "battle") {
      const h = el("h2", { class: "pv-heading" });
      h.append(renderRich(b.text, imgMap, META_OPTS));
      wrap.append(h);
    } else if (b.type === "section") {
      const h = el("h3", { class: "pv-section" });
      h.append(renderRich(b.text, imgMap, META_OPTS));
      wrap.append(h);
    } else if (PV_LABELS[b.type]) {
      wrap.append(pvField(b.type, b.text, imgMap, false, pvSmallCls(b.type)));
    } else {
      const p = el("p", { class: "pv-meta" });
      p.append(renderRich(b.text, imgMap, META_OPTS));
      wrap.append(p);
    }
  }
  // Inline ✏️ tucked in front of the block's first line (edit lists only).
  if (edit) (wrap.firstElementChild || wrap).prepend(edit(card));
  return wrap;
}

