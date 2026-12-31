import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppHandoff, type AppHandoffRecord, resolveAppHandoff } from "../src/app-handoff";
import { runCli, placeholderHandlers } from "../src/cli";
import { createNewHandler } from "../src/commands/new";
import { createOpenHandler } from "../src/commands/open";
import { createServiceDouble, repositoryFixture, worktreeFixture } from "./helpers/services";
import type { RepositoryConfig } from "../src/types";

const repository = repositoryFixture();
const worktree = worktreeFixture({ path: "/repo linked", isPrimary: false, branch: "feature" });
const config: RepositoryConfig = {
  baseBranch: null, remote: null, worktreeDir: null, editor: null,
  agent: { command: "codex", args: [], enabled: true },
};

const withHook: RepositoryConfig = { ...config, hooks: { postCreate: ["setup"] } };

async function invoke(command: "new" | "open", handoff: AppHandoff | undefined,
  { flags = [] as string[], existing = false, loaded = config, editorFails = false } = {}) {
  const calls: string[] = [];
  let stdout = "", stderr = "";
  const services = createServiceDouble({
    discoverRepository: async () => repository,
    loadConfig: async () => loaded,
    resolveBase: async () => ({ ref: "refs/heads/main", commit: "a".repeat(40), source: "fallback" }),
    resolveOpenTarget: async () => ({ kind: "found", value: existing ? { kind: "worktree", worktree }
      : { kind: "branch", branch: { kind: "local", name: "feature", ref: "refs/heads/feature", upstream: null } } }),
    createWorktree: async () => { calls.push("create"); return worktree; },
    runSetup: async () => { calls.push("setup"); },
    launchEditor: async () => {
      calls.push("editor");
      return editorFails ? { kind: "failed", message: "Editor failed.", retryCommand: "timber open --editor -- '/repo linked'" } : { kind: "skipped" };
    },
    launchAgent: async () => { calls.push("agent"); return { kind: "exited", exitCode: 0, signal: null }; },
  });
  const exitCode = await runCli([command, "feature", ...(editorFails ? [] : ["--no-editor"]), ...flags], {
    context: { cwd: "/repo", interactive: true, ...(handoff ? { appHandoff: handoff } : {}),
      io: { stdout: value => { stdout += value; }, stderr: value => { stderr += value; } } },
    handlers: { ...placeholderHandlers, new: createNewHandler(services), open: createOpenHandler(services) },
  });
  return { exitCode, stdout, stderr, calls };
}

function recorder(setupInApp = false) {
  const records: AppHandoffRecord[] = [];
  return { records, handoff: { setupInApp, handOff: async (record: AppHandoffRecord) => { records.push(record); } } };
}

test("the IDE contract workflow example matches a new handoff", async () => {
  const doc = await Bun.file(new URL("../docs/ide-contract.md", import.meta.url)).text();
  const section = doc.slice(doc.indexOf("## Handing off from app terminals"));
  const example = JSON.parse(section.replaceAll("\r\n", "\n").match(/```json\n([\s\S]*?)\n```/u)![1]!);
  const { handoff, records } = recorder();
  const loaded = { ...config, workflows: { web: { postCreate: [] } } };
  expect((await invoke("new", handoff, { loaded, flags: ["-w", "web"] })).exitCode).toBe(0);
  example.repository.primaryWorktreeRoot = repository.primaryWorktreeRoot;
  example.worktree.path = worktree.path;
  expect(records).toEqual([example]);
});

