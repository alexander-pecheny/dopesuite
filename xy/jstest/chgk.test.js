import { test } from "node:test";
import assert from "node:assert/strict";
import { chgk4s } from "../web/assets/static/dist/chgk/chgk.js";
import { xyVersions } from "../web/assets/static/dist/versions.js";
import { xyListExport } from "../web/assets/static/dist/listexport.js";

const { questionText, blockText, numberQuestionCards, parseBlocks, numberDirective,
  removeAccents, removeSquareBrackets, screenText, parse4sElem } = chgk4s;

test("question text strips the leading '? ' marker", () => {
  const desc = "? В каком году?\n! 1799\n^ источник";
  assert.equal(questionText(desc), "В каком году?");
});

test("question without a marker falls back to the whole text", () => {
  assert.equal(questionText("Просто текст вопроса"), "Просто текст вопроса");
});

test("multi-line question keeps continuation lines", () => {
  const desc = "? Первая строка\nвторая строка\n! ответ";
  assert.equal(questionText(desc), "Первая строка\nвторая строка");
});

test("meta and heading blocks are extracted", () => {
  assert.equal(blockText("# Редактор пакета", "meta"), "Редактор пакета");
  assert.equal(blockText("### Тур 1", "heading"), "Тур 1");
});

test("number directives: № explicit and №№ base", () => {
  assert.deepEqual(numberDirective(parseBlocks("№ 5\n? q")), { value: "5", base: false });
  assert.deepEqual(numberDirective(parseBlocks("№№ 10\n? q")), { value: "10", base: true });
});

test("auto-numbers questions 1,2,3 in order", () => {
  const cards = [
    { kind: "question", desc: "? a" },
    { kind: "question", desc: "? b" },
    { kind: "question", desc: "? c" },
  ];
  assert.deepEqual(numberQuestionCards(cards), ["1", "2", "3"]);
});

test("headings and meta do not consume numbers", () => {
  const cards = [
    { kind: "heading", desc: "### Тур 1" },
    { kind: "question", desc: "? a" },
    { kind: "meta", desc: "# инфо" },
    { kind: "question", desc: "? b" },
  ];
  assert.deepEqual(numberQuestionCards(cards), [null, "1", null, "2"]);
});

// A brain game counts anew in every battle, as parse_4s does, and a troika's
// themes restart at each battle while its questions go on.
test("a battle restarts the question count in a brain game and the theme count in any", () => {
  const brain = [
    { kind: "battle", desc: "Бой 1" },
    { kind: "question", desc: "? a" },
    { kind: "question", desc: "? b" },
    { kind: "battle", desc: "Бой 2" },
    { kind: "question", desc: "? c" },
  ];
  assert.deepEqual(numberQuestionCards(brain), [null, "1", "2", null, "1"]);
  const troika = [
    { kind: "battle", desc: "Бой 1" },
    { kind: "troika_theme", desc: "#T А" },
    { kind: "troika_theme", desc: "#T Б" },
    { kind: "battle", desc: "Бой 2" },
    { kind: "troika_theme", desc: "#T В" },
  ];
  assert.deepEqual(numberQuestionCards(troika), [null, "1", "2", null, "1"]);
});

// A section or battle card is shown by its text, not by its marker.
test("a heading or battle card's title drops its ##, ### or #B", () => {
  assert.equal(chgk4s.previewText("heading", "## Групповой этап 1"), "Групповой этап 1");
  assert.equal(chgk4s.previewText("heading", "### Турнир"), "Турнир");
  assert.equal(chgk4s.previewText("battle", "#B Бой 2"), "Бой 2");
  assert.equal(chgk4s.previewText("battle", "Бой 2"), "Бой 2");
  assert.equal(chgk4s.previewText("troika_theme", "#T ТЕМА 5 (2 БАЛЛА). Звуки\n№ 1\n? а"), "Звуки (2 БАЛЛА)");
});

test("№№ resets the running base and subsequent questions continue", () => {
  const cards = [
    { kind: "question", desc: "№№ 4\n? a" },
    { kind: "question", desc: "? b" },
    { kind: "question", desc: "? c" },
  ];
  assert.deepEqual(numberQuestionCards(cards), ["4", "5", "6"]);
});

test("explicit № overrides but a zero number does not advance the counter", () => {
  const cards = [
    { kind: "question", desc: "№ 0\n? warmup" },
    { kind: "question", desc: "? first real" },
    { kind: "question", desc: "№ 7\n? seven" },
    { kind: "question", desc: "? eight" },
  ];
  assert.deepEqual(numberQuestionCards(cards), ["0", "1", "7", "8"]);
});

// ── screen-mode transforms ──────────────────────────────────────────────────
test("removeAccents strips U+0301 stress marks", () => {
  assert.equal(removeAccents("при́вет мо́ре"), "привет море");
});

