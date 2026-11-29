import { expect, test } from "bun:test";
import { markdownToAdf } from "../src/jira/adf";

const text = (value: string, ...marks: object[]) => marks.length === 0 ? { type: "text", text: value } : { type: "text", text: value, marks };
const paragraph = (...content: object[]) => ({ type: "paragraph", content });
const doc = (...content: object[]) => ({ type: "doc", version: 1, content });
const strong = { type: "strong" };
const em = { type: "em" };
/** Untyped, so expected documents can be plain objects. */
const adf = (markdown: string): unknown => markdownToAdf(markdown);

test("bold, italic and links become marks", () => {
  expect(adf("**Why** it matters")).toEqual(doc(paragraph(text("Why", strong), text(" it matters"))));
  expect(adf("an *aside* and _another_")).toEqual(doc(paragraph(text("an "), text("aside", em), text(" and "),
    text("another", em))));
  const link = { type: "link", attrs: { href: "https://example.com/a?b=1" } };
  expect(adf("see [the **plan**](https://example.com/a?b=1).")).toEqual(doc(paragraph(text("see "),
    text("the ", link), text("plan", link, strong), text("."))));
  expect(adf("**bold _and italic_**")).toEqual(doc(paragraph(text("bold ", strong), text("and italic", strong, em))));
});

test("paragraphs split on blank lines and keep single line breaks", () => {
  expect(adf("one\ntwo\r\n\r\n\nthree")).toEqual(doc(paragraph(text("one"), { type: "hardBreak" }, text("two")),
    paragraph(text("three"))));
});

test("headings and bullet lists are blocks", () => {
  expect(adf("## Plan ##\n- first\n* **second**\n  more\n+ third\nafter")).toEqual(doc(
    { type: "heading", attrs: { level: 2 }, content: [text("Plan")] },
    { type: "bulletList", content: [
      { type: "listItem", content: [paragraph(text("first"))] },
      { type: "listItem", content: [paragraph(text("second", strong), { type: "hardBreak" }, text("more"))] },
      { type: "listItem", content: [paragraph(text("third"))] },
    ] },
    paragraph(text("after"))));
  expect(adf("####### seven")).toEqual(doc(paragraph(text("####### seven"))));
});

test("anything else stays plain text", () => {
  for (const value of ["a ** b ** c", "snake_case_name", "2 * 3 * 4", "**unclosed", "`code` and 1. numbered",
    "[link](javascript:alert(1))", "[link](ftp://example.com)", "| a | b |", "#nospace", "-nospace"]) {
    expect(adf(value)).toEqual(doc(paragraph(text(value))));
  }
});

test("an empty text is one empty paragraph", () => {
  expect(adf("")).toEqual(doc({ type: "paragraph", content: [] }));
  expect(adf("\n \n")).toEqual(doc({ type: "paragraph", content: [] }));
});
