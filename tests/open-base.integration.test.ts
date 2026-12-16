import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { createOpenHandler } from "../src/commands/open";
import { loadRepositoryConfig } from "../src/config";
import { readBaseAssociation, writeBaseAssociation } from "../src/git/base-metadata";
import { resolveBase } from "../src/git/branches";
import { createWorktree } from "../src/git/create-worktree";
import { resolveOpenTarget } from "../src/git/open-target";
import { discoverRepository } from "../src/git/repository";
import { listWorktrees } from "../src/git/worktrees";
import { runMachineCommand } from "../src/machine";
import { createServiceDouble } from "./helpers/services";
import { git, withRepository } from "./helpers/git";

const services = {
  ...createServiceDouble(), discoverRepository, loadConfig: loadRepositoryConfig,
  createWorktree, resolveOpenTarget, resolveBase, writeBaseAssociation,
  launchEditor: async () => ({ kind: "skipped" as const }),
};

test.each(["unassigned", "refs/heads/trunk"])(
  "open preserves %s base, dirty files, index and refs without prompting", async base => {
    await withRepository(async (primary, directory) => {
      const linked = join(directory, "feature");
      await git(primary, "worktree", "add", "-b", "feature", linked);
      await writeFile(join(linked, "tracked.txt"), "local work\n");
      await writeFile(join(linked, "untracked.txt"), "keep me\n");
      const repository = await discoverRepository(primary);
      const tree = (await listWorktrees(repository)).find(tree => tree.branch === "feature")!;
      if (base !== "unassigned") await writeBaseAssociation(repository, tree, base);
      const association = await readBaseAssociation(repository, tree);
      const refs = await git(primary, "show-ref");
      const inventory = await git(primary, "worktree", "list", "--porcelain");
      const indexPath = join(await git(linked, "rev-parse", "--absolute-git-dir"), "index");
      const index = await readFile(indexPath);
      await createOpenHandler(services)("feature", {}, { cwd: primary, interactive: true,
        io: { stdout: () => {}, stderr: () => {} },
        choose: async () => { throw new Error("Unexpected prompt"); } });
      expect(await readBaseAssociation(repository, tree)).toEqual(association);
      expect(await git(primary, "show-ref")).toBe(refs);
      expect(await git(primary, "worktree", "list", "--porcelain")).toBe(inventory);
      expect(await readFile(indexPath)).toEqual(index);
      expect(await readFile(join(linked, "tracked.txt"), "utf8")).toBe("local work\n");
      expect(await readFile(join(linked, "untracked.txt"), "utf8")).toBe("keep me\n");
    });
  },
);

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const cli = (cwd: string, ...args: string[]) => execa(process.execPath, [entry, ...args], {
  cwd, reject: false, timeout: 30_000, env: { CI: "true" },
});
const quiet = { stdout: () => {}, stderr: () => {} };
const context = (cwd: string) => ({ cwd, interactive: true, io: quiet,
  choose: async (): Promise<never> => { throw new Error("Unexpected prompt"); } });

async function openedTree(primary: string, branch: string) {
  const repository = await discoverRepository(primary);
  const tree = (await listWorktrees(repository)).find(tree => tree.branch === branch);
  return { repository, tree };
}

/** A remote with a dev branch, fetched as origin/dev. */
async function addOriginDev(primary: string, directory: string): Promise<void> {
  const remote = join(directory, "remote.git");
  await git(directory, "init", "--bare", remote);
  await git(primary, "remote", "add", "origin", remote);
  await git(primary, "push", "origin", "trunk:dev");
  await git(primary, "fetch", "origin");
}

