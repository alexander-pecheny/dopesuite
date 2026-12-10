import { expect, test } from "bun:test";
import { fourS, imageLinks, sourceItems } from "./dist/nominate-model.js";

const empty = { text: "", handout: "", answer: "", zachet: "", nezachet: "", comment: "", source: "", author: "" };

test("numbered sources are a list, anything else one source", () => {
  expect(sourceItems("1. https://a\n2. https://b")).toEqual(["https://a", "https://b"]);
  expect(sourceItems("Жан Кокто. Орфей")).toEqual(["Жан Кокто. Орфей"]);
  expect(sourceItems("1. https://a\nи ещё строка")).toEqual(["1. https://a\nи ещё строка"]);
});

test("the fields become the 4s card chgksuite's renderer reads", () => {
  const desc = fourS({ ...empty, text: "Назовите ИКС.", answer: "цирк", source: "1. https://a\n2. https://b", author: "!!Авторка Юлия Дидбаридзе" });
  expect(desc).toBe("? Назовите ИКС.\n! цирк\n^\n- https://a\n- https://b\n@ !!Авторка Юлия Дидбаридзе");
  expect(fourS({ ...empty, text: "Т.", answer: "О.", source: "https://a", author: "Иван Петров" })).toBe("? Т.\n! О.\n^ https://a\n@ Иван Петров");
});

test("a picture's link in the handout is an (img …) the preview shows", () => {
  const desc = fourS({ ...empty, text: "Т.", answer: "О.", handout: "https://cdn.example/pic.jpg" });
  expect(desc).toContain("(img https://cdn.example/pic.jpg)");
  expect(imageLinks({ ...empty, handout: "подпись\nhttps://cdn.example/pic.jpg" })).toEqual(["https://cdn.example/pic.jpg"]);
});

test("a picture's link on its own line in the answer or comment is a picture too", () => {
  const f = { ...empty, text: "Т.", answer: "О.\nhttps://cdn.example/a.png", comment: "Схема.\nhttps://cdn.example/c.jpg" };
  const desc = fourS(f);
  expect(desc).toContain("! О.\n(img https://cdn.example/a.png)");
  expect(desc).toContain("/ Схема.\n(img https://cdn.example/c.jpg)");
  expect(imageLinks(f)).toEqual(["https://cdn.example/a.png", "https://cdn.example/c.jpg"]);
});
