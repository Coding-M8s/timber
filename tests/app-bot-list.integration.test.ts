import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { BOT_FILE_LIMIT } from "../src/bots/load";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execa } from "execa";
import { git, withRepository } from "./helpers/git";
import { runAppBot, type AppBotOptions } from "../src/commands/app-bot";
import { BOT_WATCH_FILE_BYTES } from "../src/bots/watch-files";
import { loadRepositoryConfig } from "../src/config";
import { discoverRepository } from "../src/git/repository";
import { BOT_TEMPLATES, botTemplateText } from "../src/bots/templates";
import type { CommandContext } from "../src/services";

const entry = resolve(import.meta.dir, "../src/index.ts");
const VALID = "---\nlevel: start\ntrigger:\n  label: bot:bug\n---\nFix it.\n";
const ANSWER = "---\nslack:\n  mode: answer\n  app: A0456KLMN\n  owner: U012ABCDE\n  callers: [U012ABCDE, B034FGHIJ]\n---\nAnswer questions.\n";
const windows = process.platform === "win32";
/** Machine settings from an empty folder, never the person's own. */
const env = (cwd: string) => ({ XDG_CONFIG_HOME: join(cwd, "no-config"), XDG_STATE_HOME: join(cwd, "no-state") });
const SCRIPT = ".timber/watch/check.ts";
const watchBot = (files = `[${SCRIPT}]`, run = `[bun, ${SCRIPT}, hourly]`) => `---
slack:
  mode: watch
watch:
  timezone: UTC
  files: ${files}
  jobs:
    hourly: { cron: "0 * * * *", run: ${run}, post: [owner] }
---
`;

function app(cwd: string) {
  let stdout = "", stderr = "";
  const context: CommandContext = { cwd, io: { stdout(s) { stdout += s; }, stderr(s) { stderr += s; } } };
  return async (action: string, ...operands: string[]) => {
    stdout = ""; stderr = "";
    const options: AppBotOptions = {};
    while (operands[0] === "--with-answer-bots" || operands[0] === "--with-watch-bots")
      options[operands.shift() === "--with-answer-bots" ? "withAnswerBots" : "withWatchBots"] = true;
    const code = await runAppBot(action, operands, context, { discoverRepository, loadConfig: repository => loadRepositoryConfig(repository, env(cwd)) },
      undefined, { options });
    return { code, record: JSON.parse(stdout), stdout, stderr };
  };
}

const bots = (primary: string) => join(primary, ".timber", "bots");
const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function writeBot(primary: string, file: string, content: string | Uint8Array) {
  await mkdir(bots(primary), { recursive: true });
  await writeFile(join(bots(primary), file), content);
}

async function tree(directory: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  if (!existsSync(directory)) return files;
  for (const name of await readdir(directory)) files[name] = sha256(await readFile(join(directory, name)));
  return files;
}

test("list reports one invalid file beside valid ones with its error, and changes nothing", async () => {
  await withRepository(async primary => {
    await writeBot(primary, "zeta.md", VALID);
    await writeBot(primary, "alpha.md", VALID.replace("label: bot:bug", "colum: Ready"));
    await writeBot(primary, "notes.txt", "not a bot\n");
    const before = await tree(bots(primary));
    const { code, record, stderr } = await app(primary)("list");
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(await tree(bots(primary))).toEqual(before);
    expect(record).toMatchObject({ schemaVersion: 1, outcome: "found", diagnostic: null });
    expect(record.bots.map((bot: { name: string }) => bot.name)).toEqual(["alpha", "zeta"]);
    expect(record.bots[0]).toEqual({ name: "alpha", path: join(bots(primary), "alpha.md"),
      digest: sha256(VALID.replace("label: bot:bug", "colum: Ready")), settings: null, workflowDigest: "",
      error: 'Unknown key "colum" in trigger. Use label, column, field.' });
    expect(record.bots[1]).toMatchObject({ name: "zeta", path: join(bots(primary), "zeta.md"), digest: sha256(VALID), error: null,
      settings: { name: "zeta", level: "start", trigger: { label: "bot:bug" }, instructions: "Fix it." } });
  });
});

