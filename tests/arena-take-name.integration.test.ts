import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { withArena, type ArenaFixture } from "./helpers/arena";
import { git } from "./helpers/git";
import { createArenaPickHandler } from "../src/commands/arena-pick";
import { readArena, readArenaPick, openArenaForPick, validateArenaAttempt } from "../src/arena/storage";
import type { ArenaAttemptRecord } from "../src/arena/types";
import { summarizeArenaAttempt, inspectArenaRemoval } from "../src/arena/summary";
import { archiveArenaAttempt } from "../src/arena/archive";
import { planArenaRename, renameArenaBranch, moveArenaWorktree } from "../src/arena/rename";
import { readAppArenaList } from "../src/app-arena/read";
import { discoverRepository } from "../src/git/repository";
import { cleanupWorktree } from "../src/git/cleanup";
import { clearBaseAssociation, readBaseAssociation, relocateBaseAssociation } from "../src/git/base-metadata";
import { readIssueLink, relocateIssueLink, writeIssueLink } from "../src/git/issue-link";
import type { ArenaPickReport } from "../src/arena/report";
import type { CommandContext } from "../src/services";
import type { ArenaPickServices } from "../src/arena/services";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));

function harness(f: ArenaFixture, overrides: Partial<ArenaPickServices> = {}) {
  let stdout = "", stderr = "", report: ArenaPickReport | undefined;
  const context: CommandContext = { cwd: f.primary,
    io: { stdout(s) { stdout += s; }, stderr(s) { stderr += s; } } };
  const services: ArenaPickServices = { discoverRepository, loadConfig: async () => ({ ...f.config, baseBranch: "trunk" }),
    readArena, readArenaPick, openArenaForPick, validateArenaAttempt, summarizeArenaAttempt, inspectArenaRemoval,
    archiveArenaAttempt, cleanupWorktree, planArenaRename, renameArenaBranch, moveArenaWorktree, relocateBaseAssociation, relocateIssueLink,
    ...overrides };
  // Only the reporter calls arena pick makes; the report is read live, as the result file does.
  const machine = { async repository() {}, cancelled() {}, arenaPick(r: ArenaPickReport) { report = r; } } as unknown as CommandContext["machine"];
  const reported: CommandContext = { ...context, machine: machine! };
  return { run: createArenaPickHandler(services), context: reported, plain: context,
    output: () => stdout + stderr, report: () => report };
}

/** The folder `timber new demo` plans with the default worktree directory. */
const destination = (f: ArenaFixture) => join(`${f.primary}-worktrees`, "demo");
/** The base the winner has saved, read at the arena's folder after it took the name. */
const savedBase = async (f: ArenaFixture, winner: ArenaAttemptRecord) => readBaseAssociation(f.repository,
  await validateArenaAttempt(f.repository, f.manifest, winner, { branch: "demo", path: destination(f) }));
const trunkBase = { kind: "assigned", ref: "refs/heads/trunk" } as const;
const issue = { tracker: "jira", key: "ABU-1148", url: "https://example.atlassian.net/browse/ABU-1148" } as const;
/** The issue link the winner has saved, read at the arena's folder after it took the name. */
const savedLink = async (f: ArenaFixture, winner: ArenaAttemptRecord) => readIssueLink(f.repository,
  await validateArenaAttempt(f.repository, f.manifest, winner, { branch: "demo", path: destination(f) }));
/** As arena new does for a ticket arena: the attempt links its issue. */
const linkAttempt = async (f: ArenaFixture, attempt: ArenaAttemptRecord) =>
  writeIssueLink(f.repository, await validateArenaAttempt(f.repository, f.manifest, attempt), issue);
const commit = (cwd: string) => git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "attempt work");

