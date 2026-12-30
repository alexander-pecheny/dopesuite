import { test } from "node:test";
import assert from "node:assert/strict";
import { edgeSpeed } from "../web/assets/static/dist/edgescroll.js";

const box = { left: 100, right: 1100 };

test("edgeSpeed: the middle of the board does not scroll", () => {
  assert.equal(edgeSpeed(box, 600), 0);
});

test("edgeSpeed: each edge scrolls its own way, faster closer to it", () => {
  assert.ok(edgeSpeed(box, 1090) > edgeSpeed(box, 1050));
  assert.ok(edgeSpeed(box, 1050) > 0);
  assert.equal(edgeSpeed(box, 110), -edgeSpeed(box, 1090));
});

test("edgeSpeed: past the edge the speed stays at its top", () => {
  assert.equal(edgeSpeed(box, 1300), edgeSpeed(box, 1100));
  assert.equal(edgeSpeed(box, 0), edgeSpeed(box, 100));
});
