import { parseDocument } from "yaml";
import { parseCron, type CronSchedule } from "./cron";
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
/** The most jobs a watch bot runs. */
const BOT_WATCH_JOB_LIMIT = 10;
/** The most files a watch bot's approval covers. */
const BOT_WATCH_FILE_LIMIT = 20;
/** The longest listed file path or cron text, in UTF-16 code units. */
const BOT_WATCH_LINE_LIMIT = 400;
/** The most entries in one job's `run`; each is at most `BOT_TEXT_LIMIT` long. */
const BOT_WATCH_ARGUMENT_LIMIT = 50;

/**
 * `issue`: a Slack message becomes a tracker issue the bot takes. `answer`: an
 * agent answers in the Slack thread. `watch`: scheduled jobs post what they find.
 */
const SLACK_MODES = ["issue", "answer", "watch"] as const;
type SlackMode = typeof SLACK_MODES[number];
/** Slack IDs: a prefix letter, then 8 to 11 uppercase letters or digits. */
const SLACK_MEMBER_ID = /^[UW][A-Z0-9]{8,11}$/u;
const SLACK_BOT_ID = /^B[A-Z0-9]{8,11}$/u;
const SLACK_CHANNEL_ID = /^[CG][A-Z0-9]{8,11}$/u;
const SLACK_APP_ID = /^A[A-Z0-9]{8,11}$/u;
/** The most callers one bot may name. */
const SLACK_CALLER_LIMIT = 50;

export interface BotEventWrites {
  status: string | null;
  fields: Record<string, string>;
  comment: string | null;
}

// fallow-ignore-next-line unused-type -- part of the bot record the app reads
export interface BotSlack {
  mode: SlackMode;
  /** The Slack app's ID, written by the app's Connect Slack; null until then. */
  app: string | null;
  /** The owner's member ID, written by Connect Slack; null until then. */
  owner: string | null;
  /** Channel IDs the bot answers in, or a watch bot posts in; null for any channel the bot is in. */
  channels: string[] | null;
  /** Whether the bot takes direct messages; false for a watch bot. */
  direct: boolean;
  /** Member IDs and bot IDs that may call the bot, 1 to 50; none for a watch bot. */
  callers: string[];
}

interface BotTrigger { label: string | null; status: string | null; personField: { name: string } | null }

const POST_TARGETS = ["channel", "owner"] as const;

/** One scheduled job: its cron text and that text expanded, so the app never parses cron. */
interface BotWatchJob extends CronSchedule {
  cron: string;
  /** The executable and its arguments; never a shell command line. */
  run: string[];
  /** Whether the output goes to a read-only agent with the bot's instructions. */
  agent: boolean;
  post: (typeof POST_TARGETS[number])[];
}

export interface BotWatch {
  /** An IANA time zone name, as written. */
  timezone: string;
  /** Paths relative to the primary checkout that approval covers. */
  files: string[];
  jobs: Record<string, BotWatchJob>;
}

export interface BotSettings {
  name: string;
  /** Null only for an answer bot or a watch bot. */
  level: BotLevel | null;
  /** Null only for an answer bot or a watch bot. */
  trigger: BotTrigger | null;
  claim: { kind: "assignee" } | { kind: "label"; label: string } | { kind: "field"; field: string } | { kind: "none" };
  agent: string | null;
  workflow: string | null;
  cap: number;
  everyMs: number;
  draft: boolean;
  tracker: BotTracker | null;
  events: Record<BotEvent, BotEventWrites>;
  slack: BotSlack | null;
  /** Only a watch bot has this key, so every other bot's record is as before. */
  watch?: BotWatch;
  instructions: string;
}

/** The settings of a bot that watches the tracker: every bot but an answer bot and a watch bot. */
export type TriggeredBotSettings = BotSettings & { level: BotLevel; trigger: BotTrigger };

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

const TOP_KEYS = ["level", "trigger", "claim", "agent", "workflow", "cap", "every", "draft", "tracker", "columns", "fields", "comment", "slack", "watch"];
const NOTIFY_FORBIDDEN = ["agent", "workflow", "columns", "fields", "comment"];
/** An answer bot takes no issue and makes no worktree, so only these keys apply to it. */
const ANSWER_KEYS = ["slack", "agent"];
/** A watch bot only runs its jobs. */
const WATCH_KEYS = ["slack", "agent", "watch"];