test("removeAccents keeps accents inside handout brackets", () => {
  assert.equal(
    removeAccents("сло́во [Раздаточный материал: за́мок]"),
    "слово [Раздаточный материал: за́мок]",
  );
});

test("removeSquareBrackets drops host notes but keeps handouts", () => {
  assert.equal(
    removeSquareBrackets("текст [пауза для ведущего] дальше"),
    "текст дальше",
  );
  assert.equal(
    removeSquareBrackets("вопрос [Раздаточный материал: фото] и всё"),
    "вопрос [Раздаточный материал: фото] и всё",
  );
  for (const h of ["[\nРаздаточный материал:\nфото\n]\nвсё", "[раздаточный материал: фото] всё"]) assert.equal(removeSquareBrackets(h), h);
  assert.equal(removeSquareBrackets("[раздать до чтения] всё"), "всё");
});

test("removeSquareBrackets unescapes literal brackets", () => {
  assert.equal(removeSquareBrackets("массив a\\[i\\]"), "массив a[i]");
});

test("screenText applies both transforms", () => {
  assert.equal(
    screenText("Назови́те [для ведущего: не торопясь] го́род."),
    "Назовите город.",
  );
});

test("a legacy \"> \" handout block is still offered as its own paste", () => {
  const t = chgk4s.copyTargets("> Схема ме́тро\n? Что на схеме?\n! круг", "3");
  assert.deepEqual(t.map((x) => x.text), [
    "Раздаточный материал:\nСхема метро",
    "Вопрос 3. Что на схеме?",
    "Что на схеме?",
    "Раздаточный материал:\nСхема метро\n\nВопрос 3. Что на схеме?",
    "Раздаточный материал:\nСхема метро\n\nВопрос 3. Что на схеме?\n\nОтвет: круг",
  ]);
});

test("numberQuestionCards: №№ on a heading card resets the base for following questions", () => {
  const cards = [
    { kind: "question", desc: "? a" },
    { kind: "heading", desc: "### Тур 2\n№№ 10" },
    { kind: "question", desc: "? b" },
    { kind: "question", desc: "? c" },
  ];
  assert.deepEqual(numberQuestionCards(cards), ["1", null, "10", "11"]);
});

test("numberQuestionCards: №№ on a meta card resets, but an 'other' card is ignored", () => {
  const cards = [
    { kind: "meta", desc: "# редактор\n№№ 7" },
    { kind: "question", desc: "? a" },
    { kind: "other", desc: "№№ 99" },
    { kind: "question", desc: "? b" },
  ];
  assert.deepEqual(numberQuestionCards(cards), [null, "7", null, "8"]);
});

test("screenText resolves (LINEBREAK) to a newline", () => {
  assert.equal(screenText("До(LINEBREAK)после"), "До\nпосле");
});

test("screenText keeps the for_screen side of a (screen …) directive", () => {
  assert.equal(screenText("(screen печать|экран)"), "экран");
  assert.equal(screenText("текст (screen А|Б) хвост"), "текст Б хвост");
});

test("screenText strips inline formatting markers but keeps the text", () => {
  assert.equal(screenText("_курсив_ и __жирный__"), "курсив и жирный");
  assert.equal(screenText("~зачёркнутый~ текст"), "зачёркнутый текст");
});

test("screenText does not corrupt underscores inside URLs", () => {
  assert.equal(
    screenText("см. http://example.com/a_b_c дальше"),
    "см. http://example.com/a_b_c дальше",
  );
});

test("screenText backtick adds a combining stress accent (chgksuite applies it after accent removal, so it survives)", () => {
  assert.equal(screenText("сл`ово"), "сло́во");
});

test("screenText drops (img …) and (PAGEBREAK) directives", () => {
  assert.equal(screenText("текст (PAGEBREAK)ещё").includes("PAGEBREAK"), false);
  assert.equal(screenText("(img foo.jpg)подпись").includes("img"), false);
});

test("parse4sElem tags the inline directives", () => {
  const runs = parse4sElem("a (LINEBREAK)b (screen p|s)");
  const types = runs.map((r) => r[0]);
  assert.ok(types.includes("linebreak"));
  assert.ok(types.includes("screen"));
  const screenRun = runs.find((r) => r[0] === "screen");
  assert.deepEqual(screenRun[1], { for_print: "p", for_screen: "s" });
});

// A link is one thing, whether or not it spells out its protocol: the
// underscores in a wiki path are part of the address, not italic markers, and an
// imported source is full of links somebody pasted without the https:// (#82).
test("a link without its protocol keeps its underscores instead of going italic", () => {
  const runs = parse4sElem("Источник: en.wikipedia.org/wiki/Dawes_Road_Cemetery");
  assert.deepEqual(runs.filter(([, v]) => v), [["", "Источник: "], ["hyperlink", "en.wikipedia.org/wiki/Dawes_Road_Cemetery"]]);
});

