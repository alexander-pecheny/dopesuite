// Markdown in the visual editor: what organisers' texts read as, that a text
// nobody touched is written back byte for byte, and that new text is escaped
// only where it would turn into markup.
import { test } from "node:test";
import assert from "node:assert/strict";
import { installDOM, t } from "./dom.js";

installDOM();
const { markdownSyntax, markdownPlugins } = await import("../web/ts/richmarkdown.ts");
const { piecesFromHTML } = await import("../web/ts/richtext.ts");

const list = (items, name = "bullets", more = {}) => ({ list: name, items: items.map((i) => (typeof i === "string" ? (i ? [t(i)] : []) : i)), ...more });
const link = (text, url) => ({ atom: "link", data: { text, url } });
const raw = (source) => ({ atom: "raw", data: { source } });
const parse = (s) => markdownSyntax().parse(s);
const fresh = (pieces) => markdownSyntax().write(pieces);

const SAMPLES = [
  "Турнир проводится по правилам МАК.\nИгра в 3 тура по 12 вопросов.",
  "Регистрация: https://forms.gle/abc_DEF-123\nЧат: https://t.me/chgk_moscow_2025",
  "1. Первый тур\n2. Второй тур\n3. Третий тур",
  "Тур 1. Вопросы 1–12\nТур 2. Вопросы 13–24",
  "2024. год основания\n\nтекст",
  "Площадка:\n- Москва, кафе «Ромашка»\n- Санкт-Петербург, клуб",
  "* пункт один\n* пункт два",
  "+ плюс\n+ ещё",
  "1) скобка\n2) вторая",
  "**Важно!** Приходите _вовремя_.",
  "*курсив звёздочками* и __жирный подчерками__",
  "Файл my_file_name.docx и переменная snake_case_var",
  "2 * 3 = 6, а 4*5*6 — это много",
  "a\\_b\\_c и \\*не курсив\\*",
  "Экранированная \\# решётка и \\- тире",
  "~~зачёркнуто~~ и ~тоже~",
  "Ссылка: [сайт турнира](https://rating.chgk.info/tournament/123)",
  "[ссылка с подчерком](https://a.ru/a_b_c) и [другая](http://b.ru \"заголовок\")",
  "Почта: org@example.com, <org@example.com>",
  "> Цитата из регламента\n> вторая строка",
  "> цитата\nленивое продолжение",
  "Текст до\n\n> цитата\n\nтекст после",
  "# Заголовок\n\nТекст",
  "Заголовок\n=========\n\nТекст",
  "---\n\nпосле черты",
  "```\nкод\n```",
  "    отступ код",
  "Строка с двумя пробелами  \nследующая",
  "Строка с обратной чертой\\\nследующая",
  "Хвостовой перевод строки\n",
  "- список\n",
  "- список\n\n\nпосле трёх",
  "Пустые\n\n\n\nстроки",
  "  отступ слева\n   ещё",
  "Строка с пробелом в конце ",
  "Windows\r\nстроки\r\n",
  "&nbsp;&laquo;сущности&raquo; &amp; &copy;",
  "<b>html</b> и <br> тег",
  "<div>\nблок\n</div>\n\nтекст",
  "![картинка](https://a.ru/p.png)",
  "[ref]\n\n[ref]: https://a.ru",
  "`код` и ``двойной `код` ``",
  "- a\n\n- b",
  "- a\n  продолжение\n- b",
  "- a\n  - вложенный\n- b",
  "1. a\n1. b\n1. c",
  "3. с тройки\n4. дальше",
  "Текст\n- список сразу",
  "Текст\n1. нумерованный сразу",
  "_подчерк_начало и конец_",
  "tournament_placeholder и [ссылка](appeals_page_placeholder)",
  "> - список в цитате",
  "* a\n- b",
  "", "\n", "-", "**", "* * *", "\\", "a\\",
];

test("source that nobody touched in the editor is written as it was", () => {
  for (const s of SAMPLES) {
    const md = markdownSyntax();
    assert.equal(md.write(md.parse(s)), s, JSON.stringify(s));
  }
});

test("what is written anew reads back as the same pieces", () => {
  for (const s of SAMPLES) {
    const pieces = parse(s);
    assert.deepEqual(parse(markdownSyntax().canonical(pieces)), pieces, JSON.stringify(s));
  }
});

