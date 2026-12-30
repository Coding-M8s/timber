import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BOT_PLACEHOLDERS, botNameError, parseBotFile, type BotSettings } from "../src/bots/file";
import { loadBotFile } from "../src/bots/load";
import { botWorkflowDigest } from "../src/bots/check";
import type { RepositoryConfig } from "../src/types";
import { discoverRepository } from "../src/git/repository";
import { withRepository } from "./helpers/git";
import { BOT_TEMPLATES, botTemplateText } from "../src/bots/templates";

const ESC = String.fromCharCode(0x1b);
const RLO = String.fromCharCode(0x202e);

function file(front: string, body = "Do the work.\n"): string {
  return `---\n${front}\n---\n${body}`;
}

function settings(front: string, body?: string, name = "demo"): BotSettings {
  const result = parseBotFile(name, file(front, body));
  if (!result.ok) throw new Error(`Expected a valid bot, got: ${result.error}`);
  return result.settings;
}

function error(front: string, body?: string, name = "demo"): string {
  const result = parseBotFile(name, file(front, body));
  if (result.ok) throw new Error("Expected an invalid bot.");
  return result.error;
}

test("a minimal bot gets every default", () => {
  expect(settings("level: start\ntrigger:\n  label: bot:bug")).toEqual({
    name: "demo", level: "start",
    trigger: { label: "bot:bug", status: null, personField: null },
    claim: { kind: "assignee" }, agent: null, workflow: null, cap: 2, everyMs: 300_000, draft: true, tracker: null,
    events: {
      claimed: { status: null, fields: {}, comment: null },
      pr: { status: null, fields: {}, comment: null },
      done: { status: null, fields: {}, comment: null },
    },
    slack: null,
    instructions: "Do the work.",
  });
});

test("a notify bot defaults to claim none and may say so", () => {
  expect(settings("level: notify\ntrigger:\n  column: In Review").claim).toEqual({ kind: "none" });
  expect(settings("level: notify\ntrigger:\n  column: In Review\nclaim: none").claim).toEqual({ kind: "none" });
});

test("a notify bot with a claim, an agent, or writes is an error", () => {
  for (const claim of ["assignee", "{ label: bot:taken }", "{ field: Owner }"])
    expect(error(`level: notify\ntrigger:\n  label: x\nclaim: ${claim}`)).toBe("A notify bot may not claim; remove claim or use claim: none.");
  expect(error("level: notify\ntrigger:\n  label: x\nagent: Codex")).toContain("remove agent");
  expect(error("level: notify\ntrigger:\n  label: x\ncolumns:\n  claimed: Doing")).toContain("remove columns");
  expect(error("level: notify\ntrigger:\n  label: x\ncomment:\n  claimed: hi")).toContain("remove comment");
});

test("the spec's example file maps column to status and field to personField", () => {
  const bot = settings([
    "level: pr",
    "trigger:",
    "  label: bot:bug",
    "  column: Ready for dev",
    "  field: { Initial Reviewer: me }",
    "claim: { label: bot:taken }",
    "agent: Claude Code",
    "workflow: review",
    "cap: 3",
    "every: 10m",
    "draft: false",
    "tracker: jira",
    "columns:",
    "  claimed: In Progress",
    "  pr: In Review",
    "  done: Done",
    "fields:",
    "  claimed: { Initial Reviewer: me }",
    "  pr: { Changes: \"Draft PR {pr.url}\" }",
    "comment:",
    "  claimed: \"Picked up by {bot} on {machine}.\"",
  ].join("\n"), "You fix small bugs.\r\n\r\nReproduce first.\r\n");
  expect(bot.trigger).toEqual({ label: "bot:bug", status: "Ready for dev", personField: { name: "Initial Reviewer" } });
  expect(bot.claim).toEqual({ kind: "label", label: "bot:taken" });
  expect([bot.agent, bot.workflow, bot.cap, bot.everyMs, bot.draft, bot.tracker]).toEqual(["Claude Code", "review", 3, 600_000, false, "jira"]);
  expect(bot.events).toEqual({
    claimed: { status: "In Progress", fields: { "Initial Reviewer": "me" }, comment: "Picked up by {bot} on {machine}." },
    pr: { status: "In Review", fields: { Changes: "Draft PR {pr.url}" }, comment: null },
    done: { status: "Done", fields: {}, comment: null },
  });
  expect(bot.instructions).toBe("You fix small bugs.\n\nReproduce first.");
});

