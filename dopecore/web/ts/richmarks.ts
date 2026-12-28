// richmarks.ts — the marks and the blocks nearly every markup has, ready for
// richtext.ts. The words on the buttons are the caller's.
import type { BlockPlugin, InlinePiece, MarkPlugin, Piece, PluginButton, Syntax } from "./richtext.js";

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

const BULLETS = '<path d="M8 5h13M8 12h13M8 19h13"/><circle cx="3.5" cy="5" r="1" fill="currentColor"/><circle cx="3.5" cy="12" r="1" fill="currentColor"/><circle cx="3.5" cy="19" r="1" fill="currentColor"/>';
const NUMBERS = '<path d="M11 5h10M11 12h10M11 19h10M4 4h1v5M4 9h2M6.5 20H3.4c0-1 2.6-1.925 2.6-3.5a1.5 1.5 0 0 0-2.6-1.02"/>';

export type StockBlock = "quote" | "bullet" | "number";

const BLOCK = {
  quote: { tag: "blockquote", pasted: "blockquote", typed: /^>$/, icon: QUOTE },
  bullet: { tag: "div", pasted: "ul > li", typed: /^[-*•]$/, perLine: true, icon: BULLETS },
  number: { tag: "div", pasted: "ol > li", typed: /^1\.$/, perLine: true, numbered: true, icon: NUMBERS },
} satisfies Record<StockBlock, Omit<BlockPlugin, "kind" | "name"> & { icon: string }>;

export function stockBlock(name: StockBlock, title: string): BlockPlugin {
  const { icon, ...how } = BLOCK[name];
  return { kind: "block", name, button: { icon, label: title, title }, ...how };
}

// blockSyntax adds the stock blocks to a Syntax of inline text: a quoted line
// starts with "> ", a bulleted one with the given sign, and a numbered list
// counts from one. A line with nothing after its sign is text.
export function blockSyntax(inline: Syntax, signs: { quote?: string; bullet: string }): Syntax {
  interface Line { block: StockBlock | null; text: string }
  const lineOf = (line: string, prev: number): Line => {
    const { quote, bullet } = signs;
    if (quote && (line === quote || line.startsWith(`${quote} `))) return { block: "quote", text: line.slice(quote.length + 1) };
    const words = line.slice(line.indexOf(" ") + 1);
    if (!words.trim()) return { block: null, text: line };
    if (line.startsWith(`${bullet} `)) return { block: "bullet", text: words };
    if (line.startsWith(`${prev + 1}. `)) return { block: "number", text: words };
    return { block: null, text: line };
  };
  return {
    parse(source) {
      const runs: Array<{ block: StockBlock | null; lines: string[] }> = [];
      let n = 0;
      for (const line of source.split("\n")) {
        const { block, text } = lineOf(line, n);
        n = block === "number" ? n + 1 : 0;
        const last = runs[runs.length - 1];
        const joins = block === null || block === "quote";
        if (joins && last?.block === block) last.lines.push(text);
        else runs.push({ block, lines: [text] });
      }
      return runs.flatMap(({ block, lines }, i): Piece[] => {
        const text = lines.join("\n");
        if (block) return [{ block, pieces: inline.parse(text) as InlinePiece[] }];
        return inline.parse(i < runs.length - 1 ? `${text}\n` : text);
      });
    },
    write(pieces) {
      let out = "", run: Piece[] = [], n = 0;
      const flush = (): void => { if (run.length) n = 0; out += inline.write(run); run = []; };
      pieces.forEach((p, i) => {
        if (!("block" in p)) { run.push(p); return; }
        flush();
        if (!p.pieces.length) return;
        if (p.block !== "number") n = 0;
        const sign = (): string => (p.block === "number" ? `${++n}.` : p.block === "quote" ? signs.quote ?? "" : signs.bullet);
        out += inline.write(p.pieces).replace(/^/gm, () => `${sign()} `) + (i < pieces.length - 1 ? "\n" : "");
      });
      flush();
      return out;
    },
  };
}