test("the gluing leaves a protocol-less link alone and picks up after it", () => {
  assert.equal(chgk4s.replaceNoBreak("www.example.com/a-b_c и что-то ещё"), "www.example.com/a-b_c и\u00a0что\u2011то ещё");
});

test("italic still parses beside a link", () => {
  const runs = parse4sElem("_курсив_ рядом с en.wikipedia.org/wiki/A_B");
  assert.ok(runs.some((r) => r[0] === "italic" && r[1] === "курсив"));
});

test("printRuns keeps host-only square brackets and accents (print mode)", () => {
  const runs = chgk4s.printRuns("текст [реплика ведущего] сл`ово");
  const flat = runs.map((r) => (typeof r[1] === "string" ? r[1] : "")).join("");
  assert.ok(flat.includes("[реплика ведущего]"), "host brackets preserved");
  assert.ok(flat.includes("сло́во"), "backtick stress resolved");
});

test("printRuns unescapes \\[ and \\] to literal brackets", () => {
  const runs = chgk4s.printRuns("\\[не директива\\]");
  const flat = runs.map((r) => (typeof r[1] === "string" ? r[1] : "")).join("");
  assert.equal(flat, "[не директива]");
});

test("printRuns tags an (img …) run with its filename as the last token", () => {
  const runs = chgk4s.printRuns("(img w=300 cat.jpg)");
  const img = runs.find((r) => r[0] === "img");
  assert.ok(img, "img run present");
  assert.equal(String(img[1]).trim().split(/\s+/).pop(), "cat.jpg");
});

test("applyOverride peels a !!Label override (~ → space) off a field value", () => {
  assert.deepEqual(chgk4s.applyOverride("!!Авторка Анна Смирнова"),
    { label: "Авторка", text: "Анна Смирнова" });
  assert.deepEqual(chgk4s.applyOverride("!!Верный~ответ Москва"),
    { label: "Верный ответ", text: "Москва" });
});

test("applyOverride leaves a normal value untouched", () => {
  assert.deepEqual(chgk4s.applyOverride("Анна Смирнова"), { label: null, text: "Анна Смирнова" });
  assert.deepEqual(chgk4s.applyOverride("- один\n- два"), { label: null, text: "- один\n- два" });
});

test("splitList turns '- ' lines into numbered items (with preamble)", () => {
  assert.deepEqual(chgk4s.splitList("см.:\n- источник один\n- источник два"),
    { preamble: "см.:", items: ["источник один", "источник два"] });
});

test("splitList: a single '- ' item is not a list (marker stripped)", () => {
  assert.deepEqual(chgk4s.splitList("- единственный"), { preamble: "единственный", items: null });
});

test("splitList: no dash → plain text", () => {
  assert.deepEqual(chgk4s.splitList("обычный текст"), { preamble: "обычный текст", items: null });
});

test("splitList handles a blitz question (no preamble, multiple items)", () => {
  const r = chgk4s.splitList("- Первый вопрос?\n- Второй вопрос?\n- Третий вопрос?");
  assert.equal(r.preamble, "");
  assert.deepEqual(r.items, ["Первый вопрос?", "Второй вопрос?", "Третий вопрос?"]);
});

test("renderRuns screen mode strips host brackets and accents", () => {
  const runs = chgk4s.renderRuns("текст [ведущему] сл́ово", { accents: true, brackets: true });
  const flat = runs.map((r) => (typeof r[1] === "string" ? r[1] : "")).join("");
  assert.ok(!flat.includes("["), "host brackets removed");
  assert.ok(!flat.includes("́"), "accent removed");
});

test("renderRuns answer-style (accents only) keeps brackets", () => {
  const runs = chgk4s.renderRuns("Москва [и область]", { accents: true, brackets: false });
  const flat = runs.map((r) => (typeof r[1] === "string" ? r[1] : "")).join("");
  assert.ok(flat.includes("[и область]"), "brackets kept for answer/zachet");
});

test("replaceNoBreak glues short prepositions and particles with NBSP", () => {
  assert.equal(chgk4s.replaceNoBreak("в лесу"), "в лесу");
  assert.equal(chgk4s.replaceNoBreak("сделал бы"), "сделал бы");
  assert.equal(chgk4s.replaceNoBreak("то да сё"), "то да сё");
});

test("replaceNoBreak uses a non-breaking hyphen in short hyphenated words", () => {
  assert.equal(chgk4s.replaceNoBreak("из-за"), "из‑за");
  // a stray spaced hyphen must NOT turn every hyphen non-breaking
  assert.equal(chgk4s.replaceNoBreak("кто - то"), "кто - то");
});

test("replaceNoBreak leaves URLs untouched", () => {
  assert.equal(chgk4s.replaceNoBreak("см. http://a.com/x_y и тут"), "см. http://a.com/x_y и тут");
});

