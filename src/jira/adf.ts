/**
 * Markdown to Atlassian Document Format (ADF), for Jira rich text fields and
 * comments, which API version 3 takes only as ADF.
 *
 * Supported: paragraphs (a single line break inside one is a hard break),
 * ATX headings `#` to `######`, bullet lists (`-`, `*` or `+` and a space),
 * `**bold**`, `*italic*` or `_italic_`, and `[text](https://...)` links with
 * an http or https address. A backslash before ASCII punctuation keeps that
 * character as plain text. Anything else, such as code, tables, numbered
 * lists or images, stays plain text, so no input is ever lost or refused.
 *
 * `adfToMarkdown` goes the other way, for reading Jira rich text.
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
/** ASCII punctuation, which a backslash escapes as in CommonMark. */
const punctuation = /^[!-/:-@[-`{-~]$/u;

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
    // An escaped marker is plain text.
    if (text[index - 1] === "\\") continue;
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
    if (rest[0] === "\\" && punctuation.test(rest[1] ?? "")) {
      plain += rest[1];
      index += 2;
      continue;
    }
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

// ADF to Markdown.

type Node = { type?: unknown; text?: unknown; attrs?: Record<string, unknown>; marks?: unknown; content?: unknown };

const asNode = (value: unknown): Node | null => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Node : null;
const children = (node: Node): Node[] => Array.isArray(node.content) ? node.content.flatMap(child => asNode(child) ?? []) : [];
const attr = (node: Node, name: string): string | null => {
  const value = node.attrs?.[name];
  return typeof value === "string" && value.length > 0 ? value : typeof value === "number" ? String(value) : null;
};

/** Escapes what a Markdown reader would take as syntax; `_` only where it could open or close emphasis. */
function escapeText(text: string): string {
  let out = "";
  for (let index = 0; index < text.length; index++) {
    const character = text[index]!;
    if (character === "\\" || character === "*" || character === "[" || character === "`") out += `\\${character}`;
    else if (character === "_" && !(word(text[index - 1]) && word(text[index + 1]))) out += "\\_";
    else out += character;
  }
  return out;
}

/** Escapes a line start that a Markdown reader would take as a block: a heading, list, quote or rule. */
function escapeLine(line: string): string {
  if (/^(?:#{1,6}|[-+>])(?:[ \t]|$)/u.test(line) || /^(?:-{3,}|={3,})[ \t]*$/u.test(line)) return `\\${line}`;
  return line.replace(/^(\d{1,9})([.)])(?=[ \t]|$)/u, "$1\\$2");
}

/** A code span whose fence is longer than any backtick run inside it. */
function codeSpan(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/gu)].map(run => run[0].length));
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

type Mark = { kind: "link"; href: string } | { kind: "strong" } | { kind: "em" } | { kind: "strike" };
const markOrder: Mark["kind"][] = ["link", "strong", "em", "strike"];
const sameMark = (a: Mark, b: Mark) => a.kind === b.kind && (a.kind !== "link" || a.href === (b as typeof a).href);

/** The marks Markdown can show, outermost first, and whether the text is code. */
function marksOf(node: Node): { marks: Mark[]; code: boolean } {
  const marks: Mark[] = [];
  let code = false;
  for (const raw of Array.isArray(node.marks) ? node.marks : []) {
    const mark = asNode(raw);
    if (mark?.type === "strong") marks.push({ kind: "strong" });
    else if (mark?.type === "em") marks.push({ kind: "em" });
    else if (mark?.type === "strike") marks.push({ kind: "strike" });
    else if (mark?.type === "code") code = true;
    else if (mark?.type === "link") {
      const href = attr(mark, "href");
      if (href !== null && linkAddress.test(href)) marks.push({ kind: "link", href });
    }
  }
  return { marks: marks.sort((a, b) => markOrder.indexOf(a.kind) - markOrder.indexOf(b.kind)), code };
}

