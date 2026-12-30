import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSkillsGet, runSkillsInstall, runSkillsList, runSkillsRemove, runSkillsStatus, type SkillsDependencies } from "../src/commands/skills";
import type { CommandContext } from "../src/services";
import { parseReview } from "../src/review/schema";
import { stubDigest, stubMarkdown, stubState } from "../src/skills/stub";
import { skillTargets } from "../src/skills/targets";
import { skillTopics } from "../src/skills/topics";

// Changing the stub? Add this digest to previousStubDigests in src/skills/stub.ts,
// so unedited stubs from this release are upgraded rather than taken as edited.
test("the stub's digest is pinned and its name matches its folder", () => {
  expect(stubDigest(stubMarkdown)).toBe("f09c5ed864a71bc243d4386c706e4651b414afef1e4002c9cfa68d55e66e07a6");
  expect(stubMarkdown).toStartWith("---\nname: timber\ndescription: ");
  const description = /^description: (.*)$/mu.exec(stubMarkdown)![1]!;
  expect(description.length).toBeLessThanOrEqual(1024);
  // An unquoted YAML scalar may not hold ": " or " #": strict hosts would fail to load the skill.
  expect(description).not.toContain(": ");
  expect(description).not.toContain(" #");
  for (const part of ["reviewing any branch, pull request or diff", "Timber review report"]) expect(description).toContain(part);
  const body = stubMarkdown.slice(stubMarkdown.indexOf("\n---\n") + 5);
  expect(body.replace(/\s+/gu, " ")).toContain("To review a branch, pull request or diff, for any reason");
  expect(body).toContain("timber skills get review");
});

// Agent hosts cut long descriptions in their skill listing, so the review trigger
// must come first, or agents asked for a review never see that this skill covers it.
test("the stub's description leads with the review trigger and keeps every earlier trigger", () => {
  const description = /^description: (.*)$/mu.exec(stubMarkdown)![1]!;
  const firstSentence = description.slice(0, description.indexOf(". ") + 1);
  for (const part of ["branch, pull request or diff", "Timber review report"]) expect(firstSentence).toContain(part);
  expect(firstSentence).not.toMatch(/worktree/iu);
  expect(description.indexOf("reviewing any branch")).toBeLessThan(description.search(/worktree/iu));
  // 405 is the length of the 0.5.3 description: the reordered one may not grow.
  expect(description.length).toBeLessThanOrEqual(405);
  for (const trigger of [
    "orchestration",
    "timber crew",
    "Git worktrees",
    "the Timber CLI",
    "git worktree add",
    "starting work on a branch or tracker issue in its own folder",
    "opening an existing branch",
    "reading a repository's worktrees",
    "reviewing any branch, pull request or diff",
    "writing, publishing or applying a Timber review report",
    "Timber is installed",
    ".timber.toml",
  ]) expect(description).toContain(trigger);
});

interface Home { root: string; repo: string; env: NodeJS.ProcessEnv }

async function withHome(run: (home: Home) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "timber skills ")));
  try {
    const repo = join(root, "repo");
    await mkdir(repo);
    await run({ root, repo, env: { HOME: root } });
  } finally { await rm(root, { recursive: true, force: true }); }
}

function harness(home: Home, overrides: Partial<SkillsDependencies> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const context: CommandContext = { cwd: home.repo, io: { stdout: text => { out.push(text); }, stderr: text => { err.push(text); } } };
  const dependencies: SkillsDependencies = {
    env: home.env, platform: process.platform, uid: process.getuid?.(),
    worktreeRoot: async () => home.repo, ...overrides,
  };
  return {
    out, err, context, dependencies,
    reset: () => { out.length = 0; err.length = 0; },
    status: async (options: { local?: boolean } = {}) => {
      const lines: string[] = [];
      await runSkillsStatus({ ...options, json: true }, { ...context, io: { stdout: text => { lines.push(text); }, stderr: () => {} } }, dependencies);
      return JSON.parse(lines.join("")) as { scope: string; root: string; targets: { id: string; path: string; detected: boolean; state: string; installed: boolean; current: boolean }[] };
    },
  };
}