/** A list of Slack IDs: no duplicates, each matching one of the shapes. */
function slackIds(value: unknown, key: string, shapes: RegExp[], kind: string): string[] {
  if (!Array.isArray(value)) fail(`${key} must be a list, each ${article(kind)}.`);
  const ids = (value as unknown[]).map(id => slackId(id, key, shapes, kind));
  const twice = ids.find((id, index) => ids.indexOf(id) !== index);
  if (twice !== undefined) fail(`${key} names ${quote(twice)} twice.`);
  return ids;
}

function slackId(value: unknown, key: string, shapes: RegExp[], kind: string): string {
  if (typeof value !== "string") fail(`${key} must hold text: ${article(kind)}.`);
  const id = value as string;
  if (!shapes.some(shape => shape.test(id))) fail(`${key} holds ${quote(id)}, which is not ${article(kind)}.`);
  return id;
}

const article = (kind: string) => `${/^[aeiou]/u.test(kind) ? "an" : "a"} ${kind}`;
const MEMBER = "member ID (U or W, then 8 to 11 uppercase letters or digits)";

function slack(value: unknown): BotSlack {
  const entries = mapping(value, "slack", ["mode", "app", "owner", "channels", "direct", "callers"]);
  if (entries.mode === undefined) fail(`slack.mode is required: ${SLACK_MODES.join(", ")}.`);
  const mode = choice(entries.mode, "slack.mode", SLACK_MODES);
  const app = entries.app === undefined ? null
    : slackId(entries.app, "slack.app", [SLACK_APP_ID], "app ID (A, then 8 to 11 uppercase letters or digits)");
  const owner = entries.owner === undefined ? null : slackId(entries.owner, "slack.owner", [SLACK_MEMBER_ID], MEMBER);
  if (mode === "watch") {
    const refused = ["callers", "direct"].find(key => entries[key] !== undefined);
    if (refused !== undefined) fail(`slack.${refused} does not apply to a watch bot, since nobody calls it; remove it.`);
    return { mode, app, owner, channels: slackChannels(entries.channels), direct: false, callers: [] };
  }
  if (entries.direct !== undefined && typeof entries.direct !== "boolean") fail("slack.direct must be true or false.");
  const direct = entries.direct === undefined ? true : entries.direct as boolean;
  return { mode, app, owner, channels: slackChannels(entries.channels), direct, callers: slackCallers(entries.callers) };
}

function slackChannels(value: unknown): string[] | null {
  if (value === undefined) return null;
  const channels = slackIds(value, "slack.channels", [SLACK_CHANNEL_ID], "channel ID (C or G, then 8 to 11 uppercase letters or digits)");
  if (channels.length === 0) fail("slack.channels cannot be empty; leave it out for any channel the bot is in.");
  return channels;
}

function slackCallers(value: unknown): string[] {
  if (value === undefined) fail("slack.callers is required: the member IDs and bot IDs that may call the bot.");
  const callers = slackIds(value, "slack.callers", [SLACK_MEMBER_ID, SLACK_BOT_ID],
    "member ID (U or W) or bot ID (B), followed by 8 to 11 uppercase letters or digits");
  if (callers.length === 0) fail("slack.callers must name at least one caller.");
  if (callers.length > SLACK_CALLER_LIMIT) fail(`slack.callers names more than ${SLACK_CALLER_LIMIT} callers.`);
  return callers;
}