for (const command of ["new", "open"] as const) {
  test(`${command} in the app runs setup and the editor here, then hands off instead of starting the agent`, async () => {
    const { records, handoff } = recorder();
    const result = await invoke(command, handoff, { loaded: withHook });
    expect(result.exitCode).toBe(0);
    expect(result.calls).toEqual(["create", "setup", "editor"]);
    expect(records).toEqual([{ schemaVersion: 1, command, repository: { primaryWorktreeRoot: repository.primaryWorktreeRoot },
      worktree: { path: worktree.path, branch: "feature" }, agent: true }]);
  });

  test(`${command} keeps the worktree and starts no agent here when the handoff cannot be written`, async () => {
    const failing = { setupInApp: false, handOff: async () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); } };
    const result = await invoke(command, failing);
    expect(result.exitCode).toBe(1);
    expect(result.calls).not.toContain("agent");
    expect(result.stderr).toContain("Could not hand the worktree to the Timber app (ENOSPC). Workspace retained at /repo linked.");
    expect(result.stderr).toContain("timber open --agent --no-editor -- '/repo linked'");
  });

  test(`${command} in an app that runs setup skips setup here and records it for the app`, async () => {
    const { records, handoff } = recorder(true);
    const result = await invoke(command, handoff, { loaded: withHook });
    expect(result.exitCode).toBe(0);
    expect(result.calls).toEqual(["create", "editor"]);
    expect(records).toEqual([{ schemaVersion: 1, command, repository: { primaryWorktreeRoot: repository.primaryWorktreeRoot },
      worktree: { path: worktree.path, branch: "feature" }, agent: true, setup: { skipped: true, workflow: null } }]);
    expect(result.stdout).toContain("Opening /repo linked in the Timber app with its agent.\nSetup will run in the Timber app.\n");
    expect(result.stdout).not.toContain("Setup skipped");
  });

  test(`${command} records the workflow whose scripts it left to the app`, async () => {
    const { records, handoff } = recorder(true);
    const loaded: RepositoryConfig = { ...config, workflows: { web: { postCreate: ["web setup"] } } };
    const result = await invoke(command, handoff, { loaded, flags: ["--workflow", "web"] });
    expect(result.exitCode).toBe(0);
    expect(result.calls).toEqual(["create", "editor"]);
    expect(records.map(record => record.setup)).toEqual([{ skipped: true, workflow: "web" }]);
    expect(records.map(record => record.workflow)).toEqual(["web"]);
  });

  test(`${command} in an app that runs setup records no setup with --no-setup or with no scripts`, async () => {
    for (const [flags, loaded] of [[["--no-setup"], withHook], [[], config]] as const) {
      const { records, handoff } = recorder(true);
      const result = await invoke(command, handoff, { loaded, flags: [...flags] });
      expect(result.calls).toEqual(["create", "editor"]);
      expect(records).toHaveLength(1);
      expect(records[0]).not.toHaveProperty("setup");
      expect(result.stdout).not.toContain("Setup will run in the Timber app");
    }
  });

  test(`${command} names the setup it left to the app when the handoff cannot be written`, async () => {
    const failing = { setupInApp: true, handOff: async () => { throw new Error("gone"); } };
    const loaded: RepositoryConfig = { ...withHook, workflows: { web: { postCreate: [] } } };
    const result = await invoke(command, failing, { loaded, flags: ["--workflow", "web"] });
    expect(result.exitCode).toBe(1);
    expect(result.calls).toEqual(["create", "editor"]);
    expect(result.stderr).toContain("Workspace retained at /repo linked. Start the agent with: timber open --agent --no-editor -- '/repo linked'\nSetup has not run. Run it with: timber open --setup --workflow web -- '/repo linked'\n");
  });

  test(`${command} names the setup it left to the app when the editor fails`, async () => {
    const { records, handoff } = recorder(true);
    const result = await invoke(command, handoff, { loaded: withHook, editorFails: true });
    expect(result.calls).toEqual(["create", "editor"]);
    expect(records).toEqual([]);
    expect(result.stderr).toContain("Retry with: timber open --editor -- '/repo linked'\nSetup has not run. Run it with: timber open --setup -- '/repo linked'\n");
  });
}

test("an app that does not run setup gets setup here and no setup field", async () => {
  const { records, handoff } = recorder(false);
  await invoke("new", handoff, { loaded: withHook });
  expect(records).toHaveLength(1);
  expect(records[0]).not.toHaveProperty("setup");
});

test("open --setup of an existing worktree in an app that runs setup runs it here and writes nothing", async () => {
  const { records, handoff } = recorder(true);
  const result = await invoke("open", handoff, { existing: true, loaded: withHook, flags: ["--setup"] });
  expect(result.calls).toEqual(["setup", "editor", "agent"]);
  expect(records).toEqual([]);
});