test("every below 1m, above 24h, or not a duration is an error", () => {
  expect(error("level: start\ntrigger:\n  label: x\nevery: 30s")).toBe("every is below the 1m minimum.");
  expect(error("level: start\ntrigger:\n  label: x\nevery: 25h")).toBe("every is above the 24h maximum.");
  expect(error("level: start\ntrigger:\n  label: x\nevery: 5")).toContain("must be a duration");
  expect(settings("level: start\ntrigger:\n  label: x\nevery: 60s").everyMs).toBe(60_000);
  expect(settings("level: start\ntrigger:\n  label: x\nevery: 2h").everyMs).toBe(7_200_000);
});

test("an unknown placeholder is an error naming it; the five known ones are fine", () => {
  expect(error("level: start\ntrigger:\n  label: x\ncomment:\n  claimed: \"Hello {foo}\""))
    .toBe(`Unknown placeholder {foo} in comment.claimed. Use ${BOT_PLACEHOLDERS.join(", ")}.`);
  expect(error("level: start\ntrigger:\n  label: x\nfields:\n  pr: { Notes: \"{issue.title}\" }")).toContain("{issue.title}");
  const all = BOT_PLACEHOLDERS.join(" ");
  expect(settings(`level: start\ntrigger:\n  label: x\ncomment:\n  done: "${all} and a lone { brace"`).events.done.comment)
    .toBe(`${all} and a lone { brace`);
});

test("a trigger with neither label nor column is an error", () => {
  expect(error("level: start\ntrigger:\n  field: { Initial Reviewer: me }")).toBe("trigger needs a label, a column, or both.");
  expect(error("level: start\ntrigger: {}")).toBe("trigger needs a label, a column, or both.");
  expect(error("level: start")).toContain("trigger is required");
});

test("instructions with an ESC byte or a bidirectional override are an error", () => {
  const message = "The instructions have a control or invisible character. Only line breaks and tabs are allowed.";
  expect(error("level: start\ntrigger:\n  label: x", `Run ${ESC}[201~ this\n`)).toBe(message);
  expect(error("level: start\ntrigger:\n  label: x", `Looks ${RLO}safe\n`)).toBe(message);
  expect(settings("level: start\ntrigger:\n  label: x", "Tabs\tand\nlines are fine\n").instructions).toBe("Tabs\tand\nlines are fine");
});

test("control characters in settings text are an error", () => {
  expect(error(`level: start\ntrigger:\n  label: "a${ESC}b"`)).toContain("trigger.label must be one line");
  expect(error(`level: start\ntrigger:\n  label: x\ncomment:\n  claimed: "a\\u001bb"`)).toContain("comment.claimed has a control");
});

test("a 41-character name is an error; 40 is fine", () => {
  expect(parseBotFile("a".repeat(41), file("level: start\ntrigger:\n  label: x"))).toEqual({ ok: false, error: "A bot name is at most 40 characters." });
  expect(parseBotFile("a".repeat(40), file("level: start\ntrigger:\n  label: x")).ok).toBe(true);
});

test("names are limited to safe file names", () => {
  for (const name of ["", "../x", "a/b", "a b", "-x", ".hidden", "x.", "con", "NUL.txt", "lpt1", "caf\u00e9"]) expect(botNameError(name)).not.toBeNull();
  for (const name of ["bug-fixer", "Bug_Fixer.2", "9lives", "console"]) expect(botNameError(name)).toBeNull();
});