test("fixTrelloFormatting collapses double line breaks and unescapes markers", () => {
  const raw = "\\### Тур 1\n\n? Вопрос\n\n\\@ Автор\n\n  отступ\n\\- пункт";
  const out = chgk4s.fixTrelloFormatting(raw);
  assert.equal(out, "### Тур 1\n? Вопрос\n@ Автор\nотступ\n- пункт");
});

test("fixTrelloFormatting collapses Trello smart-link [url](url) to a bare url", () => {
  const raw = "см. [https://example.com/a_b](https://example.com/a_b) тут";
  assert.equal(chgk4s.fixTrelloFormatting(raw), "см. https://example.com/a_b тут");
});

test("fixTrelloFormatting keeps real markdown links (text != url) intact", () => {
  const raw = "[пример](https://example.com)";
  assert.equal(chgk4s.fixTrelloFormatting(raw), "[пример](https://example.com)");
});

test("fixTrelloFormatting strips code fences", () => {
  assert.equal(chgk4s.fixTrelloFormatting("```\n? q\n```"), "\n? q\n");
});

// ── structured fields ────────────────────────────────────────────────────────
const { splitFields, composeFields } = chgk4s;

test("splitFields separates known question fields", () => {
  const desc = "№№ 5\n> (img map.png)\n? Что на схеме?\n! круг\n= окружность\n!= квадрат\n/ комментарий\n^ книга\n@ Иванов, Пётр";
  const f = splitFields(desc);
  assert.equal(f.preMarkup, "№№ 5");
  assert.deepEqual(f.handout, { kind: "image", name: "map.png" });
  assert.equal(f.question, "Что на схеме?");
  assert.equal(f.answer, "круг");
  assert.equal(f.zachet, "окружность");
  assert.equal(f.nezachet, "квадрат");
  assert.equal(f.comment, "комментарий");
  assert.deepEqual(f.sources, ["книга"]);
  assert.deepEqual(f.authors, ["Иванов", "Пётр"]);
});

test("splitFields distinguishes absent vs present-empty fields", () => {
  const f = splitFields("? Вопрос\n!\n="); // answer + zachet present but empty; others absent
  assert.equal(f.answer, "");
  assert.equal(f.zachet, "");
  assert.equal(f.nezachet, null);
  assert.equal(f.comment, null);
  assert.equal(f.sources, null);
  assert.equal(f.authors, null);
  assert.equal(f.handout, null);
});

test("composeFields round-trips a structured question", () => {
  const desc = "? Что на схеме?\n! круг\n^ книга\n@ Иванов";
  assert.equal(composeFields(splitFields(desc)), desc);
});

// The handout lives INSIDE the question as the chgksuite-style bracket — the
// old standalone "> " block never reached the docx/PDF exporters.
test("multi-line handout composes to the block bracket and round-trips", () => {
  const desc = "? [Раздаточный материал:\nСхема:\nкруг\n]\nЧто на схеме?\n! круг";
  const f = splitFields(desc);
  assert.deepEqual(f.handout, { kind: "text", text: "Схема:\nкруг" });
  assert.equal(f.question, "Что на схеме?");
  assert.equal(composeFields(f), desc);
});

test("a one-line handout composes to the block bracket too", () => {
  for (const [desc, handout, canon] of [
    ["? [Раздаточный материал: (img map.png)]\nЧто тут?\n! х", { kind: "image", name: "map.png" },
      "? [Раздаточный материал:\n(img map.png)\n]\nЧто тут?\n! х"],
    ["? [Раздаточный материал: АБВ]\nЧто тут?\n! х", { kind: "text", text: "АБВ" },
      "? [Раздаточный материал:\nАБВ\n]\nЧто тут?\n! х"],
  ]) {
    const f = splitFields(desc);
    assert.deepEqual(f.handout, handout);
    assert.equal(f.question, "Что тут?");
    assert.equal(composeFields(f), canon);
    assert.equal(composeFields(splitFields(canon)), canon);
  }
});

test("the block form is what an edit in Поля writes, so opening it twice changes nothing", () => {
  const canon = "? [Раздаточный материал:\nWe believe that an attack should be considered.\n]\nВопрос?\n! х";
  assert.equal(composeFields(splitFields(canon)), canon);
});

test("legacy '> ' handout still parses and migrates to the inline form", () => {
  const f = splitFields("> Схема\n? Что на схеме?\n! круг");
  assert.deepEqual(f.handout, { kind: "text", text: "Схема" });
  assert.equal(composeFields(f), "? [Раздаточный материал:\nСхема\n]\nЧто на схеме?\n! круг");
});

test("the handout lands after a leading host note, and extracts from there", () => {
  const desc = "? [Ведущему: не торопитесь]\n[Раздаточный материал:\nАБВ\n]\nЧто это?\n! х";
  const f = splitFields(desc);
  assert.deepEqual(f.handout, { kind: "text", text: "АБВ" });
  assert.equal(f.question, "[Ведущему: не торопитесь]\nЧто это?");
  assert.equal(composeFields(f), desc);
});

