// commentmarkup.ts — what a comment is written in: the emphasis and the named
// links of 4s, quotes as lines that start with "> ", and lists as lines that
// start with "- " or a number. The same Syntax serves the visual editor, the
// timeline's rendering and the plain words of a comment.
import { syntax4sProse } from "./chgk/richtext4s.js";
import { blockSyntax } from "./core/richmarks.js";
import type { Piece } from "./core/richtext.js";

export const commentSyntax = blockSyntax(syntax4sProse, { quote: ">", bullet: "-" });

// plainComment is a comment's words without the markup: what search, a preview
// and the mentions read.
export function plainComment(source: string): string {
  const words = (pieces: readonly Piece[]): string => pieces.map((p, i) => {
    if ("block" in p) return words(p.pieces) + (i < pieces.length - 1 ? "\n" : "");
    if ("text" in p) return p.text;
    return p.atom === "link" ? `${p.data.text} (${p.data.url})` : syntax4sProse.write([p]);
  }).join("");
  return words(commentSyntax.parse(source));
}