test("a misspelled key or wrong type is an error, never ignored", () => {
  expect(error("level: start\ntrigger:\n  label: x\n  colum: Ready")).toBe('Unknown key "colum" in trigger. Use label, column, field.');
  expect(error("level: start\ntrigger:\n  label: x\nlevle: pr")).toContain('Unknown key "levle"');
  expect(error("level: start\ntrigger:\n  label: x\ncolumns:\n  merged: Done")).toContain('Unknown key "merged" in columns');
  expect(error("level: start\ntrigger:\n  label: 123")).toBe("trigger.label must be text; put it in quotes.");
  expect(error("level: launch\ntrigger:\n  label: x")).toBe("level must be one of notify, stage, start, pr.");
  expect(error("trigger:\n  label: x")).toContain("level is required");
  expect(error("level: start\ntrigger:\n  label: x\ncap: 0")).toContain("cap must be a whole number from 1 to 10");
  expect(error("level: start\ntrigger:\n  label: x\ncap: 2.5")).toContain("cap must be a whole number");
  expect(error("level: start\ntrigger:\n  label: x\ndraft: yes")).toBe("draft must be true or false.");
  expect(error("level: start\ntrigger:\n  label: x\ntracker: gitlab")).toContain("tracker must be one of");
  expect(error("level: start\ntrigger:\n  label: x\nworkflow: Review Flow")).toContain("workflow must be a workflow name");
  expect(error("level: start\ntrigger:\n  label: x\nagent: \"  Codex\"")).toContain("agent must be an agent name");
  expect(error("level: start\ntrigger:\n  label: x\nclaim: label")).toContain("claim must be assignee, none");
});

test("trigger.field accepts only me, and only one field", () => {
  expect(error("level: notify\ntrigger:\n  column: In Review\n  field: { Initial Reviewer: Alex }")).toContain("only the value me");
  expect(error("level: notify\ntrigger:\n  column: In Review\n  field: { A: me, B: me }")).toBe("trigger.field must have exactly one entry.");
});

test("a claim that equals the trigger is an error", () => {
  expect(error("level: start\ntrigger:\n  label: bot:bug\nclaim: { label: BOT:BUG }")).toContain("claim.label cannot be the trigger label");
  expect(error("level: start\ntrigger:\n  label: x\n  field: { Owner: me }\nclaim: { field: Owner }")).toBe("claim.field cannot be the trigger field.");
});

test("field writes refuse '=' in a name, too many fields, and keep __proto__ as data", () => {
  expect(error("level: start\ntrigger:\n  label: x\nfields:\n  pr: { \"a=b\": c }")).toContain("cannot hold '='");
  const many = Array.from({ length: 21 }, (_, index) => `f${index}: v`).join(", ");
  expect(error(`level: start\ntrigger:\n  label: x\nfields:\n  pr: { ${many} }`)).toContain("more than 20 fields");
  const bot = settings("level: start\ntrigger:\n  label: x\nfields:\n  pr: { __proto__: polluted }");
  expect(Object.keys(bot.events.pr.fields)).toEqual(["__proto__"]);
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
});

test("comments and field values over 4,000 characters are an error", () => {
  expect(error(`level: start\ntrigger:\n  label: x\ncomment:\n  claimed: "${"a".repeat(4001)}"`)).toContain("longer than 4000");
});

test("YAML problems are errors that never quote the file", () => {
  const duplicate = error("level: start\nlevel: pr\ntrigger:\n  label: x");
  expect(duplicate).toContain("DUPLICATE_KEY");
  expect(duplicate).not.toContain("level: pr");
  expect(error("level: start\ntrigger: &t\n  label: x\nclaim: *t")).toBe("The settings cannot be read; YAML aliases are not allowed.");
  expect(error("level: start\ntrigger:\n  label: !secret x")).toContain("TAG_RESOLVE_FAILED");
  expect(error("- level\n- start")).toContain("must be a mapping");
  expect(error("")).toContain("must be a mapping");
  expect(error("level: [start")).toContain("not valid YAML");
});

test("a file without front matter lines is an error", () => {
  expect(parseBotFile("demo", "level: start\n")).toMatchObject({ ok: false, error: expect.stringContaining("starts with a --- line") });
  expect(parseBotFile("demo", "---\nlevel: start\n")).toEqual({ ok: false, error: "The settings have no closing --- line." });
});

