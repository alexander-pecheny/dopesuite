import { test } from "node:test";
import assert from "node:assert/strict";
import { xyAuthorPills } from "../web/assets/static/dist/authorpills.js";
import { xyBoardSettings } from "../web/assets/static/dist/boardsettings.js";
import { missingFields } from "../web/assets/static/dist/missingfields.js";

const { initials, authorColor, authorPills } = xyAuthorPills;

test("initials are the first and the last word's first letters", () => {
  assert.equal(initials("Александр Печеный"), "АП");
  assert.equal(initials("Анна Мария Иванова (Москва)"), "АИ");
  assert.equal(initials("ёлкин"), "Ё");
  assert.equal(initials("(Москва)"), "");
});

test("one person is one colour however the name is typed", () => {
  assert.equal(authorColor("Александр Печёный"), authorColor("александр печеный (Москва)"));
  assert.ok(!authorColor("x").endsWith("-deep") && authorColor("x") !== "gray");
});

test("a card's pills follow its authors, once each", () => {
  const card = { kind: "question", desc: "? текст\n! ответ\n@ Александр Печеный, Иван Петров, александр печёный" };
  assert.deepEqual(authorPills(card).map((p) => p.initials), ["АП", "ИП"]);
  assert.deepEqual(authorPills({ kind: "heading", desc: "@ Кто-то" }), []);
});

test("settings read what they understand and fall back to the defaults", () => {
  const { parseSettings } = xyBoardSettings;
  assert.deepEqual(parseSettings(""), { warnOff: [], authors: false });
  assert.deepEqual(parseSettings("{"), { warnOff: [], authors: false });
  assert.deepEqual(parseSettings('{"warnOff":["comment","bogus"],"authors":true}'), { warnOff: ["comment"], authors: true });
});

test("a field switched off is not named", () => {
  const keys = (off) => missingFields("question", "? текст", off).map((g) => g.key);
  assert.deepEqual(keys([]), ["answer", "sources", "authors", "comment"]);
  assert.deepEqual(keys(["sources", "comment"]), ["answer", "authors"]);
});