test("a mid-question handout extracts, anchors, and returns to its spot", () => {
  const desc = "? Взгляните на [Раздаточный материал: АБВ] и ответьте.\n! х";
  const f = splitFields(desc);
  assert.deepEqual(f.handout, { kind: "text", text: "АБВ" });
  assert.equal(f.question, "Взгляните на [Раздаточный материал] и ответьте.");
  assert.equal(composeFields(f), desc); // verbatim, bracket back mid-sentence
});

test("editing an anchored handout keeps its position", () => {
  const f = splitFields("? Взгляните на [Раздаточный материал: АБВ] и ответьте.\n! х");
  f.handout = { kind: "text", text: "ГДЕ" };
  assert.equal(composeFields(f), "? Взгляните на [Раздаточный материал: ГДЕ] и ответьте.\n! х");
});

test("an anchored handout on a line of its own comes back in the block form", () => {
  const f = splitFields("? Взгляните.\n[Раздаточный материал: АБВ]\nИ ответьте.\n! х");
  assert.equal(f.question, "Взгляните.\n[Раздаточный материал]\nИ ответьте.");
  assert.equal(composeFields(f), "? Взгляните.\n[Раздаточный материал:\nАБВ\n]\nИ ответьте.\n! х");
});

test("removing the handout field tidies the anchor away", () => {
  const f = splitFields("? Взгляните на [Раздаточный материал: АБВ] и ответьте.\n! х");
  f.handout = null;
  assert.equal(composeFields(f), "? Взгляните на и ответьте.\n! х");
});

test("composeFields keeps a bare marker for present-empty fields", () => {
  const f = splitFields("? Вопрос\n!");
  assert.equal(composeFields(f), "? Вопрос\n!");
});

test("source list of several lines composes a '- ' list", () => {
  const f = splitFields("? Q\n^\n- один\n- два");
  assert.deepEqual(f.sources, ["один", "два"]);
  assert.equal(composeFields(f), "? Q\n^\n- один\n- два");
});

test("a source of several lines without dashes is one source and composes back unchanged", () => {
  const desc = "? Q\n^ https://a.example/\nhttps://b.example/";
  const f = splitFields(desc);
  assert.deepEqual(f.sources, ["https://a.example/\nhttps://b.example/"]);
  assert.equal(composeFields(f), desc);
});

test("a listed source keeps the line break inside an item", () => {
  const desc = "? Q\n^\n- один\nпродолжение\n- два";
  const f = splitFields(desc);
  assert.deepEqual(f.sources, ["один\nпродолжение", "два"]);
  assert.equal(composeFields(f), desc);
});

test("unmodelled blocks survive as extra", () => {
  const f = splitFields("? Q\n! A\n## секция");
  assert.equal(f.extra, "## секция");
  assert.equal(composeFields(f), "? Q\n! A\n## секция");
});

// ---- card-preview modes (users.card_title) ----

test("answerText returns the '! ' block, or '' when there is none", () => {
  assert.equal(chgk4s.answerText("? Кто?\n! Пушкин\n/ комментарий"), "Пушкин");
  assert.equal(chgk4s.answerText("? Кто?"), "");
});

test("previewText shows escaped characters without their slashes", () => {
  assert.equal(chgk4s.previewText("question", "? You are a \\_\\_\\_ artist \\[sic\\]"), "You are a ___ artist [sic]");
  assert.equal(chgk4s.previewText("question", "? Кто?\n! a\\_b\\~c", "answer"), "a_b~c");
  assert.equal(chgk4s.previewText("meta", "# a\\_b"), "a_b");
});

test("previewText in answer mode previews a question by its answer", () => {
  const desc = "? Длинный текст вопроса\n! Пушкин";
  assert.equal(chgk4s.previewText("question", desc, "answer"), "Пушкин");
  assert.equal(chgk4s.previewText("question", desc, "question"), "Длинный текст вопроса");
  // No mode is the historic default.
  assert.equal(chgk4s.previewText("question", desc), "Длинный текст вопроса");
});

test("an answerless question falls back to its text rather than previewing blank", () => {
  assert.equal(chgk4s.previewText("question", "? Кто?", "answer"), "Кто?");
});

test("answer mode does not touch non-question cards", () => {
  assert.equal(chgk4s.previewText("heading", "### Тур 1", "answer"), "Тур 1");
  assert.equal(chgk4s.previewText("meta", "# Дата", "answer"), "Дата");
});

// ---- the auto-preview starts at the question itself (issue #98) ----

