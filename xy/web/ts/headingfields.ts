// headingfields.ts — a heading card's 4s as the fields the card editor offers.
// A heading is an ordered run of elements, and only some of them are fields, so
// a field is rewritten where it stands and every other element stays verbatim.

import { chgk4s, escapeMarkers } from "./chgk/chgk.js";
import S from "./i18nstrings.js";

// The order a field is inserted in when the card does not have it yet.
const ORDER = ["title", "editor", "date", "thanks", "first"] as const;
type HeadingField = (typeof ORDER)[number];
export type HeadingValues = Record<HeadingField, string | null>;

const MARKER: Readonly<Record<HeadingField, string>> = { title: "##", editor: "#EDITOR", date: "#DATE", thanks: "#", first: "№№" };

interface HeadingPart { raw: string; type: string; text: string; field: HeadingField | null }
export interface Heading { parts: HeadingPart[]; values: HeadingValues }

const THANKS = new RegExp(S.card.heading.thanksPattern(), "i");

function elementsOf(desc: string): HeadingPart[] {
  const raws: string[] = [];
  for (const line of desc.split(/\r?\n/)) {
    if (!raws.length || chgk4s.startsBlock(line)) raws.push(line);
    else raws[raws.length - 1] += "\n" + line;
  }
  return raws.map((raw) => {
    const b = chgk4s.parseBlocks(raw)[0];
    return { raw, type: b?.type ?? "", text: b?.text ?? "", field: null };
  });
}

function fieldOf(p: HeadingPart, titleType: string | undefined): HeadingField | null {
  if (p.type === titleType) return "title";
  if (p.type === "editor" || p.type === "date") return p.type;
  if (p.type === "meta" && THANKS.test(p.text)) return "thanks";
  // The field is a one-line input, which would drop the other lines.
  if (p.type === "setcounter" && !p.text.includes("\n")) return "first";
  return null;
}

export function splitHeading(desc: string): Heading {
  const parts = elementsOf(desc);
  const values: HeadingValues = { title: null, editor: null, date: null, thanks: null, first: null };
  const titleType = ["section", "heading", "ljheading", "pre"].find((t) => parts.some((p) => p.type === t));
  for (const p of parts) {
    const field = fieldOf(p, titleType);
    if (!field || values[field] !== null) continue;
    p.field = field;
    values[field] = p.text;
  }
  return { parts, values };
}

export function composeHeading(parts: ReadonlyArray<HeadingPart>, values: HeadingValues): string {
  const write = (field: HeadingField, marker: string): string => `${marker} ${escapeMarkers(values[field] ?? "")}`.trim();
  const out = parts
    .filter((p) => !p.field || values[p.field] !== null)
    .map((p) => ({ field: p.field, raw: p.field ? write(p.field, chgk4s.splitMarker(p.raw).prefix.trim() || MARKER[p.field]) : p.raw }));
  ORDER.forEach((field, rank) => {
    if (values[field] === null || out.some((p) => p.field === field)) return;
    const after = out.map((p) => p.field !== null && ORDER.indexOf(p.field) < rank).lastIndexOf(true);
    out.splice(after + 1, 0, { field, raw: write(field, MARKER[field]) });
  });
  return out.map((p) => p.raw).join("\n").trim();
}