function trigger(value: unknown): BotTrigger {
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

/** A time zone the system knows by name. An offset such as +05:00 is not a name. */
function timezone(value: unknown): string {
  if (value === undefined) fail("watch.timezone is required: an IANA time zone name such as America/New_York.");
  const name = line(value, "watch.timezone");
  let known = /^[A-Za-z][A-Za-z0-9_+/-]*$/u.test(name);
  if (known) {
    try { new Intl.DateTimeFormat("en-US", { timeZone: name }); }
    catch { known = false; }
  }
  if (!known) fail(`watch.timezone holds ${quote(name)}, which is not an IANA time zone name such as America/New_York.`);
  return name;
}

/** One line kept exactly as written, at most `limit` long: a path, cron text, or argument. */
function exactLine(value: unknown, key: string, limit: number): string {
  const raw = text(value, key);
  if (!isSafeLine(raw)) fail(`${key} must be one line with no control or invisible characters.`);
  if (raw.length > limit) fail(`${key} is longer than ${limit} characters.`);
  return raw;
}

/** Lexical checks only; ./watch-files.ts checks what is on disk. */
function watchPath(value: unknown): string {
  const path = exactLine(value, "watch.files", BOT_WATCH_LINE_LIMIT);
  const relative = path.trim() === path && !path.includes("\\") && !/^[A-Za-z]:/u.test(path)
    && path.split("/").every(part => part !== "" && part !== "." && part !== "..");
  if (!relative) fail(`watch.files holds ${quote(path)}, which is not a relative path inside the checkout; write it with / and no . or .. parts.`);
  return path;
}

function watchFiles(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > BOT_WATCH_FILE_LIMIT)
    fail(`watch.files must be a list of 1 to ${BOT_WATCH_FILE_LIMIT} paths.`);
  const files = (value as unknown[]).map(watchPath);
  const twice = files.find((path, index) => files.indexOf(path) !== index);
  if (twice !== undefined) fail(`watch.files names ${quote(twice)} twice.`);
  return files;
}

function runArguments(value: unknown, key: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > BOT_WATCH_ARGUMENT_LIMIT)
    fail(`${key} must be a list of an executable and its arguments, 1 to ${BOT_WATCH_ARGUMENT_LIMIT} entries, not a shell command line.`);
  const run = (value as unknown[]).map(argument => exactLine(argument, key, BOT_TEXT_LIMIT));
  if (run[0]!.trim() === "") fail(`${key} must start with an executable.`);
  return run;
}

function postTargets(value: unknown, key: string, channels: string[] | null): BotWatchJob["post"] {
  if (!Array.isArray(value) || value.length === 0) fail(`${key} must be a list naming ${POST_TARGETS.join(", ")}, or both.`);
  const targets = (value as unknown[]).map(target => choice(target, key, POST_TARGETS));
  if (new Set(targets).size !== targets.length) fail(`${key} names a target twice.`);
  if (targets.includes("channel") && channels === null) fail(`${key} posts to channel, so slack.channels is required.`);
  return targets;
}

function watchJob(value: unknown, key: string, channels: string[] | null): BotWatchJob {
  const entries = mapping(value, key, ["cron", "run", "agent", "post"]);
  if (entries.cron === undefined) fail(`${key}.cron is required.`);
  const cron = exactLine(entries.cron, `${key}.cron`, BOT_WATCH_LINE_LIMIT).trim();
  const schedule = parseCron(cron);
  if (typeof schedule === "string") fail(`${key}.cron ${schedule}`);
  if (entries.agent !== undefined && typeof entries.agent !== "boolean") fail(`${key}.agent must be true or false.`);
  return { cron, ...schedule as CronSchedule, run: runArguments(entries.run, `${key}.run`), agent: entries.agent === true,
    post: postTargets(entries.post, `${key}.post`, channels) };
}

