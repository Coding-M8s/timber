/**
 * Markdown to Atlassian Document Format (ADF), for Jira rich text fields and
 * comments, which API version 3 takes only as ADF.
 *
 * Supported: paragraphs (a single line break inside one is a hard break),
 * ATX headings `#` to `######`, bullet lists (`-`, `*` or `+` and a space),
 * `**bold**`, `*italic*` or `_italic_`, and `[text](https://...)` links with
 * an http or https address. Anything else, such as code, tables, numbered
 * lists or images, stays plain text, so no input is ever lost or refused.
 */

export type AdfMark = { type: "strong" } | { type: "em" } | { type: "link"; attrs: { href: string } };
export type AdfInline = { type: "text"; text: string; marks?: AdfMark[] } | { type: "hardBreak" };
export type AdfParagraph = { type: "paragraph"; content: AdfInline[] };
export type AdfHeading = { type: "heading"; attrs: { level: number }; content: AdfInline[] };
export type AdfBulletList = { type: "bulletList"; content: { type: "listItem"; content: AdfParagraph[] }[] };
export type AdfBlock = AdfParagraph | AdfHeading | AdfBulletList;
export interface AdfDoc { type: "doc"; version: 1; content: AdfBlock[] }

const heading = /^(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/u;
const bullet = /^[-*+][ \t]+(.*)$/u;
const linkAddress = /^https?:\/\/[^\s()<>]+$/iu;

const sameMarks = (a: readonly AdfMark[] | undefined, b: readonly AdfMark[] | undefined) =>
  JSON.stringify(a ?? []) === JSON.stringify(b ?? []);

/** Appends text, joining it to the previous node when that has the same marks. Empty text is dropped, as ADF refuses it. */
function pushText(nodes: AdfInline[], text: string, marks: readonly AdfMark[]): void {
  if (text.length === 0) return;
  const last = nodes.at(-1);
  if (last?.type === "text" && sameMarks(last.marks, marks)) { last.text += text; return; }
  nodes.push(marks.length === 0 ? { type: "text", text } : { type: "text", text, marks: [...marks] });
}

const word = (character: string | undefined) => character !== undefined && /[\p{L}\p{N}]/u.test(character);

/** The index of the closing `marker` for an opener at `start`, or -1. The content must be non-empty and not start or end with a space. */
function closing(text: string, start: number, marker: string): number {
  const from = start + marker.length;
  for (let index = text.indexOf(marker, from); index !== -1; index = text.indexOf(marker, index + 1)) {
    if (index === from) continue;
    // A single `*` never closes on half of a `**`.
    if (marker === "*" && (text[index + 1] === "*" || text[index - 1] === "*")) continue;
    // `_` works only at word edges, so snake_case names stay as written.
    if (marker === "_" && word(text[index + 1])) continue;
    const inner = text.slice(from, index);
    if (/^\s|\s$/u.test(inner)) continue;
    return index;
  }
  return -1;
}

function inline(text: string, marks: readonly AdfMark[], nodes: AdfInline[] = []): AdfInline[] {
  const has = (type: AdfMark["type"]) => marks.some(mark => mark.type === type);
  const add = (mark: AdfMark) => has(mark.type) ? marks : [...marks, mark];
  let plain = "";
  let index = 0;
  const flush = () => { pushText(nodes, plain, marks); plain = ""; };
  while (index < text.length) {
    const rest = text.slice(index);
    if (rest.startsWith("[") && !has("link")) {
      const match = /^\[([^\]\n]+)\]\(([^)\s]+)\)/u.exec(rest);
      if (match && linkAddress.test(match[2]!)) {
        flush();
        inline(match[1]!, add({ type: "link", attrs: { href: match[2]! } }), nodes);
        index += match[0].length;
        continue;
      }
    }
    const marker = rest.startsWith("**") ? "**" : rest[0] === "*" || rest[0] === "_" ? rest[0] : null;
    if (marker !== null && !(marker === "_" && word(text[index - 1]))) {
      const end = closing(text, index, marker);
      if (end !== -1) {
        flush();
        inline(text.slice(index + marker.length, end), add(marker === "**" ? { type: "strong" } : { type: "em" }), nodes);
        index = end + marker.length;
        continue;
      }
      // An unmatched marker is plain text, taken whole so `**` is not read again as two `*`.
      plain += marker;
      index += marker.length;
      continue;
    }
    plain += text[index];
    index++;
  }
  flush();
  return nodes;
}

/** Lines joined by hard breaks, each line's inline Markdown read on its own. */
function lines(parts: readonly string[]): AdfInline[] {
  const nodes: AdfInline[] = [];
  parts.forEach((line, position) => {
    if (position > 0) nodes.push({ type: "hardBreak" });
    inline(line, [], nodes);
  });
  return nodes;
}

export function markdownToAdf(markdown: string): AdfDoc {
  const content: AdfBlock[] = [];
  let paragraph: string[] = [];
  let list: string[][] | null = null;
  const end = () => {
    if (paragraph.length > 0) content.push({ type: "paragraph", content: lines(paragraph) });
    if (list !== null) {
      content.push({ type: "bulletList", content: list.map(item => ({ type: "listItem", content: [{ type: "paragraph", content: lines(item) }] })) });
    }
    paragraph = [];
    list = null;
  };
  for (const line of markdown.replace(/\r\n?/gu, "\n").split("\n")) {
    if (line.trim().length === 0) { end(); continue; }
    const title = heading.exec(line);
    if (title && title[2]!.trim().length > 0) {
      end();
      content.push({ type: "heading", attrs: { level: title[1]!.length }, content: lines([title[2]!]) });
      continue;
    }
    const item = bullet.exec(line);
    if (item && item[1]!.trim().length > 0) {
      if (paragraph.length > 0) end();
      (list ??= []).push([item[1]!]);
      continue;
    }
    // An indented line under a list item continues that item.
    if (list !== null && /^[ \t]/u.test(line)) { (list as string[][]).at(-1)!.push(line.trim()); continue; }
    if (list !== null) end();
    paragraph.push(line);
  }
  end();
  // ADF needs at least one block; an empty text has an empty paragraph.
  return { type: "doc", version: 1, content: content.length > 0 ? content : [{ type: "paragraph", content: [] }] };
}
