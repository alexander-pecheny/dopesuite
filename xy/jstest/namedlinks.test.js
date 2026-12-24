// "(url text|address)", the browser's copy against the cases of chgksuite/inline.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chgk4s, namedLinks, unwrapLinks } from "../web/assets/static/dist/chgk/chgk.js";

const cases = JSON.parse(readFileSync(new URL("../../chgksuite/inline/testdata/named_links.json", import.meta.url)));

test("named links read as they do in Go, and only where they are allowed", () => {
  for (const c of cases) {
    assert.deepEqual(namedLinks(c.in).map((l) => [l.text, l.url]), c.links, c.in);
    assert.deepEqual(chgk4s.renderRuns(c.in, { links: true }).filter((r) => r[2]).map((r) => [r[1], r[2]]), c.links, c.in);
    assert.equal(unwrapLinks(c.in), c.plain);
    assert.ok(chgk4s.renderRuns(c.in).every((r) => !r[2]), c.in);
  }
});