/** One inline node as plain text when it is not marked text: a mention, emoji, card, date or status. */
function inlineText(node: Node): string | null {
  switch (node.type) {
    case "mention": return attr(node, "text") ?? (attr(node, "id") === null ? "" : "@someone");
    case "emoji": return attr(node, "text") ?? attr(node, "shortName") ?? "";
    case "inlineCard": return attr(node, "url") ?? "";
    case "status": return attr(node, "text") ?? "";
    case "date": {
      const time = Number(attr(node, "timestamp"));
      return Number.isFinite(time) && !Number.isNaN(new Date(time).getTime()) ? new Date(time).toISOString().slice(0, 10) : "";
    }
    default: return attr(node, "text");
  }
}

/** Inline nodes as Markdown lines; a hard break starts a new line. Marks shared by neighbouring text stay open across them. */
function inlineMarkdown(nodes: readonly Node[]): string {
  type Piece = { text: string; marks: Mark[]; raw: string } | { text: "\n"; marks: []; raw: "\n" };
  const pieces: Piece[] = [];
  const flatten = (list: readonly Node[]) => {
    for (const node of list) {
      if (node.type === "hardBreak") { pieces.push({ text: "\n", marks: [], raw: "\n" }); continue; }
      if (node.type === "text" && typeof node.text === "string") {
        const { marks, code } = marksOf(node);
        const raw = node.text.replace(/\r\n?|\n/gu, " ");
        if (raw.length > 0) pieces.push({ text: code ? codeSpan(raw) : escapeText(raw), marks, raw });
        continue;
      }
      const text = inlineText(node);
      if (text !== null) { if (text.length > 0) pieces.push({ text: escapeText(text), marks: [], raw: text }); continue; }
      flatten(children(node));
    }
  };
  flatten(nodes);

  let out = "";
  const open: { mark: Mark; closer: string }[] = [];
  const close = (keep: number) => {
    // Spaces just before a closer move after it, as Markdown emphasis cannot end with a space.
    const trailing = /[ \t]*$/u.exec(out)![0];
    if (open.length > keep) out = out.slice(0, out.length - trailing.length);
    while (open.length > keep) out += open.pop()!.closer;
    if (out.length > 0 && !out.endsWith(trailing)) out += trailing;
  };
  pieces.forEach((piece, position) => {
    let shared = 0;
    while (shared < open.length && shared < piece.marks.length && sameMark(open[shared]!.mark, piece.marks[shared]!)) shared++;
    // A line break closes every mark, since emphasis does not cross lines in the Markdown converter.
    close(piece.text === "\n" ? 0 : shared);
    let text = piece.text;
    if (open.length < piece.marks.length) {
      const leading = /^[ \t]*/u.exec(text)![0];
      out += leading;
      text = text.slice(leading.length);
      if (text.length === 0) return;
    }
    for (const mark of piece.marks.slice(open.length)) {
      // `_` needs non-word neighbours, and `*` next to a `**` reads as part of it.
      const after = pieces[position + 1]?.raw[0];
      const underscore = !word(out.at(-1)) && !word(after);
      const [opener, closer] = mark.kind === "link" ? ["[", `](${mark.href})`] : mark.kind === "strong" ? ["**", "**"]
        : mark.kind === "strike" ? ["~~", "~~"] : underscore ? ["_", "_"] : ["*", "*"];
      out += opener;
      open.push({ mark, closer });
    }
    out += text;
  });
  close(0);
  return out.split("\n").map(line => escapeLine(line.replace(/[ \t]+$/u, ""))).join("\n");
}

/** Prefixes the first line with `first` and indents the rest by `rest`, leaving empty lines empty. */
const indent = (text: string, first: string, rest: string) =>
  text.split("\n").map((line, index) => index === 0 ? first + line : line.length === 0 ? line : rest + line).join("\n");

function cellText(cell: Node): string {
  return children(cell).map(block => blockMarkdown(block)).filter(text => text.length > 0).join(" ")
    .replace(/\n/gu, " ").replace(/\|/gu, "\\|");
}