test("open of an existing worktree in the app starts the agent here and writes nothing", async () => {
  const { records, handoff } = recorder();
  const result = await invoke("open", handoff, { existing: true });
  expect(result.calls.at(-1)).toBe("agent");
  expect(records).toEqual([]);
});

test("without an agent the handoff asks the app for a shell", async () => {
  const { records, handoff } = recorder();
  await invoke("new", handoff, { flags: ["--no-agent"] });
  expect(records.map(record => record.agent)).toEqual([false]);
});

test("resolveAppHandoff is off without the variable or an interactive terminal", async () => {
  const directory = await mkdtemp(join(tmpdir(), "timber handoff "));
  try {
    let warned = "";
    const io = { stderr: (text: string) => { warned += text; } };
    expect(await resolveAppHandoff({ value: undefined, setup: "1", interactive: true, uid: undefined }, io)).toBeNull();
    expect(await resolveAppHandoff({ value: "", setup: "1", interactive: true, uid: undefined }, io)).toBeNull();
    expect(await resolveAppHandoff({ value: directory, setup: "1", interactive: false, uid: undefined }, io)).toBeNull();
    expect(warned).toBe("");
    expect(await resolveAppHandoff({ value: directory, setup: undefined, interactive: true, uid: undefined }, io)).not.toBeNull();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("resolveAppHandoff leaves setup to the app only when the setup variable is exactly 1", async () => {
  const directory = await mkdtemp(join(tmpdir(), "timber handoff "));
  try {
    const io = { stderr() {} };
    const setupInApp = async (setup: string | undefined) =>
      (await resolveAppHandoff({ value: directory, setup, interactive: true, uid: undefined }, io))?.setupInApp;
    expect(await setupInApp("1")).toBe(true);
    for (const value of [undefined, "", "0", "true", " 1"]) expect(await setupInApp(value)).toBe(false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("new that opens an existing remote branch hands off through open, and keeps a failed handoff's exit status", async () => {
  const commit = "a".repeat(40);
  for (const failing of [false, true]) {
    const { records, handoff } = recorder(true);
    const calls: string[] = [];
    const used = failing ? { setupInApp: true, handOff: async () => { throw new Error("gone"); } } : handoff;
    const loaded: RepositoryConfig = { ...withHook, workflows: { web: { postCreate: [] } } };
    const open = createOpenHandler(createServiceDouble({
      discoverRepository: async () => repository, loadConfig: async () => loaded,
      runSetup: async () => { calls.push("setup"); },
      resolveOpenTarget: async () => ({ kind: "found", value: { kind: "branch", branch: { kind: "local", name: "feature", ref: "refs/heads/feature", upstream: null } } }),
      createWorktree: async () => worktree, launchEditor: async () => ({ kind: "skipped" }),
      launchAgent: async () => { calls.push("agent"); return { kind: "exited", exitCode: 0, signal: null }; },
    }));
    const handler = createNewHandler({
      ...createServiceDouble({
        discoverRepository: async () => repository, loadConfig: async () => loaded,
        resolveBase: async () => ({ ref: "refs/heads/main", commit, source: "fallback" }),
        inspectNewBranchCollision: async (_repository, name) => ({ name, local: null,
          remotes: [{ remote: "origin", cached: commit, live: { kind: "present", commit }, selectorSafe: true }] }),
        createWorktree: async () => { calls.push("create"); throw new Error("must not create"); },
      }),
      openExisting: open,
    });
    let stderr = "";
    const status = await handler("feature", { editor: false, workflow: "web" }, { cwd: "/repo", interactive: true, appHandoff: used,
      choose: async () => "origin", io: { stdout() {}, stderr: text => { stderr += text; } } });
    expect(calls).toEqual([]);
    if (failing) {
      expect(status).toBe(1);
      expect(stderr).toContain("Could not hand the worktree to the Timber app");
      expect(stderr).toContain("Setup has not run. Run it with: timber open --setup --workflow web -- '/repo linked'");
    } else {
      expect(status).toBe(0);
      expect(records.map(record => [record.command, record.setup])).toEqual([["open", { skipped: true, workflow: "web" }]]);
    }
  }
});
