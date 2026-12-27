import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CrewRequest } from "../src/services";
import { crew, fakeApp, session, withApp } from "./helpers/crew-app";

const posix = process.platform !== "win32";
const all = ["propose", "delegate", "wait", "send", "status", "ask", "add"];
const id = "a".repeat(32);

type App = Awaited<ReturnType<typeof fakeApp>>;

const env = (app: App) => ({ TIMBER_APP_CREW: app.folder });
const hashed = (values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex").slice(0, 32);

/** The named file the commands send, holding this text. */
async function brief(app: App, text = "Do it.\n"): Promise<string> {
  const path = join(app.root, "brief.md");
  await writeFile(path, text);
  return path;
}

/** Start a command, check its request file, reply to it and return what it printed. */
async function exchange(app: App, request: CrewRequest, hash: unknown[], fields: Record<string, unknown>,
  reply: Record<string, unknown>) {
  const running = crew(request, env(app));
  const record = await app.request();
  expect(record as unknown).toEqual({ schemaVersion: 1, id: expect.stringMatching(/^[0-9a-f]{32}$/u),
    command: request.command, session, ...fields });
  expect(await app.requests()).toEqual([`${request.command}-${hashed(hash)}.request.json`]);
  await app.reply(reply);
  expect(await running.status).toBe(0);
  expect(await readdir(app.folder)).toEqual(["app"]);
  return running.output;
}

test.skipIf(!posix)("propose sends the plan and prints the decision as one safe JSON object", async () => {
  await withApp(async app => {
    const file = await brief(app);
    const output = await exchange(app, { command: "propose", file }, ["propose", "Do it.\n"], { text: "Do it.\n" },
      { decision: "changed", text: "Do it later.\n\u009b31m" });
    expect(output.stdout).toBe('{"decision":"changed","text":"Do it later.\\n\\u009b31m"}\n');
    const rejected = await exchange(app, { command: "propose", file }, ["propose", "Do it.\n"], { text: "Do it.\n" },
      { decision: "rejected", text: "" });
    expect(rejected.stdout).toBe('{"decision":"rejected","text":""}\n');
  }, all);
});

test.skipIf(!posix)("delegate names a role, an agent and model, or neither, for an issue or a worker with none", async () => {
  await withApp(async app => {
    const file = await brief(app);
    const text = "Do it.\n";
    const cases: [Partial<Extract<CrewRequest, { command: "delegate" }>> & { worker: string }, unknown[], object][] = [
      [{ worker: "gh-12" }, ["delegate", "GH-12", null, null, null, text], { worker: "GH-12" }],
      [{ worker: "worker:docs", role: "web" }, ["delegate", "worker:docs", "web", null, null, text], { worker: "worker:docs", role: "web" }],
      [{ worker: "linear:eng-42", agent: "codex", model: "o9" }, ["delegate", "linear:ENG-42", null, "codex", "o9", text],
        { worker: "linear:ENG-42", agent: "codex", model: "o9" }],
      [{ worker: "jira:eng-7", agent: "claude" }, ["delegate", "jira:ENG-7", null, "claude", null, text], { worker: "jira:ENG-7", agent: "claude" }],
    ];
    for (const [options, hash, fields] of cases) {
      const output = await exchange(app, { command: "delegate", file, ...options }, hash, { ...fields, text }, {});
      expect(output).toEqual({ stdout: "The Timber app accepted it.\n", stderr: "" });
    }
  }, all);
});

test.skipIf(!posix)("one issue is one worker however it is typed", async () => {
  await withApp(async app => {
    const file = await brief(app);
    for (const worker of ["gh-12", "GH-12", "GH-012", "github:12"]) {
      expect(await crew({ command: "delegate", worker, file }, env(app), { waitMs: 20 }).status).toBe(3);
    }
    expect(await app.requests()).toHaveLength(1);
  }, all);
});

test.skipIf(!posix)("send answers a question or follows up", async () => {
  await withApp(async app => {
    const file = await brief(app);
    const text = "Do it.\n";
    await exchange(app, { command: "send", worker: "ENG-42", file }, ["send", "ENG-42", null, text],
      { worker: "ENG-42", text }, {});
    await exchange(app, { command: "send", worker: "ENG-42", file, question: id }, ["send", "ENG-42", id, text],
      { worker: "ENG-42", questionId: id, text }, {});
  }, all);
});

test.skipIf(!posix)("ask keeps its request's name and record", async () => {
  await withApp(async app => {
    const output = await exchange(app, { command: "ask", file: app.question }, ["ask", "Which port?\n"], { text: "Which port?\n" },
      { from: "person", text: "8080." });
    expect(output.stdout).toBe("8080.\n");
  }, all);
});

test.skipIf(!posix)("wait can be run again after its time limit and never misses an event", async () => {
  await withApp(async app => {
    const first = crew({ command: "wait" }, env(app), { waitMs: 30 });
    expect(await first.status).toBe(3);
    expect(first.output).toEqual({ stdout: "", stderr: "Nothing yet. Run the same command again to keep waiting.\n" });
    const { id: requestId } = await app.request();
    const event = { type: "question", worker: "GH-12", questionId: id, text: "Which port?", sinceMs: 5 };
    await app.reply({ event });

    const broken = crew({ command: "wait" }, env(app), {}, async () => { throw Object.assign(new Error(), { code: "EPIPE" }); });
    expect(await broken.status).toBe(1);
    expect(broken.output.stderr).toContain("Could not print the app's reply (EPIPE)");

    const second = crew({ command: "wait" }, env(app));
    expect(await second.status).toBe(0);
    expect(JSON.parse(second.output.stdout)).toEqual(event);
    expect(await readdir(app.folder)).toEqual(["app"]);

    const next = await exchange(app, { command: "wait" }, ["wait"], { reads: "pull-states" }, { event: { type: "finished", worker: "worker:docs", text: "Done." } });
    expect(next.stdout).toBe('{"type":"finished","worker":"worker:docs","text":"Done."}\n');
    const failed = crew({ command: "wait" }, env(app));
    expect((await app.request()).id).not.toBe(requestId);
    await app.reply({ event: { type: "failed", worker: "GH-12", text: "Tests fail." } });
    expect(await failed.status).toBe(0);
  }, all);
});

test.skipIf(!posix)("status prints the app's status with its schema version and any field it added", async () => {
  await withApp(async app => {
    const status = {
      schemaVersion: 1,
      workers: [{ worker: "GH-12", state: "waiting", role: "web", agent: null, model: null, questionId: id, since: "now" }],
      queue: [{ worker: "worker:docs" }],
      pullRequests: [{ worker: "GH-12", number: 4, url: "https://example.invalid/4", state: "draft" }],
      checks: [{ worker: "GH-12", state: "pending" }],
      limits: [{ agent: "codex", usedPercent: 41.5, resetsAt: null }],
      paused: false,
    };
    const output = await exchange(app, { command: "status" }, ["status"], { reads: "pull-states" }, { status });
    expect(JSON.parse(output.stdout)).toEqual(status);
  }, all);
});

test.skipIf(!posix)("wait and status read the events and states of a worker's pull request", async () => {
  await withApp(async app => {
    for (const type of ["opened", "ready", "stuck"]) {
      const event = { type, worker: "GH-12", text: "Pull request #4.", reason: "checks" };
      const output = await exchange(app, { command: "wait" }, ["wait"], { reads: "pull-states" }, { event });
      expect(JSON.parse(output.stdout)).toEqual(event);
    }
    const workers = ["opened", "ready", "stuck", "merged", "closed"].map((state, index) => (
      { worker: `GH-${index + 1}`, state, role: null, agent: null, model: null, questionId: null }));
    const status = { schemaVersion: 1, workers, queue: [], pullRequests: [], checks: [], limits: [] };
    const output = await exchange(app, { command: "status" }, ["status"], { reads: "pull-states" }, { status });
    expect(JSON.parse(output.stdout)).toEqual(status);
  }, all);
});

test.skipIf(!posix)("add sends the worker, with the brief only when given one, and prints the decision", async () => {
  await withApp(async app => {
    const file = await brief(app);
    const plain = await exchange(app, { command: "add", worker: "github:12" }, ["add", "GH-12", null], { worker: "GH-12" },
      { decision: "rejected", text: "Not now." });
    expect(plain).toEqual({ stdout: '{"decision":"rejected","text":"Not now."}\n', stderr: "" });
    const briefed = await exchange(app, { command: "add", worker: "worker:docs", file }, ["add", "worker:docs", "Do it.\n"],
      { worker: "worker:docs", text: "Do it.\n" }, { decision: "approved", text: "" });
    expect(briefed.stdout).toBe('{"decision":"approved","text":""}\n');
  }, all);
});

test.skipIf(!posix)("add run again after no decision yet does not ask twice", async () => {
  await withApp(async app => {
    const first = crew({ command: "add", worker: "gh-12" }, env(app), { waitMs: 30 });
    expect(await first.status).toBe(3);
    expect(first.output.stderr).toBe("No decision yet. Run the same command again to keep waiting.\n");
    const { id: asked } = await app.request();
    const second = crew({ command: "add", worker: "github:12" }, env(app));
    expect((await app.request()).id).toBe(asked);
    expect(await app.requests()).toHaveLength(1);
    await app.reply({ decision: "changed", text: "Another agent." });
    expect(await second.status).toBe(0);
    expect(second.output.stdout).toBe('{"decision":"changed","text":"Another agent."}\n');
  }, all);
});

test.skipIf(!posix)("a refusal reaches the agent in plain words", async () => {
  await withApp(async app => {
    const running = crew({ command: "delegate", worker: "GH-12", file: await brief(app) }, env(app));
    await app.reply({ outcome: "refused", reason: "GH-12 is already running." });
    expect(await running.status).toBe(5);
    expect(running.output).toEqual({ stdout: "", stderr: "error: The Timber app refused: GH-12 is already running.\n" });
    const added = crew({ command: "add", worker: "GH-12" }, env(app));
    await app.reply({ outcome: "refused", reason: "Orchestration is off." });
    expect(await added.status).toBe(5);
    expect(added.output).toEqual({ stdout: "", stderr: "error: The Timber app refused: Orchestration is off.\n" });
  }, all);
});

test.skipIf(!posix)("an unreadable reply says what may already have happened", async () => {
  await withApp(async app => {
    const file = await brief(app);
    const cases: [CrewRequest, Record<string, unknown>, RegExp][] = [
      [{ command: "propose", file }, { from: "person", text: "Sure." }, /proposes the plan anew/u],
      [{ command: "delegate", worker: "GH-12", file }, { schemaVersion: 2 }, /may already have accepted it/u],
      [{ command: "send", worker: "GH-12", file }, { id: "other" }, /may already have accepted it/u],
      [{ command: "add", worker: "GH-12" }, { decision: "added", text: "" }, /may already have decided/u],
      [{ command: "wait" }, { event: { type: "stalled", worker: "GH-12", text: "" } }, /event may have been lost/u],
      [{ command: "status" }, { status: { schemaVersion: 2 } }, /Run the command again\./u],
    ];
    for (const [request, reply, message] of cases) {
      const running = crew(request, env(app));
      const { id: requestId } = await app.request();
      await app.write(`${requestId}.reply.json`, { schemaVersion: 1, id: requestId, outcome: "answered", ...reply });
      expect(await running.status).toBe(1);
      expect(running.output.stdout).toBe("");
      expect(running.output.stderr).toMatch(message);
      expect(await readdir(app.folder)).toEqual(["app"]);
    }
  }, all);
});

test.skipIf(!posix)("a bad file or argument is refused before anything is sent", async () => {
  await withApp(async app => {
    const file = await brief(app);
    const empty = join(app.root, "empty.md"), large = join(app.root, "large.md"), binary = join(app.root, "binary.md");
    await writeFile(empty, " \n");
    await writeFile(large, "a".repeat(16 * 1024 + 1));
    await writeFile(binary, new Uint8Array([0xff, 0xfe]));
    const files: [string, RegExp][] = [[join(app.root, "missing.md"), /There is no file/u], [empty, /is empty/u],
      [large, /larger than 16 KiB/u], [binary, /not UTF-8/u]];
    const cases: [CrewRequest, RegExp][] = files.flatMap(([bad, message]): [CrewRequest, RegExp][] => [
      [{ command: "propose", file: bad }, message],
      [{ command: "delegate", worker: "GH-12", file: bad }, message],
      [{ command: "send", worker: "GH-12", file: bad }, message],
      [{ command: "add", worker: "GH-12", file: bad }, message],
    ]);
    for (const worker of ["12", "docs", "worker:", "worker:a b", ""]) {
      cases.push([{ command: "delegate", worker, file }, /is not a worker/u]);
      cases.push([{ command: "add", worker }, /is not a worker/u]);
    }
    cases.push(
      [{ command: "send", worker: "github:012", file }, /Invalid GitHub issue selector/u],
      [{ command: "delegate", worker: "GH-12", file, role: "web", agent: "codex" }, /not both/u],
      [{ command: "delegate", worker: "GH-12", file, role: "web", model: "o9" }, /not both/u],
      [{ command: "delegate", worker: "GH-12", file, model: "o9" }, /--model needs --agent/u],
      [{ command: "delegate", worker: "GH-12", file, role: " " }, /--role needs a name/u],
      [{ command: "delegate", worker: "GH-12", file, agent: "a\n" }, /--agent needs a name/u],
      [{ command: "delegate", worker: "GH-12", file, agent: "codex", model: "m".repeat(129) }, /--model needs a name/u],
      [{ command: "send", worker: "GH-12", file, question: "abc" }, /--question needs the questionId/u],
    );
    for (const [request, message] of cases) {
      const run = crew(request, env(app));
      expect(await run.status).toBe(1);
      expect(run.output.stderr).toMatch(message);
    }
    expect(await readdir(app.folder)).toEqual(["app"]);
  }, all);
});

test.skipIf(!posix)("an app that cannot answer a command is named before its arguments are checked", async () => {
  await withApp(async app => {
    const missing = join(app.root, "missing.md");
    const requests: CrewRequest[] = [{ command: "propose", file: missing }, { command: "add", worker: "12" }, { command: "delegate", worker: "12", file: missing },
      { command: "wait" }, { command: "send", worker: "12", file: missing }, { command: "status" }];
    for (const request of requests) {
      const old = crew(request, env(app));
      expect(await old.status).toBe(4);
      expect(old.output.stderr).toBe(`error: This Timber app is too old for timber crew ${request.command}. Update the app.\n`);
      expect(await crew(request, {}).status).toBe(4);
    }
    expect(await readdir(app.folder)).toEqual(["app"]);
  }, ["ask"]);
});

test.skipIf(!posix)("an app that quits keeps the request under its command's name", async () => {
  await withApp(async app => {
    const running = crew({ command: "propose", file: await brief(app) }, env(app));
    await app.request();
    const [name] = await app.requests();
    await rm(join(app.folder, "app"));
    expect(await running.status).toBe(4);
    expect(running.output.stderr).toContain("Your plan is kept; run the same command again");
    expect(JSON.parse(await readFile(join(app.folder, name!), "utf8")).command).toBe("propose");
  }, all);
});
