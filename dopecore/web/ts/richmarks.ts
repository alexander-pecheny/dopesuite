// richmarks.ts — the marks, the quote and the lists nearly every markup has,
// ready for richtext.ts. The words on the buttons are the caller's.
import type { BlockPlugin, ListPlugin, MarkPlugin, PluginButton } from "./richtext.js";

type Stock = Pick<MarkPlugin, "tags" | "command" | "css" | "hotkey">;

const textLine = (word: string) => (s: CSSStyleDeclaration): boolean | null => (s.textDecoration.includes(word) ? true : null);

const STOCK = {
  bold: { tags: ["b", "strong"], command: "bold", hotkey: "KeyB", css: (s) => (s.fontWeight ? /^(bold|[6-9]\d\d)/.test(s.fontWeight) : null) },
  italic: { tags: ["i", "em"], command: "italic", hotkey: "KeyI", css: (s) => (s.fontStyle ? s.fontStyle !== "normal" : null) },
  underline: { tags: ["u", "ins"], command: "underline", hotkey: "KeyU", css: textLine("underline") },
  strike: { tags: ["s", "strike", "del"], command: "strikeThrough", css: textLine("line-through") },
  code: { tags: ["code", "kbd", "samp"] },
} satisfies Record<string, Stock>;

export type StockMark = keyof typeof STOCK;

export function stockMark(name: StockMark, button: PluginButton, more: Partial<MarkPlugin> = {}): MarkPlugin {
  return { kind: "mark", name, button, ...STOCK[name], ...more };
}

const QUOTE = '<path d="M17 5H3M21 12H8M21 19H8M3 12v7"/>';

export function stockQuote(button: PluginButton): BlockPlugin {
  return { kind: "block", name: "quote", tag: "blockquote", button: { icon: QUOTE, ...button } };
}

const LINES = "M9 6h12M9 12h12M9 18h12";
const LISTS = {
  bullets: { tag: "ul", icon: `<path d="${LINES}M4 6h.5M4 12h.5M4 18h.5"/>` },
  numbers: { tag: "ol", icon: `<path d="${LINES}M3.5 4.5l1.5-1v5M3.5 14.5a1.5 1.5 0 1 1 2.6 1L3.5 20h3"/>` },
} satisfies Record<string, { tag: ListPlugin["tag"]; icon: string }>;

export type StockList = keyof typeof LISTS;

export function stockList(name: StockList, button: PluginButton): ListPlugin {
  return { kind: "list", name, tag: LISTS[name].tag, button: { icon: LISTS[name].icon, ...button } };
}