const sharedFile = (root: string) => join(root, ".agents", "skills", "timber", "SKILL.md");
const claudeFile = (root: string) => join(root, ".claude", "skills", "timber", "SKILL.md");

async function exists(path: string): Promise<boolean> {
  try { await stat(path); return true; } catch { return false; }
}

test("get prints the shipped guide; an unknown topic exits non-zero and names the topics", () => {
  const home = { root: "", repo: tmpdir(), env: {} };
  const { out, err, context } = harness(home);
  expect(runSkillsGet("timber", {}, context)).toBe(0);
  expect(out.join("")).toStartWith("# Timber guide for coding agents");
  out.length = 0;
  expect(runSkillsGet("timber", { json: true }, context)).toBe(0);
  const json = JSON.parse(out.join(""));
  expect(json).toMatchObject({ schemaVersion: 1, topic: "timber" });
  expect(json.markdown).toContain("TIMBER_APP_HANDOFF");
  expect(runSkillsGet("nope", {}, context)).toBe(1);
  expect(err.join("")).toContain("Unknown topic nope. Topics: timber, review.");
  out.length = 0;
  expect(runSkillsList({ json: true }, context)).toBe(0);
  expect(JSON.parse(out.join("")).topics.map((topic: { name: string }) => topic.name)).toEqual(["timber", "review"]);
});

function guide(topic: string, env: NodeJS.ProcessEnv = {}, options: { json?: boolean } = {}): string {
  const { out, context } = harness({ root: "", repo: tmpdir(), env: {} });
  expect(runSkillsGet(topic, options, context, env)).toBe(0);
  return out.join("");
}

const reviewsModes = {
  on: "- Write every review of a branch or pull request as a Timber review: follow this guide and write `review.json`, even when the person did not ask for one, unless they say otherwise. A diff that is not committed on a branch cannot be a Timber review: review it the usual way.\n",
  off: "- Review the usual way. Follow this guide only when the person asks for a Timber review, or to publish or apply one; otherwise ignore the rest of this guide.\n",
  unset: "- Follow this guide when the person asks for a Timber review, or to publish or apply one. For any other review, review the usual way and ignore the rest of this guide; when done, offer to turn the review into a Timber review that teammates can read in the Timber app, and follow this guide if they agree.\n",
};
const publishModes = {
  auto: "- When you write a Timber review, publish it without asking, unless the person says otherwise: in step 6, show the person the verdict and one line per finding, then publish. The Secrets section still applies.\n",
  ask: "- When you write a Timber review, show the person the verdict and one line per finding, and publish only when they agree.\n",
};
const lead = "Set for this session by the Timber app or the environment, through `TIMBER_AGENT_REVIEWS` and `TIMBER_REVIEW_PUBLISH`:\n\n";
const title = "# Timber review guide for coding agents\n";
const reviewsValues: [string | undefined, keyof typeof reviewsModes][] = [
  ["on", "on"], ["off", "off"], [undefined, "unset"],
  ["", "unset"], ["ON", "unset"], ["On", "unset"], [" on", "unset"], ["on ", "unset"], ["1", "unset"], ["true", "unset"], ["auto", "unset"],
];
const publishValues: [string | undefined, keyof typeof publishModes][] = [
  ["auto", "auto"], ["ask", "ask"], [undefined, "ask"],
  ["", "ask"], ["AUTO", "ask"], [" auto", "ask"], ["1", "ask"], ["true", "ask"], ["on", "ask"],
];

function modeEnv(reviews: string | undefined, publish: string | undefined): NodeJS.ProcessEnv {
  return { ...(reviews === undefined ? {} : { TIMBER_AGENT_REVIEWS: reviews }), ...(publish === undefined ? {} : { TIMBER_REVIEW_PUBLISH: publish }) };
}

test("the review guide's Mode section follows TIMBER_AGENT_REVIEWS and TIMBER_REVIEW_PUBLISH; other values count as unset", () => {
  const unmoded = skillTopics.find(topic => topic.name === "review")!.markdown;
  for (const [reviews, reviewsMode] of reviewsValues) {
    for (const [publish, publishMode] of publishValues) {
      const mode = `## Mode\n\n${lead}${reviewsModes[reviewsMode]}${publishModes[publishMode]}`;
      const text = guide("review", modeEnv(reviews, publish));
      expect(text).toBe(`${title}\n${mode}${unmoded.slice(title.length)}`);
      expect(JSON.parse(guide("review", modeEnv(reviews, publish), { json: true })).markdown).toBe(text);
      expect(text).not.toContain("\u2014");
    }
  }
});

