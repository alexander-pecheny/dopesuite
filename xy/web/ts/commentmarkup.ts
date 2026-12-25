// commentmarkup.ts — what a comment is written in: the emphasis and the named
// links of 4s, and quotes as lines that start with "> ". The same Syntax serves
// the visual editor, the timeline's rendering and the plain words of a comment.
import { syntax4sProse } from "./chgk/richtext4s.js";
import type { BlockPiece, InlinePiece, Piece } from "./core/richtext.js";

export const QUOTE = "quote";
const QUOTED = /^>(?: |$)/;

// A comment holds no lists.
export type CommentPiece = InlinePiece | BlockPiece;

export const commentSyntax = {
  parse(source: string): CommentPiece[] {
    const runs: Array<{ quoted: boolean; lines: string[] }> = [];
    for (const line of source.split("\n")) {
      const quoted = QUOTED.test(line);
      const last = runs[runs.length - 1];
      const words = quoted ? line.replace(QUOTED, "") : line;
      if (last?.quoted === quoted) last.lines.push(words);
      else runs.push({ quoted, lines: [words] });
    }
    return runs.flatMap(({ quoted, lines }, i): CommentPiece[] => {
      const text = lines.join("\n");
      if (quoted) return [{ block: QUOTE, pieces: syntax4sProse.parse(text) }];
      return syntax4sProse.parse(i < runs.length - 1 ? `${text}\n` : text);
    });
  },

  write(pieces: Piece[]): string {
    let out = "", run: InlinePiece[] = [];
    const flush = (): void => { out += syntax4sProse.write(run); run = []; };
    pieces.forEach((p, i) => {
      if ("list" in p) return;
      if (!("block" in p)) { run.push(p); return; }
      flush();
      if (!p.pieces.length) return;
      out += syntax4sProse.write(p.pieces).replace(/^/gm, "> ") + (i < pieces.length - 1 ? "\n" : "");
    });
    flush();
    return out;
  },
};

// plainComment is a comment's words without the markup: what search, a preview
// and the mentions read.
export function plainComment(source: string): string {
  const words = (pieces: readonly CommentPiece[]): string => pieces.map((p, i) => {
    if ("block" in p) return words(p.pieces) + (i < pieces.length - 1 ? "\n" : "");
    if ("text" in p) return p.text;
    return p.atom === "link" ? `${p.data.text} (${p.data.url})` : syntax4sProse.write([p]);
  }).join("");
  return words(commentSyntax.parse(source));
}