test("open materializes an unchecked branch with the default base, and ls shows it", async () => {
  await withRepository(async primary => {
    await git(primary, "branch", "main");
    await git(primary, "branch", "feature");
    const refs = await git(primary, "show-ref");
    let stderr = "";
    await createOpenHandler(services)("feature", {}, { ...context(primary), io: { stdout: () => {}, stderr: text => { stderr += text; } } });
    const { repository, tree } = await openedTree(primary, "feature");
    expect(tree).toBeDefined();
    expect(stderr).toBe("");
    expect(await readBaseAssociation(repository, tree!)).toEqual({ kind: "assigned", ref: "refs/heads/main" });
    expect(await git(primary, "show-ref")).toBe(refs);
    expect(await readFile(join(tree!.path, "tracked.txt"), "utf8")).toBe("original\n");
    const listed = await cli(primary, "ls");
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout.split("\n").find(line => line.includes(tree!.path))).toMatch(/linked\s+feature\s+main\s+/);
  });
});

test("open --base origin/dev saves origin/dev, and the result file reports it", async () => {
  await withRepository(async (primary, directory) => {
    await addOriginDev(primary, directory);
    await git(primary, "branch", "feature");
    const resultFile = join(directory, "open.json");
    const code = await runMachineCommand("open", context(primary),
      machine => createOpenHandler(services)("feature", { base: "origin/dev", editor: false, agent: false }, machine), resultFile);
    expect(code).toBe(0);
    const { repository, tree } = await openedTree(primary, "feature");
    const saved = { kind: "assigned" as const, ref: "refs/remotes/origin/dev" };
    expect(await readBaseAssociation(repository, tree!)).toEqual(saved);
    expect(JSON.parse(await readFile(resultFile, "utf8"))).toMatchObject({ materialized: true, worktree: { branch: "feature", base: saved } });
  });
});

test("timber open --base through the CLI saves the base and reports it in the result file", async () => {
  await withRepository(async (primary, directory) => {
    await addOriginDev(primary, directory);
    await git(primary, "branch", "feature");
    const resultFile = join(directory, "cli-open.json");
    const result = await cli(primary, "open", "feature", "--base", "origin/dev", "--no-editor", "--no-agent", "--result-file", resultFile);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const saved = { kind: "assigned" as const, ref: "refs/remotes/origin/dev" };
    const { repository, tree } = await openedTree(primary, "feature");
    expect(await readBaseAssociation(repository, tree!)).toEqual(saved);
    expect(JSON.parse(await readFile(resultFile, "utf8"))).toMatchObject({ outcome: "succeeded", materialized: true, worktree: { base: saved } });
  });
});

test("open --base accepts a full commit hash", async () => {
  await withRepository(async primary => {
    await git(primary, "branch", "feature");
    const commit = await git(primary, "rev-parse", "HEAD");
    await createOpenHandler(services)("feature", { base: commit }, context(primary));
    const { repository, tree } = await openedTree(primary, "feature");
    expect(await readBaseAssociation(repository, tree!)).toEqual({ kind: "commit", commit });
  });
});

test.each(["missing", "refs/heads/feature"])("open --base %s refuses before creating a worktree", async base => {
  await withRepository(async primary => {
    await git(primary, "branch", "feature");
    const refs = await git(primary, "show-ref");
    const inventory = await git(primary, "worktree", "list", "--porcelain");
    await expect(createOpenHandler(services)("feature", { base }, context(primary))).rejects.toThrow(
      base === "missing" ? "Base branch missing is missing or ambiguous" : "as its own base");
    expect(await git(primary, "worktree", "list", "--porcelain")).toBe(inventory);
    expect(await git(primary, "show-ref")).toBe(refs);
  });
});

test("open --base on an existing worktree refuses, saves nothing and names timber base", async () => {
  await withRepository(async (primary, directory) => {
    const linked = join(directory, "feature");
    await git(primary, "worktree", "add", "-b", "feature", linked);
    const repository = await discoverRepository(primary);
    const tree = (await listWorktrees(repository)).find(tree => tree.branch === "feature")!;
    await expect(createOpenHandler(services)("feature", { base: "trunk" }, context(primary)))
      .rejects.toThrow("Change its base with: timber base --set <ref> -- ");
    expect(await readBaseAssociation(repository, tree)).toEqual({ kind: "unassigned" });
  });
});