test("with both variables unset, the review guide is the shipped guide plus the Mode section with the offer", () => {
  const text = guide("review");
  expect(text).toStartWith(`${title}\n## Mode\n\n${lead}${reviewsModes.unset}${publishModes.ask}\nA Timber review is`);
  expect(text.replace(`\n## Mode\n\n${lead}${reviewsModes.unset}${publishModes.ask}`, "")).toBe(skillTopics.find(topic => topic.name === "review")!.markdown);
  expect(text).toContain("offer to turn the review into a Timber review");
  expect(guide("timber", modeEnv("on", "auto"))).toBe(guide("timber"));
});

test("the review guide covers writing, publishing and applying a review", () => {
  const text = guide("review");
  expect(text).toStartWith("# Timber review guide for coding agents");
  for (const part of ["timber ls --json", "git merge-base", "timber review publish --file", "--shot", "--round <n>",
    "timber review show", "timber review sync", "timber review decisions --json", "fix`, `leave` or `other`", "orphaned",
    "Set it\n  whenever a deduction comes from a finding", "should add up to 100 minus\n  `value`", "### Later rounds", "Leave out each earlier finding that is fixed", "reuse its slug"]) {
    expect(text).toContain(part);
  }
  expect(guide("timber")).toContain("timber skills get review");
});

test("the review guide's example is the documented example, and Timber accepts it", async () => {
  const blocks = [...guide("review").matchAll(/^```json\n([\s\S]*?)^```$/gmu)].map(match => match[1]!);
  expect(blocks).toHaveLength(1);
  const documented = await readFile(new URL("../docs/review/example-review.json", import.meta.url), "utf8");
  expect(JSON.parse(blocks[0]!)).toEqual(JSON.parse(documented));
  expect(parseReview(blocks[0]!).version).toBe(1);
});

test("the guide says who may run each crew command, and that add needs a newer app", () => {
  const text = guide("timber");
  expect(text).toContain("| `ask`, `add` | any session |");
  expect(text).toContain("| `propose`, `delegate`, `wait`, `send`, `status`, `land` | the orchestrator only |");
  expect(text.replace(/\s+/gu, " ")).toContain("`add` needs a Timber app version that answers it");
  expect(text.replace(/\s+/gu, " ")).toContain("run the identical command again, with the file unchanged");
  expect(text.replace(/\s+/gu, " ")).toContain("tell the person that reason, with what to press, before you run it again");
  expect(text.replace(/\s+/gu, " ")).toContain("not that it is approved, pushed or merged: the person still approves it in the app");
  expect(text.replace(/\s+/gu, " ")).toContain("`land` needs a Timber app version that answers it");
});

// The app parses this file (parsePlanFile in timber-app) and cannot be imported here: check its shape.
test("the guide's plan example keeps the app's plan format", () => {
  const [block] = [...guide("timber").matchAll(/^```json\n([\s\S]*?)^```$/gmu)].map(match => match[1]!);
  const plan = JSON.parse(block!) as { goal: string; tasks: Record<string, unknown>[] };
  expect(plan.goal.length).toBeLessThanOrEqual(4000);
  const kinds = plan.tasks.map(task => {
    expect(String(task.title).length).toBeLessThanOrEqual(200);
    expect(String(task.brief).length).toBeLessThanOrEqual(4000);
    const named = ["issue", "newIssue", "branch"].filter(key => key in task);
    expect(named).toHaveLength(1);
    if (typeof task.issue === "string") expect(task.issue).toMatch(/^(?:GH-[1-9][0-9]*|(?:linear|jira):[A-Z]+-[1-9][0-9]*)$/u);
    return named[0];
  });
  expect(kinds).toEqual(["issue", "newIssue", "branch"]);
});

