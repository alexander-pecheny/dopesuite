// authorpills.ts: the pill with a question author's initials that a card shows
// when its board asks for it (issue #120). The colour comes from the name alone,
// so one person wears the same colour on every board.
import { chgk4s, type ChgkCard } from "./chgk/chgk.js";
import { authorsOf as themeAuthorsOf, splitTheme } from "./chgk/themes.js";
import { counter, numbered } from "./chgk/cardkind.js";
import { xyVersions } from "./versions.js";
import { xyFind } from "./find.js";
import { LABEL_COLORS } from "./palette_gen.js";

// The base hues only: the light theme's deep rungs are all near-black, so two
// of them side by side read as one colour. Gray reads as "no colour".
const AUTHOR_COLORS = LABEL_COLORS.filter((c) => c !== "gray" && !c.endsWith("-deep"));
const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

export interface AuthorPill { name: string; initials: string; color: string }

// A city or a team in brackets is not part of the name.
function bareName(name: string): string {
  return name.replace(/\p{Mn}/gu, "").replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
}

// initials: the first letters of the first and the last word, "AP" for
// "Alexander Pecheny"; one letter for a one-word name.
export function initials(name: string): string {
  const firsts = bareName(name).split(" ").map((w) => w.match(/\p{L}/u)?.[0] || "").filter(Boolean);
  if (!firsts.length) return "";
  return (firsts.length === 1 ? firsts[0] : firsts[0] + firsts[firsts.length - 1]).toUpperCase();
}

// authorColor is a palette name picked by an FNV-1a hash of the folded name, so
// a name with or without the yo dots and in any case is one colour.
export function authorColor(name: string): string {
  let h = FNV_OFFSET;
  for (const ch of xyFind.foldSearch(bareName(name))) {
    h = Math.imul(h ^ (ch.codePointAt(0) || 0), FNV_PRIME) >>> 0;
  }
  return AUTHOR_COLORS[h % AUTHOR_COLORS.length];
}

function authorNames(card: ChgkCard): string[] {
  if (counter(card.kind) === "theme") {
    const t = splitTheme(card.desc);
    return t.slots.flatMap((s) => themeAuthorsOf(t, s));
  }
  return chgk4s.splitFields(xyVersions.versionBody(card.desc, 0)).authors || [];
}

// authorPills: one pill per distinct author of a numbered card, in the order
// the card names them.
export function authorPills(card: ChgkCard): AuthorPill[] {
  if (!numbered(card.kind)) return [];
  const seen = new Set<string>();
  const out: AuthorPill[] = [];
  for (const raw of authorNames(card)) {
    const name = bareName(raw);
    const key = xyFind.foldSearch(name);
    const ini = initials(name);
    if (!ini || seen.has(key)) continue;
    seen.add(key);
    out.push({ name, initials: ini, color: authorColor(name) });
  }
  return out;
}

export const xyAuthorPills = { initials, authorColor, authorPills };
