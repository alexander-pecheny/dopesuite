// boardsettingspanel.ts: the board settings dialog over boardsettings.ts.
import S from "./i18nstrings.js";
import { xyApp } from "./app.js";
import { xyCrypto } from "./crypto.js";
import { FIELD_KEYS, type FieldKey } from "./missingfields.js";
import type { BoardSettings } from "./boardsettings.js";
import type { Board, BoardPanel, PanelShell } from "./panels.js";

const { el } = xyApp;

export function createBoardSettingsPanel(board: Board, shell: PanelShell): BoardPanel {
  const fieldNames: Record<FieldKey, string> = {
    question: S.board.settings.question(),
    answer: S.board.settings.answer(),
    sources: S.board.settings.sources(),
    authors: S.board.settings.authors(),
    comment: S.board.settings.comment(),
  };

  async function save(next: BoardSettings): Promise<void> {
    board.state.settings = next;
    board.render();
    const sealed = await xyCrypto.encField(board.dk(), JSON.stringify(next));
    await board.verbs.patch("patchBoard", `/api/boards/${board.id}`, { settings: sealed });
  }

  const tick = (text: string, checked: boolean, onChange: (on: boolean) => void): { row: HTMLElement; box: HTMLInputElement } => {
    const box = el("input", { type: "checkbox" }) as HTMLInputElement;
    box.checked = checked;
    box.addEventListener("change", () => onChange(box.checked));
    return { row: el("label", { class: "checkbox" }, box, el("span", { text })), box };
  };

  function body(): HTMLElement {
    const root = el("div", { class: "u-col u-gap-md" });
    const draw = (): void => {
      const s = board.state.settings;
      const setWarn = (off: FieldKey[]): void => { void save({ ...s, warnOff: off }).then(draw); };
      const all = tick(s.warnOff.length ? S.board.settings.selectAll() : S.board.settings.selectNone(), !s.warnOff.length,
        (on) => setWarn(on ? [] : [...FIELD_KEYS]));
      all.box.indeterminate = s.warnOff.length > 0 && s.warnOff.length < FIELD_KEYS.length;
      const fields = FIELD_KEYS.map((k) => tick(fieldNames[k], !s.warnOff.includes(k),
        (on) => setWarn(FIELD_KEYS.filter((f) => f === k ? !on : s.warnOff.includes(f)))).row);
      const authors = tick(S.board.settings.showAuthors(), s.authors, (on) => { void save({ ...s, authors: on }).then(draw); });
      root.replaceChildren(
        el("div", { class: "u-col u-gap-sm" },
          el("span", { class: "section-label", text: S.board.settings.warnHead() }),
          el("div", { class: "u-col u-gap-xs" },
            all.row,
            el("div", { class: "u-col u-gap-xs settings-fields" }, ...fields))),
        authors.row);
    };
    draw();
    return root;
  }

  return {
    id: "board-settings", menu: "board", icon: "settings",
    label: S.board.settings.name(), title: S.board.settings.menuTitle(),
    open: () => shell.open({ icon: "settings", title: S.board.settings.name(), body: body() }),
  };
}
