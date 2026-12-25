// Lists in the editor: Enter, Backspace, the buttons and paste, read back as pieces.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { caretIn, caretText, installDOM, json, paste, press, select, t, textNode } from "./dom.js";

installDOM();
const { createRichEditor } = await import("../web/ts/richtext.ts");
const { stockList, stockQuote } = await import("../web/ts/richmarks.ts");

const bullets = stockList("bullets", { label: "•", title: "bullets" });
const numbers = stockList("numbers", { label: "1.", title: "numbers" });
const quote = stockQuote({ label: ">", title: "quote" });
const list = (items, name = "bullets", more = {}) => ({ list: name, items: items.map((i) => (typeof i === "string" ? (i ? [t(i)] : []) : i)), ...more });

let ed, box;
function open(pieces) {
  ed = createRichEditor({ syntax: json, plugins: [bullets, numbers, quote] });
  document.body.replaceChildren(ed.node);
  ed.value = JSON.stringify(pieces);
  box = ed.node.firstElementChild;
  return box;
}
const value = () => JSON.parse(ed.value);

beforeEach(() => document.body.replaceChildren());

test("a list is drawn as one and read back as it was", () => {
  open([t("до\n"), list(["раз", "два"]), t("после")]);
  assert.equal(box.innerHTML, "до\n<ul><li>раз</li><li>два</li></ul>после");
  assert.deepEqual(value(), [t("до\n"), list(["раз", "два"]), t("после")]);
  open([list(["a"], "numbers", { start: 3 })]);
  assert.equal(box.innerHTML, '<ol start="3"><li>a</li></ol>');
  assert.deepEqual(value(), [list(["a"], "numbers", { start: 3 })]);
});

test("Enter in an item starts the next item at the caret", () => {
  open([list(["радуга", "два"])]);
  caretIn(box, "рад|уга");
  assert.ok(press(box, "insertParagraph"));
  assert.deepEqual(value(), [list(["рад", "уга", "два"])]);
  assert.equal(caretText(box), "<ul><li>рад</li><li>|уга</li><li>два</li></ul>");
});

test("Enter at an item's end makes an empty item to type in", () => {
  open([list(["раз"])]);
  caretIn(box, "раз|");
  press(box, "insertParagraph");
  assert.equal(caretText(box), "<ul><li>раз</li><li>|<br></li></ul>");
});

test("Enter on an empty last item leaves the list for a line below it", () => {
  open([list(["раз", ""]), t("после")]);
  select(box.querySelectorAll("li")[1], 0);
  assert.ok(press(box, "insertParagraph"));
  assert.equal(caretText(box), "<ul><li>раз</li></ul>|\nпосле");
  assert.deepEqual(value(), [list(["раз"]), t("\nпосле")]);
});

test("Enter on an empty item in the middle splits the list there", () => {
  open([list(["раз", "", "три"])]);
  select(box.querySelectorAll("li")[1], 0);
  press(box, "insertParagraph");
  assert.deepEqual(value(), [list(["раз"]), t("\n"), list(["три"])]);
});

test("Backspace at an item's start makes it a line of its own", () => {
  open([list(["раз", "два", "три"])]);
  caretIn(box, "|два");
  assert.ok(press(box, "deleteContentBackward"));
  assert.deepEqual(value(), [list(["раз"]), t("два\n"), list(["три"])]);
  assert.equal(caretText(box), "<ul><li>раз</li></ul>|два\n<ul><li>три</li></ul>");
});

test("Backspace at the start of the line below a list joins its last item", () => {
  open([list(["раз"]), t("два")]);
  caretIn(box, "|два");
  assert.ok(press(box, "deleteContentBackward"));
  assert.deepEqual(value(), [list(["раздва"])]);
  assert.equal(caretText(box), "<ul><li>раз|два</li></ul>");
});

