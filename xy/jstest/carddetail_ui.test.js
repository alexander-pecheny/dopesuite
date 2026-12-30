// The card detail on the DOM shim: it opens on a card, shows version 1, keeps
// Сохранить off until the draft changes, and closes. What it needs from the
// board is faked; the nodes come through the ui record.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeNode, installDOM } from "./dom.js";

const ids = ["cardOverlay", "cardDetailTitle", "cardKind", "cardLink", "cardCopy", "cardCopyMsg", "cardSave", "cardRevert", "cardDelete", "cardClose", "cardMessage",
  "cardAlias", "cardAddVersion", "cardAddSlot", "cardVersions", "cardInsStress", "cardTypo", "cardTo4s", "cardEditTools", "cardViewTabs", "cardViewText", "cardViewPreview",
  "cardViewFields", "cardFields", "cardFieldsMode", "cardDesc", "cardDescLabel", "cardCopy4s", "cardPreviewScreen", "cardPreviewBody", "cardMissing", "cardClone", "cardMoveOpen", "contentUnreadDot", "commentsUnreadDot",
  "timeline", "cardTabPreview", "cardTabFields", "cardTabText", "dirtyOverlay", "dirtyMessage", "dirtySave", "dirtyDiscard", "dirtyCancel",
  "moveBoard", "moveList", "movePos", "moveBtn", "cardMoveMessage", "previewOverlay", "previewBody"];
let p;
// Every test gets nodes of its own: the listeners of an earlier card detail
// would answer the clicks too.
function freshDOM() {
  p = installDOM(ids);
  for (const id of ["cardOverlay", "dirtyOverlay", "previewOverlay"]) p.node(id).hidden = true;
}
freshDOM();
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => [], text: async () => "[]", headers: { get: () => null } });
globalThis.IntersectionObserver = class { observe() {} disconnect() {} };
// The visual editor needs a real DOM, so the text boxes are in their plain mode.
globalThis.localStorage = { getItem: (k) => (k.endsWith("-mode") ? "plain" : null), setItem() {}, removeItem() {} };
globalThis.navigator = { clipboard: { writeText: async () => {} } };
globalThis.performance = { now: () => 0 };
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });

const { createCardDetail } = await import("../web/assets/static/dist/carddetail.js");

function ui() {
  const n = (id) => p.node(id);
  const detail = fakeNode("div", { className: "card-detail" });
  return {
    overlay: n("cardOverlay"), detail, title: n("cardDetailTitle"), kind: n("cardKind"), link: n("cardLink"), copy: n("cardCopy"), copyMsg: n("cardCopyMsg"),
    save: n("cardSave"), revert: n("cardRevert"), del: n("cardDelete"), close: n("cardClose"), message: n("cardMessage"), alias: n("cardAlias"), addVersion: n("cardAddVersion"), addSlot: n("cardAddSlot"),
    versions: n("cardVersions"), insStress: n("cardInsStress"), typo: n("cardTypo"), to4s: n("cardTo4s"), editTools: n("cardEditTools"), viewTabs: n("cardViewTabs"),
    viewText: n("cardViewText"), viewPreview: n("cardViewPreview"), viewFields: n("cardViewFields"), fields: n("cardFields"), fieldsMode: n("cardFieldsMode"), desc: n("cardDesc"), descLabel: n("cardDescLabel"), copy4s: n("cardCopy4s"),
    previewScreen: n("cardPreviewScreen"), previewBody: n("cardPreviewBody"), missing: n("cardMissing"), clone: n("cardClone"), contentUnreadDot: n("contentUnreadDot"), commentsUnreadDot: n("commentsUnreadDot"),
    timeline: n("timeline"), tabs: { preview: n("cardTabPreview"), fields: n("cardTabFields"), text: n("cardTabText") },
    dirty: { overlay: n("dirtyOverlay"), message: n("dirtyMessage"), save: n("dirtySave"), discard: n("dirtyDiscard"), cancel: n("dirtyCancel") },
    move: { board: n("moveBoard"), list: n("moveList"), pos: n("movePos"), btn: n("moveBtn"), message: n("cardMoveMessage"), open: n("cardMoveOpen") },
    listPreview: { overlay: n("previewOverlay"), body: n("previewBody") },
  };
}

