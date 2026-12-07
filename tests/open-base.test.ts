import { expect, test } from "bun:test";
import { createOpenHandler } from "../src/commands/open";
import type { CommandServices, OpenOptions } from "../src/services";
import type { OpenTarget, ValidatedBase } from "../src/types";
import { createServiceDouble, repositoryFixture, worktreeFixture } from "./helpers/services";

const tree = worktreeFixture({ path: "/linked", branch: "feature", isPrimary: false });
const unexpected = async (): Promise<never> => { throw new Error("Unexpected base work"); };
const config = { baseBranch: null, remote: null, worktreeDir: null, editor: null, agent: null };
const local: OpenTarget = { kind: "branch", branch: { kind: "local", name: "feature", ref: "refs/heads/feature", upstream: null } };
const remote: OpenTarget = { kind: "branch", branch: { kind: "remote", name: "feature", remote: "origin", ref: "refs/remotes/origin/feature" } };
const existing: OpenTarget = { kind: "worktree", worktree: tree };
const validated = (ref: string): ValidatedBase => ({ ref, commit: "a".repeat(40), source: "explicit" });

async function run(target: OpenTarget, options: OpenOptions, overrides: Partial<CommandServices>) {
  const events: string[] = [];
  let stderr = "";
  const services = createServiceDouble({
    discoverRepository: async () => repositoryFixture(),
    loadConfig: async () => config,
    resolveOpenTarget: async () => ({ kind: "found", value: target }),
    createWorktree: async () => { events.push("create"); return tree; },
    writeBaseAssociation: async (_repository, _tree, ref) => { events.push(`write ${ref}`); },
    launchEditor: async () => { events.push("editor"); return { kind: "skipped" }; },
    ...overrides,
  });
  const result = createOpenHandler(services)("feature", options, {
    cwd: "/repo", interactive: true, choose: unexpected,
    io: { stdout: () => {}, stderr: text => { stderr += text; } },
  });
  return { result, events, stderr: () => stderr };
}

test("open of an existing worktree does no base work", async () => {
  const { result, events, stderr } = await run(existing, {},
    { resolveBase: unexpected, readBaseAssociation: unexpected, writeBaseAssociation: unexpected });
  await result;
  expect(events).toEqual(["editor"]);
  expect(stderr()).toBe("");
});

test.each([["local", local], ["remote", remote]] as const)(
  "open saves the default base after creating a %s branch worktree, before setup and launch", async (_kind, target) => {
    const requests: (string | undefined)[] = [];
    const { result, events, stderr } = await run(target, {}, {
      resolveBase: async (_repository, _config, explicit) => {
        requests.push(explicit); return { ...validated("refs/remotes/origin/main"), source: "remote-default" };
      },
    });
    await result;
    expect(requests).toEqual([undefined]);
    expect(events).toEqual(["create", "write refs/remotes/origin/main", "editor"]);
    expect(stderr()).toBe("");
  },
);

test("open --base saves the resolved explicit base", async () => {
  const requests: (string | undefined)[] = [];
  const { result, events } = await run(local, { base: "origin/dev" }, {
    resolveBase: async (_repository, _config, explicit) => { requests.push(explicit); return validated("refs/remotes/origin/dev"); },
  });
  await result;
  expect(requests).toEqual(["origin/dev"]);
  expect(events).toEqual(["create", "write refs/remotes/origin/dev", "editor"]);
});

test("open --base on an existing worktree refuses before any lookup and names timber base", async () => {
  const { result, events } = await run(existing, { base: "origin/dev", issue: "github:4" },
    { resolveBase: unexpected, writeBaseAssociation: unexpected, writeIssueLink: unexpected });
  const error = await result.then(() => null, (failure: Error) => failure);
  expect(error?.message).toContain("--base applies only when timber open creates a worktree");
  expect(error?.message).toContain("nothing was changed");
  expect(error?.message).toContain("timber base --set <ref> -- '/linked'");
  expect(events).toEqual([]);
});

test("an invalid --base refuses before the worktree is created", async () => {
  const { result, events } = await run(local, { base: "nope" }, {
    resolveBase: async () => { throw new Error("Base branch nope is missing or ambiguous. Select an exact branch."); },
  });
  await expect(result).rejects.toThrow("Base branch nope is missing or ambiguous");
  expect(events).toEqual([]);
});

test("--base naming the opened branch itself refuses before the worktree is created", async () => {
  const { result, events } = await run(remote, { base: "refs/heads/feature" },
    { resolveBase: async () => validated("refs/heads/feature") });
  await expect(result).rejects.toThrow("Cannot use the branch feature as its own base; nothing was changed");
  expect(events).toEqual([]);
});

test("a default base that cannot be resolved creates the worktree unassigned with a warning", async () => {
  const { result, events, stderr } = await run(local, {}, {
    resolveBase: async () => { throw new Error("Could not find a base branch. Use --base or configure base_branch."); },
  });
  expect(await result).toBeUndefined();
  expect(events).toEqual(["create", "editor"]);
  expect(stderr()).toBe("warning: No base was saved: Could not find a base branch. Use --base or configure base_branch. Save one with: timber base --set <ref> -- '/linked'\n");
});

test("a default-base failure reason has its terminal controls escaped", async () => {
  const { result, stderr } = await run(local, {}, {
    resolveBase: async () => { throw new Error("Base branch mi\u001b[31mss is missing or ambiguous."); },
  });
  await result;
  expect(stderr()).not.toContain("\u001b");
  expect(stderr()).toContain("Base branch mi\\u001b[31mss is missing or ambiguous");
});

test("a default base that is the opened branch itself is not saved", async () => {
  const { result, events, stderr } = await run(local, {},
    { resolveBase: async () => ({ ...validated("refs/heads/feature"), source: "fallback" }) });
  await result;
  expect(events).toEqual(["create", "editor"]);
  expect(stderr()).toContain("No base was saved: the default base is the branch feature itself.");
});

test("a failed base save retains the created worktree and stops before setup and launch", async () => {
  const { result, events } = await run(local, { base: "origin/dev" }, {
    resolveBase: async () => validated("refs/remotes/origin/dev"),
    writeBaseAssociation: async () => { throw new Error("disk full"); },
  });
  const error = await result.then(() => null, (failure: Error) => failure);
  expect(error?.message).toContain("Could not save the base association; created worktree retained at /linked.");
  expect(error?.message).toContain("Setup and launch have not run.");
  expect(error?.message).toContain("timber base --set 'refs/remotes/origin/dev' -- '/linked'");
  expect(events).toEqual(["create"]);
});