test("every template parses", () => {
  const levels: Record<string, string | null> = {};
  for (const template of BOT_TEMPLATES) {
    const result = parseBotFile(template, botTemplateText(template));
    expect([template, result.ok ? null : result.error]).toEqual([template, null]);
    if (result.ok) levels[template] = result.settings.level;
    expect(botTemplateText(template)).not.toContain("\u2014");
  }
  expect(levels).toEqual({ "bug-fixer": "start", "security-fixer": "start", "dependency-bump": "pr", "docs-fixer": "pr",
    planner: "stage", "review-watcher": "notify", "column-picker": "start" });
  const watcher = parseBotFile("w", botTemplateText("review-watcher"));
  expect(watcher.ok && watcher.settings.trigger).toEqual({ label: null, status: "In Review", personField: { name: "Initial Reviewer" } });
  const picker = parseBotFile("p", botTemplateText("column-picker"));
  expect(picker.ok && picker.settings.trigger).toEqual({ label: null, status: "Ready for dev", personField: null });
});

test("limits on cap, instructions, and one-line values are errors", () => {
  expect(error("level: start\ntrigger:\n  label: x\ncap: 11")).toContain("from 1 to 10");
  expect(settings("level: start\ntrigger:\n  label: x\ncap: 10").cap).toBe(10);
  expect(error("level: start\ntrigger:\n  label: x", "a".repeat(10_001))).toBe("The instructions are longer than 10000 characters.");
  expect(error(`level: start\ntrigger:\n  label: ${"l".repeat(101)}`)).toBe("trigger.label is longer than 100 characters.");
  expect(error(`level: start\ntrigger:\n  label: x\nfields:\n  pr: { ${"f".repeat(101)}: v }`)).toContain("longer than 100 characters");
});

test("a notify bot with a workflow or field writes is an error", () => {
  expect(error("level: notify\ntrigger:\n  label: x\nworkflow: review")).toContain("remove workflow");
  expect(error("level: notify\ntrigger:\n  label: x\nfields:\n  claimed: { A: b }")).toContain("remove fields");
});

test("an agent name with a lone surrogate is an error", () => {
  expect(error('level: start\ntrigger:\n  label: x\nagent: "a\\uD800"')).toContain("agent must be an agent name");
});

test("a field named twice on one event, after trimming and ignoring case, is an error", () => {
  expect(error('level: start\ntrigger:\n  label: x\nfields:\n  pr: { "a": one, "a ": two }')).toBe('fields.pr names the field "a" twice.');
  expect(error("level: start\ntrigger:\n  label: x\nfields:\n  pr: { Notes: one, notes: two }")).toContain("twice");
});

test("only a notify bot may have no instructions", () => {
  for (const level of ["stage", "start", "pr"])
    expect(error(`level: ${level}\ntrigger:\n  label: x`, "\n  \n")).toBe(`A ${level} bot needs instructions after the closing --- line.`);
  expect(settings("level: notify\ntrigger:\n  label: x", "").instructions).toBe("");
});

test("an unknown placeholder error is cut short", () => {
  const message = error(`level: start\ntrigger:\n  label: x\ncomment:\n  claimed: "{${"z".repeat(3000)}}"`);
  expect(message.length).toBeLessThan(200);
});

test("a top-level unknown key names the settings in plain words", () => {
  expect(error("level: start\ntrigger:\n  label: x\nlevle: pr")).toBe(
    'Unknown key "levle" in the settings. Use level, trigger, claim, agent, workflow, cap, every, draft, tracker, columns, fields, comment, slack, watch.');
});

const SLACK = [
  "slack:",
  "  mode: issue",
  "  app: A0456KLMN",
  "  owner: U012ABCDE",
  "  channels: [C0123SECR]",
  "  callers:",
  "    - U012ABCDE",
  "    - B034FGHIJ",
].join("\n");
const TRIGGERED = "level: start\ntrigger:\n  label: bot:bug\n";
const ANSWER = "slack:\n  mode: answer\n  callers: [U012ABCDE]";

