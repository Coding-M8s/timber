import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { resolveAppHandoff } from "../src/app-handoff";
import { protectNewStorage } from "../src/platform/private-storage";

const windows = test.skipIf(process.platform !== "win32");
const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const icacls = (...args: string[]) => execa("icacls.exe", args, { stdin: "ignore" });

/** A session folder as the contract describes it: only its `crew` parent has an access list of its own. */
async function withSession(run: (session: { root: string; crew: string; folder: string }) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "timber crew windows "));
  try {
    const crew = join(root, "crew");
    await mkdir(crew);
    await protectNewStorage(crew);
    const folder = await mkdtemp(join(crew, "timber-app-crew-"));
    // An elevated session, as on hosted runners, gives new folders to Administrators.
    await icacls(folder, "/setowner", userInfo().username);
    await writeFile(join(folder, "app"), JSON.stringify({ schemaVersion: 1, session: "s1", commands: ["ask"] }));
    await writeFile(join(root, "question.md"), "Ship it?\n");
    await run({ root, crew, folder });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const ask = (root: string, folder: string) => execa(process.execPath, ["--no-env-file", entry, "crew", "ask", "question.md"], {
  cwd: root, env: { TIMBER_APP_CREW: folder }, stdin: "ignore", timeout: 30_000, reject: false,
});

/** The command ends at once, says why, and leaves nothing in the folder. */
async function refused(root: string, folder: string, reason: string) {
  const result = await ask(root, folder);
  expect(result.stderr).toBe(`error: TIMBER_APP_CREW is not a private folder of this user: ${reason}. `
    + "On Windows it must be owned by you, with access only for you, SYSTEM and Administrators.");
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toBe("");
}

windows("crew ask works in a folder that inherits its private parent's access list", async () => {
  await withSession(async ({ root, folder }) => {
    const running = ask(root, folder);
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
    expect(result.stderr).toBe("Answered by the person in the Timber app.");
    expect(result.stdout).toBe("Ship it.");
    expect(result.exitCode).toBe(0);
  });
}, 60_000);

windows("crew ask refuses a folder another account can read or write, and leaves nothing there", async () => {
  for (const right of ["R", "W"]) {
    await withSession(async ({ root, folder }) => {
      await icacls(folder, "/grant", `*S-1-1-0:${right}`);
      await refused(root, folder, "another account has access to it");
      expect(await readdir(folder)).toEqual(["app"]);
    });
  }
}, 60_000);

windows("crew ask refuses a folder that inherits another account's access", async () => {
  await withSession(async ({ root, crew, folder }) => {
    await icacls(crew, "/grant", "*S-1-1-0:(OI)(CI)R");
    await refused(root, folder, "another account has access to it");
    expect(await readdir(folder)).toEqual(["app"]);
  });
}, 60_000);

windows("crew ask refuses a folder of another owner and a junction to a private one", async () => {
  await withSession(async ({ root, folder }) => {
    await refused(root, process.env.SystemRoot ?? "C:\\Windows", "it has another owner");
    const junction = join(root, "junction");
    await symlink(folder, junction, "junction");
    const result = await ask(root, junction);
    expect(result.stderr).toBe("error: TIMBER_APP_CREW is not a folder.");
    expect(result.exitCode).toBe(1);
    expect(await readdir(folder)).toEqual(["app"]);
  });
}, 60_000);

windows("the handoff folder is not held to the crew folder's access rule", async () => {
  await withSession(async ({ folder }) => {
    // The app makes it in the temporary folder, where other accounts such as an agent's sandbox users may have access.
    await icacls(folder, "/grant", "*S-1-1-0:R");
    let stderr = "";
    const handoff = await resolveAppHandoff({ value: folder, setup: undefined, interactive: true, uid: process.getuid?.() },
      { stderr: text => { stderr += text; } });
    expect(handoff).not.toBeNull();
    expect(stderr).toBe("");
  });
}, 60_000);
