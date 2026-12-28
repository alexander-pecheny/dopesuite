// visualcomments.ts — the visual editor of a comment box: the same switch and
// toolbar as the fields view has, over the textarea, which stays the field. Every comment box
// on the page follows one mode, kept on this device.
import { el } from "./chgk/dom.js";
import { plugins4s } from "./chgk/richtext4s.js";
import { commentSyntax } from "./commentmarkup.js";
import { stockBlock, stockMark } from "./core/richmarks.js";
import { createRichEditor, createRichToolbar } from "./core/richtext.js";
import S from "./i18nstrings.js";
import { visualMode } from "./visualmode.js";

const STORAGE_KEY = "xy.comments-mode";
const HELD = new Set(["bold", "italic", "underline", "strike", "link"]);

const mode = visualMode(STORAGE_KEY);

export interface CommentBox {
  text: HTMLElement; // the visual editor's editable box
  refresh(): void; // shows a value that was set on the textarea
  focus(): void;
}

export function attachCommentBox(area: HTMLTextAreaElement): CommentBox {
  const plugins = [
    ...plugins4s(stockMark, { links: true }).filter((p) => HELD.has(p.name)),
    stockBlock("quote", S.timeline.comment.quote()),
    stockBlock("bullet", S.card.visual.bullets()),
    stockBlock("number", S.card.visual.numbers()),
  ];
  const editor = createRichEditor({
    syntax: commentSyntax, plugins, class: "card-desc comment-input comment-visual", fieldClass: "input",
    label: area.placeholder || S.timeline.event.comment(), placeholder: area.placeholder,
    onChange: (source) => { area.value = source; },
  });
  const toolbar = createRichToolbar(plugins, "btn btn-ghost btn-small", (ed) => ed === editor);
  const seg = el("div", { class: "seg" });
  area.before(el("div", { class: "u-row u-wrap u-gap-xs u-align-center" }, seg, toolbar), editor.node);
  const refresh = (): void => { if (mode.visual) editor.value = area.value; };
  mode.mount(seg, () => {
    refresh();
    editor.node.hidden = toolbar.hidden = !mode.visual;
    area.hidden = mode.visual;
  });
  return { text: editor.node.firstElementChild as HTMLElement, refresh, focus() { (mode.visual ? editor : area).focus(); } };
}
