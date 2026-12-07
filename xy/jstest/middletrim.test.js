import { test } from "node:test";
import assert from "node:assert/strict";
const { middleTrim } = await import("../web/assets/static/dist/middletrim.js");

const upTo = (n) => (s) => s.length <= n;

test("a name that fits is left as it is", () => {
  assert.equal(middleTrim("Тур 1", upTo(10)), "Тур 1");
});

test("a long name keeps its start and its end, cut at its own boundaries", () => {
  const out = middleTrim("belzima2026_pecheny_synch_очень_длинное_название_тура", upTo(30));
  assert.ok(out.length <= 30, out);
  assert.ok(out.startsWith("belzima2026"), out);
  assert.ok(out.endsWith("тура"), out);
  const [head, tail] = out.split("…");
  assert.ok(!/[_\s.-]$/.test(head) && !/^[_\s.-]/.test(tail), "no dangling separator: " + out);
});

test("a name with no boundaries is cut mid-word", () => {
  const out = middleTrim("абвгдежзийклмнопрстуфхцчшщ", upTo(11));
  assert.equal(out, "абвгд…хцчшщ");
});
