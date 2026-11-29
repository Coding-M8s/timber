import { parseDocument } from "yaml";
import { cleanLine, cleanSessionName, isSafeLine, isSafeText } from "./text";

/**
 * Bot files: `.timber/bots/<name>.md`, committed with the code. YAML front
 * matter between `---` lines holds the settings; the body is the bot's
 * standing instructions. Timber owns the format so every teammate's machine
 * reads a bot the same way. Pure: reading the file is in ./load.ts.
 *
 * Every rule here refuses rather than guesses. A bot runs unattended once
 * approved, so a misspelled key, a value of the wrong type, or text that could
 * act in a terminal makes the whole file invalid, and an invalid file never runs.
 */

export const BOT_LEVELS = ["notify", "stage", "start", "pr"] as const;
export type BotLevel = typeof BOT_LEVELS[number];
export const BOT_EVENTS = ["claimed", "pr", "done"] as const;
export type BotEvent = typeof BOT_EVENTS[number];
export const BOT_TRACKERS = ["github", "jira", "linear"] as const;
export type BotTracker = typeof BOT_TRACKERS[number];
/** The placeholders comments and field values may hold. A placeholder with no value yet is filled with "". */
export const BOT_PLACEHOLDERS = ["{bot}", "{issue.key}", "{worktree.branch}", "{pr.url}", "{machine}"] as const;
/** Anything that looks like a placeholder. There is no escape; a lone `{` or `}` is plain text. */
export const BOT_PLACEHOLDER_PATTERN = /\{[^{}\n]*\}/gu;

export const BOT_NAME_LIMIT = 40;
export const BOT_DEFAULT_CAP = 2;
export const BOT_MAX_CAP = 10;
export const BOT_DEFAULT_EVERY_MS = 5 * 60_000;
export const BOT_MIN_EVERY_MS = 60_000;
export const BOT_MAX_EVERY_MS = 24 * 60 * 60_000;
/** The largest bot file Timber reads, in bytes. */
export const BOT_FILE_BYTES = 64 * 1024;
/** The longest instructions, in UTF-16 code units, as for app chops. */
export const BOT_INSTRUCTIONS_LIMIT = 10_000;
/** The longest comment or field value, in UTF-16 code units; each is passed to Timber as one argument. */
export const BOT_TEXT_LIMIT = 4_000;
/** The longest label, status, field name, or workflow name, in UTF-16 code units. */
export const BOT_LINE_LIMIT = 100;
/** The most field writes on one event. */
export const BOT_FIELD_LIMIT = 20;

export interface BotEventWrites {
  status: string | null;
  fields: Record<string, string>;
  comment: string | null;
}

export interface BotSettings {
  name: string;
  level: BotLevel;
  trigger: { label: string | null; status: string | null; personField: { name: string } | null };
  claim: { kind: "assignee" } | { kind: "label"; label: string } | { kind: "field"; field: string } | { kind: "none" };
  agent: string | null;
  workflow: string | null;
  cap: number;
  everyMs: number;
  draft: boolean;
  tracker: BotTracker | null;
  events: Record<BotEvent, BotEventWrites>;
  instructions: string;
}

export type BotParseResult = { ok: true; settings: BotSettings } | { ok: false; error: string };

const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/iu;

/**
 * Why a bot name is refused, or null when it is valid. A name follows the
 * app's session-name rules, further limited to ASCII letters, digits, `.`,
 * `_`, and `-`, starting with a letter or digit, so it is also a safe file
 * name and argument on every platform.
 */
export function botNameError(name: string): string | null {
  if (name.length > BOT_NAME_LIMIT) return `A bot name is at most ${BOT_NAME_LIMIT} characters.`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(name))
    return "A bot name uses only letters, digits, '.', '_', and '-', and starts with a letter or digit.";
  if (name.endsWith(".")) return "A bot name cannot end with '.'.";
  if (RESERVED_WINDOWS_NAMES.test(name.split(".")[0]!)) return "A bot name cannot be a reserved Windows device name.";
  return null;
}

