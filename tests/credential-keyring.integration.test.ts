import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { withRepository } from "./helpers/git";

const fixture = fileURLToPath(new URL("./fixtures/keyring-cli.ts", import.meta.url));
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

async function linearFile(directory: string, content: object): Promise<string> {
  const credentials = join(directory, "config/timber/credentials");
  await mkdir(credentials, { recursive: true, mode: 0o700 });
  const path = join(credentials, "linear.json");
  await writeFile(path, JSON.stringify(content), { mode: 0o600 });
  return path;
}

/** The child gets a stand-in keyring from the fixture; the unreachable bus is a second guard. */
const cli = (cwd: string, directory: string, args: string[], extra: Record<string, string> = {}) =>
  execa(process.execPath, ["--no-env-file", fixture, ...args], { cwd, reject: false, timeout: 30_000, stdin: "ignore", env: {
    HOME: directory, XDG_CONFIG_HOME: join(directory, "config"), XDG_STATE_HOME: join(directory, "state"),
    CI: "", SSH_CONNECTION: "", SSH_TTY: "", TIMBER_KEYRING: "", LINEAR_API_KEY: undefined,
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent/timber-test", ...extra,
  } });

test.skipIf(process.platform === "win32")("a keyring that never answers ends with full output instead of hanging", async () => {
  await withRepository(async (primary, directory) => {
    await linearFile(directory, { version: 3, entries: [{ label: "default", keyring: "00000000-0000-4000-8000-000000000001" }], associations: [] });
    const result = await cli(primary, directory, ["__app-config", "check", "linear", "--scope", "global"], { TEST_KEYRING: "silent" });
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).diagnostic).toContain("account linear:00000000-0000-4000-8000-000000000001");
  });
});

test.skipIf(process.platform === "win32")("a plain login has moved before a setup hook starts", async () => {
  await withRepository(async (primary, directory) => {
    const path = await linearFile(directory, { version: 1, token: "SYNTHETIC_PLAIN_KEY" });
    const captured = join(directory, "seen by hook");
    await writeFile(join(primary, ".timber.toml"),
      `base_branch = "trunk"\n[hooks]\npost_create = ${JSON.stringify([`cat ${quote(path)} > ${quote(captured)}`])}\n`);
    const result = await cli(primary, directory, ["new", "linear:TIM-7", "--no-agent", "--no-editor"]);
    expect(result.exitCode).toBe(0);
    expect(await readFile(captured, "utf8")).toContain('"keyring"');
    expect(await readFile(captured, "utf8")).not.toContain("SYNTHETIC");
    expect(result.stdout + result.stderr).not.toContain("SYNTHETIC");
  });
});

test.skipIf(process.platform === "win32")("output larger than a pipe reaches a slow reader before a stalled keyring ends the run", async () => {
  await withRepository(async (primary, directory) => {
    await linearFile(directory, { version: 3, entries: [{ label: "default", keyring: "00000000-0000-4000-8000-000000000001" }], associations: [] });
    // The reader starts late, so the pipe is full when the command is done.
    const result = await execa("sh", ["-c", '"$0" --no-env-file "$1" __app-config check linear --scope global | { sleep 2; cat; }',
      process.execPath, fixture], { cwd: primary, timeout: 30_000, stdin: "ignore", env: {
      HOME: directory, XDG_CONFIG_HOME: join(directory, "config"), XDG_STATE_HOME: join(directory, "state"),
      CI: "", SSH_CONNECTION: "", SSH_TTY: "", TIMBER_KEYRING: "", LINEAR_API_KEY: undefined,
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent/timber-test", TEST_KEYRING: "silent", TEST_FILL: "1000000",
    } });
    const [filler, json] = result.stdout.split("\n");
    expect(filler).toHaveLength(1_000_000);
    expect(JSON.parse(json!).ok).toBe(false);
  });
});