test("a full slack block parses, with direct defaulting to true", () => {
  expect(settings(TRIGGERED + SLACK).slack).toEqual({ mode: "issue", app: "A0456KLMN", owner: "U012ABCDE",
    channels: ["C0123SECR"], direct: true, callers: ["U012ABCDE", "B034FGHIJ"] });
  expect(settings(TRIGGERED + SLACK + "\n  direct: false").slack?.direct).toBe(false);
});

test("app, owner, channels, and direct are optional; mode and callers are not", () => {
  expect(settings(TRIGGERED + "slack:\n  mode: issue\n  callers: [W0123456789A]").slack)
    .toEqual({ mode: "issue", app: null, owner: null, channels: null, direct: true, callers: ["W0123456789A"] });
  expect(error(TRIGGERED + "slack:\n  callers: [U012ABCDE]")).toBe("slack.mode is required: issue, answer, watch.");
  expect(error(TRIGGERED + "slack:\n  mode: chat\n  callers: [U012ABCDE]")).toBe("slack.mode must be one of issue, answer, watch.");
  expect(error(TRIGGERED + "slack:\n  mode: issue")).toContain("slack.callers is required");
});

test("an issue bot at level notify is an error", () => {
  expect(error("level: notify\ntrigger:\n  label: x\n" + SLACK)).toBe("slack.mode issue needs level stage, start, or pr.");
});

test("an answer bot needs no trigger, level, or claim", () => {
  const bot = settings(ANSWER + "\nagent: Claude Code");
  expect(bot).toMatchObject({ level: null, trigger: null, claim: { kind: "none" }, agent: "Claude Code", workflow: null, tracker: null,
    slack: { mode: "answer", callers: ["U012ABCDE"], direct: true, channels: null } });
  expect(error(ANSWER, "")).toBe("An answer bot needs instructions after the closing --- line.");
});

test("an answer bot that sets level, trigger, claim, or another issue setting is an error naming it", () => {
  expect(error("level: start\n" + ANSWER)).toBe("An answer bot answers in Slack and takes no issue; remove level.");
  for (const extra of ["trigger:\n  label: x", "claim: none", "workflow: review", "cap: 2", "every: 5m", "draft: true", "tracker: jira",
    "columns:\n  claimed: Doing", "fields:\n  claimed: { A: b }", "comment:\n  claimed: hi"])
    expect(error(ANSWER + "\n" + extra)).toBe(`An answer bot answers in Slack and takes no issue; remove ${extra.split(":")[0]}.`);
});

test("bad callers are errors naming the value", () => {
  expect(error(TRIGGERED + "slack:\n  mode: issue\n  callers: []")).toBe("slack.callers must name at least one caller.");
  expect(error(TRIGGERED + "slack:\n  mode: issue\n  callers: [u012abcde]")).toContain('"u012abcde"');
  expect(error(TRIGGERED + "slack:\n  mode: issue\n  callers: [U012ABCDE, U012ABCDE]")).toBe('slack.callers names "U012ABCDE" twice.');
  expect(error(TRIGGERED + "slack:\n  mode: issue\n  callers: U012ABCDE")).toContain("slack.callers must be a list");
  expect(error(TRIGGERED + "slack:\n  mode: issue\n  callers: [C0123SECR]")).toContain('"C0123SECR"');
  const many = Array.from({ length: 51 }, (_, index) => `U${String(index).padStart(8, "0")}`).join(", ");
  expect(error(TRIGGERED + `slack:\n  mode: issue\n  callers: [${many}]`)).toBe("slack.callers names more than 50 callers.");
  expect(settings(TRIGGERED + `slack:\n  mode: issue\n  callers: [${many.split(", ").slice(0, 50).join(", ")}]`).slack?.callers).toHaveLength(50);
  expect(error(TRIGGERED + "slack:\n  mode: issue\n  callers: [U0123456789AB]")).toBe(
    'slack.callers holds "U0123456789AB", which is not a member ID (U or W) or bot ID (B), followed by 8 to 11 uppercase letters or digits.');
  expect(error(TRIGGERED + "slack:\n  mode: issue\n  callers: [123456789]")).toContain("slack.callers must hold text");
  expect(error(TRIGGERED + "slack: true")).toBe("slack must be a mapping.");
});

