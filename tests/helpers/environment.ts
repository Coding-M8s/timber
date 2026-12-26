import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replaceKeyringBackend } from "../../src/platform/keyring";
import { unavailableKeyring } from "./keyring";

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
// Inside a Timber app terminal this names the app's real handoff folder; PTY
// tests running `new` would otherwise hand their worktrees to the live app.
delete process.env.TIMBER_APP_HANDOFF;
delete process.env.TIMBER_APP_HANDOFF_SETUP;
delete process.env.TIMBER_APP_STATUS;
delete process.env.TIMBER_APP_CREW;
mkdirSync(join(root, "state/timber"), { recursive: true });
writeFileSync(join(root, "state/timber/setup-hint-shown"), "1\n");
process.once("exit", () => { rmSync(root, { recursive: true, force: true }); });