test("answer bots are listed only with --with-answer-bots, with trigger null and their slack", async () => {
  await withRepository(async primary => {
    await writeBot(primary, "fixer.md", VALID);
    await writeBot(primary, "asker.md", ANSWER);
    // An invalid answer bot is listed with its error either way: its mode cannot be trusted.
    await writeBot(primary, "broken.md", ANSWER.replace("---\nslack:", "---\nlevel: start\nslack:"));
    const plain = await app(primary)("list");
    expect(plain).toMatchObject({ code: 0, record: { outcome: "found", features: ["slack", "watch"] } });
    expect(plain.record.bots.map((bot: { name: string }) => bot.name)).toEqual(["broken", "fixer"]);
    expect(plain.record.bots[0]).toMatchObject({ settings: null, error: "An answer bot answers in Slack and takes no issue; remove level." });
    expect(plain.record.bots[1].settings.slack).toBeNull();
    const all = await app(primary)("list", "--with-answer-bots");
    expect(all).toMatchObject({ code: 0, record: { outcome: "found", features: ["slack", "watch"] } });
    expect(all.record.bots.map((bot: { name: string }) => bot.name)).toEqual(["asker", "broken", "fixer"]);
    expect(all.record.bots[0]).toMatchObject({ name: "asker", digest: sha256(ANSWER), error: null, settings: {
      level: null, trigger: null, claim: { kind: "none" }, instructions: "Answer questions.",
      slack: { mode: "answer", app: "A0456KLMN", owner: "U012ABCDE", channels: null, direct: true, callers: ["U012ABCDE", "B034FGHIJ"] } } });
  });
});

test("list with no bots folder finds none; outside a repository it fails", async () => {
  await withRepository(async (primary, directory) => {
    expect(await app(primary)("list")).toMatchObject({ code: 0, record: { outcome: "found", bots: [], diagnostic: null } });
    const outside = join(directory, "not a repo");
    await mkdir(outside);
    const { code, record } = await app(outside)("list");
    expect(code).toBe(1);
    expect(record.outcome).toBe("failed");
    expect(record.features).toEqual(["slack", "watch"]);
    expect(record.diagnostic).toEqual(expect.any(String));
  });
});

test("list reads the primary checkout from a linked worktree", async () => {
  await withRepository(async (primary, directory) => {
    await writeBot(primary, "main-only.md", VALID);
    const linked = join(directory, "linked tree");
    await git(primary, "worktree", "add", "-b", "feature", linked);
    const { record } = await app(linked)("list");
    expect(record.bots.map((bot: { path: string }) => bot.path)).toEqual([join(bots(primary), "main-only.md")]);
  });
});

test("list reports unreadable files with an error: invalid UTF-8, too large, bad names", async () => {
  await withRepository(async primary => {
    const latin1 = new Uint8Array([...new TextEncoder().encode("---\nlevel: start\ntrigger:\n  label: caf"), 0xe9, 0x0a, ...new TextEncoder().encode("---\n")]);
    await writeBot(primary, "latin.md", latin1);
    await writeBot(primary, "huge.md", VALID + "x".repeat(70 * 1024));
    await writeBot(primary, `${"a".repeat(41)}.md`, VALID);
    // Windows refuses control characters in file names.
    if (!windows) await writeBot(primary, "bad\u001bname.md", VALID);
    const { code, record } = await app(primary)("list");
    expect(code).toBe(0);
    const byName = Object.fromEntries(record.bots.map((bot: { name: string }) => [bot.name, bot]));
    expect(byName.latin).toMatchObject({ digest: sha256(latin1), settings: null, error: "The bot file is not valid UTF-8." });
    expect(byName.huge).toMatchObject({ digest: "", settings: null, error: "The bot file is larger than 64 KiB." });
    expect(byName["a".repeat(41)]).toMatchObject({ digest: "", error: "A bot name is at most 40 characters." });
    if (!windows) expect(byName["bad\ufffdname"]).toMatchObject({ digest: "", error: expect.stringContaining("letters, digits") });
    expect(JSON.stringify(record)).not.toContain("\\u001b");
  });
});