test("Backspace anywhere else is the browser's", () => {
  open([list(["раз"]), t("два")]);
  caretIn(box, "д|ва");
  assert.equal(press(box, "deleteContentBackward"), false);
  caretIn(box, "р|аз");
  assert.equal(press(box, "deleteContentBackward"), false);
});

test("the list button makes items of the selected lines and takes them back out", () => {
  open([t("раз\nдва\nтри")]);
  const n = textNode(box, "раз");
  select(n, 1, n, 6);
  ed.run(bullets);
  assert.deepEqual(value(), [list(["раз", "два"]), t("три")]);
  assert.ok(ed.isActive(bullets));
  assert.ok(!ed.isActive(numbers));
  caretIn(box, "д|ва");
  ed.run(bullets);
  assert.deepEqual(value(), [list(["раз"]), t("два\nтри")]);
});

test("a caret in a list of the other kind changes the whole list", () => {
  open([list(["раз", "два"])]);
  caretIn(box, "д|ва");
  ed.run(numbers);
  assert.deepEqual(value(), [list(["раз", "два"], "numbers")]);
  assert.ok(ed.isActive(numbers));
});

test("a line made a list right under a list of its kind joins it", () => {
  open([list(["раз"]), t("два")]);
  caretIn(box, "д|ва");
  ed.run(bullets);
  assert.deepEqual(value(), [list(["раз", "два"])]);
});

test("the quote button in a list makes quote lines of the touched items", () => {
  open([list(["раз", "два"])]);
  caretIn(box, "д|ва");
  ed.run(quote);
  assert.deepEqual(value(), [list(["раз"]), { block: "quote", pieces: [t("два")] }]);
});

test("an empty editor makes a list where its caret is", () => {
  open([]);
  select(box, 0);
  ed.run(numbers);
  assert.deepEqual(value(), [list([""], "numbers")]);
  assert.equal(caretText(box), "<ol><li>|<br></li></ol>");
});

test("a list pasted from a page is a list, with its nested items in line", () => {
  open([t("до после")]);
  caretIn(box, "до |после");
  paste(box, { "text/html": "<ul><li>раз<ul><li>вложенный</li></ul></li><li><p>два</p></li></ul>" });
  assert.deepEqual(value(), [t("до \n"), list(["раз", "вложенный", "два"]), t("после")]);
});

test("lines pasted into an item are items", () => {
  open([list(["ab"])]);
  caretIn(box, "a|b");
  paste(box, { "text/plain": "раз\nдва" });
  assert.deepEqual(value(), [list(["aраз", "дваb"])]);
  assert.equal(caretText(box), "<ul><li>aраз</li><li>два|b</li></ul>");
});

test("a list pasted into a list adds its items", () => {
  open([list(["ab"])]);
  caretIn(box, "ab|");
  paste(box, { "text/html": "<ol><li>раз</li><li>два</li></ol>" });
  assert.deepEqual(value(), [list(["abраз", "два"])]);
});

test("a list pasted from Word is a list", () => {
  open([]);
  select(box, 0);
  const item = (n, words) => `<p class=MsoListParagraphCxSpMiddle style='text-indent:-18.0pt;mso-list:l0 level1 lfo1'><span style='mso-list:Ignore'>${n}<span>&nbsp;&nbsp;</span></span>${words}</p>`;
  paste(box, { "text/html": `<p>Вступление</p>${item("1.", "раз")}${item("2.", "два")}<p>Конец</p>` });
  assert.deepEqual(value(), [t("Вступление\n"), list(["раз", "два"], "numbers"), t("Конец")]);
});

test("copying across items copies a list", () => {
  open([list(["раз", "два"])]);
  const [a, b] = [textNode(box, "раз"), textNode(box, "два")];
  select(a, 1, b, 2);
  let copied = {};
  const e = new Event("copy", { cancelable: true, bubbles: true });
  e.clipboardData = { setData: (type, v) => { copied[type] = v; } };
  box.dispatchEvent(e);
  assert.deepEqual(JSON.parse(copied["text/plain"]), [list(["аз", "дв"])]);
});
