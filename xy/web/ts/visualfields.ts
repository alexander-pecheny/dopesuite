// visualfields.ts — the fields view's visual mode: dopecore's rich text editor laid over
// the 4s textareas of the card's fields. The textarea stays the field: every
// reader, copy button and dirty check works on its value, and the editor writes
// the 4s back into it on each keystroke. Which mode is on is this device's.
import { el } from "./chgk/dom.js";
import { plugins4s, syntax4s, syntax4sMeta } from "./chgk/richtext4s.js";
import { stockMark } from "./core/richmarks.js";
import { createRichEditor, createRichToolbar, type RichEditor } from "./core/richtext.js";
import S from "./i18nstrings.js";

const STORAGE_KEY = "xy.fields-mode";

export interface VisualFieldsDeps {
  mode: HTMLElement; // the switch's container; the toolbar goes after it
  drawImage(name: string): Node;
}

export interface VisualFields {
  // meta is a field about the package, which may hold named links.
  attach(area: HTMLTextAreaElement, label: string, meta?: boolean): void;
  // showTools puts the switch and the toolbar on screen with the fields view.
  showTools(on: boolean, meta: boolean): void;
  focus(area: HTMLTextAreaElement): void;
  // insertImage says whether it took the picture: false in the plain mode.
  insertImage(area: HTMLTextAreaElement, name: string): boolean;
}

export function createVisualFields(deps: VisualFieldsDeps): VisualFields {
  const kinds = [false, true].map((meta) => {
    const plugins = plugins4s(stockMark, { drawImage: deps.drawImage, links: meta });
    return { syntax: meta ? syntax4sMeta : syntax4s, plugins, toolbar: createRichToolbar(plugins, "btn btn-ghost btn-small") };
  });
  const editors = new Map<HTMLTextAreaElement, { label: string; meta: boolean; editor: RichEditor | null }>();
  let visual = localStorage.getItem(STORAGE_KEY) === "visual";
  let shown = false, shownMeta = false;

  function sync(area: HTMLTextAreaElement): void {
    const field = editors.get(area);
    if (!field) return;
    if (visual && !field.editor) {
      const { syntax, plugins } = kinds[+field.meta];
      field.editor = createRichEditor({
        syntax, plugins, label: field.label, class: "card-desc fld-input fld-visual", fieldClass: "input",
        onChange: (source) => {
          area.value = source;
          area.dispatchEvent(new Event("input", { bubbles: true }));
        },
      });
      const box = field.editor.node.firstElementChild as HTMLElement;
      box.style.setProperty("--fld-rows", String(area.rows));
      area.before(field.editor.node);
    }
    if (field.editor) {
      if (visual) field.editor.value = area.value;
      field.editor.node.hidden = !visual;
    }
    area.hidden = visual;
  }

  deps.mode.after(...kinds.map((k) => k.toolbar));
  const buttons = [true, false].map((on) => {
    const b = el("button", { class: "seg-btn", type: "button", text: on ? S.card.visual.on() : S.card.visual.off() });
    b.addEventListener("click", () => {
      visual = on;
      localStorage.setItem(STORAGE_KEY, on ? "visual" : "plain");
      for (const area of [...editors.keys()]) {
        if (!area.isConnected) { editors.delete(area); continue; }
        sync(area);
        area.dispatchEvent(new Event("input", { bubbles: true })); // refits its height
      }
      showTools(shown, shownMeta);
    });
    return { on, b };
  });
  deps.mode.replaceChildren(...buttons.map(({ b }) => b));

  function showTools(on: boolean, meta: boolean): void {
    shown = on;
    shownMeta = meta;
    deps.mode.hidden = !on;
    kinds.forEach((k, i) => { k.toolbar.hidden = !on || !visual || !!i !== meta; });
    for (const { on: isVisual, b } of buttons) b.classList.toggle("active", isVisual === visual);
  }

  const editorOf = (area: HTMLTextAreaElement): RichEditor | null => (visual ? editors.get(area)?.editor ?? null : null);

  return {
    attach(area, label, meta = false) { editors.set(area, { label, meta, editor: null }); sync(area); },
    showTools,
    focus(area) { (editorOf(area) ?? area).focus(); },
    insertImage(area, name) {
      const editor = editorOf(area);
      editor?.insert([{ atom: "img", data: { body: name } }], { spaced: true });
      return !!editor;
    },
  };
}
