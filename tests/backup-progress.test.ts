import { expect, test } from "bun:test";
import { backupProgressFor, terminalProgress } from "../src/backup/progress";
import { createBackupCreateHandler } from "../src/commands/backup";
import type { BackupCreateOptions } from "../src/backup/service";
import { runMachineCommand } from "../src/machine";
import type { CommandContext } from "../src/services";
import { createServiceDouble, repositoryFixture } from "./helpers/services";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const total = { entries: 8169, bytes: 283 * 1024 ** 2 };

function recorder() {
  let time = 0;
  const written: string[] = [];
  const progress = terminalProgress(text => { written.push(text); }, () => time);
  return { progress, written, at: (ms: number) => { time = ms; } };
}

test("a quick backup draws nothing and clears nothing", () => {
  const { progress, written, at } = recorder();
  progress.update("Copying", { entries: 1, bytes: 10 }, total);
  at(900);
  progress.update("Verifying", { entries: 8169, bytes: total.bytes }, total);
  progress.clear();
  expect(written).toEqual([]);
});

test("a slow backup redraws one counted line in place at a modest rate, then clears it", () => {
  const { progress, written, at } = recorder();
  at(5000);
  progress.update("Copying", { entries: 0, bytes: 0 }, total);
  at(6000);
  progress.update("Copying", { entries: 1234, bytes: 45 * 1024 ** 2 }, total);
  at(6100);
  progress.update("Copying", { entries: 1300, bytes: 46 * 1024 ** 2 }, total);
  at(6250);
  progress.update("Verifying", { entries: 10, bytes: 1024 }, total);
  progress.clear();
  expect(written).toEqual([
    "\rCopying 1234 of 8169 entries, 45.0 MiB of 283.0 MiB\u001b[K",
    "\rVerifying 10 of 8169 entries, 1.0 KiB of 283.0 MiB\u001b[K",
    "\r\u001b[K",
  ]);
  // Short enough not to wrap in a narrow terminal pane, and names no file.
  for (const line of written) expect(line.length).toBeLessThan(70);
});

test("a line wider than the terminal is not drawn, so no redraw leaves a wrapped row behind", () => {
  let width = 40;
  let time = 0;
  const written: string[] = [];
  const progress = terminalProgress(text => { written.push(text); }, () => time, () => width);
  progress.update("Copying", { entries: 0, bytes: 0 }, total);
  time = 2000;
  progress.update("Copying", { entries: 1, bytes: 1 }, total);
  expect(written).toEqual([]);
  width = 80;
  time = 2100;
  progress.update("Copying", { entries: 2, bytes: 2 }, total);
  expect(written).toEqual(["\rCopying 2 of 8169 entries, 2 B of 283.0 MiB\u001b[K"]);
});

test("progress is drawn only for a person at a terminal that can erase a line", () => {
  const io = { stdout: () => {}, stderr: () => {} };
  const run = (overrides: Partial<CommandContext>, env: NodeJS.ProcessEnv = { TERM: "xterm-256color" }) =>
    backupProgressFor({ cwd: "/work", io, ...overrides }, env);
  expect(run({ interactive: true })).toBeDefined();
  expect(run({})).toBeUndefined();
  expect(run({ interactive: false })).toBeUndefined();
  expect(run({ interactive: true }, { TERM: "dumb" })).toBeUndefined();
  expect(run({ interactive: true, machine: {} as never })).toBeUndefined();
});

function backupTarget(path: string) {
  return { kind: "worktree" as const, worktree: {
    path, branch: null, head: "a".repeat(40), isPrimary: false, pathExists: true, locked: null, prunable: null,
    status: { kind: "known" as const, modified: [], untracked: [], ignored: [] },
  } };
}

test("backup create passes progress to the service only for an interactive person", async () => {
  const seen: (BackupCreateOptions["progress"])[] = [];
  const services = createServiceDouble({
    discoverRepository: async () => repositoryFixture(),
    loadConfig: async () => ({}) as never,
    resolveOpenTarget: async () => ({ kind: "found", value: backupTarget("/work/a") }),
    createBackup: async (_repository, _selected, _io, options) => { seen.push(options?.progress); return 0; },
  });
  const io = { stdout: () => {}, stderr: () => {} };
  const handler = createBackupCreateHandler(services);
  const previous = process.env.TERM;
  process.env.TERM = "xterm-256color";
  try {
    await handler("/work/a", { cwd: "/work", io, interactive: true });
    await handler("/work/a", { cwd: "/work", io, interactive: false });
    const directory = await mkdtemp(join(tmpdir(), "timber progress "));
    try {
      const real = createBackupCreateHandler({ ...services, discoverRepository: async () => ({ ...repositoryFixture(), commonGitDir: directory }) });
      await runMachineCommand("backup-create", { cwd: "/work", io, interactive: true },
        machine => real("/work/a", machine, { keep: false }), join(directory, "create.json"));
    } finally { await rm(directory, { recursive: true, force: true }); }
  } finally {
    if (previous === undefined) delete process.env.TERM; else process.env.TERM = previous;
  }
  expect(seen.map(progress => progress !== undefined)).toEqual([true, false, false]);
});