test("a question previews past a leading Внимание sentence", () => {
  assert.equal(chgk4s.previewText("question", "? Внимание, в вопросе есть замены. Икс сделал Игрек."), "Икс сделал Игрек.");
  assert.equal(chgk4s.previewText("question", "? ВНИМАНИЕ! Вопрос в двух частях.\nПервая часть."), "Вопрос в двух частях.\nПервая часть.");
  // a Внимание line with no full stop ends at its line
  assert.equal(chgk4s.previewText("question", "? Внимание, блиц\nПервый вопрос."), "Первый вопрос.");
});

test("a question previews past a leading handout bracket", () => {
  assert.equal(chgk4s.previewText("question", "? [Раздаточный материал: (img foto.jpg)]\nНа фото Икс."), "На фото Икс.");
  assert.equal(chgk4s.previewText("question", "? [Раздаточный материал:\nстрока один\nстрока два]\nВнимание, замена.\nЭто Икс."), "Это Икс.");
  assert.equal(chgk4s.previewText("question", "? [\nРаздаточный материал:\na \\_\\_ artist\n]\nБэнкси борется."), "Бэнкси борется.");
  assert.equal(chgk4s.previewText("question", "? [раздаточный материал: (img foto.jpg) ]\nСлова ОН и ОНА."), "Слова ОН и ОНА.");
});

test("only the lead is skipped, and a question that is nothing but a lead keeps it", () => {
  assert.equal(chgk4s.previewText("question", "? Он сказал: «Внимание, мотор!». Кто он?"), "Он сказал: «Внимание, мотор!». Кто он?");
  assert.equal(chgk4s.previewText("question", "? Икс. [Раздаточный материал: текст] Кто?"), "Икс. [Раздаточный материал: текст] Кто?");
  assert.equal(chgk4s.previewText("question", "? Внимание, замена."), "Внимание, замена.");
  // «Вниманием» is a word, not the lead-in
  assert.equal(chgk4s.previewText("question", "? Вниманием публики владел Икс."), "Вниманием публики владел Икс.");
  // answer mode shows the answer as before
  assert.equal(chgk4s.previewText("question", "? Внимание, замена. Кто?\n! Икс", "answer"), "Икс");
});

// ---- what a card offers to copy (issue #45) ----
const { copyTargets } = chgk4s;

test("a numberless question with nothing else offers exactly one thing to copy", () => {
  const t = copyTargets("? Простой вопрос?", null);
  assert.deepEqual(t, [{ label: "Вопрос", text: "Простой вопрос?" }]);
});

test("a numbered question also offers itself without the number", () => {
  const t = copyTargets("? Простой вопрос?", 12);
  assert.deepEqual(t, [
    { label: "Вопрос", text: "Вопрос 12. Простой вопрос?" },
    { label: "Вопрос без номера", text: "Простой вопрос?" },
  ]);
});

test("an answer earns its own target, always last", () => {
  const t = copyTargets("? Простой вопрос?\n! Ответ", 12);
  assert.deepEqual(t.map((x) => x.label), ["Вопрос", "Вопрос без номера", "Вопрос с ответом"]);
  assert.equal(t.at(-1).text, "Вопрос 12. Простой вопрос?\n\nОтвет: Ответ");
});

test("a handout is its own paste, and no longer rides along with the question", () => {
  const t = copyTargets("? [Раздаточный материал: схема] Что на схеме?\n! круг", 3);
  assert.deepEqual(t.map((x) => x.label),
    ["Раздатка", "Вопрос", "Вопрос без номера", "Вопрос целиком", "Вопрос с ответом"]);
  assert.equal(t[0].text, "Раздаточный материал:\nсхема");
  assert.equal(t[1].text, "Вопрос 3. Что на схеме?");
});

test("a text handout and its question are also offered as one paste", () => {
  const t = copyTargets("? [Раздаточный материал: схема] Что на схеме?\n! круг", 3);
  const whole = t.find((x) => x.label === "Вопрос целиком");
  assert.equal(whole.text, "Раздаточный материал:\nсхема\n\nВопрос 3. Что на схеме?");
});

test("an image handout offers the picture, not its filename", () => {
  const t = copyTargets("? [Раздаточный материал: (img map.png)] Что тут?\n! круг", 1);
  assert.deepEqual(t[0], { label: "Раздатка", image: "map.png" });
});

test("a picture cannot be pasted with the text, so «целиком» points at it instead", () => {
  const t = copyTargets("? [Раздаточный материал: (img map.png)] Что тут?\n! круг", 1);
  assert.equal(t.find((x) => x.label === "Вопрос целиком").text,
    "[Раздаточный материал: см. изображение]\n\nВопрос 1. Что тут?");
});

