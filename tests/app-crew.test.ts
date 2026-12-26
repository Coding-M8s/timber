import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askThroughApp, type CrewTiming } from "../src/app-crew";
import { runCli, placeholderHandlers } from "../src/cli";

const posix = process.platform !== "win32";
const session = "session-1";
const quick: CrewTiming = { pollMs: 5, silenceMs: 10_000, waitMs: 5_000 };

/** The app's side of one session folder. */
async function fakeApp(commands: string[] = ["ask"], version = 1) {
  const root = await mkdtemp(join(tmpdir(), "timber crew "));
  const folder = join(root, "app");
  await mkdir(folder, { mode: 0o700 });
  await chmod(folder, 0o700);
  const write = async (name: string, value: unknown) => {
    const temporary = join(folder, `.${name}.tmp`);
    await writeFile(temporary, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
    await rename(temporary, join(folder, name));
  };
  const start = () => write("app", { schemaVersion: version, session, commands });
  await start();
  const requests = async () => (await readdir(folder)).filter(name => name.endsWith(".request.json"));
  const request = async (): Promise<{ id: string; text: string; session: string }> => {
    for (let attempt = 0; attempt < 2000; attempt++) {
      const [name] = await requests();
      if (name !== undefined) return JSON.parse(await readFile(join(folder, name), "utf8"));
      await Bun.sleep(5);
    }
    throw new Error("No request arrived.");
  };
  const answer = async (text: string, from = "person") => {
    const { id } = await request();
    await write(`${id}.reply.json`, { schemaVersion: 1, id, outcome: "answered", from, text });
  };
  const question = join(root, "question.md");
  await writeFile(question, "Which port?\n");
  return { root, folder, question, write, start, requests, request, answer, remove: () => rm(root, { recursive: true, force: true }) };
}

function ask(file: string, env: Record<string, string | undefined>, timing: Partial<CrewTiming> = {}) {
  const output = { stdout: "", stderr: "" };
  const status = askThroughApp(file, { cwd: "/", io: {
    stdout: text => { output.stdout += text; }, stderr: text => { output.stderr += text; },
  } }, { env, uid: process.getuid?.(), timing: { ...quick, ...timing }, deliver: async text => { output.stdout += text; } });
  return { output, status };
}

async function withApp(run: (app: Awaited<ReturnType<typeof fakeApp>>) => Promise<void>, ...options: Parameters<typeof fakeApp>) {
  const app = await fakeApp(...options);
  try {
    await run(app);
  } finally {
    await app.remove();
  }
}

test.skipIf(!posix)("ask leaves one private request and prints the answer", async () => {
  await withApp(async app => {
    const running = ask(app.question, { TIMBER_APP_CREW: app.folder });
    const record = await app.request();
    expect(record).toEqual({ schemaVersion: 1, id: expect.stringMatching(/^[0-9a-f]{32}$/u), command: "ask", session, text: "Which port?\n" } as never);
    const [name] = await app.requests();
    expect((await stat(join(app.folder, name!))).mode & 0o777).toBe(0o600);
    await app.answer("Use 8080.\r\n\tOr \u001b[31mnot\u0007.", "orchestrator");
    expect(await running.status).toBe(0);
    expect(running.output.stdout).toBe("Use 8080.\n\tOr \\u001b[31mnot\\u0007.\n");
    expect(running.output.stderr).toBe("Answered by the orchestrator.\n");
    expect(await readdir(app.folder)).toEqual(["app"]);
  });
});

test.skipIf(!posix)("nothing from the environment but the session id reaches the record or the output", async () => {
  await withApp(async app => {
    const running = ask(app.question, { TIMBER_APP_CREW: app.folder, JIRA_API_TOKEN: "secret-token", TIMBER_APP_STATUS: "/secret-status" });
    const record = await app.request();
    expect(JSON.stringify(record)).not.toContain("secret");
    await app.answer("yes");
    await running.status;
    expect(`${running.output.stdout}${running.output.stderr}`).not.toContain("secret");
  });
});

test.skipIf(!posix)("a run that gets no answer leaves the question, and the next run takes a late reply", async () => {
  await withApp(async app => {
    const first = ask(app.question, { TIMBER_APP_CREW: app.folder }, { waitMs: 30 });
    expect(await first.status).toBe(3);
    expect(first.output).toEqual({ stdout: "", stderr: "No answer yet. Run the same command again to keep waiting.\n" });
    const { id } = await app.request();
    await app.answer("late answer");
    const second = ask(app.question, { TIMBER_APP_CREW: app.folder });
    expect(await second.status).toBe(0);
    expect(second.output.stdout).toBe("late answer\n");
    expect(second.output.stderr).toBe("Answered by the person in the Timber app.\n");
    const again = ask(app.question, { TIMBER_APP_CREW: app.folder });
    expect((await app.request()).id).not.toBe(id);
    await app.answer("new answer");
    expect(await again.status).toBe(0);
  });
});

test.skipIf(!posix)("two runs of one question share a request and neither asks it twice", async () => {
  await withApp(async app => {
    const runs = [ask(app.question, { TIMBER_APP_CREW: app.folder }), ask(app.question, { TIMBER_APP_CREW: app.folder }, { pollMs: 60 })];
    await app.request();
    await Bun.sleep(20);
    expect(await app.requests()).toHaveLength(1);
    await app.answer("once");
    const statuses = await Promise.all(runs.map(run => run.status));
    expect(statuses).toContain(0);
    for (const [index, status] of statuses.entries()) {
      if (status !== 0) expect(runs[index]!.output.stderr).toContain("Another run of this command already received the answer.");
    }
    expect(await app.requests()).toEqual([]);
  });
});

test.skipIf(!posix)("a reply left behind by an earlier question does not block a new one", async () => {
  await withApp(async app => {
    await app.write(`${"0".repeat(32)}.reply.json`, { schemaVersion: 1, id: "0".repeat(32), outcome: "answered", from: "person", text: "old" });
    const running = ask(app.question, { TIMBER_APP_CREW: app.folder });
    await app.answer("new");
    expect(await running.status).toBe(0);
    expect(running.output.stdout).toBe("new\n");
  });
});

test.skipIf(!posix)("a refusal and an unreadable reply end the question", async () => {
  await withApp(async app => {
    const refused = ask(app.question, { TIMBER_APP_CREW: app.folder });
    const { id } = await app.request();
    await app.write(`${id}.reply.json`, { schemaVersion: 1, id, outcome: "refused", reason: "Not now." });
    expect(await refused.status).toBe(5);
    expect(refused.output.stderr).toBe("error: The Timber app refused: Not now.\n");
    expect(await readdir(app.folder)).toEqual(["app"]);

    for (const content of ["not json", { schemaVersion: 1, id: "other", outcome: "answered", from: "person", text: "x" },
      "x".repeat(128 * 1024 + 1)]) {
      const broken = ask(app.question, { TIMBER_APP_CREW: app.folder });
      await app.write(`${(await app.request()).id}.reply.json`, content);
      expect(await broken.status).toBe(1);
      expect(broken.output.stdout).toBe("");
      expect(broken.output.stderr).toContain("reply could not be read");
      expect(await readdir(app.folder)).toEqual(["app"]);
    }
  });
});

test.skipIf(!posix)("an app that quits while the command waits ends it, and a relaunched app resumes the question", async () => {
  await withApp(async app => {
    const first = ask(app.question, { TIMBER_APP_CREW: app.folder });
    const { id } = await app.request();
    await rm(join(app.folder, "app"));
    expect(await first.status).toBe(4);
    expect(first.output.stderr).toContain("Your question is kept");

    await app.start();
    const second = ask(app.question, { TIMBER_APP_CREW: app.folder });
    await Bun.sleep(20);
    expect((await app.request()).id).toBe(id);
    await app.answer("back");
    expect(await second.status).toBe(0);
  });
});

test.skipIf(!posix)("a heartbeat that stands still counts as a gone app, and a moving one does not", async () => {
  await withApp(async app => {
    const file = join(app.folder, "app");
    let beat = 0;
    const timer = setInterval(() => { void utimes(file, new Date(), new Date(Date.now() + ++beat * 1000)); }, 10);
    try {
      const alive = ask(app.question, { TIMBER_APP_CREW: app.folder }, { silenceMs: 100, waitMs: 250 });
      expect(await alive.status).toBe(3);
    } finally {
      clearInterval(timer);
    }
    await Bun.sleep(20);
    const still = ask(app.question, { TIMBER_APP_CREW: app.folder }, { silenceMs: 50, waitMs: 5_000 });
    expect(await still.status).toBe(4);
  });
});

test.skipIf(!posix)("a session that ends while the command waits does not say the question is kept", async () => {
  await withApp(async app => {
    const running = ask(app.question, { TIMBER_APP_CREW: app.folder });
    await app.request();
    await rm(app.folder, { recursive: true });
    expect(await running.status).toBe(4);
    expect(running.output.stderr).toBe("error: The Timber app is not running, so nobody can answer.\n");
  });
});

test.skipIf(!posix)("a request left under another session id is replaced, not waited on", async () => {
  await withApp(async app => {
    const first = ask(app.question, { TIMBER_APP_CREW: app.folder }, { waitMs: 30 });
    expect(await first.status).toBe(3);
    await app.write("app", { schemaVersion: 1, session: "session-2", commands: ["ask"] });
    const second = ask(app.question, { TIMBER_APP_CREW: app.folder });
    while ((await app.request().catch(() => null))?.session !== "session-2") await Bun.sleep(5);
    await app.answer("replaced");
    expect(await second.status).toBe(0);
  });
});

test.skipIf(!posix)("without an app that can answer, ask ends at once and writes nothing", async () => {
  await withApp(async app => {
    const cases: [Record<string, string>, RegExp][] = [
      [{}, /only in a terminal of the Timber app/u],
      [{ TIMBER_APP_HANDOFF: app.folder }, /too old for timber crew/u],
      [{ TIMBER_APP_STATUS: join(app.folder, "status") }, /too old for timber crew/u],
      [{ TIMBER_APP_CREW: join(app.root, "gone") }, /not running/u],
    ];
    for (const [env, message] of cases) {
      const run = ask(app.question, env);
      expect(await run.status).toBe(4);
      expect(run.output.stderr).toMatch(message);
    }
    expect(await readdir(app.folder)).toEqual(["app"]);
  });
  for (const [commands, version, message] of [[["wait"], 1, /too old for timber crew ask/u], [["ask"], 0, /too old/u],
    [["ask"], 2, /timber update/u]] as const) {
    await withApp(async app => {
      const run = ask(app.question, { TIMBER_APP_CREW: app.folder });
      expect(await run.status).toBe(4);
      expect(run.output.stderr).toMatch(message);
      expect(await readdir(app.folder)).toEqual(["app"]);
    }, [...commands], version);
  }
});

test.skipIf(!posix)("an unusable folder, app file or question file is refused before anything is sent", async () => {
  await withApp(async app => {
    const link = join(app.root, "link");
    await symlink(app.folder, link);
    const shared = join(app.root, "shared");
    await mkdir(shared);
    await chmod(shared, 0o755);
    const empty = join(app.root, "empty.md"), large = join(app.root, "large.md"), binary = join(app.root, "binary.md");
    await writeFile(empty, " \n");
    await writeFile(large, "a".repeat(16 * 1024 + 1));
    await writeFile(binary, new Uint8Array([0xff, 0xfe]));
    const env = { TIMBER_APP_CREW: app.folder };
    const cases: [string, Record<string, string>, RegExp][] = [
      [app.question, { TIMBER_APP_CREW: link }, /TIMBER_APP_CREW is not a folder/u],
      [app.question, { TIMBER_APP_CREW: shared }, /not a private folder/u],
      [app.question, { TIMBER_APP_CREW: "relative" }, /not an absolute path/u],
      [join(app.root, "missing.md"), env, /There is no file/u],
      [app.root, env, /not a regular file/u],
      [empty, env, /is empty/u],
      [large, env, /larger than 16 KiB/u],
      [binary, env, /not UTF-8/u],
    ];
    for (const [file, environment, message] of cases) {
      const run = ask(file, environment);
      expect(await run.status).toBe(1);
      expect(run.output.stderr).toMatch(message);
    }
    await app.write("app", "nonsense");
    const run = ask(app.question, env);
    expect(await run.status).toBe(1);
    expect(run.output.stderr).toContain("`app` file could not be read");
    expect(await readdir(app.folder)).toEqual(["app"]);
  });
});

test.skipIf(!posix || process.getuid?.() === 0)("a folder the sandbox will not let it write names the sandbox", async () => {
  await withApp(async app => {
    await chmod(app.folder, 0o500);
    try {
      const run = ask(app.question, { TIMBER_APP_CREW: app.folder });
      expect(await run.status).toBe(1);
      expect(run.output.stderr).toContain("Your agent's sandbox may be blocking it");
    } finally {
      await chmod(app.folder, 0o700);
    }
  });
});

test("crew ask dispatches its file and keeps the handler's exit status", async () => {
  const files: string[] = [];
  const status = await runCli(["crew", "ask", "question.md"], {
    context: { cwd: "/repo", io: { stdout() {}, stderr() {} } },
    handlers: { ...placeholderHandlers, crewAsk: async file => { files.push(file); return 3; } },
  });
  expect(status).toBe(3);
  expect(files).toEqual(["question.md"]);
});