function setup(images = []) {
  freshDOM();
  const card = { id: 5, listId: 1, kind: "question", rank: "a", desc: "(hidden-comment xy-version:)\n? Первая?\n! Раз\n(hidden-comment xy-version: полегче)\n? Вторая?\n! Два", handoutMeta: null, alias: null, createdAt: "2026-01-01" };
  const state = { name: "Доска", lists: [{ id: 1, title: "Тур", rank: "a", groupId: null }], cards: [card], labels: [], cardLabels: [], cardSessions: [], sessions: [], unread: {}, defaultAuthor: "", settings: { warnOff: [], authors: false } };
  const log = [];
  const cd = createCardDetail({
    boardId: 7,
    ui: ui(),
    getState: () => state,
    getDK: () => ({ key: null, raw: new Uint8Array(0) }),
    verbs: { create: async () => ({ id: 9 }), patch: async (k, path, body) => { log.push(["patch", path, body]); }, put: async () => {}, del: async () => {} },
    setStatus() {},
    render() {},
    cardsOf: (id) => state.cards.filter((c) => c.listId === id),
    labelById: () => undefined,
    renderLabelPicker() {},
    paintLabels() {},
    questionNumberFor: () => "1",
    commentFirst: () => false,
    testersLine: () => "Вопросы тестировали: Аня.",
    popupMenu() {},
    forgetCardLabels() {},
    preview: { renderPreviewCard: () => fakeNode("div", { className: "pv" }), resolveImages: async () => new Map(), imageRefs: () => new Set(), fillPreviewImages() {}, previewList: async () => {} },
    attachments: { load: async () => {}, imageNames: () => images, clearImageNames() {}, cardAttachments: async () => [], resolveImages: async () => new Map(), attachmentUrl: async () => "", download: async () => {}, imageBlob: async () => null, openImage: async () => {} },
    readMarkers: { refreshCardUnreadDot() {}, renderNotifBadge() {} },
    timeline: { load: async () => {}, events: () => [], resetFilter() {}, readBuckets: () => ({}), ensureVisible() {}, commentDraft: () => "", postComment: async () => {}, clearCommentDraft() {} },
    transfer: { moveBoardOptions: async () => [], loadMoveBoard: async () => ({ boardId: 1, dk: {}, lists: [], cardsByList: new Map(), labels: [], sessions: [], name: "" }), transferCard: async () => 0 },
  });
  return { cd, card, state, log };
}

test("a card opens on version 1 with Сохранить off; the draft turns it on; closing hides the overlay", async () => {
  const { cd, card } = setup();
  await cd.openCard(card);
  assert.equal(p.node("cardOverlay").hidden, false);
  assert.equal(p.node("cardDesc").value, "? Первая?\n! Раз", "the editor holds version 1's body");
  assert.equal(p.node("cardKind").value, "question");
  assert.equal(cd.openCardId(), 5);
  assert.equal(p.node("cardSave").disabled, true, "nothing changed yet");
  assert.equal(p.node("cardSave").hidden, true, "and Просмотр is read-only, so the button hides");
  p.node("cardTabText").fire("click");
  assert.equal(p.node("cardSave").hidden, false);
  p.node("cardDesc").value = "? Первая, но иначе?\n! Раз";
  p.node("cardDesc").fire("input");
  assert.equal(p.node("cardSave").disabled, false, "a changed draft can be saved");
  p.node("cardTabPreview").fire("click");
  assert.equal(p.node("cardSave").hidden, false, "a dirty draft keeps the button visible on Просмотр");
  cd.closeCard();
  await new Promise((r) => setTimeout(r, 0));
});

test("a card opens at its top, wherever the last one was scrolled to", async () => {
  const { cd, card } = setup();
  const at = [];
  p.node("cardOverlay").firstElementChild = { scrollTo: (x, y) => at.push(x, y) };
  await cd.openCard(card);
  assert.deepEqual(at, [0, 0]);
});

test("Отмена puts the saved text back and stays on the tab", async () => {
  const { cd, card } = setup();
  await cd.openCard(card);
  p.node("cardTabText").fire("click");
  assert.equal(p.node("cardRevert").hidden, true, "nothing to discard yet");
  p.node("cardDesc").value = "? Другая?\n! Два";
  p.node("cardDesc").fire("input");
  assert.equal(p.node("cardRevert").hidden, false);
  p.node("cardRevert").fire("click");
  assert.equal(p.node("cardDesc").value, "? Первая?\n! Раз");
  assert.equal(p.node("cardViewText").hidden, false);
  assert.equal(p.node("cardSave").disabled, true);
  assert.equal(p.node("cardRevert").hidden, true);
  cd.closeCard();
  await new Promise((r) => setTimeout(r, 0));
});

test("the раздатка picker sees an image attached while Поля is open", async () => {
  const images = ["старая.png"];
  const { cd, card } = setup(images);
  card.desc = "? [Раздаточный материал: (img старая.png)]\nВопрос?\n! Ответ";
  await cd.openCard(card);
  p.node("cardTabFields").fire("click");
  const sel = p.node("cardFields").querySelector("select");
  assert.equal(sel.value, "старая.png");
  images.push("вставка.png"); // a paste, or the Вложения uploader
  sel.fire("focus");
  assert.deepEqual(sel.querySelectorAll("option").map((o) => o.value), ["старая.png", "вставка.png"],
    "opening the picker rebuilds it from the card's images");
  assert.equal(sel.value, "старая.png", "and the chosen раздатка is not rewritten underneath");
  cd.closeCard();
  await new Promise((r) => setTimeout(r, 0));
});

test("opening Поля and going back changes nothing, even where Поля would write the card differently", async () => {
  const { cd, card } = setup();
  // A one-line handout, which Поля composes in the block form.
  card.desc = "? [Раздаточный материал: текст]\nВопрос?\n! Ответ\n^ Источник";
  await cd.openCard(card);
  p.node("cardTabFields").fire("click");
  p.node("cardTabPreview").fire("click");
  assert.equal(p.node("cardSave").disabled, true, "nothing was edited, so nothing is dirty");
  p.node("cardTabText").fire("click");
  assert.equal(p.node("cardDesc").value, "? [Раздаточный материал: текст]\nВопрос?\n! Ответ\n^ Источник");
  cd.closeCard();
  await new Promise((r) => setTimeout(r, 0));
});