test.skipIf(windows)("list never follows a symbolic link to a bot file or folder", async () => {
  await withRepository(async (primary, directory) => {
    const secret = join(directory, "elsewhere.md");
    await writeFile(secret, VALID);
    await mkdir(bots(primary), { recursive: true });
    await symlink(secret, join(bots(primary), "linked.md"));
    const { record } = await app(primary)("list");
    expect(record.bots).toEqual([{ name: "linked", path: join(bots(primary), "linked.md"), digest: "", settings: null, workflowDigest: "",
      error: "The bot file is not a regular file; a symbolic link is not followed." }]);

    await rm(join(primary, ".timber"), { recursive: true });
    const outside = join(directory, "outside bots");
    await mkdir(join(outside, "bots"), { recursive: true });
    await writeFile(join(outside, "bots", "x.md"), VALID);
    await symlink(outside, join(primary, ".timber"));
    const listed = await app(primary)("list");
    expect(listed.code).toBe(1);
    expect(listed.record).toMatchObject({ outcome: "failed", bots: [], diagnostic: expect.stringContaining("symbolic link is not followed") });
    const created = await app(primary)("new", "planner", "fresh");
    expect(created.code).toBe(1);
    expect(created.record.outcome).toBe("failed");
    expect(await readdir(join(outside, "bots"))).toEqual(["x.md"]);
  });
});

test("new writes each template, and each one lists as valid", async () => {
  await withRepository(async primary => {
    const run = app(primary);
    for (const template of BOT_TEMPLATES) {
      const { code, record } = await run("new", template, `my-${template}`);
      expect(code).toBe(0);
      expect(record).toEqual({ schemaVersion: 1, outcome: "created", template, name: `my-${template}`,
        path: join(bots(primary), `my-${template}.md`), diagnostic: null });
      expect(await readFile(record.path, "utf8")).toBe(botTemplateText(template));
    }
    const { record } = await run("list");
    expect(record.bots).toHaveLength(BOT_TEMPLATES.length);
    expect(record.bots.filter((bot: { error: string | null }) => bot.error !== null)).toEqual([]);
  });
});

test("new refuses an existing bot, ignoring case, and leaves it as it was", async () => {
  await withRepository(async primary => {
    await writeBot(primary, "Fixer.md", "my own text\n");
    const before = await tree(bots(primary));
    const run = app(primary);
    for (const name of ["Fixer", "fixer"]) {
      const { code, record } = await run("new", "bug-fixer", name);
      expect(code).toBe(1);
      expect(record).toMatchObject({ outcome: "failed", path: null, diagnostic: "A bot named Fixer already exists in .timber/bots." });
    }
    expect(await tree(bots(primary))).toEqual(before);
  });
});

test("new refuses an unknown template or a bad name and writes nothing", async () => {
  await withRepository(async (primary, directory) => {
    const run = app(primary);
    expect(await run("new", "nope", "x")).toMatchObject({ code: 1, record: { outcome: "failed", diagnostic: expect.stringContaining("Unknown bot template") } });
    for (const name of ["../escape", "a".repeat(41), "con"])
      expect(await run("new", "planner", name)).toMatchObject({ code: 1, record: { outcome: "failed", path: null } });
    expect(existsSync(join(primary, ".timber"))).toBe(false);
    expect(existsSync(join(primary, "escape.md"))).toBe(false);
    expect(existsSync(join(directory, "escape.md"))).toBe(false);
  });
});