/** Everything the winner holds that a move must keep. */
async function snapshot(path: string) {
  return {
    head: await git(path, "rev-parse", "HEAD"),
    status: await git(path, "status", "--porcelain=v1", "--ignored"),
    staged: await git(path, "diff", "--cached"),
    tracked: await readFile(join(path, "tracked.txt"), "utf8"),
    untracked: await readFile(join(path, "new.txt"), "utf8"),
    ignored: await readFile(join(path, ".env"), "utf8"),
    stash: await git(path, "stash", "list", "--format=%H"),
    gitDir: await git(path, "rev-parse", "--absolute-git-dir"),
  };
}

async function prepareWinner(f: ArenaFixture) {
  const winner = f.manifest.attempts[0]!;
  await writeFile(join(winner.path, "stashed.txt"), "stashed\n");
  await git(winner.path, "add", "stashed.txt");
  await git(winner.path, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "stash", "push", "-q", "-m", "kept stash");
  await writeFile(join(winner.path, "tracked.txt"), "committed\n"); await git(winner.path, "add", "."); await commit(winner.path);
  await writeFile(join(winner.path, "tracked.txt"), "modified\n");
  await writeFile(join(winner.path, "staged.txt"), "staged\n"); await git(winner.path, "add", "staged.txt");
  await writeFile(join(winner.path, "new.txt"), "untracked\n");
  await writeFile(join(winner.path, ".env"), "ignored\n");
  await git(f.primary, "config", `branch.${winner.branch}.description`, "winner notes");
  await linkAttempt(f, winner);
  return winner;
}

test("take-name leaves one worktree on the arena's branch, in its folder, with every kind of work intact", async () => {
  await withArena(async f => {
    const [, loser] = f.manifest.attempts;
    const winner = await prepareWinner(f);
    await writeFile(join(loser!.path, "loser.txt"), "loser work\n");
    const before = await snapshot(winner.path);
    const manifest = await readFile(f.manifestPath);
    const h = harness(f);
    expect(await h.run("demo", { winner: winner.label, takeName: true }, h.context)).toBe(0);

    const to = destination(f);
    expect(existsSync(winner.path)).toBe(false); expect(existsSync(loser!.path)).toBe(false);
    expect(await snapshot(to)).toEqual(before);
    expect(await git(to, "branch", "--show-current")).toBe("demo");
    expect(await git(f.primary, "config", "branch.demo.description")).toBe("winner notes");
    expect((await git(f.primary, "worktree", "list", "--porcelain")).split("\n").filter(l => l.startsWith("worktree "))).toEqual([
      `worktree ${f.primary}`, `worktree ${to}`]);
    expect((await inspectArenaRemoval(f.repository, winner)).branch).toBe("absent");
    expect(await git(f.primary, "show", `refs/timber/arena/demo/${loser!.label}:loser.txt`)).toBe("loser work");
    expect(await readFile(f.manifestPath)).toEqual(manifest);
    expect(h.report()!.rename).toEqual({ fromBranch: winner.branch, toBranch: "demo", fromPath: winner.path, toPath: to });
    expect(h.report()!.renameReason).toBeNull();
    expect(h.output()).toContain(`Winner ${winner.label}: demo at ${to}`);
    expect((await readArenaPick(f.repository, "demo", f.manifest))!.rename).toMatchObject({ toPath: to, done: true });
    expect(await savedBase(f, winner)).toEqual(trunkBase);
    expect(await savedLink(f, winner)).toEqual({ kind: "linked", ...issue });

    // Readers follow the winner to its new branch and folder.
    const inspect = harness(f);
    expect(await inspect.run("demo", { inspect: true }, inspect.plain)).toBe(0);
    expect(inspect.output()).toContain(`git -C '${to}' diff`);
    expect(inspect.output()).toContain("1 commit");
    let json = "";
    expect(await inspect.run("demo", { inspect: true, json: true }, { ...inspect.plain, io: { stdout(s) { json += s; }, stderr() {} } })).toBe(0);
    expect(JSON.parse(json).attempts[0]).toMatchObject({ branch: "demo", path: to, removed: false, state: "picked", comparison: { commits: 1 } });
    const list = await readAppArenaList(f.primary, { discoverRepository });
    expect(list.arenas[0]!.attempts[0]).toMatchObject({ branch: "demo", path: to, state: "picked", git: "ok" });
    expect(list.arenas[0]!.attempts[1]).toMatchObject({ git: "missing", state: "archived" });

    // Rerunning a finished rename changes nothing.
    const refs = await git(f.primary, "show-ref"), pick = await readFile(join(dirname(f.manifestPath), "pick.json"));
    const again = harness(f);
    expect(await again.run("demo", { winner: winner.label, takeName: true }, again.context)).toBe(0);
    expect(await git(f.primary, "show-ref")).toBe(refs);
    expect(await readFile(join(dirname(f.manifestPath), "pick.json"))).toEqual(pick);
    expect(await snapshot(to)).toEqual(before);
    expect(again.report()!.rename).toMatchObject({ toBranch: "demo", toPath: to });
    expect(again.output()).toContain("already took the arena's name");
    // A plain rerun and another winner both see the renamed winner.
    expect(await again.run("demo", { winner: winner.label }, again.context)).toBe(0);
    await expect(again.run("demo", { winner: loser!.label }, again.context)).rejects.toThrow("already took the arena's name");
  });
});

