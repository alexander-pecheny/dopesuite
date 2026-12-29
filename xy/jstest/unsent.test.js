// «Неотправленные правки»: what an entry shows, and a card made again from it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeBoard, fakeNode, installDOM } from "./dom.js";

installDOM([]);
const { xyCrypto } = await import("../web/assets/static/dist/crypto.js");
xyCrypto.encField = async (_k, s) => "enc:" + s;
xyCrypto.decField = async (_k, s) => s.slice(4);
xyCrypto.decFields = async (_k, xs) => xs.map((s) => s.slice(4));
const { xySync } = await import("../web/assets/static/dist/sync.js");
const { createUnsentPanel, groupUnsent } = await import("../web/assets/static/dist/unsent.js");

const rejected = { status: 404, error: "gone", at: "2026-12-29T10:00:00Z" };
const card = (seq, kind, method, tail, body) => ({ seq, kind, method, path: "/api/cards/5" + tail, body, board: 7, rejected });
const makeOps = () => [
  card(1, "patchCard", "PATCH", "", { description: "enc:старый текст" }),
  card(2, "patchCard", "PATCH", "", { description: "enc:новый текст" }),
  card(3, "setCardLabels", "PUT", "/labels", { labels: [{ label_id: 1 }, { label_id: 99 }] }),
  card(4, "comment", "POST", "/comments", { payload: "enc:мой комментарий", reply_to_id: 12 }),
];

let ops, status, unsaved;
xySync.rejectedOps = async () => ops;
xySync.dropRejected = async (seqs) => { ops = ops.filter((o) => !seqs.includes(o.seq)); };
xySync.getUnsaved = async () => unsaved;
xySync.putUnsaved = async (_id, v) => { unsaved = v ?? undefined; };
xySync.onStatus = (cb) => { status = cb; };
const settle = () => new Promise((r) => setTimeout(r, 5));

async function openPanel() {
  const board = fakeBoard({ lists: [{ id: 1, title: "Тур 1", type: "normal", rank: "a", groupId: null }], labels: [{ id: 1, name: "м" }] });
  const shown = { body: fakeNode(), message: "" };
  const panel = createUnsentPanel(board, { open: (s) => { shown.body = s.body; }, message: (t) => { shown.message = t; } }, { copyPlain: async () => {}, refreshMenu() {} });
  assert.equal(panel.offered(), false);
  status({ rejected: { 7: 1 }, blocked: null });
  assert.equal(panel.offered(), true);
  assert.equal(panel.label(), "Неотправленные правки (1)");
  panel.open();
  await settle();
  const press = async (text) => { shown.body.querySelectorAll("button").find((b) => b.text === text).click(); await settle(); };
  return { board, shown, press };
}

test("the refused edits of one card are one entry with its latest text", async () => {
  ops = makeOps();
  unsaved = undefined;
  assert.equal(groupUnsent(ops).length, 1);
  const { shown } = await openPanel();
  assert.equal(shown.body.querySelector(".tl-comment").text, "новый текст\n\nКомментарий: мой комментарий");
});

test("the card made again gets the text, the labels that still exist and the comment", async () => {
  ops = makeOps();
  unsaved = undefined;
  const { board, shown, press } = await openPanel();
  await press("Создать заново");
  assert.deepEqual(board.writes.map(([, kind, path]) => [kind, path]), [
    ["createCard", "/api/lists/1/cards"], ["setCardLabels", "/api/cards/1001/labels"], ["comment", "/api/cards/1001/comments"],
  ]);
  assert.equal(board.writes[0][3].description, "enc:новый текст");
  assert.deepEqual(board.writes[1][3].labels, [{ label_id: 1 }]);
  assert.deepEqual(board.writes[2][3], { payload: "enc:мой комментарий" });
  assert.deepEqual(ops, []);
  assert.equal(shown.message, "Карточка создана.");
});

test("a failure half way keeps what was not sent", async () => {
  ops = makeOps();
  unsaved = undefined;
  const { board, shown, press } = await openPanel();
  board.verbs.put = async () => { throw new Error("сбой"); };
  await press("Создать заново");
  assert.deepEqual(ops.map((o) => o.seq), [3, 4]);
  assert.equal(shown.message, "сбой");
});

test("text typed into a lost card and never saved wins over the refused text", async () => {
  ops = makeOps();
  unsaved = "enc:" + JSON.stringify({ desc: "набрано позже", meta: null, base: "" });
  const { board, press } = await openPanel();
  await press("Создать заново");
  assert.equal(board.writes[0][3].description, "enc:набрано позже");
  assert.equal(unsaved, undefined);
});