test("the hidden __app-bot command works end to end without the first-use hint", async () => {
  await withRepository(async (primary, directory) => {
    const timber = async (args: string[]) => {
      const result = await execa(process.execPath, ["--no-env-file", entry, ...args], {
        cwd: primary, reject: false, timeout: 60_000, stdin: "ignore",
        env: { CI: "true", XDG_CONFIG_HOME: join(directory, "config"), XDG_STATE_HOME: join(directory, "state") },
      });
      return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
    };
    const created = await timber(["__app-bot", "new", "--", "review-watcher", "reviews"]);
    expect([created.exitCode, created.stderr]).toEqual([0, ""]);
    expect(JSON.parse(created.stdout)).toMatchObject({ outcome: "created", path: join(bots(primary), "reviews.md") });
    await writeBot(primary, "asker.md", ANSWER);
    const listed = await timber(["__app-bot", "list"]);
    expect([listed.exitCode, listed.stderr]).toEqual([0, ""]);
    expect(JSON.parse(listed.stdout).bots.map((bot: { name: string }) => bot.name)).toEqual(["reviews"]);
    const all = await timber(["__app-bot", "list", "--with-answer-bots"]);
    expect([all.exitCode, all.stderr]).toEqual([0, ""]);
    expect(JSON.parse(all.stdout).bots.map((bot: { name: string }) => bot.name)).toEqual(["asker", "reviews"]);
    const stray = await timber(["__app-bot", "check", "reviews", "--with-answer-bots"]);
    expect([stray.exitCode, stray.stderr.trim()]).toEqual([1, "error: __app-bot check does not take --with-answer-bots."]);
    await writeBot(primary, "watcher.md", watchBot());
    const watching = await timber(["__app-bot", "list", "--with-watch-bots"]);
    expect([watching.exitCode, watching.stderr]).toEqual([0, ""]);
    expect(JSON.parse(watching.stdout).bots.map((bot: { name: string }) => bot.name)).toEqual(["reviews", "watcher"]);
    const strayWatch = await timber(["__app-bot", "check", "reviews", "--with-watch-bots"]);
    expect([strayWatch.exitCode, strayWatch.stderr.trim()]).toEqual([1, "error: __app-bot check does not take --with-watch-bots."]);
    expect(JSON.parse(listed.stdout).bots[0]).toMatchObject({ name: "reviews", error: null,
      settings: { level: "notify", claim: { kind: "none" }, trigger: { status: "In Review", personField: { name: "Initial Reviewer" } } } });
    const refused = await timber(["__app-bot", "new", "review-watcher", "reviews"]);
    expect(refused.exitCode).toBe(1);
    expect(JSON.parse(refused.stdout).outcome).toBe("failed");
    expect(existsSync(join(directory, "state", "timber", "setup-hint-shown"))).toBe(false);
  });
});

