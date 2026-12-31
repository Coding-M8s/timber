import { afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replaceKeyringBackend } from "../../src/platform/keyring";
import { unavailableKeyring } from "./keyring";

// Only `bun run test` starts tests: it picks the files, skips other systems and has a time limit.
// Bun gives a preload no way to tell a full run from a named file, so every plain `bun test` stops.
const markers = process.env.TIMBER_TEST_RUN;
if (!markers) {
  console.error(`Plain "bun test" is off: it would start every test file. Use:
  bun run test                       the tests related to your change
  bun run test tests/done.test.ts    the files you name
See docs/testing.md.`);
  // A parallel run would start a worker for every remaining file. The first worker exits so that Bun
  // prints the message above; the others then stop the run itself.
  if (Number(process.env.BUN_TEST_WORKER_ID ?? process.env.JEST_WORKER_ID ?? 1) > 1) {
    Bun.sleepSync(500);
    try { process.kill(process.ppid); } catch { /* already gone */ }
  }
  process.exit(2);
}
// This file runs once per test file. The marker names the file the runner reports at its time limit.
const marker = join(markers, String(process.pid));
writeFileSync(marker, Bun.main);
afterAll(() => { rmSync(marker, { force: true }); });

// No test may reach the person's keyring: this process gets one that is never there,
// and child processes, which inherit this variable, are told not to call theirs.
replaceKeyringBackend(unavailableKeyring);
process.env.TIMBER_KEYRING = "off";

// Tests and their child CLIs must never consume the developer's machine settings
// or write a real first-use marker. Dedicated scope/hint tests supply their own env.
const root = mkdtempSync(join(tmpdir(), "timber-test-machine-"));
process.env.XDG_CONFIG_HOME = join(root, "config");
process.env.XDG_STATE_HOME = join(root, "state");
process.env.XDG_DATA_HOME = join(root, "data");
// Git must not read the person's own settings: they change what Git prints, and another program can
// lock that file for a moment on Windows. Tests give the author of a commit themselves.
process.env.GIT_CONFIG_GLOBAL = join(root, "gitconfig");
writeFileSync(process.env.GIT_CONFIG_GLOBAL, "");
// Inside a Timber app terminal this names the app's real handoff folder; PTY
// tests running `new` would otherwise hand their worktrees to the live app.
delete process.env.TIMBER_APP_HANDOFF;
delete process.env.TIMBER_APP_HANDOFF_SETUP;
delete process.env.TIMBER_APP_STATUS;
delete process.env.TIMBER_APP_CREW;
mkdirSync(join(root, "state/timber"), { recursive: true });
writeFileSync(join(root, "state/timber/setup-hint-shown"), "1\n");
process.once("exit", () => { rmSync(root, { recursive: true, force: true }); });