test("the shipped guides and stub have no em dashes", () => {
  for (const text of [guide("timber"), guide("review"), stubMarkdown]) expect(text).not.toContain("\u2014");
});

test("the guide covers new and open, selectors, --no-setup, workflows, the app handoff and JSON output", () => {
  const { out, context } = harness({ root: "", repo: tmpdir(), env: {} });
  runSkillsGet("timber", {}, context);
  const guide = out.join("");
  for (const text of ["timber new", "timber open", "git worktree add", "github:<number>", "--no-setup", "--workflow",
    "TIMBER_APP_HANDOFF", "timber ls --json", "--result-file", "timber <command> --help"]) {
    expect(guide).toContain(text);
  }
});

test("install writes the shared stub and each detected agent's, then a rerun changes nothing", async () => {
  await withHome(async home => {
    await mkdir(join(home.root, ".claude"));
    const h = harness(home);
    expect(await runSkillsInstall({}, h.context, h.dependencies)).toBe(0);
    expect(h.out.join("")).toBe(`Wrote ${sharedFile(home.root)}\nWrote ${claudeFile(home.root)}\n`);
    expect(await readFile(sharedFile(home.root), "utf8")).toBe(stubMarkdown);
    expect(await readFile(claudeFile(home.root), "utf8")).toBe(stubMarkdown);
    const before = (await stat(sharedFile(home.root))).mtimeMs;
    h.reset();
    expect(await runSkillsInstall({}, h.context, h.dependencies)).toBe(0);
    expect(h.out.join("")).toBe(`Up to date: ${sharedFile(home.root)}\nUp to date: ${claudeFile(home.root)}\n`);
    expect((await stat(sharedFile(home.root))).mtimeMs).toBe(before);
    expect(await readdir(join(home.root, ".agents", "skills", "timber"))).toEqual(["SKILL.md"]);
  });
});

test("install skips agents that are not set up, unless named with --agent", async () => {
  await withHome(async home => {
    const h = harness(home);
    await runSkillsInstall({}, h.context, h.dependencies);
    expect(h.out.join("")).toBe(`Wrote ${sharedFile(home.root)}\n`);
    expect((await h.status()).targets.map(target => [target.id, target.detected, target.state]))
      .toEqual([["shared", true, "current"], ["claude", false, "missing"]]);
    h.reset();
    await runSkillsInstall({ agent: ["claude"] }, h.context, h.dependencies);
    expect(h.out.join("")).toContain(`Wrote ${claudeFile(home.root)}`);
    await expect(runSkillsInstall({ agent: ["nobody"] }, h.context, h.dependencies)).rejects.toThrow("Unknown agent nobody. Agents: claude,");
  });
});

test("CLAUDE_CONFIG_DIR moves Claude Code's folder and counts as detection", async () => {
  await withHome(async home => {
    const claudeHome = join(home.root, "elsewhere");
    await mkdir(claudeHome);
    const h = harness({ ...home, env: { ...home.env, CLAUDE_CONFIG_DIR: claudeHome } });
    await runSkillsInstall({}, h.context, h.dependencies);
    expect(await exists(join(claudeHome, "skills", "timber", "SKILL.md"))).toBe(true);
    expect(await exists(claudeFile(home.root))).toBe(false);
  });
});

test("an edited stub is left alone and reported, and replaced with --force", async () => {
  await withHome(async home => {
    const h = harness(home);
    await runSkillsInstall({}, h.context, h.dependencies);
    await writeFile(sharedFile(home.root), stubMarkdown + "My own note.\n");
    h.reset();
    expect(await runSkillsInstall({}, h.context, h.dependencies)).toBe(0);
    expect(h.out.join("")).toBe("");
    expect(h.err.join("")).toContain(`Left alone: ${sharedFile(home.root)} was edited or is not Timber's stub. Rerun with --force to replace it.`);
    expect(await readFile(sharedFile(home.root), "utf8")).toContain("My own note.");
    expect((await h.status()).targets[0]).toMatchObject({ state: "modified", installed: true, current: false });
    h.reset();
    expect(await runSkillsInstall({ force: true }, h.context, h.dependencies)).toBe(0);
    expect(await readFile(sharedFile(home.root), "utf8")).toBe(stubMarkdown);
  });
});

