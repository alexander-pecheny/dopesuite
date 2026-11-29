// translit.ts against the cases internal/server/translit.go is held to.
import { test } from "node:test";
import assert from "node:assert/strict";
import { translit } from "../web/assets/static/dist/translit.js";
import cases from "../internal/server/testdata/translit.json" with { type: "json" };

test("translit matches the Go table", () => {
  for (const [input, want] of Object.entries(cases)) assert.equal(translit(input), want, input);
});
