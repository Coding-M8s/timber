import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));

/** Run the real CLI without a terminal and answer its one request with these reply fields. */
async function answered(command: string, argv: string[], reply: Record<string, unknown>,
  check: (request: Record<string, unknown>) => void = () => {}) {
  const root = await mkdtemp(join(tmpdir(), "timber crew cli "));
  try {
    const folder = join(root, "app");
    await mkdir(folder, { mode: 0o700 });
    await chmod(folder, 0o700);
    await writeFile(join(folder, "app"), JSON.stringify({ schemaVersion: 1, session: "s1", commands: [command] }));
    await writeFile(join(root, "question.md"), "Ship it?\n");
    const running = execa(process.execPath, [entry, "crew", command, ...argv], {
      cwd: root, env: { TIMBER_APP_CREW: folder }, stdin: "ignore", timeout: 30_000, reject: false,
    });
    let name: string | undefined;
    for (let attempt = 0; name === undefined; attempt++) {
      if (attempt === 500) throw new Error(`No request arrived: ${(await running).stderr}`);
      await Bun.sleep(20);
      name = (await readdir(folder)).find(file => file.endsWith(".request.json"));
    }
    const request = JSON.parse(await readFile(join(folder, name), "utf8"));
    check(request);
    const { id } = request;
    await writeFile(join(folder, ".reply.tmp"), JSON.stringify({ schemaVersion: 1, id, outcome: "answered", ...reply }));
    await rename(join(folder, ".reply.tmp"), join(folder, `${id}.reply.json`));
    return await running;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test.skipIf(process.platform === "win32")("crew ask without a terminal prints only the app's answer on stdout", async () => {
  const result = await answered("ask", ["question.md"], { from: "person", text: "Ship it." });
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe("Ship it.");
  expect(result.stderr).toBe("Answered by the person in the Timber app.");

  const outside = await execa(process.execPath, [entry, "crew", "ask", "question.md"], { reject: false });
  expect(outside.exitCode).toBe(4);
  expect(outside.stderr).toStartWith("error: timber crew works only in a terminal of the Timber app.");
  expect(outside.stdout).toBe("");
});

test.skipIf(process.platform === "win32")("crew add without a file sends no text and prints only the decision", async () => {
  const result = await answered("add", ["GH-12"], { decision: "approved", text: "" }, request => {
    expect(request).toMatchObject({ command: "add", worker: "GH-12" });
    expect(request).not.toHaveProperty("text");
  });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ decision: "approved", text: "" });
  expect(result.stderr).toBe("");
});

test.skipIf(process.platform === "win32")("crew land names its workers and prints only how the landing ended", async () => {
  const landing = { result: "ready", branch: "landing/2026-12-29", landed: ["GH-12", "GH-14"], setAside: [], text: "It passed." };
  const result = await answered("land", ["GH-14", "GH-12"], landing, request => {
    expect(request).toMatchObject({ command: "land", workers: ["GH-12", "GH-14"] });
  });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(landing);
  expect(result.stderr).toBe("");
});

test.skipIf(process.platform === "win32")("crew status --json without a terminal prints only the status on stdout", async () => {
  const status = { schemaVersion: 1, workers: [], queue: [], pullRequests: [], checks: [], limits: [] };
  const result = await answered("status", ["--json"], { status });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(status);
  expect(result.stderr).toBe("");
});