test("a 0.5.3 stub edited by hand to put the review trigger first stays modified", async () => {
  await withHome(async home => {
    const old = await readFile(new URL("./fixtures/skills/stub-0.5.3.md", import.meta.url), "utf8");
    const edited = old.replace("description: Create, open", "description: Review any branch, pull request or diff. Create, open");
    expect(edited).not.toBe(old);
    await mkdir(join(home.root, ".agents", "skills", "timber"), { recursive: true });
    await writeFile(sharedFile(home.root), edited);
    const [shared] = skillTargets("global", home.root, { platform: process.platform, env: home.env });
    expect(await stubState(shared!, process.getuid?.())).toBe("modified");
    const h = harness(home);
    await runSkillsInstall({}, h.context, h.dependencies);
    expect(await readFile(sharedFile(home.root), "utf8")).toBe(edited);
  });
});

test("a stub checked out with CRLF line endings is still current", async () => {
  await withHome(async home => {
    await mkdir(join(home.root, ".agents", "skills", "timber"), { recursive: true });
    await writeFile(sharedFile(home.root), stubMarkdown.replace(/\n/gu, "\r\n"));
    expect((await harness(home).status()).targets[0]!.state).toBe("current");
  });
});

test.skipIf(process.platform === "win32")("a symlinked stub is never written or removed, even with --force", async () => {
  await withHome(async home => {
    const elsewhere = join(home.root, "elsewhere.md");
    await writeFile(elsewhere, "mine\n");
    await mkdir(join(home.root, ".agents", "skills", "timber"), { recursive: true });
    await symlink(elsewhere, sharedFile(home.root));
    const h = harness(home);
    expect((await h.status()).targets[0]!.state).toBe("modified");
    expect(await runSkillsInstall({ force: true }, h.context, h.dependencies)).toBe(1);
    expect(await runSkillsRemove({ force: true }, h.context, h.dependencies)).toBe(1);
    expect(h.err.join("")).toContain("is not a plain file");
    expect(await readFile(elsewhere, "utf8")).toBe("mine\n");
  });
});

test.skipIf(process.platform === "win32")("a symlinked skills folder above timber/ is followed", async () => {
  await withHome(async home => {
    const dotfiles = join(home.root, "dotfiles-skills");
    await mkdir(dotfiles);
    await mkdir(join(home.root, ".agents"));
    await symlink(dotfiles, join(home.root, ".agents", "skills"));
    const h = harness(home);
    await runSkillsInstall({}, h.context, h.dependencies);
    expect(await readFile(join(dotfiles, "timber", "SKILL.md"), "utf8")).toBe(stubMarkdown);
  });
});

test.skipIf(process.platform === "win32")("a symlinked timber folder is refused, and the other targets are still handled", async () => {
  await withHome(async home => {
    await mkdir(join(home.root, ".claude"));
    const elsewhere = join(home.root, "elsewhere");
    await mkdir(elsewhere);
    await mkdir(join(home.root, ".agents", "skills"), { recursive: true });
    await symlink(elsewhere, join(home.root, ".agents", "skills", "timber"));
    const h = harness(home);
    expect(await runSkillsInstall({ force: true }, h.context, h.dependencies)).toBe(1);
    expect(h.err.join("")).toContain("Refusing to change the Timber skill: ");
    expect(h.err.join("")).toContain("is not a plain folder");
    expect(h.out.join("")).toBe(`Wrote ${claudeFile(home.root)}\n`);
    expect(await readdir(elsewhere)).toEqual([]);
    h.reset();
    expect(await runSkillsRemove({ force: true }, h.context, h.dependencies)).toBe(1);
    expect(h.out.join("")).toBe(`Removed ${claudeFile(home.root)}\n`);
  });
});

test.skipIf(process.getuid === undefined)("a stub of another user is never replaced", async () => {
  await withHome(async home => {
    const h = harness(home);
    await runSkillsInstall({}, h.context, h.dependencies);
    const other = harness(home, { uid: process.getuid!() + 1 });
    expect((await other.status()).targets[0]!.state).toBe("modified");
    expect(await runSkillsInstall({ force: true }, other.context, other.dependencies)).toBe(1);
    expect(other.err.join("")).toContain("belongs to another user");
  });
});

