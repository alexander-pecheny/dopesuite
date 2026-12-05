import { test } from "node:test";
import assert from "node:assert/strict";
import "./dom.js";
import { foldRows } from "../web/assets/static/dist/bell.js";

const ev = (id, type, at, over = {}) => ({
  id, board_id: 1, card_id: id, type, created_at: at, author_user_id: 7, to_list_id: 3, ...over,
});

test("a run of like card events is one row, newest first", () => {
  const rows = foldRows([
    ev(5, "card_create", "2026-12-05T10:09:00Z"),
    ev(4, "card_create", "2026-12-05T10:05:00Z"),
    ev(3, "card_create", "2026-12-05T10:00:00Z"),
  ]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].run.map((e) => e.id), [5, 4, 3]);
  assert.equal(rows[0].ev.id, 5);
});

test("a run breaks on kind, author, list, board, a gap, or anything else between", () => {
  const at = "2026-12-05T10:00:00Z";
  const rows = foldRows([
    ev(1, "card_create", at),
    ev(2, "card_move", at, { from_list_id: 2 }),
    ev(3, "card_move", at, { from_list_id: 2, author_user_id: 8 }),
    ev(4, "card_move", at, { from_list_id: 2, author_user_id: 8, to_list_id: 4 }),
    ev(5, "card_move", at, { from_list_id: 2, author_user_id: 8, to_list_id: 4, board_id: 2 }),
    ev(6, "comment", at),
    ev(7, "comment", at),
    ev(8, "card_delete", "2026-12-05T10:00:00Z", { to_list_id: undefined, from_list_id: 3 }),
    ev(9, "card_delete", "2026-12-05T09:40:00Z", { to_list_id: undefined, from_list_id: 3 }),
  ]);
  assert.deepEqual(rows.map((r) => r.run.length), [1, 1, 1, 1, 1, 1, 1, 1, 1]);
});
