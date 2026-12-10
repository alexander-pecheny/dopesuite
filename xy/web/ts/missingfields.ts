// missingfields.ts: which of a question's expected fields are empty, for the
// red chip on its board card and the line above its preview.
import S from "./i18nstrings.js";
import { chgk4s } from "./chgk/chgk.js";
import { counter } from "./chgk/cardkind.js";

// The fields a question is expected to fill, in the order the chip names them.
export const FIELD_KEYS = ["question", "answer", "sources", "authors", "comment"] as const;
export type FieldKey = typeof FIELD_KEYS[number];

export interface MissingField { key: FieldKey; letter: string; name: string }

// missingFields reads one version's 4s; a card that is not a question has none.
// The fields in `off` are the ones the board does not warn about.
export function missingFields(kind: string | null | undefined, desc: string, off: ReadonlyArray<string> = []): MissingField[] {
  if (counter(kind) !== "question") return [];
  const f = chgk4s.splitFields(desc);
  const blank = (v: string | string[] | null): boolean =>
    !(Array.isArray(v) ? v : [v ?? ""]).some((s) => s.trim());
  const fields: Array<[string | string[] | null, MissingField]> = [
    [f.question, { key: "question", letter: S.board.missing.question(), name: S.board.missing.questionName() }],
    [f.answer, { key: "answer", letter: S.board.missing.answer(), name: S.board.missing.answerName() }],
    [f.sources, { key: "sources", letter: S.board.missing.sources(), name: S.board.missing.sourcesName() }],
    [f.authors, { key: "authors", letter: S.board.missing.authors(), name: S.board.missing.authorsName() }],
    [f.comment, { key: "comment", letter: S.board.missing.comment(), name: S.board.missing.commentName() }],
  ];
  return fields.filter(([v, m]) => blank(v) && !off.includes(m.key)).map(([, m]) => m);
}

// missingTitle is the sentence that names them.
export function missingTitle(gaps: ReadonlyArray<MissingField>): string {
  return S.board.missing.title(gaps.map((g) => g.name).join(", "));
}
