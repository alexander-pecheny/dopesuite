// A heading card's 4s as fields (headingfields.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { composeHeading, splitHeading } from "../web/assets/static/dist/headingfields.js";
import { isZeroQuestion, numberQuestionCards, withZeroNumber } from "../web/assets/static/dist/chgk/chgk.js";

const FULL = "### Кубок\n## Тур 2\n#EDITOR Иван Иванов\n#DATE 1 мая\n# Темы: разные\n# Вопросы тестировали: Аня.\n№№ 13";

test("a heading's fields read out of the 4s and go back unchanged", () => {
  const { parts, values } = splitHeading(FULL);
  assert.deepEqual(values, { title: "Тур 2", editor: "Иван Иванов", date: "1 мая", thanks: "Вопросы тестировали: Аня.", first: "13" });
  assert.equal(composeHeading(parts, values), FULL);
});

test("a field is rewritten, dropped or inserted in its place; the rest stays verbatim", () => {
  const { parts, values } = splitHeading("### Кубок\n# Темы: разные\n№№ 13");
  assert.equal(composeHeading(parts, { ...values, title: "Кубок 2", date: "1 мая", first: null }), "### Кубок 2\n#DATE 1 мая\n# Темы: разные");
});

test("a line of a value that reads as a marker is escaped, and unescaped on the way back", () => {
  const values = { title: "Тур\n# 1", editor: null, date: null, thanks: null, first: null };
  const desc = composeHeading([], values);
  assert.equal(desc, "## Тур\n\\# 1");
  assert.deepEqual(splitHeading(desc).values, values);
});

test("a zero question is numbered 0 and does not move the count", () => {
  const zero = withZeroNumber("№ 7\n? Разминка?\n! Да", true);
  assert.equal(zero, "№ 0\n? Разминка?\n! Да");
  assert.ok(isZeroQuestion(zero));
  assert.equal(withZeroNumber(zero, false), "? Разминка?\n! Да");
  assert.deepEqual(numberQuestionCards([{ kind: "question", desc: zero }, { kind: "question", desc: "? А?" }]), ["0", "1"]);
});