test("each construct reads as its pieces and is written plainly", () => {
  const cases = [
    ["**жирный** _курсив_ ~~зачёркнутый~~ `код`", [t("жирный", "bold"), t(" "), t("курсив", "italic"), t(" "), t("зачёркнутый", "strike"), t(" "), t("код", "code")]],
    ["[сайт](https://a.ru/x_y)", [link("сайт", "https://a.ru/x_y")]],
    ["> раз\n> два", [{ block: "quote", pieces: [t("раз\nдва")] }]],
    ["- раз\n- два", [list(["раз", "два"])]],
    ["1. раз\n2. два", [list(["раз", "два"], "numbers")]],
    ["3. три\n4. четыре", [list(["три", "четыре"], "numbers", { start: 3 })]],
    ["до\n\n- раз\n\nпосле", [t("до\n\n"), list(["раз"]), t("после")]],
    ["# Заголовок", [raw("# Заголовок")]],
  ];
  for (const [source, pieces] of cases) {
    assert.deepEqual(parse(source), pieces, source);
    assert.equal(fresh(pieces), source);
  }
});

test("bare links, words with underscores and lone stars stay text", () => {
  for (const s of ["https://a.ru/a_b_c_d", "snake_case_name", "2 * 3", "5*", "Тур 1. Вопросы", "Дорога\n2. направо", "a_b_ c"]) {
    assert.ok(parse(s).every((p) => "text" in p && !p.marks.length), s);
  }
});

test("a typed character is escaped only where it would turn into markup", () => {
  assert.equal(fresh([t("snake_case и https://a.ru/x_y")]), "snake_case и https://a.ru/x_y");
  assert.equal(fresh([t("2 * 3")]), "2 * 3");
  assert.equal(fresh([t("*не курсив*")]), "*не курсив\\*");
  assert.equal(fresh([t("# не заголовок")]), "\\# не заголовок");
  assert.equal(fresh([t("- не список")]), "\\- не список");
  assert.equal(fresh([t("1. не список")]), "1\\. не список");
  assert.equal(fresh([t("Дорога\n2. направо")]), "Дорога\n2. направо");
  assert.equal(fresh([t("> не цитата")]), "\\> не цитата");
  assert.equal(fresh([t("[не ссылка](x)")]), "[не ссылка\\](x)");
  for (const s of ["*a*", "_a_", "a\\b", "\\*", "`код`", "&amp;", "<b>", "~~a~~", "Строка\n---", "[x]: y"]) {
    assert.deepEqual(parse(fresh([t(s)])), [t(s)], s);
  }
});

test("an edit keeps the spelling of the lines around it", () => {
  const md = markdownSyntax();
  const pieces = md.parse("* раз\n* два\n\n*курсив*  \nстрока");
  pieces[0].items[1] = [t("два и три")];
  assert.equal(md.write(pieces), "* раз\n* два и три\n\n*курсив*  \nстрока");
});

test("an item put into a numbered list renumbers the ones after it", () => {
  const md = markdownSyntax();
  const pieces = md.parse("1) раз\n2) два");
  pieces[0].items.splice(1, 0, [t("новый")]);
  assert.equal(md.write(pieces), "1) раз\n2) новый\n3) два");
});

test("two lists of a kind in a row are told apart by their markers", () => {
  assert.equal(fresh([list(["a"]), list(["b"])]), "- a\n\n* b");
});

const plugins = markdownPlugins({
  bold: { label: "B", title: "b" }, italic: { label: "I", title: "i" }, strike: { label: "S", title: "s" }, link: { label: "L", title: "l" },
  quote: { label: "Q", title: "q" }, bullets: { label: "•", title: "•" }, numbers: { label: "1", title: "1" }, linkText: "text", linkUrl: "url", raw: "source",
});
const fromHTML = (html) => fresh(piecesFromHTML(html, plugins));

test("a mail's HTML is read into markdown", () => {
  assert.equal(fromHTML("<div>Здравствуйте!</div><div><b>Важно</b>: <i>завтра</i></div>"), "Здравствуйте!\n**Важно**: _завтра_");
  assert.equal(fromHTML("раз<br>два"), "раз\nдва");
  assert.equal(fromHTML('<p>См. <a href="https://a.ru/x_y">сайт</a></p>'), "См. [сайт](https://a.ru/x_y)");
  assert.equal(fromHTML("<ol><li>раз</li><li>два</li></ol>"), "1. раз\n2. два");
  assert.equal(fromHTML("<ul><li>раз</li></ul><p>после</p>"), "- раз\n\nпосле");
});

test("placeholders in a mail's HTML come through unchanged", () => {
  assert.equal(fromHTML("<p>Турнир tournament_placeholder начнётся</p>"), "Турнир tournament_placeholder начнётся");
  assert.equal(fromHTML('<a href="appeals_page_placeholder">апелляции</a>'), "[апелляции](appeals_page_placeholder)");
  assert.equal(fromHTML('<a href="appeals_page_placeholder">appeals_page_placeholder</a>'), "[appeals_page_placeholder](appeals_page_placeholder)");
});