for (const conflict of ["local branch", "remote branch", "folder"] as const)
test(`an existing ${conflict} named for the arena stops take-name before anything changes`, async () => {
  await withArena(async f => {
    const [winner, loser] = f.manifest.attempts;
    if (conflict === "local branch") await git(f.primary, "branch", "demo", "trunk");
    if (conflict === "remote branch") {
      await git(f.primary, "remote", "add", "origin", f.directory);
      await git(f.primary, "update-ref", "refs/remotes/origin/demo", "trunk");
    }
    if (conflict === "folder") await mkdir(destination(f));
    const refs = await git(f.primary, "show-ref");
    const h = harness(f);
    await expect(h.run("demo", { winner: winner!.label, takeName: true }, h.context))
      .rejects.toThrow(conflict === "remote branch" ? "origin/demo" : conflict === "folder" ? "already exists" : "demo already exists");
    expect(await git(f.primary, "show-ref")).toBe(refs);
    expect(existsSync(winner!.path)).toBe(true); expect(existsSync(loser!.path)).toBe(true);
    expect(existsSync(join(dirname(f.manifestPath), "pick.json"))).toBe(false);
  });
});

test("with an attempt kept the winner is not renamed, says why, exits nonzero, and a rerun finishes", async () => {
  await withArena(async f => {
    const [winner, blocked, eligible] = f.manifest.attempts;
    await writeFile(join(blocked!.path, ".env"), "keep\n");
    const h = harness(f);
    expect(await h.run("demo", { winner: winner!.label, keepIgnored: true, takeName: true }, h.context)).toBe(1);
    expect(existsSync(winner!.path)).toBe(true); expect(existsSync(blocked!.path)).toBe(true);
    expect(existsSync(eligible!.path)).toBe(false); expect(existsSync(destination(f))).toBe(false);
    expect(await git(winner!.path, "branch", "--show-current")).toBe(winner!.branch);
    expect(h.output()).toContain(`${winner!.label} keeps its branch and folder: another attempt is still kept`);
    expect(h.output()).toContain("'--keep-ignored' '--take-name'");
    expect(h.report()!.rename).toBeNull();
    expect(h.report()!.renameReason).toContain("another attempt is still kept");
    await unlink(join(blocked!.path, ".env"));
    const again = harness(f);
    expect(await again.run("demo", { winner: winner!.label, keepIgnored: true, takeName: true }, again.context)).toBe(0);
    expect(existsSync(blocked!.path)).toBe(false);
    expect(await git(destination(f), "branch", "--show-current")).toBe("demo");
  }, undefined, [{ kind: "harness", harness: "manual", model: null, count: 3 }]);
});