test("bad channels, app, owner, or direct are errors", () => {
  const block = (line: string) => TRIGGERED + `slack:\n  mode: issue\n  callers: [U012ABCDE]\n  ${line}`;
  expect(error(block("channels: [D0123]"))).toContain('slack.channels holds "D0123"');
  expect(error(block("channels: [D0123ABCD]"))).toContain('slack.channels holds "D0123ABCD"');
  expect(error(block("channels: [C0123SEC]"))).toContain('"C0123SEC"');
  expect(error(block("channels: []"))).toContain("slack.channels cannot be empty");
  expect(settings(block("channels: [G0123SECRET1]")).slack?.channels).toEqual(["G0123SECRET1"]);
  expect(error(block("app: B034FGHIJ"))).toContain('slack.app holds "B034FGHIJ"');
  expect(error(block("owner: B034FGHIJ"))).toContain('slack.owner holds "B034FGHIJ"');
  expect(error(block("direct: yes"))).toBe("slack.direct must be true or false.");
  expect(error(block("team: T012ABCDE"))).toContain('Unknown key "team" in slack.');
  expect(error(block("channels: [C0123SECR, C0123SECR]"))).toBe('slack.channels names "C0123SECR" twice.');
  expect(error(block("app:"))).toBe("slack.app must hold text: an app ID (A, then 8 to 11 uppercase letters or digits).");
  expect(error(block("channels:"))).toBe("slack.channels must be a list, each a channel ID (C or G, then 8 to 11 uppercase letters or digits).");
});

test("changing only slack.callers changes the digest", async () => {
  await withRepository(async primary => {
    const repository = await discoverRepository(primary);
    await mkdir(join(primary, ".timber", "bots"), { recursive: true });
    const write = (callers: string) => writeFile(join(primary, ".timber", "bots", "demo.md"), file(TRIGGERED + SLACK.replace("    - B034FGHIJ", callers)));
    await write("    - B034FGHIJ");
    const before = await loadBotFile(repository, "demo");
    await write("    - B034FGHIK");
    const after = await loadBotFile(repository, "demo");
    expect([before.error, after.error]).toEqual([null, null]);
    expect(after.settings?.slack?.callers).toEqual(["U012ABCDE", "B034FGHIK"]);
    expect(after.digest).not.toBe(before.digest);
  });
});

const WATCH = `agent: Claude Code          # optional; the default agent otherwise
slack:
  mode: watch
  channels: [C0123SECR]     # where jobs post
watch:
  timezone: America/New_York
  files: [.timber/watch/vulnerabilities.ts]
  jobs:
    early-warning:
      cron: "*/15 8-19 * * 1-5"
      run: [bun, .timber/watch/vulnerabilities.ts, early-warning]
      post: [channel, owner]
    hourly:
      cron: "0 * * * *"
      run: [bun, .timber/watch/vulnerabilities.ts, hourly]
      agent: true
      post: [owner]`;
const WATCH_BODY = "Keep only posts that point to a real vulnerability.\n";
const span = (from: number, to: number, by = 1) => Array.from({ length: Math.floor((to - from) / by) + 1 }, (_, index) => from + index * by);
/** The example with one part replaced; fails the test when the part is not there. */
function watch(part = "", replacement = ""): string {
  expect(WATCH).toContain(part);
  return WATCH.replace(part, replacement);
}