class BotFileError extends Error {}
const fail = (message: string): never => { throw new BotFileError(message); };

type Mapping = Record<string, unknown>;

/** A key from the file, quoted for an error: shown safely and cut short. */
const quote = (value: string) => JSON.stringify(cleanLine(Array.from(value).slice(0, 60).join("")));

function isMapping(value: unknown): value is Mapping {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function mapping(value: unknown, key: string, allowed: readonly string[] | null): Mapping {
  if (!isMapping(value)) fail(`${key} must be a mapping.`);
  const entries = value as Mapping;
  if (allowed) {
    const unknown = Object.keys(entries).find(entry => !allowed.includes(entry));
    if (unknown !== undefined) fail(`Unknown key ${quote(unknown)} in ${key}. Use ${allowed.join(", ")}.`);
  }
  return entries;
}

function text(value: unknown, key: string): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") fail(`${key} must be text; put it in quotes.`);
  return fail(`${key} must be text.`);
}

/** One line: label, status, field name, workflow. Trimmed, never empty. */
function line(value: unknown, key: string): string {
  const raw = text(value, key);
  if (!isSafeLine(raw)) fail(`${key} must be one line with no control or invisible characters.`);
  const trimmed = raw.trim();
  if (trimmed === "") fail(`${key} cannot be empty.`);
  if (trimmed.length > BOT_LINE_LIMIT) fail(`${key} is longer than ${BOT_LINE_LIMIT} characters.`);
  return trimmed;
}

/** A comment or field value: may span lines; placeholders checked. */
function writeText(value: unknown, key: string): string {
  const raw = text(value, key);
  if (!isSafeText(raw)) fail(`${key} has a control or invisible character. Only line breaks and tabs are allowed.`);
  if (raw.trim() === "") fail(`${key} cannot be empty.`);
  if (raw.length > BOT_TEXT_LIMIT) fail(`${key} is longer than ${BOT_TEXT_LIMIT} characters.`);
  for (const match of raw.matchAll(BOT_PLACEHOLDER_PATTERN)) {
    if (!(BOT_PLACEHOLDERS as readonly string[]).includes(match[0]))
      fail(`Unknown placeholder ${Array.from(match[0]).slice(0, 60).join("")} in ${key}. Use ${BOT_PLACEHOLDERS.join(", ")}.`);
  }
  return raw;
}

function choice<T extends string>(value: unknown, key: string, choices: readonly T[]): T {
  if (typeof value !== "string" || !(choices as readonly string[]).includes(value)) fail(`${key} must be one of ${choices.join(", ")}.`);
  return value as T;
}

