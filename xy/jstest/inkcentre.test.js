import { test } from "node:test";
import assert from "node:assert/strict";
import { inkOf, middleOf } from "../web/assets/static/dist/inkcentre.js";

// mask draws rows of "#" (full ink) and "+" (half ink) into an alpha array.
function mask(rows) {
  const w = rows[0].length;
  const alpha = rows.flatMap((r) => [...r].map((c) => (c === "#" ? 255 : c === "+" ? 128 : 0)));
  return [alpha, w, rows.length];
}

test("inkOf bounds the ink and finds its centre of mass", () => {
  const ink = inkOf(...mask([
    "......",
    "..##..",
    "..##..",
    "......",
  ]));
  assert.deepEqual(ink, { mass: 3, left: 2, right: 4, top: 1, bottom: 3 });
});

test("inkOf returns null for an empty mask", () => {
  assert.equal(inkOf(...mask(["...", "..."])), null);
});

// A 1: the flag on the left is light, the stem on the right carries the mass.
const one = mask([
  "..##",
  "+.##",
  "..##",
  "..##",
]);

test("a lone glyph is centred halfway between its bounds and its centre of mass", () => {
  const ink = inkOf(...one);
  assert.ok(ink.mass > (ink.left + ink.right) / 2, "the stem pulls the centre of mass right");
  assert.equal(middleOf(ink, 1), ((ink.left + ink.right) / 2 + ink.mass) / 2);
});

test("a word is centred by its bounds", () => {
  const ink = inkOf(...one);
  assert.equal(middleOf(ink, 3), (ink.left + ink.right) / 2);
});