test("the watch example parses, with its cron fields expanded", () => {
  const every = { days: span(1, 31), months: span(1, 12) };
  expect(settings(WATCH, WATCH_BODY)).toEqual({
    name: "demo", level: null, trigger: null, claim: { kind: "none" }, agent: "Claude Code", workflow: null,
    cap: 2, everyMs: 300_000, draft: true, tracker: null,
    events: {
      claimed: { status: null, fields: {}, comment: null },
      pr: { status: null, fields: {}, comment: null },
      done: { status: null, fields: {}, comment: null },
    },
    slack: { mode: "watch", app: null, owner: null, channels: ["C0123SECR"], direct: false, callers: [] },
    watch: {
      timezone: "America/New_York",
      files: [".timber/watch/vulnerabilities.ts"],
      jobs: {
        "early-warning": { cron: "*/15 8-19 * * 1-5", minutes: [0, 15, 30, 45], hours: span(8, 19), ...every, weekdays: [1, 2, 3, 4, 5],
          run: ["bun", ".timber/watch/vulnerabilities.ts", "early-warning"], agent: false, post: ["channel", "owner"] },
        hourly: { cron: "0 * * * *", minutes: [0], hours: span(0, 23), ...every, weekdays: span(0, 6),
          run: ["bun", ".timber/watch/vulnerabilities.ts", "hourly"], agent: true, post: ["owner"] },
      },
    },
    instructions: WATCH_BODY.trim(),
  });
});

test("cron takes lists, ranges, and steps, and reads 7 as Sunday", () => {
  const job = (cron: string) => settings(watch("*/15 8-19 * * 1-5", cron), WATCH_BODY).watch!.jobs["early-warning"]!;
  expect(job("5,1,1-3 1-10/3 */10 1,12 *")).toMatchObject({ minutes: [1, 2, 3, 5], hours: [1, 4, 7, 10], days: [1, 11, 21, 31], months: [1, 12] });
  expect(job("0  0 * * 5-7").weekdays).toEqual([0, 5, 6]);
  expect(job("59 23 31 12 *")).toMatchObject({ minutes: [59], hours: [23], days: [31], months: [12], weekdays: span(0, 6) });
});

test("a bad cron is an error naming the key", () => {
  const key = "watch.jobs.early-warning.cron ";
  const bad = (cron: string) => error(watch("*/15 8-19 * * 1-5", cron), WATCH_BODY);
  for (const cron of ["* * * *", "* * * * * *", "@hourly"])
    expect(bad(cron)).toBe(`${key}must have five fields: minute, hour, day of month, month, and day of week.`);
  for (const cron of ["60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "* * * * 8", "5/15 * * * *", "*/0 * * * *", "*/90 * * * *",
    "9-1 * * * *", "1, * * * *", "* * * jan *", "* * * * mon", "* * L * *", "* * ? * *", "-1 * * * *", "100 * * * *"])
    expect(bad(cron)).toStartWith(`${key}has a bad `);
  for (const cron of ["0 0 13 * 5", "0 0 */2 * 1", "0 0 1-31 * 1"])
    expect(bad(cron)).toBe(`${key}restricts both the day of month and the day of week; leave one of them as *.`);
});