test("an unedited stub from an earlier Timber is outdated, and install replaces it", async () => {
  await withHome(async home => {
    const old = "---\nname: timber\ndescription: old\n---\n";
    await mkdir(join(home.root, ".agents", "skills", "timber"), { recursive: true });
    await writeFile(sharedFile(home.root), old);
    const [shared] = skillTargets("global", home.root, { platform: process.platform, env: home.env });
    expect(await stubState(shared!, process.getuid?.(), [stubDigest(old)])).toBe("outdated");
    expect(await stubState(shared!, process.getuid?.())).toBe("modified");
  });
});

test.each(["stub-0.5.0.md", "stub-0.5.1.md", "stub-0.5.3.md", "stub-0.5.8.md"])("the stub an earlier Timber installed (%s) is outdated, and install replaces it", async fixture => {
  await withHome(async home => {
    const old = await readFile(new URL(`./fixtures/skills/${fixture}`, import.meta.url), "utf8");
    await mkdir(join(home.root, ".agents", "skills", "timber"), { recursive: true });
    await writeFile(sharedFile(home.root), old);
    const [shared] = skillTargets("global", home.root, { platform: process.platform, env: home.env });
    expect(await stubState(shared!, process.getuid?.())).toBe("outdated");
    const h = harness(home);
    expect(await runSkillsInstall({}, h.context, h.dependencies)).toBe(0);
    expect(h.out.join("")).toContain(`Wrote ${sharedFile(home.root)}`);
    expect(await readFile(sharedFile(home.root), "utf8")).toBe(stubMarkdown);
  });
});

test("status and list print one line per entry", async () => {
  await withHome(async home => {
    const h = harness(home);
    await runSkillsInstall({}, h.context, h.dependencies);
    h.reset();
    expect(await runSkillsStatus({}, h.context, h.dependencies)).toBe(0);
    expect(h.out.join("")).toBe(`shared  current  ${sharedFile(home.root)}\nclaude  missing (agent not found)  ${claudeFile(home.root)}\n`);
    h.reset();
    runSkillsList({}, h.context);
    expect(h.out.join("")).toBe("timber  When and how to use timber new, open and ls from a coding agent\n"
      + "review  How to review a branch, pull request or diff, publish a report with timber review, and apply decisions\n");
  });
});

test("remove deletes only Timber's stub; other skills, other files and edited stubs stay", async () => {
  await withHome(async home => {
    await mkdir(join(home.root, ".claude"));
    const other = join(home.root, ".agents", "skills", "other", "SKILL.md");
    await mkdir(join(home.root, ".agents", "skills", "other"), { recursive: true });
    await writeFile(other, "other\n");
    const h = harness(home);
    await runSkillsInstall({}, h.context, h.dependencies);
    const note = join(home.root, ".claude", "skills", "timber", "notes.md");
    await writeFile(note, "keep\n");
    h.reset();
    expect(await runSkillsRemove({}, h.context, h.dependencies)).toBe(0);
    expect(h.out.join("")).toBe(`Removed ${sharedFile(home.root)}\nRemoved ${claudeFile(home.root)}\n`);
    expect(await exists(join(home.root, ".agents", "skills", "timber"))).toBe(false);
    expect(await readFile(other, "utf8")).toBe("other\n");
    expect(await readFile(note, "utf8")).toBe("keep\n");
    expect((await h.status()).targets.every(target => target.state === "missing")).toBe(true);

    await runSkillsInstall({}, h.context, h.dependencies);
    await writeFile(sharedFile(home.root), "edited\n");
    h.reset();
    expect(await runSkillsRemove({}, h.context, h.dependencies)).toBe(1);
    expect(h.err.join("")).toContain("Rerun with --force to remove it.");
    expect(await readFile(sharedFile(home.root), "utf8")).toBe("edited\n");
    expect(await exists(claudeFile(home.root))).toBe(false);
    expect(await runSkillsRemove({ force: true }, h.context, h.dependencies)).toBe(0);
    expect(await exists(sharedFile(home.root))).toBe(false);
    h.reset();
    expect(await runSkillsRemove({}, h.context, h.dependencies)).toBe(0);
    expect(h.out.join("")).toBe("No Timber skill is installed here.\n");
  });
});

