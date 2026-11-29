import { expect, test } from "bun:test";
import { BOT_PLACEHOLDERS, botNameError, parseBotFile, type BotSettings } from "../src/bots/file";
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
  const levels: Record<string, string> = {};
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
    'Unknown key "levle" in the settings. Use level, trigger, claim, agent, workflow, cap, every, draft, tracker, columns, fields, comment.');
});
