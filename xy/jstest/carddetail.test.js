// Tests for carddetail.js's pure exports — the test-card derived title, the
// 4s question stub and the tester summary line. The createCardDetail factory
// takes its nodes as a ui record and runs under the DOM shim in
// carddetail_ui.test.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isBlankStub, questionStub, nowStamp, stubFor } from "../web/assets/static/dist/carddetail.js";

test("questionStub seeds the five markers and the default author", () => {
  assert.equal(questionStub("Автор А"), "? \n! \n/ \n^ \n@ Автор А");
  assert.equal(questionStub(""), "? \n! \n/ \n^ \n@ ");
});

test("stubFor: a question gets the skeleton, a theme its ladder, any other kind nothing", () => {
  assert.equal(stubFor("question", "А"), questionStub("А"));
  assert.match(stubFor("theme", "А"), /^#T\n\n@ А\n\n№ 10\n/);
  assert.match(stubFor("troika_theme", ""), /№ 3\n\?\n!\n$/);
  for (const k of ["meta", "heading", "other", "battle"]) assert.equal(stubFor(k, "А"), "", k);
});

test("isBlankStub: empty, author-only and any kind's stub are untouched; typed text is not", () => {
  assert.ok(isBlankStub("", "А"));
  assert.ok(isBlankStub("@ А", "А"));
  assert.ok(isBlankStub(questionStub("А"), "А"));
  assert.ok(isBlankStub(stubFor("theme", "А"), "А"));
  assert.ok(!isBlankStub("? Вопрос\n! \n/ \n^ \n@ А", "А"));
});

test("nowStamp is a parseable ISO timestamp", () => {
  const t = Date.parse(nowStamp());
  assert.ok(Number.isFinite(t) && Math.abs(Date.now() - t) < 5000);
});