test("a blitz offers one paste per leg, the lead-in only on the first", () => {
  const desc = "? Блиц:\n- Первый вопрос?\n- Второй вопрос?\n- Третий вопрос?\n! ответы";
  const t = copyTargets(desc, 12);
  assert.deepEqual(t.map((x) => x.label),
    ["Вопрос 1", "Вопрос 2", "Вопрос 3", "Вопрос без номера", "Вопрос целиком", "Вопрос с ответом"]);
  const legs = t.filter((x) => /^Вопрос \d+$/.test(x.label));
  assert.equal(legs[0].text, "Вопрос 12. Блиц:\n1. Первый вопрос?");
  assert.equal(legs[1].text, "2. Второй вопрос?");
  assert.equal(legs[2].text, "3. Третий вопрос?");
});

test("«без номера» is the whole blitz with the number peeled off", () => {
  const desc = "? Блиц:\n- Первый вопрос?\n- Второй вопрос?\n! ответы";
  assert.equal(copyTargets(desc, 12).find((x) => x.label === "Вопрос без номера").text,
    "Блиц:\n1. Первый вопрос?\n2. Второй вопрос?");
});

test("«целиком» is every leg of a blitz in one paste", () => {
  const desc = "? Блиц:\n- Первый вопрос?\n- Второй вопрос?\n! ответы";
  assert.equal(copyTargets(desc, 12).find((x) => x.label === "Вопрос целиком").text,
    "Вопрос 12. Блиц:\n1. Первый вопрос?\n2. Второй вопрос?");
});

test("«с ответом» carries every field the exports print, in their order", () => {
  const desc = "? Вопрос?\n! Ответ\n= Зачёт\n!= Незачёт\n/ Комментарий\n^ Источник\n@ Иванов";
  assert.equal(copyTargets(desc, 7).at(-1).text,
    "Вопрос 7. Вопрос?\n\nОтвет: Ответ\nЗачёт: Зачёт\nНезачёт: Незачёт\n" +
    "Комментарий: Комментарий\nИсточник: Источник\nАвтор: Иванов");
});

test("«с ответом» numbers a list answer and pluralises several sources", () => {
  const desc = "? Блиц:\n- Раз?\n- Два?\n! - Один\n- Два\n^ - книга\n- сайт";
  assert.equal(copyTargets(desc, 4).find((x) => x.label === "Вопрос с ответом").text,
    "Вопрос 4. Блиц:\n1. Раз?\n2. Два?\n\nОтвет:\n1. Один\n2. Два\nИсточники:\n1. книга\n2. сайт");
});

test("«с ответом» honours a !!Label caption, on a field and on the authors", () => {
  const desc = "? Вопрос?\n! !!Верный~ответ Москва\n@ !!Авторка Мария";
  assert.equal(copyTargets(desc, 1).at(-1).text,
    "Вопрос 1. Вопрос?\n\nВерный ответ: Москва\nАвторка: Мария");
});

test("an answer keeps its bracketed alternatives — they are part of the answer", () => {
  const desc = "? Вопрос?\n! Москва [или Москова]\n= Подмосковье [тоже]\n/ Комментарий [для ведущего]";
  assert.equal(copyTargets(desc, 1).at(-1).text,
    "Вопрос 1. Вопрос?\n\nОтвет: Москва [или Москова]\nЗачёт: Подмосковье [тоже]\nКомментарий: Комментарий");
});

test("a field that is a bare marker prints nothing rather than an empty caption", () => {
  const t = copyTargets("? Вопрос?\n! Ответ\n=\n/", 1);
  assert.equal(t.at(-1).text, "Вопрос 1. Вопрос?\n\nОтвет: Ответ");
});

test("copying takes the version you are looking at", () => {
  const two = "(hidden-comment xy-version:)\n? Первая?\n! Ответ раз\n(hidden-comment xy-version: полегче)\n? Вторая?\n! Ответ два";
  const q = (desc) => copyTargets(desc, 5).find((x) => x.label === "Вопрос").text;
  assert.equal(q(xyVersions.versionBody(two, 0)), "Вопрос 5. Первая?");
  assert.equal(q(xyVersions.versionBody(two, 1)), "Вопрос 5. Вторая?");
});

test("screen mode still applies — host notes and accents are not sent to testers", () => {
  const t = copyTargets("? [Ведущему: не читать] Вопро́с?\n! Ответ", 1);
  assert.equal(t.find((x) => x.label === "Вопрос").text, "Вопрос 1. Вопрос?");
});

// ---- author caption (issue #44) ----
// chgksuite prints «Автор» and never pluralises, so every other caption is
// spelled out in the 4s as a "!!override" the exporters already honour.

test("the author caption is peeled off the names, not left in the first one", () => {
  const f = splitFields("? Вопрос\n@ !!Авторка Мария Петрова");
  assert.equal(f.authorLabel, "Авторка");
  assert.deepEqual(f.authors, ["Мария Петрова"]);
});

test("Автор is the default and writes no override", () => {
  const f = splitFields("? Вопрос\n@ Иванов");
  assert.equal(f.authorLabel, null);
  assert.equal(composeFields({ ...f, authorLabel: "Автор" }), "? Вопрос\n@ Иванов");
});