for (const stop of ["after branch rename", "after move"] as const)
test(`a pick interrupted ${stop} is finished by rerunning`, async () => {
  await withArena(async f => {
    const winner = await prepareWinner(f);
    const before = await snapshot(winner.path);
    const crash = stop === "after branch rename"
      ? { renameArenaBranch: async (...args: Parameters<typeof renameArenaBranch>) => { await renameArenaBranch(...args); throw new Error("killed"); } }
      : { moveArenaWorktree: async (...args: Parameters<typeof moveArenaWorktree>) => { await moveArenaWorktree(...args); throw new Error("killed"); } };
    const h = harness(f, crash);
    expect(await h.run("demo", { winner: winner.label, takeName: true }, h.context)).toBe(1);
    expect(h.report()!.rename).toBeNull();
    expect((await readArenaPick(f.repository, "demo", f.manifest))!.rename).toMatchObject({ done: false });
    // The unfinished winner is shown where Git has it, not as removed.
    const inspect = harness(f);
    expect(await inspect.run("demo", { inspect: true }, inspect.plain)).toBe(0);
    expect(inspect.output()).toContain(`git -C '${stop === "after move" ? destination(f) : winner.path}' diff`);
    const again = harness(f);
    expect(await again.run("demo", { winner: winner.label, takeName: true }, again.context)).toBe(0);
    const to = destination(f);
    expect(await snapshot(to)).toEqual(before);
    expect(await git(to, "branch", "--show-current")).toBe("demo");
    expect(again.report()!.rename).toMatchObject({ toPath: to });
    expect((await readArenaPick(f.repository, "demo", f.manifest))!.rename).toMatchObject({ done: true });
    expect(await savedBase(f, winner)).toEqual(trunkBase);
    expect(await savedLink(f, winner)).toEqual({ kind: "linked", ...issue });
    const list = await readAppArenaList(f.primary, { discoverRepository });
    expect(list.arenas[0]!.attempts[0]).toMatchObject({ branch: "demo", path: to, git: "ok" });
  });
});

test("a base that cannot follow the move leaves the rename done, exits nonzero, and a rerun without take-name moves it", async () => {
  await withArena(async f => {
    const [winner] = f.manifest.attempts;
    const h = harness(f, { relocateBaseAssociation: async () => { throw new Error("base metadata refused"); } });
    expect(await h.run("demo", { winner: winner!.label, takeName: true }, h.context)).toBe(1);
    expect(await git(destination(f), "branch", "--show-current")).toBe("demo");
    expect(h.report()!.rename).toMatchObject({ toBranch: "demo", toPath: destination(f) });
    expect(h.report()!.renameReason).toBeNull();
    expect(h.output()).toContain(`${winner!.label}'s saved base was not moved to its new folder: base metadata refused`);
    expect(h.output()).not.toContain("keeps its branch and folder");
    expect(await savedBase(f, winner!)).toEqual({ kind: "invalid", reason: "stale" });
    const again = harness(f);
    expect(await again.run("demo", { winner: winner!.label }, again.context)).toBe(0);
    expect(await savedBase(f, winner!)).toEqual(trunkBase);
  });
});

test("a winner with no saved base or link, from an arena made before they were saved, takes the name", async () => {
  await withArena(async f => {
    const [winner] = f.manifest.attempts;
    await clearBaseAssociation(f.repository, await validateArenaAttempt(f.repository, f.manifest, winner!));
    const h = harness(f);
    expect(await h.run("demo", { winner: winner!.label, takeName: true }, h.context)).toBe(0);
    expect(await savedBase(f, winner!)).toEqual({ kind: "unassigned" });
    expect(await savedLink(f, winner!)).toEqual({ kind: "none" });
  });
});