function watchBlock(value: unknown, channels: string[] | null): BotWatch {
  const entries = mapping(value, "watch", ["timezone", "files", "jobs"]);
  const jobs = entries.jobs === undefined ? [] : Object.entries(mapping(entries.jobs, "watch.jobs", null));
  if (jobs.length === 0 || jobs.length > BOT_WATCH_JOB_LIMIT) fail(`watch.jobs must hold 1 to ${BOT_WATCH_JOB_LIMIT} jobs.`);
  return { timezone: timezone(entries.timezone), files: watchFiles(entries.files), jobs: Object.fromEntries(jobs.map(([name, job]) => {
    if (name.length > BOT_NAME_LIMIT || !/^[a-z0-9-]+$/u.test(name))
      fail(`watch.jobs holds ${quote(name)}; a job name is at most ${BOT_NAME_LIMIT} lowercase letters, digits, and '-'.`);
    return [name, watchJob(job, `watch.jobs.${name}`, channels)];
  })) };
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
  const slackSettings = document.slack === undefined ? null : slack(document.slack);
  const instructions = body.replace(/^\n+/u, "").trimEnd();
  if (instructions.length > BOT_INSTRUCTIONS_LIMIT) fail(`The instructions are longer than ${BOT_INSTRUCTIONS_LIMIT} characters.`);
  if (!isSafeText(instructions)) fail("The instructions have a control or invisible character. Only line breaks and tabs are allowed.");
  const takesNone = botWithoutIssues(name, document, slackSettings, instructions);
  if (takesNone !== null) return takesNone;
  if (document.level === undefined) fail(`level is required: ${BOT_LEVELS.join(", ")}.`);
  const level = choice(document.level, "level", BOT_LEVELS);
  if (slackSettings?.mode === "issue" && level === "notify") fail("slack.mode issue needs level stage, start, or pr.");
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
  if (level !== "notify" && instructions.trim() === "") fail(`A ${level} bot needs instructions after the closing --- line.`);

  return { name, level, trigger: found, claim: taken, agent: agentName(document), workflow, cap, everyMs, draft, tracker,
    events: events(document), slack: slackSettings, instructions };
}

/** The settings of an answer or watch bot; null for a bot that takes issues. */
function botWithoutIssues(name: string, document: Mapping, slackSettings: BotSlack | null, instructions: string): BotSettings | null {
  if (document.watch !== undefined && slackSettings?.mode !== "watch") fail("A watch block needs slack.mode watch.");
  if (slackSettings?.mode === "answer") return answerBot(name, document, slackSettings, instructions);
  if (slackSettings?.mode === "watch") return watchBot(name, document, slackSettings, instructions);
  return null;
}

/** An answer bot answers in the Slack thread: no trigger, level, claim, issue, or worktree. */
function answerBot(name: string, document: Mapping, slackSettings: BotSlack, instructions: string): BotSettings {
  const extra = Object.keys(document).find(key => !ANSWER_KEYS.includes(key));
  if (extra !== undefined) fail(`An answer bot answers in Slack and takes no issue; remove ${extra}.`);
  if (instructions.trim() === "") fail("An answer bot needs instructions after the closing --- line.");
  return untriggered(name, document, slackSettings, instructions);
}

/** A watch bot runs scheduled jobs: no trigger, level, claim, issue, or worktree. */
function watchBot(name: string, document: Mapping, slackSettings: BotSlack, instructions: string): BotSettings {
  const extra = Object.keys(document).find(key => !WATCH_KEYS.includes(key));
  if (extra !== undefined) fail(`A watch bot runs scheduled jobs and takes no issue; remove ${extra}.`);
  if (document.watch === undefined) fail("slack.mode watch needs a watch block.");
  const watch = watchBlock(document.watch, slackSettings.channels);
  const asking = Object.entries(watch.jobs).find(([, job]) => job.agent)?.[0];
  if (asking !== undefined && instructions.trim() === "")
    fail(`watch.jobs.${asking}.agent is true, so the bot needs instructions after the closing --- line.`);
  return { ...untriggered(name, document, slackSettings, instructions), watch };
}

/** The settings of a bot that takes no issue: only `agent`, `slack`, and the instructions come from the file. */
function untriggered(name: string, document: Mapping, slackSettings: BotSlack, instructions: string): BotSettings {
  return { name, level: null, trigger: null, claim: { kind: "none" }, agent: agentName(document), workflow: null,
    cap: BOT_DEFAULT_CAP, everyMs: BOT_DEFAULT_EVERY_MS, draft: true, tracker: null, events: events({}), slack: slackSettings, instructions };
}

function agentName(document: Mapping): string | null {
  if (document.agent === undefined) return null;
  const raw = text(document.agent, "agent");
  if (!isSafeLine(raw) || cleanSessionName(raw) !== raw) fail("agent must be an agent name from the app's settings: one line, at most 40 characters, no extra spaces.");
  return raw;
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