test("an unknown action or wrong operand count is a usage error", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "timber bot ")));
  try {
    const context: CommandContext = { cwd: directory, io: { stdout() {}, stderr() {} } };
    await expect(runAppBot("nope", [], context)).rejects.toThrow("Unknown __app-bot action");
    await expect(runAppBot("list", ["x"], context)).rejects.toThrow("takes no arguments");
    await expect(runAppBot("new", ["planner"], context)).rejects.toThrow("new <template> <name>");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("list marks two names that differ only in case as invalid, and reads a leading BOM", async () => {
  await withRepository(async primary => {
    await writeBot(primary, "with-bom.md", "\ufeff" + VALID);
    // Case-insensitive file systems cannot hold both files.
    let both = true;
    try {
      await writeBot(primary, "Fixer.md", VALID);
      await writeBot(primary, "fixer.md", VALID);
      both = (await readdir(bots(primary))).includes("Fixer.md") && (await readdir(bots(primary))).includes("fixer.md");
    } catch { both = false; }
    const { record } = await app(primary)("list");
    const byName = Object.fromEntries(record.bots.map((bot: { name: string }) => [bot.name, bot]));
    expect(byName["with-bom"]).toMatchObject({ error: null, digest: sha256("\ufeff" + VALID), settings: { level: "start" } });
    if (both) {
      expect(byName.Fixer).toMatchObject({ settings: null, error: "Another bot file, fixer.md, has the same name ignoring case; rename one." });
      expect(byName.fixer).toMatchObject({ settings: null, error: "Another bot file, Fixer.md, has the same name ignoring case; rename one." });
    }
  });
});

test("new writes in the primary checkout when run from a linked worktree", async () => {
  await withRepository(async (primary, directory) => {
    const linked = join(directory, "linked tree");
    await git(primary, "worktree", "add", "-b", "feature", linked);
    const { code, record } = await app(linked)("new", "planner", "plans");
    expect(code).toBe(0);
    expect(record.path).toBe(join(bots(primary), "plans.md"));
    expect(existsSync(join(linked, ".timber"))).toBe(false);
  });
});

test("new refuses a folder that already holds the most bot files, and list fails past it", async () => {
  await withRepository(async primary => {
    await mkdir(bots(primary), { recursive: true });
    for (let index = 0; index < BOT_FILE_LIMIT; index += 1) await writeFile(join(bots(primary), `bot-${index}.md`), VALID);
    const run = app(primary);
    expect((await run("list")).record.bots).toHaveLength(BOT_FILE_LIMIT);
    expect(await run("new", "planner", "extra")).toMatchObject({ code: 1, record: { outcome: "failed", diagnostic: expect.stringContaining("already holds 100") } });
    expect(existsSync(join(bots(primary), "extra.md"))).toBe(false);
    await writeFile(join(bots(primary), "one-more.md"), VALID);
    expect(await run("list")).toMatchObject({ code: 1, record: { outcome: "failed", bots: [], diagnostic: ".timber/bots holds more than 100 bot files." } });
  });
});

test("list and new refuse a .timber/bots that is a file", async () => {
  await withRepository(async primary => {
    await mkdir(join(primary, ".timber"));
    await writeFile(join(primary, ".timber", "bots"), "not a folder\n");
    const run = app(primary);
    expect(await run("list")).toMatchObject({ code: 1, record: { outcome: "failed", diagnostic: expect.stringContaining("is not a folder") } });
    expect(await run("new", "planner", "x")).toMatchObject({ code: 1, record: { outcome: "failed" } });
    expect(await readFile(join(primary, ".timber", "bots"), "utf8")).toBe("not a folder\n");
  });
});

test.skipIf(windows)("list refuses a symbolic link .timber/bots and a FIFO bot file without hanging", async () => {
  await withRepository(async (primary, directory) => {
    await mkdir(bots(primary), { recursive: true });
    await execa("mkfifo", [join(bots(primary), "pipe.md")]);
    const { record } = await app(primary)("list");
    expect(record.bots).toEqual([{ name: "pipe", path: join(bots(primary), "pipe.md"), digest: "", settings: null, workflowDigest: "",
      error: "The bot file is not a regular file; a symbolic link is not followed." }]);

    await rm(bots(primary), { recursive: true });
    const outside = join(directory, "outside bots");
    await mkdir(outside);
    await writeFile(join(outside, "x.md"), VALID);
    await symlink(outside, bots(primary));
    expect(await app(primary)("list")).toMatchObject({ code: 1, record: { outcome: "failed", diagnostic: expect.stringContaining("symbolic link is not followed") } });
    expect(await app(primary)("new", "planner", "y")).toMatchObject({ code: 1, record: { outcome: "failed" } });
    expect(await readdir(outside)).toEqual(["x.md"]);
  });
});

async function writeScript(primary: string, content: string, path = SCRIPT) {
  await mkdir(join(primary, path, ".."), { recursive: true });
  await writeFile(join(primary, path), content);
}

/** The one watch bot's entry. */
async function watcher(primary: string) {
  const { record } = await app(primary)("list", "--with-watch-bots");
  return record.bots[0];
}

test("watch bots are listed only with --with-watch-bots, with their watch settings", async () => {
  await withRepository(async primary => {
    await writeScript(primary, "one\n");
    await writeBot(primary, "asker.md", ANSWER);
    await writeBot(primary, "fixer.md", VALID);
    await writeBot(primary, "watcher.md", watchBot());
    // An invalid watch bot is listed with its error either way.
    await writeBot(primary, "broken.md", watchBot().replace("UTC", "Nowhere"));
    const names = async (...flags: string[]) => (await app(primary)("list", ...flags)).record.bots.map((bot: { name: string }) => bot.name);
    expect(await names()).toEqual(["broken", "fixer"]);
    expect(await names("--with-answer-bots")).toEqual(["asker", "broken", "fixer"]);
    expect(await names("--with-watch-bots")).toEqual(["broken", "fixer", "watcher"]);
    expect(await names("--with-answer-bots", "--with-watch-bots")).toEqual(["asker", "broken", "fixer", "watcher"]);
    const { record } = await app(primary)("list", "--with-watch-bots");
    expect(record.features).toEqual(["slack", "watch"]);
    expect(record.bots[2]).toMatchObject({ error: null, digest: sha256(watchBot()), workflowDigest: expect.stringMatching(/^[0-9a-f]{64}$/u),
      settings: { level: null, trigger: null, watch: { timezone: "UTC", files: [SCRIPT],
        jobs: { hourly: { cron: "0 * * * *", minutes: [0], run: ["bun", SCRIPT, "hourly"], agent: false, post: ["owner"] } } } } });
    expect(record.bots[1].settings).not.toHaveProperty("watch");
  });
});

test("a change to a listed file changes workflowDigest; other bots keep theirs", async () => {
  await withRepository(async primary => {
    await writeScript(primary, "one\n");
    await writeBot(primary, "fixer.md", VALID);
    await writeBot(primary, "watcher.md", watchBot());
    const digests = async () => (await app(primary)("list", "--with-watch-bots")).record.bots
      .map((bot: { digest: string; workflowDigest: string }) => [bot.digest, bot.workflowDigest]);
    const [fixer, before] = await digests();
    // The digest of a bot with no listed files covers exactly what it did before watch bots.
    expect(fixer[1]).toBe(sha256(JSON.stringify({ workflow: null, agent: null, postCreate: [], workflowPostCreate: [] })));
    expect((await digests())[1]).toEqual(before);
    await writeScript(primary, "two\n");
    const [same, after] = await digests();
    expect(same).toEqual(fixer);
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toMatch(/^[0-9a-f]{64}$/u);
    expect(after[1]).not.toBe(before[1]);
  });
});

test("a listed file that is missing, too large, or a folder gives no workflowDigest", async () => {
  await withRepository(async primary => {
    await writeBot(primary, "watcher.md", watchBot());
    const unapprovable = { error: null, workflowDigest: "" };
    expect(await watcher(primary)).toMatchObject(unapprovable);
    await mkdir(join(primary, SCRIPT), { recursive: true });
    expect(await watcher(primary)).toMatchObject(unapprovable);
    await rm(join(primary, SCRIPT), { recursive: true });
    await writeScript(primary, "x".repeat(BOT_WATCH_FILE_BYTES + 1));
    expect(await watcher(primary)).toMatchObject(unapprovable);
    await writeScript(primary, "x".repeat(BOT_WATCH_FILE_BYTES));
    expect((await watcher(primary)).workflowDigest).toMatch(/^[0-9a-f]{64}$/u);
  });
});

test.skipIf(windows)("a listed file reached through a symbolic link gives no workflowDigest", async () => {
  await withRepository(async (primary, directory) => {
    const outside = join(directory, "outside");
    await writeScript(outside, "secret\n", "check.ts");
    await writeBot(primary, "watcher.md", watchBot());
    await mkdir(join(primary, ".timber", "watch"));
    // The file itself, to outside and to inside the checkout.
    for (const target of [join(outside, "check.ts"), join(primary, ".timber", "bots", "watcher.md")]) {
      await symlink(target, join(primary, SCRIPT));
      expect(await watcher(primary)).toMatchObject({ error: null, workflowDigest: "" });
      await rm(join(primary, SCRIPT));
    }
    await rm(join(primary, ".timber", "watch"), { recursive: true });
    await symlink(outside, join(primary, ".timber", "watch"));
    expect(await watcher(primary)).toMatchObject({ error: null, workflowDigest: "" });
  });
});

test("a path outside the checkout makes the watch bot invalid", async () => {
  await withRepository(async (primary, directory) => {
    await writeFile(join(directory, "outside.ts"), "x\n");
    await writeBot(primary, "watcher.md", watchBot("[../outside.ts]", "[date]"));
    expect(await watcher(primary)).toMatchObject({ settings: null, workflowDigest: "", error: expect.stringContaining("watch.files holds") });
  });
});

test("a run argument that names a file in the checkout must be listed", async () => {
  await withRepository(async (primary, directory) => {
    await writeScript(primary, "one\n");
    await writeScript(primary, "two\n", "tools/extra.ts");
    await writeFile(join(directory, "outside.ts"), "x\n");
    const listed = async (run: string) => {
      await writeBot(primary, "watcher.md", watchBot(undefined, run));
      return watcher(primary);
    };
    for (const run of ["[bun, tools/extra.ts]", "[tools/extra.ts]", '[bun, "--preload=./tools/extra.ts"]',
      `[bun, ${JSON.stringify(join(primary, "tools", "extra.ts"))}]`, "[bun, tools/../tools/extra.ts]"]) {
      expect(await listed(run)).toMatchObject({ settings: null, workflowDigest: "",
        error: 'watch.jobs.hourly.run names "tools/extra.ts", which watch.files does not list.' });
    }
    // Folders, names of no file, and files outside the checkout need no listing.
    for (const run of [`[bun, ./${SCRIPT}, tools, --hourly, "", ../outside.ts]`, `[curl, "https://example.com/${"a".repeat(3000)}"]`])
      expect((await listed(run)).error).toBeNull();
  });
});
