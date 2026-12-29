// Which list columns a render keeps, and that placing them does not touch the
// ones that already stand where they should.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createColumnCache, placeChildren, rowsByCard } from "../web/assets/static/dist/columncache.js";

test("a column is drawn again only when its inputs change", () => {
  const cache = createColumnCache();
  let draws = 0;
  const draw = () => ({ draw: ++draws });
  const first = cache.column(1, ["title", { id: 1, desc: "a" }], draw);
  assert.equal(cache.column(1, ["title", { id: 1, desc: "a" }], draw), first);
  assert.notEqual(cache.column(1, ["title", { id: 1, desc: "b" }], draw), first);
  assert.equal(draws, 2);
});

test("a card edited in place counts as a change", () => {
  const cache = createColumnCache();
  const card = { id: 1, desc: "a" };
  const first = cache.column(1, [card], () => ({}));
  card.desc = "b";
  assert.notEqual(cache.column(1, [card], () => ({})), first);
});

test("forget drops one column, or all of them", () => {
  const cache = createColumnCache();
  const both = () => [1, 2].map((id) => cache.column(id, [], () => ({})));
  const [a, b] = both();
  cache.forget(1);
  const [a2, b2] = both();
  assert.notEqual(a2, a);
  assert.equal(b2, b);
  cache.forget();
  assert.notEqual(both()[1], b);
});

function parentOf(...kids) {
  const touched = [];
  const parent = {
    children: [],
    touched,
    insertBefore(n, at) {
      touched.push(n.name);
      parent.children = parent.children.filter((k) => k !== n);
      parent.children.splice(at ? parent.children.indexOf(at) : parent.children.length, 0, n);
    },
  };
  parent.children = kids;
  for (const k of kids) k.remove = () => { parent.children = parent.children.filter((c) => c !== k); };
  return parent;
}
const node = (name) => ({ name });

test("replacing one column leaves its neighbours alone", () => {
  const [a, b, c, fresh] = ["a", "b", "c", "fresh"].map(node);
  const parent = parentOf(a, b, c);
  placeChildren(parent, [a, fresh, c]);
  assert.deepEqual(parent.children, [a, fresh, c]);
  assert.deepEqual(parent.touched, ["fresh"]);
});

test("columns are put in a new order", () => {
  const [a, b, c] = ["a", "b", "c"].map(node);
  const parent = parentOf(a, b, c);
  placeChildren(parent, [c, a, b]);
  assert.deepEqual(parent.children, [c, a, b]);
});

test("rowsByCard keeps a card's rows together and in order", () => {
  const rows = [{ cardId: 1, n: 1 }, { cardId: 2, n: 2 }, { cardId: 1, n: 3 }];
  assert.deepEqual([...rowsByCard(rows)], [[1, [rows[0], rows[2]]], [2, [rows[1]]]]);
});
