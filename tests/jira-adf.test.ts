import { expect, test } from "bun:test";
import { adfToMarkdown, markdownToAdf } from "../src/jira/adf";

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

test("a backslash keeps Markdown punctuation as plain text", () => {
  expect(adf("\\*not italic\\* and \\[not](https://example.com) \\\\ \\a")).toEqual(doc(paragraph(
    text("*not italic* and [not](https://example.com) \\ \\a"))));
  expect(adf("\\# not a heading\n\\- not a list")).toEqual(doc(paragraph(text("# not a heading"), { type: "hardBreak" },
    text("- not a list"))));
});

const markdown = (value: unknown) => adfToMarkdown(value);

test("ADF the Markdown converter writes reads back as the same document", () => {
  for (const value of ["**Why** it matters, see [the **plan**](https://example.com/a?b=1).", "one\ntwo\n\nthree",
    "## Plan\n\n- first\n- **second**\n  more\n- third\n\nafter", "an *aside* and _another_ in snake_case_name",
    "2 * 3 * 4 and [x] and \\ and # and `tick`", "**bold _and italic_**"]) {
    const once = markdownToAdf(value);
    expect(markdownToAdf(markdown(once))).toEqual(once);
  }
  expect(markdown(markdownToAdf("## Plan\n- first\n- **second**\n  more\nafter"))).toBe("## Plan\n\n- first\n- **second**\n  more\n\nafter");
});

test("text that looks like Markdown is escaped", () => {
  expect(markdown(doc(paragraph(text("# not a heading"), { type: "hardBreak" }, text("- not a list"), { type: "hardBreak" },
    text("1. not numbered, *not* [italic], a_b and _c_ \\"))))).toBe(
    "\\# not a heading\n\\- not a list\n1\\. not numbered, \\*not\\* \\[italic], a_b and \\_c\\_ \\\\");
});

test("Jira's other nodes become Markdown or their text", () => {
  const link = { type: "link", attrs: { href: "https://example.com" } };
  expect(markdown(doc(
    paragraph(text(" spaced ", strong), text("gone", { type: "strike" }), text(" "), text("a`b", { type: "code" }), text(" "),
      text("site", link, em), { type: "mention", attrs: { id: "acc-1", text: "@Ana Lee" } }, text(" "),
      { type: "emoji", attrs: { shortName: ":smile:", text: "😄" } }, { type: "emoji", attrs: { shortName: ":custom:" } }, text(" "),
      { type: "inlineCard", attrs: { url: "https://example.com/card" } }, text(" "), { type: "date", attrs: { timestamp: "1767225600000" } },
      text(" "), { type: "status", attrs: { text: "BLOCKED" } }),
    { type: "orderedList", attrs: { order: 3 }, content: [
      { type: "listItem", content: [paragraph(text("three")), { type: "bulletList", content: [
        { type: "listItem", content: [paragraph(text("nested"))] }] }] },
      { type: "listItem", content: [paragraph(text("four"))] }] },
    { type: "codeBlock", attrs: { language: "ts" }, content: [text("const a = 1;\n```")] },
    { type: "blockquote", content: [paragraph(text("quoted")), paragraph(text("twice"))] },
    { type: "rule" },
    { type: "panel", attrs: { panelType: "info" }, content: [paragraph(text("note"))] },
    { type: "table", content: [
      { type: "tableRow", content: [{ type: "tableHeader", content: [paragraph(text("A"))] }, { type: "tableHeader", content: [paragraph(text("B|C"))] }] },
      { type: "tableRow", content: [{ type: "tableCell", content: [paragraph(text("1"))] }, { type: "tableCell", content: [] }] }] },
    { type: "mediaSingle", content: [{ type: "media", attrs: { id: "m1", type: "file", alt: "screen.png" } }] },
    { type: "mediaGroup", content: [{ type: "media", attrs: { id: "m2", type: "file" } }] },
    { type: "expand", attrs: { title: "More" }, content: [paragraph(text("hidden"))] },
    { type: "taskList", content: [{ type: "taskItem", attrs: { state: "DONE" }, content: [text("shipped")] },
      { type: "taskItem", attrs: { state: "TODO" }, content: [text("later")] }] },
    { type: "blockCard", attrs: { url: "https://example.com/block" } },
    { type: "somethingNew", content: [paragraph(text("kept"))] },
    { type: "heading", attrs: { level: 9 }, content: [text("deep")] },
  ))).toBe([
    "**spaced** ~~gone~~ ``a`b`` [_site_](https://example.com)@Ana Lee 😄:custom: https://example.com/card 2026-01-01 BLOCKED",
    "3. three\n   - nested\n4. four",
    "````ts\nconst a = 1;\n```\n````",
    "> quoted\n>\n> twice",
    "---",
    "> note",
    "| A | B\\|C |\n| --- | --- |\n| 1 |  |",
    "(attachment: screen.png)",
    "(attachment)",
    "**More**\n\nhidden",
    "- [x] shipped\n- [ ] later",
    "https://example.com/block",
    "kept",
    "###### deep",
  ].join("\n\n"));
});

test("an empty, missing or unreadable document is empty Markdown", () => {
  for (const value of [null, undefined, "text", 7, {}, doc(), doc(paragraph()), { type: "doc", content: "x" }]) {
    expect(markdown(value)).toBe("");
  }
});