test("an issue link that cannot follow the move leaves the rename and base done, exits nonzero, and a rerun moves it", async () => {
  await withArena(async f => {
    const [winner] = f.manifest.attempts;
    await linkAttempt(f, winner!);
    const h = harness(f, { relocateIssueLink: async () => { throw new Error("link metadata refused"); } });
    expect(await h.run("demo", { winner: winner!.label, takeName: true }, h.context)).toBe(1);
    expect(await git(destination(f), "branch", "--show-current")).toBe("demo");
    expect(h.output()).toContain(`${winner!.label}'s issue link was not moved to its new folder: link metadata refused`);
    expect(await savedBase(f, winner!)).toEqual(trunkBase);
    expect(await savedLink(f, winner!)).toEqual({ kind: "invalid", reason: "stale" });
    const again = harness(f);
    expect(await again.run("demo", { winner: winner!.label, takeName: true }, again.context)).toBe(0);
    expect(await savedLink(f, winner!)).toEqual({ kind: "linked", ...issue });
  });
});

test("a move that fails puts the branch name back and leaves the winner usable", async () => {
  await withArena(async f => {
    const [winner] = f.manifest.attempts;
    const h = harness(f, { moveArenaWorktree: async () => { throw new Error("move refused"); } });
    expect(await h.run("demo", { winner: winner!.label, takeName: true }, h.context)).toBe(1);
    expect(await git(winner!.path, "branch", "--show-current")).toBe(winner!.branch);
    expect((await inspectArenaRemoval(f.repository, { branch: "demo", path: destination(f) })).branch).toBe("absent");
    expect((await readArenaPick(f.repository, "demo", f.manifest))!.rename).toBeUndefined();
    expect(h.output()).toContain("move refused");
    expect(h.report()!.renameReason).toContain("move refused");
    const again = harness(f);
    expect(await again.run("demo", { winner: winner!.label, takeName: true }, again.context)).toBe(0);
    expect(await git(destination(f), "branch", "--show-current")).toBe("demo");
  });
});

test("without take-name the report has no rename and nothing is renamed", async () => {
  await withArena(async f => {
    const [winner] = f.manifest.attempts;
    const h = harness(f);
    expect(await h.run("demo", { winner: winner!.label }, h.context)).toBe(0);
    expect(h.report()).toMatchObject({ rename: null, renameReason: null });
    expect(await git(winner!.path, "branch", "--show-current")).toBe(winner!.branch);
    expect(existsSync(destination(f))).toBe(false);
    expect(h.output()).not.toContain("--take-name");
  });
});

test("arena pick --take-name --result-file reports the rename through the real CLI", async () => {
  await withArena(async f => {
    const [winner] = f.manifest.attempts;
    await writeFile(join(f.primary, ".timber.toml"), "base_branch = 'trunk'\n");
    const result = join(f.directory, "pick.json");
    const run = await execa(process.execPath, ["--no-env-file", entry, "arena", "pick", "demo", "--winner", winner!.label, "--take-name",
      "--result-file", result], { cwd: f.primary, env: { CI: "1" }, reject: false, stdin: "ignore" });
    expect(run.exitCode).toBe(0);
    const record = JSON.parse(await readFile(result, "utf8"));
    expect(record).toMatchObject({ command: "arena-pick", outcome: "succeeded" });
    expect(record.arenaPick.rename).toEqual({ fromBranch: winner!.branch, toBranch: "demo", fromPath: winner!.path, toPath: destination(f) });
    expect(record.arenaPick.renameReason).toBeNull();
  });
});

test("the CLI passes --take-name to arena pick", async () => {
  const { placeholderHandlers, runCli } = await import("../src/cli");
  let received: unknown;
  const context = { cwd: "/repo", io: { stdout(_s: string) {}, stderr(_s: string) {} } };
  const handlers = { ...placeholderHandlers, arenaPick: async (...args: unknown[]) => { received = args; return 0; } };
  expect(await runCli(["arena", "pick", "demo", "--winner", "manual-1", "--take-name"], { context, handlers })).toBe(0);
  expect(received).toEqual(["demo", { winner: "manual-1", takeName: true }, context]);
  const help = await execa(process.execPath, [entry, "arena", "pick", "--help"]);
  expect(help.stdout).toContain("--take-name");
  expect(help.stdout).toContain("reopen them in the new folder");
});