const settle = () => new Promise((r) => setTimeout(r, 0));
const pill = (label) => p.node("cardFields").querySelectorAll("button").find((b) => b.text === `+ ${label}`);

test("the zero tick writes № 0 into every version, and unticking takes it out", async () => {
  const { cd, card } = setup();
  await cd.openCard(card);
  p.node("cardTabFields").fire("click");
  const box = p.node("cardFields").querySelector("input[type=checkbox]");
  box.checked = true;
  box.fire("change");
  p.node("cardTabText").fire("click");
  assert.equal(p.node("cardDesc").value, "№ 0\n? Первая?\n! Раз");
  const versionTab = (i) => p.node("cardVersions").querySelectorAll("button").filter((b) => b.attrs.role === "tab")[i];
  versionTab(1).fire("click");
  assert.equal(p.node("cardDesc").value, "№ 0\n? Вторая?\n! Два");
  p.node("cardTabFields").fire("click");
  const again = p.node("cardFields").querySelector("input[type=checkbox]");
  assert.equal(again.checked, true);
  again.checked = false;
  again.fire("change");
  versionTab(0).fire("click");
  p.node("cardTabText").fire("click");
  assert.equal(p.node("cardDesc").value, "? Первая?\n! Раз");
  cd.closeCard();
  await settle();
});

test("a new card made a heading names the testers, and made a question again forgets them", async () => {
  const { cd, state } = setup();
  state.cards = [];
  await cd.addCard(state.lists[0]);
  p.node("cardKind").value = "heading";
  p.node("cardKind").fire("change");
  await settle();
  assert.equal(p.node("cardTabFields").hidden, false);
  p.node("cardTabText").fire("click");
  assert.equal(p.node("cardDesc").value, "# Вопросы тестировали: Аня.");
  p.node("cardKind").value = "question";
  p.node("cardKind").fire("change");
  await settle();
  assert.equal(p.node("cardDesc").value, "? \n! \n/ \n^ \n@ ");
  cd.closeCard();
  await settle();
});

test("adding the thanks to a heading that exists fills in the testers", async () => {
  const { cd, card } = setup();
  card.kind = "heading";
  card.desc = "Тур 1";
  await cd.openCard(card);
  p.node("cardTabFields").fire("click");
  assert.equal(p.node("cardSave").disabled, true, "opening the fields changes nothing");
  pill("Благодарности тестерам").fire("click");
  p.node("cardTabText").fire("click");
  assert.equal(p.node("cardDesc").value, "## Тур 1\n# Вопросы тестировали: Аня.");
  cd.closeCard();
  await settle();
});

test("a card open under its temp id keeps its draft and saves once the sync gives it a real id", async () => {
  const { cd, card, state, log } = setup();
  p.node("cardDesc").setSelectionRange = () => {};
  card.id = -8;
  card.desc = "";
  await cd.openCard(card);
  p.node("cardTabText").fire("click");
  p.node("cardDesc").value = "? Набрано\n! Ответ";
  p.node("cardDesc").fire("input");

  state.cards = [{ ...card, id: 26643 }];
  cd.followRealId({ [-8]: 26643 });
  assert.equal(cd.openCardId(), 26643);
  assert.equal(p.node("cardDesc").value, "? Набрано\n! Ответ");

  p.node("cardSave").fire("click");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(log.at(-1)?.[1], "/api/cards/26643", p.node("cardMessage").textContent);
});

test("saving a card that was deleted elsewhere says so", async () => {
  const { cd, card, state } = setup();
  await cd.openCard(card);
  p.node("cardTabText").fire("click");
  p.node("cardDesc").value = "? Набрано";
  p.node("cardDesc").fire("input");
  state.cards = [];
  p.node("cardSave").fire("click");
  await new Promise((r) => setTimeout(r, 0));
  assert.match(p.node("cardMessage").textContent, /больше нет на доске/);
});

test("a blank card with only the default author filled in has nothing to save", async () => {
  const { cd, card, state } = setup();
  state.defaultAuthor = "Иван Тестов";
  card.desc = "";
  await cd.openCard(card, { fresh: true });
  assert.equal(p.node("cardViewFields").hidden, false);
  assert.equal(p.node("cardSave").disabled, true);
  cd.closeCard();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(p.node("dirtyOverlay").hidden, true, "closing it asks nothing");
});

test("deleting a card from the board leaves the open one alone", async () => {
  const { cd, card, state } = setup();
  state.cards.push({ ...card, id: 6, rank: "b" });
  const before = globalThis.confirm;
  globalThis.confirm = () => true;
  try {
    await cd.openCard(card);
    await cd.deleteCard(6);
    assert.deepEqual(state.cards.map((c) => c.id), [5]);
    assert.equal(cd.openCardId(), 5);
  } finally { globalThis.confirm = before; }
});