function listMarkdown(node: Node, ordered: boolean): string {
  const start = Number(attr(node, "order") ?? 1);
  let number = Number.isInteger(start) && start >= 0 ? start : 1;
  return children(node).map(item => {
    let marker = "- ";
    if (ordered) marker = `${number++}. `;
    else if (item.type === "taskItem") marker = attr(item, "state") === "DONE" ? "- [x] " : "- [ ] ";
    const body = item.type === "taskItem" ? inlineMarkdown(children(item))
      : children(item).map(block => blockMarkdown(block)).filter(text => text.length > 0).join("\n");
    return indent(body, marker, " ".repeat(marker.length));
  }).join("\n");
}

function blockMarkdown(node: Node): string {
  const join = (list: readonly Node[]) => list.map(child => blockMarkdown(child)).filter(text => text.length > 0).join("\n\n");
  switch (node.type) {
    case "paragraph": return inlineMarkdown(children(node));
    case "heading": {
      const level = Math.min(6, Math.max(1, Number(attr(node, "level")) || 1));
      const text = inlineMarkdown(children(node)).replace(/\n/gu, " ");
      return text.length === 0 ? "" : `${"#".repeat(level)} ${text.replace(/^\\(?=[#>+-])/u, "")}`;
    }
    case "bulletList": return listMarkdown(node, false);
    case "taskList": return listMarkdown(node, false);
    case "orderedList": return listMarkdown(node, true);
    case "codeBlock": {
      const text = children(node).map(child => typeof child.text === "string" ? child.text : "").join("");
      const longest = Math.max(2, ...[...text.matchAll(/`+/gu)].map(run => run[0].length));
      const fence = "`".repeat(longest + 1);
      return `${fence}${(attr(node, "language") ?? "").replace(/[`\s]/gu, "")}\n${text}\n${fence}`;
    }
    case "blockquote":
    case "panel": {
      const body = join(children(node));
      return body.length === 0 ? "" : body.split("\n").map(line => line.length === 0 ? ">" : `> ${line}`).join("\n");
    }
    case "rule": return "---";
    case "table": {
      const rows = children(node).map(row => children(row).map(cellText));
      if (rows.length === 0) return "";
      const width = Math.max(...rows.map(row => row.length));
      const line = (cells: readonly string[]) => `| ${Array.from({ length: width }, (_, index) => cells[index] ?? "").join(" | ")} |`;
      return [line(rows[0]!), line(Array.from({ length: width }, () => "---")), ...rows.slice(1).map(line)].join("\n");
    }
    case "media": {
      const alt = attr(node, "alt");
      return alt === null ? "(attachment)" : `(attachment: ${escapeText(alt)})`;
    }
    case "blockCard":
    case "embedCard": return attr(node, "url") ?? "";
    case "expand":
    case "nestedExpand": {
      const title = attr(node, "title");
      const body = join(children(node));
      return title === null ? body : [`**${escapeText(title)}**`, body].filter(text => text.length > 0).join("\n\n");
    }
    case "text":
    case "hardBreak":
    case "mention":
    case "emoji":
    case "inlineCard":
    case "date":
    case "status": return inlineMarkdown([node]);
    default: {
      // A node Timber does not know keeps the text inside it.
      const list = children(node);
      if (list.length === 0) return inlineText(node) === null ? "" : escapeText(inlineText(node)!);
      return list.every(child => ["text", "hardBreak", "mention", "emoji", "inlineCard", "date", "status"].includes(String(child.type)))
        ? inlineMarkdown(list) : join(list);
    }
  }
}

/**
 * Atlassian Document Format to Markdown, for showing Jira rich text. Paragraphs,
 * headings, lists (bullet, numbered and task), code, quotes and panels, rules,
 * tables, bold, italic, strikethrough, inline code and http or https links
 * become Markdown; mentions, emoji, cards, dates and statuses become their text;
 * an attachment becomes "(attachment)". A node Timber does not know keeps the
 * text inside it. Text that looks like Markdown is escaped. A single line break
 * is a hard break, as `markdownToAdf` reads it. Never throws: a missing or
 * unreadable document is empty.
 */
export function adfToMarkdown(value: unknown): string {
  const root = asNode(value);
  if (root === null) return "";
  return blockMarkdown(root.type === "doc" ? { type: "doc", content: root.content } : root).trim().replace(/^\n+|\n+$/gu, "");
}