test("--local installs under the worktree, adds Grok Build's folder when named, and asks to commit", async () => {
  await withHome(async home => {
    const h = harness(home);
    expect(await runSkillsInstall({ local: true, agent: ["grok", "claude"] }, h.context, h.dependencies)).toBe(0);
    expect(h.out.join("")).toBe([
      `Wrote ${sharedFile(home.repo)}`, `Wrote ${claudeFile(home.repo)}`,
      `Wrote ${join(home.repo, ".grok", "skills", "timber", "SKILL.md")}`,
      "Commit these files so every worktree and teammate gets the skill; until then they are untracked and timber done keeps the worktree.", "",
    ].join("\n"));
    expect(await exists(sharedFile(home.root))).toBe(false);
    const status = await h.status({ local: true });
    h.reset();
    expect(await runSkillsRemove({ local: true }, h.context, h.dependencies)).toBe(0);
    expect(h.out.join("").split("\n").filter(Boolean)).toHaveLength(3);
    expect(await exists(join(home.repo, ".agents", "skills", "timber"))).toBe(false);
    expect(status).toMatchObject({ scope: "local", root: home.repo });
    expect(status.targets.map(target => target.id)).toEqual(["shared", "claude", "grok"]);
    await expect(runSkillsInstall({ local: true, global: true }, h.context, h.dependencies)).rejects.toThrow("Use only one of --global or --local.");
    const outside = harness(home, { worktreeRoot: async () => { throw new Error("not a repository"); } });
    await expect(runSkillsStatus({ local: true }, outside.context, outside.dependencies)).rejects.toThrow("--local needs a Git repository");
  });
});

test("targets resolve Linux, macOS and Windows paths", () => {
  const files = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv, scope: "global" | "local" = "global", root?: string) =>
    skillTargets(scope, root ?? (platform === "win32" ? env.USERPROFILE! : env.HOME!), { platform, env }).map(target => [target.id, target.file, target.marker]);
  expect(files("linux", { HOME: "/home/me" })).toEqual([
    ["shared", "/home/me/.agents/skills/timber/SKILL.md", null],
    ["claude", "/home/me/.claude/skills/timber/SKILL.md", "/home/me/.claude"],
  ]);
  expect(files("darwin", { HOME: "/Users/me", CLAUDE_CONFIG_DIR: "/Users/me/cfg" })).toEqual([
    ["shared", "/Users/me/.agents/skills/timber/SKILL.md", null],
    ["claude", "/Users/me/cfg/skills/timber/SKILL.md", "/Users/me/cfg"],
  ]);
  // A relative CLAUDE_CONFIG_DIR is ignored, as relative XDG paths are.
  expect(files("darwin", { HOME: "/Users/me", CLAUDE_CONFIG_DIR: "cfg" })[1]![1]).toBe("/Users/me/.claude/skills/timber/SKILL.md");
  // Agents on Windows find home through USERPROFILE, even when HOME is set.
  expect(files("win32", { USERPROFILE: "C:\\Users\\me", HOME: "H:\\" })[0]![1]).toBe("C:\\Users\\me\\.agents\\skills\\timber\\SKILL.md");
  expect(files("win32", { USERPROFILE: "C:\\Users\\me" })).toEqual([
    ["shared", "C:\\Users\\me\\.agents\\skills\\timber\\SKILL.md", null],
    ["claude", "C:\\Users\\me\\.claude\\skills\\timber\\SKILL.md", "C:\\Users\\me\\.claude"],
  ]);
  expect(files("win32", { USERPROFILE: "C:\\Users\\me" }, "local", "D:\\work\\repo")).toEqual([
    ["shared", "D:\\work\\repo\\.agents\\skills\\timber\\SKILL.md", null],
    ["claude", "D:\\work\\repo\\.claude\\skills\\timber\\SKILL.md", "C:\\Users\\me\\.claude"],
    ["grok", "D:\\work\\repo\\.grok\\skills\\timber\\SKILL.md", "C:\\Users\\me\\.grok"],
  ]);
});
