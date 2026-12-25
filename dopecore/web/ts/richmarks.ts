// richmarks.ts — the marks nearly every markup has, ready for richtext.ts. The
// words on the buttons are the caller's.
import type { BlockPlugin, MarkPlugin, PluginButton } from "./richtext.js";

type Stock = Pick<MarkPlugin, "tags" | "command" | "css" | "hotkey">;

const textLine = (word: string) => (s: CSSStyleDeclaration): boolean | null => (s.textDecoration.includes(word) ? true : null);

const STOCK = {
  bold: { tags: ["b", "strong"], command: "bold", hotkey: "KeyB", css: (s) => (s.fontWeight ? /^(bold|[6-9]\d\d)/.test(s.fontWeight) : null) },
  italic: { tags: ["i", "em"], command: "italic", hotkey: "KeyI", css: (s) => (s.fontStyle ? s.fontStyle !== "normal" : null) },
  underline: { tags: ["u", "ins"], command: "underline", hotkey: "KeyU", css: textLine("underline") },
  strike: { tags: ["s", "strike", "del"], command: "strikeThrough", css: textLine("line-through") },
} satisfies Record<string, Stock>;

export type StockMark = keyof typeof STOCK;

export function stockMark(name: StockMark, button: PluginButton, more: Partial<MarkPlugin> = {}): MarkPlugin {
  return { kind: "mark", name, button, ...STOCK[name], ...more };
}

const QUOTE = '<path d="M17 5H3M21 12H8M21 19H8M3 12v7"/>';

export function stockQuote(button: PluginButton): BlockPlugin {
  return { kind: "block", name: "quote", tag: "blockquote", button: { icon: QUOTE, ...button } };
}
