// 4s in the visual editor: what a field's source reads as, and that writing it
// back says the same thing to every parser of 4s.
import { test } from "node:test";
import assert from "node:assert/strict";
import { syntax4s, syntax4sMeta } from "../web/assets/static/dist/chgk/richtext4s.js";
import { chgk4s } from "../web/assets/static/dist/chgk/chgk.js";

const { parse, write } = syntax4s;
const t = (text, ...marks) => ({ text, marks });
const kinds = (s) => chgk4s.parse4sElem(s).filter((r) => r[1]);

test("every combination of bold, italic and underline is written and read back", () => {
  const all = [["bold"], ["italic"], ["underline"], ["bold", "italic"], ["bold", "underline"], ["italic", "underline"], ["bold", "italic", "underline"]];
  for (const marks of all) {
    const src = write([t("а "), t("слово", ...marks), t(" б")]);
    assert.deepEqual(parse(src), [t("а "), t("слово", ...marks), t(" б")], src);
    const [, [kind]] = kinds(src);
    for (const m of ["bold", "italic", "underline"]) assert.equal(kind.includes(m), marks.includes(m), `${src} → ${kind}`);
  }
});

test("runs of different styles may touch", () => {
  const all = [["bold"], ["italic"], ["underline"], ["bold", "italic"], ["bold", "underline"], ["italic", "underline"], ["bold", "italic", "underline"], ["strike"]];
  for (const a of all) for (const b of all) {
    if (a === b) continue;
    const doc = [t("аб", ...a), t("вг", ...b)];
    assert.deepEqual(parse(write(doc)), doc, write(doc));
  }
});

test("source that nobody touched in the editor is written as it was", () => {
  for (const s of [
    "Текст _курсив_ и __жирный__, ~зачёркнутый~.", "snake_case", "впишите ___ пропуск", "(screen Вопрос|Экран) дальше", "до (img w=100 my_pic_1.png) после",
    "https://ru.wikipedia.org/wiki/Dawes_Road_Cemetery и _курсив_", "а (hidden-comment тут_же) б", "раз(LINEBREAK)два(PAGEBREAK)", "- _раз_\n- два", "a\\_b\\_c", "2 * 2 ~ 4", "",
  ]) assert.equal(write(parse(s)), s);
});

test("a typed underscore is escaped only where it would become emphasis", () => {
  assert.equal(write([t("a_b_c")]), "a\\_b\\_c");
  assert.equal(write([t("snake_case")]), "snake_case");
  assert.equal(write([t("___ed")]), "___ed");
  assert.deepEqual(parse(write([t("_", "italic"), t(" x")])), [t("_", "italic"), t(" x")]);
});

test("marks keep off line ends, list dashes, outer spaces and links", () => {
  assert.equal(write([t("раз\nдва", "bold")]), "__раз__\n__два__");
  assert.equal(write([t("- раз\n- два", "bold")]), "- __раз__\n- __два__");
  assert.equal(write([t("а"), t(" слово ", "italic"), t("б")]), "а _слово_ б");
  assert.equal(write([t("см. https://a.b/c_d", "italic")]), "_см._ https://a.b/c_d");
});

test("directives are atoms, and a typed one becomes an atom", () => {
  assert.deepEqual(parse("(screen а́|а)"), [{ atom: "screen", data: { print: "а́", screen: "а" } }]);
  assert.deepEqual(parse(write([t("вот (img x_y_z.png) тут")])), [t("вот "), { atom: "img", data: { body: "x_y_z.png" } }, t(" тут")]);
});

test("named links are atoms in metadata and plain text in a question", () => {
  for (const s of ["_см._ (url сайт|https://a.ru/b_c) и", "(url статья (вторая)|https://a.ru/A_(b)_c)", "(url скобка \\)|https://a.ru/%29)"]) {
    assert.ok(syntax4sMeta.parse(s).some((p) => p.atom === "link"), s);
    assert.equal(syntax4sMeta.write(syntax4sMeta.parse(s)), s);
    assert.ok(!parse(s).some((p) => p.atom), s);
    assert.equal(write(parse(s)), s);
  }
  assert.equal(syntax4sMeta.write([{ atom: "link", data: { text: "без адреса", url: "" } }]), "без адреса");
});