test("a chosen caption round-trips through compose and split", () => {
  for (const label of ["Авторка", "Авторы", "Авторки"]) {
    const desc = composeFields({ question: "Вопрос", authors: ["А", "Б"], authorLabel: label });
    assert.equal(desc, `? Вопрос\n@ !!${label} А, Б`);
    const back = splitFields(desc);
    assert.equal(back.authorLabel, label);
    assert.deepEqual(back.authors, ["А", "Б"]);
  }
});

test("a caption we do not know survives untouched", () => {
  const desc = "? Вопрос\n@ !!Составитель Иванов";
  const f = splitFields(desc);
  assert.equal(f.authorLabel, "Составитель");
  assert.equal(composeFields(f), desc);
});

test("a multi-word caption keeps its ~ separator", () => {
  const desc = composeFields({ question: "В", authors: ["И"], authorLabel: "Автор вопроса" });
  assert.equal(desc, "? В\n@ !!Автор~вопроса И");
  assert.equal(splitFields(desc).authorLabel, "Автор вопроса");
});

// The importer — ours and chgksuite's alike — glues the caption onto the name
// with no space, which is unsplittable by the generic override rule.
test("an imported «!!АвторкаМария» is recovered rather than shown as a name", () => {
  const f = splitFields("? Вопрос\n@ !!АвторкаМария");
  assert.equal(f.authorLabel, "Авторка");
  assert.deepEqual(f.authors, ["Мария"]);
});

// ---- hidden comments (chgksuite 1.4.0b1) ----
// (hidden-comment …) is an editor's note that reaches no rendering. Only Текст
// (the source verbatim) and Поля (whose fields are raw 4s) show one.
const { previewText } = chgk4s;

test("a hidden comment reaches no rendering", () => {
  assert.equal(screenText("Текст (hidden-comment проверить у Ани) дальше."), "Текст дальше.");
  assert.deepEqual(parse4sElem("Ответ\n(hidden-comment записка)\nещё"), [["", "Ответ\nещё"]]);
});

test("an unterminated hidden comment stays literal, hiding nothing by accident", () => {
  const s = "Текст (hidden-comment забыл скобку";
  assert.equal(parse4sElem(s).map((p) => p[1]).join(""), s);
});

test("a hidden comment swallows the directives inside it", () => {
  assert.equal(screenText("Текст (hidden-comment см. (img foo.jpg)) дальше."), "Текст дальше.");
});

test("a card on the board shows no hidden comment in its title", () => {
  assert.equal(previewText("question", "? Вопрос (hidden-comment спросить Аню)?", null), "Вопрос?");
});

test("a раздатка carries no hidden comment to the print", () => {
  const desc = "? [Раздаточный материал: текст (hidden-comment вырезать)] Вопрос?\n! Ответ";
  assert.deepEqual(xyListExport.handoutForCard(desc), { kind: "text", text: "текст" });
});

test("a handout line that starts with a marker survives the fields round trip (issue #103)", () => {
  const f = chgk4s.splitFields("? Текст");
  f.handout = { kind: "text", text: "> раз\n< два\n\\> три" };
  const desc = chgk4s.composeFields(f);
  assert.ok(desc.includes("\n\\> раз") && desc.includes("\n\\\\> три"), desc);
  assert.deepEqual(parseBlocks(desc).map((b) => b.type), ["question"]);
  assert.equal(chgk4s.splitFields(desc).handout.text, "> раз\n< два\n\\> три");
});

test("a link with an encoded space stays one link, shown decoded", () => {
  const runs = chgk4s.parse4sElem("2. https://x.com/subs/Ladies%20First%20%282026%29.html (subtitles), a%20b");
  assert.deepEqual(runs.filter(([t]) => t === "hyperlink").map(([, v]) => v), ["https://x.com/subs/Ladies%20First%20%282026%29.html"]);
  assert.ok(runs.map(([, v]) => v).join("").includes("(subtitles), a b"));
  assert.equal(chgk4s.screenText("https://x.com/a%20b"), "https://x.com/a b");
});

test("a link typed without https:// is still a link, pointed at https", () => {
  const runs = chgk4s.parse4sElem("Источник: en.wikipedia.org/wiki/Bill_Gothard.");
  assert.deepEqual(runs.filter(([t]) => t), [["hyperlink", "en.wikipedia.org/wiki/Bill_Gothard"]]);
  assert.equal(chgk4s.linkHref("en.wikipedia.org/wiki/Bill_Gothard"), "https://en.wikipedia.org/wiki/Bill_Gothard");
  assert.equal(chgk4s.linkHref("http://x.org/a"), "http://x.org/a");
  for (const s of ["т.е. так", "mail me@example.com/x", "1.5/2", "example.com без пути"]) {
    assert.ok(!chgk4s.parse4sElem(s).some(([t]) => t === "hyperlink"), s);
  }
});
