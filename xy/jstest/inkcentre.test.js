import { test } from "node:test";
import assert from "node:assert/strict";
import { inkOf, middleOf } from "../web/assets/static/dist/inkcentre.js";

// mask draws rows of "#" (full ink) and "+" (half ink) into an alpha array.
function mask(rows) {
  const w = rows[0].length;
  const alpha = rows.flatMap((r) => [...r].map((c) => (c === "#" ? 255 : c === "+" ? 128 : 0)));
  return [alpha, w, rows.length];
}

test("inkOf bounds the ink and finds the middle of its columns", () => {
  const ink = inkOf(...mask([
    "......",
    "..##..",
    "..##..",
    "......",
  ]));
  assert.deepEqual(ink, { columns: 3, left: 2, right: 4, top: 1, bottom: 3 });
});

test("inkOf returns null for an empty mask", () => {
  assert.equal(inkOf(...mask(["...", "..."])), null);
});

// A 1: the flag on the left is short, the stem on the right runs the full height.
const one = mask([
  "..##",
  "+.##",
  "..##",
  "..##",
]);

test("a lone glyph is centred halfway between its bounds and the middle of its columns", () => {
  const ink = inkOf(...one);
  assert.ok(ink.columns > (ink.left + ink.right) / 2, "the stem pulls the middle right");
  assert.equal(middleOf(ink, 1), ((ink.left + ink.right) / 2 + ink.columns) / 2);
});

// A К: the stem on the left and the arms on the right all run the full height.
test("a glyph whose ink reaches top and bottom on both sides stays on its bounds", () => {
  const ink = inkOf(...mask([
    "#..#",
    "#.#.",
    "##..",
    "#.#.",
    "#..#",
  ]));
  const width = ink.right - ink.left;
  assert.ok(Math.abs(ink.columns - (ink.left + ink.right) / 2) < 0.05 * width);
});

test("a word is centred by its bounds", () => {
  const ink = inkOf(...one);
  assert.equal(middleOf(ink, 3), (ink.left + ink.right) / 2);
});
