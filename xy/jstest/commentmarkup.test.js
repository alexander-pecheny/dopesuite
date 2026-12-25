// What a comment is written in: quotes, 4s emphasis and links, and what stays
// the ordinary writing it always was.
import { test } from "node:test";
import assert from "node:assert/strict";
import { commentSyntax, plainComment } from "../web/assets/static/dist/commentmarkup.js";
import { resolveMentions } from "../web/assets/static/dist/timeline.js";

const { parse, write } = commentSyntax;
const t = (text, ...marks) => ({ text, marks });
const quote = (...pieces) => ({ block: "quote", pieces });

test("lines that start with > are a quote, and the text around them keeps its lines", () => {
  assert.deepEqual(parse("раз\n> два\n> __три__\nчетыре"), [t("раз\n"), quote(t("два\n"), t("три", "bold")), t("четыре")]);
  for (const s of ["> а", "а\n> б", "> а\nб", "> а\n\nб", "а\n\n> б\n> \n> в\nг", "> _а_\n> ~б~", ">5 команд", "> > вложенная"]) assert.equal(write(parse(s)), s);
});

test("an empty quote is not stored, and neighbouring quotes become one", () => {
  assert.equal(write([t("а\n"), quote()]), "а\n");
  assert.equal(write([quote(t("а")), quote(t("б"))]), "> а\n> б");
});

test("ordinary writing is not taken for markup", () => {
  for (const s of ["~50% и ~30%", "взяли ~5 из ~20, ~ половина", "my_big_file.png", "впишите ___ и ___ сюда", "https://a.ru/b_c_d и e_f", "@anna_k_b тут", "(screen а|б) и (img a_b_c.png)"]) {
    assert.deepEqual(parse(s).filter((p) => p.marks?.length), [], s);
    assert.equal(write(parse(s)), s);
    assert.equal(plainComment(s), s);
  }
});

test("a mark covers whole Latin words, and a part of a Russian one", () => {
  assert.equal(write([t("foo"), t("bar", "bold"), t("baz")]), "foobarbaz");
  assert.deepEqual(parse(write([t("сло"), t("во", "bold")])), [t("сло"), t("во", "bold")]);
});

test("the plain words of a comment have no markup, and mentions are read from them", () => {
  assert.equal(plainComment("> _раз_\nсм. (url сайт|https://a.ru)"), "раз\nсм. сайт (https://a.ru)");
  assert.deepEqual(resolveMentions(plainComment("__@anna__"), [{ user_id: 7, username: "anna" }]), [7]);
});

test("¯\\_(ツ)_/¯ typed in the visual editor stays itself", () => {
  const s = "¯\\_(ツ)_/¯";
  assert.deepEqual(parse(write([t(s)])), [t(s)]);
});
