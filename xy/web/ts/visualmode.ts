// visualmode.ts — the wysiwyg / plain switch. A mode is one choice kept on this
// device; every switch mounted for it shows it and changes it for all of them.
import { el } from "./chgk/dom.js";
import S from "./i18nstrings.js";

export interface VisualMode {
  readonly visual: boolean;
  // mount draws the switch into box; apply runs now and on every change.
  mount(box: HTMLElement, apply: () => void): void;
}

export function visualMode(storageKey: string): VisualMode {
  let chosen: boolean | null = null;
  const visual = (): boolean => (chosen ??= localStorage.getItem(storageKey) !== "plain");
  const mounted = new Map<HTMLElement, () => void>();
  return {
    get visual() { return visual(); },
    mount(box, apply) {
      const buttons = [true, false].map((on) => {
        const b = el("button", { class: "seg-btn", type: "button", text: on ? S.card.visual.on() : S.card.visual.off() });
        b.addEventListener("click", () => {
          chosen = on;
          localStorage.setItem(storageKey, on ? "visual" : "plain");
          for (const [other, draw] of [...mounted]) if (other.isConnected) draw(); else mounted.delete(other);
        });
        return { on, b };
      });
      box.replaceChildren(...buttons.map(({ b }) => b));
      const draw = (): void => {
        for (const { on, b } of buttons) b.classList.toggle("active", on === visual());
        apply();
      };
      mounted.set(box, draw);
      draw();
    },
  };
}