/** `5m`, `90s`, `1h`: at least 1m, at most 24h. */
function duration(value: unknown, key: string): number {
  const match = typeof value === "string" ? /^([0-9]{1,6})(s|m|h)$/u.exec(value.trim()) : null;
  if (!match) return fail(`${key} must be a duration such as 5m, 90s, or 1h.`);
  const milliseconds = Number(match[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[match[2] as "s" | "m" | "h"];
  if (milliseconds < BOT_MIN_EVERY_MS) fail(`${key} is below the 1m minimum.`);
  if (milliseconds > BOT_MAX_EVERY_MS) fail(`${key} is above the 24h maximum.`);
  return milliseconds;
}

function single(value: unknown, key: string): [string, unknown] {
  const entries = Object.entries(mapping(value, key, null));
  if (entries.length !== 1) fail(`${key} must have exactly one entry.`);
  return entries[0]!;
}

const TOP_KEYS = ["level", "trigger", "claim", "agent", "workflow", "cap", "every", "draft", "tracker", "columns", "fields", "comment"];
const NOTIFY_FORBIDDEN = ["agent", "workflow", "columns", "fields", "comment"];

function trigger(value: unknown): BotSettings["trigger"] {
  const entries = mapping(value, "trigger", ["label", "column", "field"]);
  const label = entries.label === undefined ? null : line(entries.label, "trigger.label");
  const status = entries.column === undefined ? null : line(entries.column, "trigger.column");
  if (label === null && status === null) fail("trigger needs a label, a column, or both.");
  let personField: { name: string } | null = null;
  if (entries.field !== undefined) {
    const [name, person] = single(entries.field, "trigger.field");
    if (person !== "me") fail("trigger.field supports only the value me, as in { Initial Reviewer: me }.");
    personField = { name: line(name, "The trigger.field name") };
  }
  return { label, status, personField };
}

function claim(value: unknown): BotSettings["claim"] {
  if (value === "assignee") return { kind: "assignee" };
  if (value === "none") return { kind: "none" };
  if (isMapping(value)) {
    const [kind, target] = single(value, "claim");
    if (kind === "label") return { kind: "label", label: line(target, "claim.label") };
    if (kind === "field") return { kind: "field", field: line(target, "claim.field") };
  }
  return fail("claim must be assignee, none, { label: <name> }, or { field: <name> }.");
}

function events(document: Mapping): BotSettings["events"] {
  const result = Object.fromEntries(BOT_EVENTS.map(event => [event, { status: null, fields: {}, comment: null }])) as Record<BotEvent, BotEventWrites>;
  if (document.columns !== undefined) {
    for (const [event, status] of Object.entries(mapping(document.columns, "columns", BOT_EVENTS)))
      result[event as BotEvent].status = line(status, `columns.${event}`);
  }
  if (document.fields !== undefined) {
    for (const [event, writes] of Object.entries(mapping(document.fields, "fields", BOT_EVENTS))) {
      const entries = Object.entries(mapping(writes, `fields.${event}`, null));
      if (entries.length === 0) fail(`fields.${event} must name at least one field.`);
      if (entries.length > BOT_FIELD_LIMIT) fail(`fields.${event} sets more than ${BOT_FIELD_LIMIT} fields.`);
      const seen = new Set<string>();
      result[event as BotEvent].fields = Object.fromEntries(entries.map(([name, written]) => {
        const field = line(name, `A field name in fields.${event}`);
        if (field.includes("=")) fail(`The field name ${quote(field)} in fields.${event} cannot hold '='.`);
        if (seen.has(field.toLowerCase())) fail(`fields.${event} names the field ${quote(field)} twice.`);
        seen.add(field.toLowerCase());
        return [field, writeText(written, `fields.${event}.${field}`)];
      }));
    }
  }
  if (document.comment !== undefined) {
    for (const [event, comment] of Object.entries(mapping(document.comment, "comment", BOT_EVENTS)))
      result[event as BotEvent].comment = writeText(comment, `comment.${event}`);
  }
  return result;
}

/** The front matter text and the body, or an error. */
function split(text: string): { front: string; body: string } {
  const lines = text.split("\n");
  if (lines[0]?.trimEnd() !== "---") fail("A bot file starts with a --- line, then its settings, then another --- line.");
  const end = lines.findIndex((entry, index) => index > 0 && entry.trimEnd() === "---");
  if (end === -1) fail("The settings have no closing --- line.");
  return { front: lines.slice(1, end).join("\n"), body: lines.slice(end + 1).join("\n") };
}

function frontMatter(front: string): Mapping {
  const document = parseDocument(front, { schema: "core", uniqueKeys: true, prettyErrors: false, logLevel: "silent" });
  // Messages from the YAML parser quote the file, so only their code and position are kept.
  const problem = document.errors[0] ?? document.warnings[0];
  if (problem) {
    const position = problem.linePos?.[0];
    fail(`The settings are not valid YAML (${problem.code}${position ? ` at settings line ${position.line}, column ${position.col}` : ""}).`);
  }
  let value: unknown;
  try { value = document.toJS({ maxAliasCount: 0 }); }
  catch { fail("The settings cannot be read; YAML aliases are not allowed."); }
  if (!isMapping(value)) fail("The settings must be a mapping of keys such as level and trigger.");
  return value as Mapping;
}

function settings(name: string, source: string): BotSettings {
  const nameError = botNameError(name);
  if (nameError) fail(nameError);
  const { front, body } = split(source.replace(/\r\n/gu, "\n"));
  const document = mapping(frontMatter(front), "the settings", TOP_KEYS);
  if (document.level === undefined) fail(`level is required: ${BOT_LEVELS.join(", ")}.`);
  const level = choice(document.level, "level", BOT_LEVELS);
  if (level === "notify") {
    const extra = NOTIFY_FORBIDDEN.find(key => document[key] !== undefined);
    if (extra) fail(`A notify bot runs no agent and writes nothing; remove ${extra}.`);
    if (document.claim !== undefined && document.claim !== "none") fail("A notify bot may not claim; remove claim or use claim: none.");
  }
  if (document.trigger === undefined) fail("trigger is required, with a label, a column, or both.");
  const found = trigger(document.trigger);
  const taken = document.claim === undefined ? (level === "notify" ? { kind: "none" as const } : { kind: "assignee" as const }) : claim(document.claim);
  if (taken.kind === "label" && found.label !== null && taken.label.toLowerCase() === found.label.toLowerCase())
    fail("claim.label cannot be the trigger label: every claimed issue would stop matching.");
  if (taken.kind === "field" && found.personField !== null && taken.field.toLowerCase() === found.personField.name.toLowerCase())
    fail("claim.field cannot be the trigger field.");

  let agent: string | null = null;
  if (document.agent !== undefined) {
    const raw = text(document.agent, "agent");
    if (!isSafeLine(raw) || cleanSessionName(raw) !== raw) fail("agent must be an agent name from the app's settings: one line, at most 40 characters, no extra spaces.");
    agent = raw;
  }
  let workflow: string | null = null;
  if (document.workflow !== undefined) {
    workflow = line(document.workflow, "workflow");
    if (!/^[a-z][a-z0-9_-]*$/u.test(workflow)) fail("workflow must be a workflow name: lowercase letters, digits, hyphens, or underscores, starting with a letter.");
  }
  let cap = BOT_DEFAULT_CAP;
  if (document.cap !== undefined) {
    if (typeof document.cap !== "number" || !Number.isInteger(document.cap) || document.cap < 1 || document.cap > BOT_MAX_CAP)
      fail(`cap must be a whole number from 1 to ${BOT_MAX_CAP}.`);
    cap = document.cap as number;
  }
  const everyMs = document.every === undefined ? BOT_DEFAULT_EVERY_MS : duration(document.every, "every");
  if (document.draft !== undefined && typeof document.draft !== "boolean") fail("draft must be true or false.");
  const draft = document.draft === undefined ? true : document.draft as boolean;
  const tracker = document.tracker === undefined ? null : choice(document.tracker, "tracker", BOT_TRACKERS);

  const instructions = body.replace(/^\n+/u, "").trimEnd();
  if (instructions.length > BOT_INSTRUCTIONS_LIMIT) fail(`The instructions are longer than ${BOT_INSTRUCTIONS_LIMIT} characters.`);
  if (!isSafeText(instructions)) fail("The instructions have a control or invisible character. Only line breaks and tabs are allowed.");
  if (level !== "notify" && instructions.trim() === "") fail(`A ${level} bot needs instructions after the closing --- line.`);

  return { name, level, trigger: found, claim: taken, agent, workflow, cap, everyMs, draft, tracker, events: events(document), instructions };
}

/** Parse one bot file's text. `name` is the file name without `.md`. Never throws. */
export function parseBotFile(name: string, source: string): BotParseResult {
  try {
    return { ok: true, settings: settings(name, source) };
  } catch (error) {
    if (error instanceof BotFileError) return { ok: false, error: error.message };
    return { ok: false, error: "The bot file cannot be read." };
  }
}
