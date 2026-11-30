import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { writeBaseAssociation } from "../src/git/base-metadata";
import { writeIssueLink } from "../src/git/issue-link";
import { discoverRepository } from "../src/git/repository";
import { listWorktreeInventory, uninspectedWorktree } from "../src/git/worktrees";
import { git, withRepository } from "./helpers/git";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
type Event = { event: string; sid: string; time: string; argv?: string[] };
type Run = { args: string[]; start: number; exit: number };

/** Every Git process Timber itself started, from its trace2 start and exit times. */
function topLevelRuns(events: readonly Event[]): Run[] {
  const runs = new Map<string, Partial<Run>>();
  for (const event of events) {
    // Git's own children carry their parent's sid followed by a slash.
    if (event.sid.includes("/")) continue;
    const run = runs.get(event.sid) ?? {};
    if (event.event === "start") Object.assign(run, { args: event.argv!.slice(1), start: Date.parse(event.time) });
    if (event.event === "exit") run.exit = Date.parse(event.time);
    runs.set(event.sid, run);
  }
  return [...runs.values()].filter((run): run is Run => run.args !== undefined && run.exit !== undefined);
}

/**
 * Serial rounds: a round is a run of overlapping Git processes, and the next round
 * starts with a process that starts after every earlier one has exited. The test makes
 * each Git process slow, so processes started together overlap however far apart the
 * platform starts them, and only a process that waited for another starts a new round.
 */
function serialRounds(runs: readonly Run[]): number {
  let rounds = 0;
  let lastExit = -Infinity;
  for (const run of [...runs].sort((a, b) => a.start - b.start)) {
    if (run.start >= lastExit) rounds++;
    lastExit = Math.max(lastExit, run.exit);
  }
  return rounds;
}

test("ls --json reads Git in at most four serial rounds and lists worktrees once", async () => {
  await withRepository(async (primary, directory) => {
    const first = join(directory, "first");
    const second = join(directory, "second");
    await git(primary, "worktree", "add", "-b", "GH-1-first", first);
    await git(primary, "worktree", "add", "-b", "GH-2-second", second);
    await git(primary, "remote", "add", "origin", join(directory, "origin.git"));
    await git(primary, "update-ref", "refs/remotes/origin/trunk", "HEAD");
    await git(primary, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    const repository = await discoverRepository(primary);
    const trees = (await listWorktreeInventory(repository)).map(uninspectedWorktree);
    for (const tree of trees.filter(tree => !tree.isPrimary)) {
      await writeBaseAssociation(repository, tree, "refs/remotes/origin/trunk");
      await writeIssueLink(repository, tree, { tracker: "github", key: "1",
        url: "https://github.com/octo/repo/issues/1" });
    }

    // Every Git process parses the repository config, so a large included file makes each
    // one take long enough that a spawn gap cannot be mistaken for a wait.
    const slow = join(directory, "slow.gitconfig");
    await writeFile(slow, `[timber-test]\n${Array.from({ length: 50_000 }, (_, i) => `\tkey${i} = value\n`).join("")}`);
    await git(primary, "config", "include.path", slow);
    const trace = join(directory, "trace.jsonl");
    await writeFile(trace, "");
    const result = await execa(process.execPath, ["--no-env-file", entry, "ls", "--json"], {
      cwd: primary, reject: false, env: { CI: "true", GIT_TRACE2_EVENT: trace }, timeout: 90_000,
    });
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const listed = JSON.parse(result.stdout);
    expect(listed.worktrees.map((row: { base: { kind: string } }) => row.base.kind).sort())
      .toEqual(["assigned", "assigned", "unassigned"]);

    const events: Event[] = (await readFile(trace, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const runs = topLevelRuns(events);
    const named = (...prefix: string[]) => runs.filter(run => prefix.every((word, index) => run.args[index] === word));
    expect(named("worktree", "list")).toHaveLength(1);
    expect(named("check-ref-format")).toHaveLength(0);
    expect(runs.filter(run => run.args.includes("status"))).toHaveLength(3);
    expect(serialRounds(runs)).toBeLessThanOrEqual(4);
  });
});