test("each bad watch setting is an error naming the key", () => {
  const cases: [string, string, string?][] = [
    [watch("America/New_York", "Mars/Base"), "watch.timezone"],
    [watch("America/New_York", '"+05:00"'), "watch.timezone"],
    [watch("  timezone: America/New_York\n"), "watch.timezone is required"],
    [watch("run: [bun, .timber/watch/vulnerabilities.ts, early-warning]", "run: bun .timber/watch/vulnerabilities.ts"), "watch.jobs.early-warning.run"],
    [watch("run: [bun, .timber/watch/vulnerabilities.ts, early-warning]", "run: []"), "watch.jobs.early-warning.run"],
    [watch("run: [bun, .timber/watch/vulnerabilities.ts, early-warning]", "run: [bun, 1]"), "watch.jobs.early-warning.run"],
    [watch("run: [bun, .timber/watch/vulnerabilities.ts, early-warning]", 'run: [""]'), "watch.jobs.early-warning.run"],
    [WATCH.slice(0, WATCH.indexOf("  jobs:")) + "  jobs: {}", "watch.jobs must hold 1 to 10 jobs."],
    [WATCH.slice(0, WATCH.indexOf("  jobs:")).trimEnd(), "watch.jobs must hold 1 to 10 jobs."],
    [watch("  channels: [C0123SECR]     # where jobs post\n"), "watch.jobs.early-warning.post posts to channel, so slack.channels is required."],
    [watch("post: [owner]", "post: []"), "watch.jobs.hourly.post"],
    [watch("post: [owner]", "post: [everyone]"), "watch.jobs.hourly.post"],
    [watch("post: [owner]", "post: [owner, owner]"), "watch.jobs.hourly.post"],
    [watch("      post: [owner]"), "watch.jobs.hourly.post"],
    [watch('      cron: "0 * * * *"\n'), "watch.jobs.hourly.cron is required."],
    [watch("agent: true", "agent: yes"), "watch.jobs.hourly.agent"],
    [watch("agent: true", "shell: true"), 'Unknown key "shell" in watch.jobs.hourly.'],
    [watch("hourly:", "Hourly_1:"), 'watch.jobs holds "Hourly_1"'],
    [watch("  mode: watch", "  mode: watch\n  callers: [U012ABCDE]"), "slack.callers"],
    [watch("  mode: watch", "  mode: watch\n  direct: false"), "slack.direct"],
    ["level: start\n" + WATCH, "remove level."],
    ["trigger:\n  label: x\n" + WATCH, "remove trigger."],
    [WATCH, "watch.jobs.hourly.agent is true, so the bot needs instructions", ""],
    [watch("  mode: watch", "  mode: answer\n  callers: [U012ABCDE]"), "A watch block needs slack.mode watch."],
    [watch("  mode: watch", "  mode: issue\n  callers: [U012ABCDE]"), "A watch block needs slack.mode watch."],
    [TRIGGERED + WATCH.slice(WATCH.indexOf("watch:\n")), "A watch block needs slack.mode watch."],
    ["slack:\n  mode: watch", "slack.mode watch needs a watch block."],
  ];
  for (const [front, expected, body] of cases) expect(error(front, body ?? WATCH_BODY)).toContain(expected);
  expect(settings(watch("      agent: true\n"), "").instructions).toBe("");
});

test("watch.files takes only relative paths inside the checkout, 1 to 20, each once", () => {
  const files = (list: string) => watch("files: [.timber/watch/vulnerabilities.ts]", `files: ${list}`);
  for (const path of ["../x", "a/../../x", "/etc/passwd", "./x", "a//b", "a/", "C:/x", "'a\\b'", '" x"'])
    expect(error(files(`[${path}]`), WATCH_BODY)).toContain("watch.files holds ");
  expect(error(files("[]"), WATCH_BODY)).toContain("watch.files must be a list of 1 to 20 paths.");
  expect(error(files("a.ts"), WATCH_BODY)).toContain("watch.files must be a list");
  expect(error(files("[a, a]"), WATCH_BODY)).toBe('watch.files names "a" twice.');
  expect(error(files(`[${"x".repeat(401)}]`), WATCH_BODY)).toBe("watch.files is longer than 400 characters.");
  const many = span(1, 21).map(index => `f${index}`);
  expect(error(files(`[${many.join(", ")}]`), WATCH_BODY)).toContain("1 to 20 paths");
  expect(settings(files(`[${many.slice(1).join(", ")}]`), WATCH_BODY).watch!.files).toHaveLength(20);
  const jobs = (count: number) => WATCH.slice(0, WATCH.indexOf("    early-warning:"))
    + span(1, count).map(index => `    job-${index}: { cron: "0 * * * *", run: [date], post: [owner] }`).join("\n");
  expect(Object.keys(settings(jobs(10), "").watch!.jobs)).toHaveLength(10);
  expect(error(jobs(11), "")).toBe("watch.jobs must hold 1 to 10 jobs.");
});

test("a watch bot's workflow digest is refused without its listed files", () => {
  expect(() => botWorkflowDigest({} as RepositoryConfig, settings(WATCH, WATCH_BODY))).toThrow("needs its listed files");
});
