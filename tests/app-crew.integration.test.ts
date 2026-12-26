import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));

test.skipIf(process.platform === "win32")("crew ask without a terminal prints only the app's answer on stdout", async () => {
  const root = await mkdtemp(join(tmpdir(), "timber crew cli "));
  try {
    const folder = join(root, "app");
    await mkdir(folder, { mode: 0o700 });
    await chmod(folder, 0o700);
    await writeFile(join(folder, "app"), JSON.stringify({ schemaVersion: 1, session: "s1", commands: ["ask"] }));
    await writeFile(join(root, "question.md"), "Ship it?\n");
    const running = execa(process.execPath, [entry, "crew", "ask", "question.md"], {
      cwd: root, env: { TIMBER_APP_CREW: folder }, stdin: "ignore", timeout: 30_000, reject: false,
    });
    let name: string | undefined;
    for (let attempt = 0; name === undefined; attempt++) {
      if (attempt === 500) throw new Error(`No request arrived: ${(await running).stderr}`);
      await Bun.sleep(20);
      name = (await readdir(folder)).find(file => file.endsWith(".request.json"));
    }
    const { id } = JSON.parse(await readFile(join(folder, name), "utf8"));
    await writeFile(join(folder, ".reply.tmp"), JSON.stringify({ schemaVersion: 1, id, outcome: "answered", from: "person", text: "Ship it." }));
    await rename(join(folder, ".reply.tmp"), join(folder, `${id}.reply.json`));
    const result = await running;
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("Ship it.");
    expect(result.stderr).toBe("Answered by the person in the Timber app.");

    const outside = await execa(process.execPath, [entry, "crew", "ask", "question.md"], { cwd: root, reject: false });
    expect(outside.exitCode).toBe(4);
    expect(outside.stderr).toStartWith("error: timber crew works only in a terminal of the Timber app.");
    expect(outside.stdout).toBe("");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
