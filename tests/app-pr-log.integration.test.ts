import { expect, test } from "bun:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { git, withRepository } from "./helpers/git";
import { snapshot } from "./helpers/snapshot";
import { excerptBytes, excerptLog } from "../src/app-pr/excerpt";
import { readAppCheckLog } from "../src/app-pr/log";
import type { AppCheckLogServices } from "../src/app-pr/log";
import { loadRepositoryConfig } from "../src/config";
import { discoverRepository } from "../src/git/repository";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const token = "ghp_SECRET_TOKEN_5d1e9a";
const signed = "https://logs.example.invalid/job?sig=SIGNED_URL_SECRET";
const job = "https://github.com/acme/widgets/actions/runs/11/job/22";
const stamp = "2026-12-20T10:00:00.0000000Z ";
const api = "https://api.github.com/repos/acme/widgets";

interface Call { url: string; init: RequestInit }
type Answer = (url: string, init: RequestInit) => Response | Promise<Response>;

const redirect = (location: string | null = signed, status = 302) =>
  new Response(null, { status, ...(location === null ? {} : { headers: { location } }) });

/** GitHub as it answers for a job with this log: one redirect, then the download. */
const serves = (log: string | ReadableStream<Uint8Array>): Answer => url => url === signed ? new Response(log) : redirect();

function services(answer: Answer, calls: Call[] = [], timeoutMs = 5_000): AppCheckLogServices {
  return {
    discoverRepository: cwd => discoverRepository(cwd),
    loadConfig: repository => loadRepositoryConfig(repository),
    env: {},
    github: {
      token: async () => token,
      fetch: async (url, init) => { calls.push({ url, init }); return answer(url, init); },
      timeoutMs,
    },
  };
}

async function withOrigin(run: (primary: string, directory: string, tree: string) => Promise<void>,
  origin = "https://github.com/acme/widgets.git") {
  await withRepository(async (primary, directory) => {
    await git(primary, "remote", "add", "origin", origin);
    const tree = join(directory, "feature");
    await git(primary, "worktree", "add", "-b", "feature/check", tree);
    await run(primary, directory, tree);
  });
}

async function* pieces(...parts: (string | Uint8Array)[]) {
  for (const part of parts) yield typeof part === "string" ? new TextEncoder().encode(part) : part;
}
const excerpt = (...parts: (string | Uint8Array)[]) => excerptLog(pieces(...parts), token);

test("a failing job gives the lines up to its last error, without sending the token to the download", async () => {
  await withOrigin(async (primary, directory, tree) => {
    const lines = ["##[group]Run bun test", "##[error]first", "\u001b[31mexpected 1\u001b[0m", `token ${token}`,
      "##[error]Process completed with exit code 1.", "Post job cleanup."].map(line => stamp + line);
    const calls: Call[] = [];
    const before = await snapshot(directory, [primary, tree]);
    const record = await readAppCheckLog(tree, job, services(serves(`\ufeff${lines.join("\r\n")}\r\n`), calls));
    expect(await snapshot(directory, [primary, tree])).toBe(before);
    expect(record).toEqual({ schemaVersion: 1, url: job, outcome: "found", reason: null, diagnostic: null, truncated: false,
      log: [lines[0], lines[1], `${stamp}expected 1`, `${stamp}token [hidden]`, lines[4]].join("\n") });
    expect(calls.map(call => call.url)).toEqual([`${api}/actions/jobs/22/logs`, signed]);
    expect(calls.map(call => call.init.redirect)).toEqual(["manual", "manual"]);
    expect(new Headers(calls[0]!.init.headers).get("authorization")).toBe(`Bearer ${token}`);
    expect([...new Headers(calls[1]!.init.headers).keys()]).toEqual(["user-agent"]);
    expect(JSON.stringify(record)).not.toContain(token);
  });
});

test("the excerpt ends at the end of a log without errors, and only a leading error command counts", async () => {
  expect(await excerpt("one\ntwo\n")).toEqual({ log: "one\ntwo", truncated: false });
  expect(await excerpt("one\ntwo")).toEqual({ log: "one\ntwo", truncated: false });
  expect(await excerpt("##[error]bad\necho ##[error]quoted\n")).toEqual({ log: "##[error]bad", truncated: false });
  expect(await excerpt("")).toBeNull();
  expect(await excerpt("\ufeff")).toBeNull();
});

test("the excerpt is at most 16 KiB of whole lines, counted in bytes", async () => {
  const half = "a".repeat(excerptBytes / 2 - 1);
  // Two lines and their newline are one byte short of the limit, then exactly on it, then one over.
  expect(await excerpt(`first\n${half}\n${half}a\n`)).toEqual({ log: `${half}\n${half}a`, truncated: true });
  expect((await excerpt(`${half}\n${half}a\n`))!.truncated).toBe(false);
  expect(await excerpt(`${half}\n${half}aa\n`)).toEqual({ log: `${half}aa`, truncated: true });
  const many = Array.from({ length: 5_000 }, (_, index) => `line ${index} é€`);
  const result = (await excerpt(`${many.join("\n")}\n##[error]end\ncleanup\n`))!;
  expect(Buffer.byteLength(result.log)).toBeLessThanOrEqual(excerptBytes);
  expect(Buffer.byteLength(result.log)).toBeGreaterThan(excerptBytes - 100);
  expect(result.truncated).toBe(true);
  expect(many).toContain(result.log.split("\n")[0]!);
  expect(result.log.endsWith("line 4999 é€\n##[error]end")).toBe(true);
});

test("a line too long to return is never cut, and still ends the excerpt when it is the error", async () => {
  const long = "x".repeat(excerptBytes + 1);
  const huge = "y".repeat(1024 * 1024 + 1);
  expect(await excerpt(`before\n${long}\nafter\n`)).toEqual({ log: "after", truncated: true });
  expect(await excerpt(`before\n${long}\n`)).toEqual({ log: "", truncated: true });
  for (const line of [long, huge]) {
    expect(await excerpt(`##[error]early\n##[error]${line}\ncleanup\n`)).toEqual({ log: "", truncated: true });
  }
  expect(await excerpt("before\n", huge, "tail\nafter")).toEqual({ log: "after", truncated: true });
});

test("escape sequences and control characters are removed, whatever hides behind them", async () => {
  const text = "a\tb\u0007\u0000 \u001b[1;31mred\u001b[0m \u001b]8;;https://x.invalid\u0007link\u001b]8;;\u001b\\ "
    + "\u009b2Jc\u009d0;title\u009cd\u0085\u2028\u007f\u001b(Be\rf";
  expect(await excerpt(text)).toEqual({ log: "a b red link cdef", truncated: false });
  expect(await excerpt("kept \u001b]0;never ended\nnext")).toEqual({ log: "kept \nnext", truncated: false });
  expect(await excerpt(`${token.slice(0, 6)}\u001b[0m${token.slice(6)}\n\u001b[31m##[error]red\nlater`))
    .toEqual({ log: "[hidden]\n##[error]red", truncated: false });
});

test("chunks may split a character, an error command or a line ending", async () => {
  const bytes = new TextEncoder().encode("é\r\n##[error]x\r\ny");
  const single = [...bytes].map(byte => Uint8Array.of(byte));
  expect(await excerpt(...single)).toEqual({ log: "é\n##[error]x", truncated: false });
});

test("a link of another repository or another app is none, with no login read and nothing contacted", async () => {
  await withOrigin(async primary => {
    const runtime = services(() => { throw new Error("must not contact GitHub"); });
    runtime.github.token = async () => { throw new Error("must not read a login"); };
    for (const url of [
      "https://github.com/acme/other/actions/runs/11/job/22", "https://github.com/someone/widgets/actions/runs/11/job/22",
      "https://github.com/acme/widgets/runs/22", "https://github.com/acme/widgets/actions/runs/11",
      `${job}/extra`, "https://ci.example.invalid/acme/widgets/actions/runs/11/job/22",
      "http://github.com/acme/widgets/actions/runs/11/job/22", "https://github.com:8443/acme/widgets/actions/runs/11/job/22",
      "https://user@github.com/acme/widgets/actions/runs/11/job/22", "not a url",
    ]) {
      expect(await readAppCheckLog(primary, url, runtime))
        .toEqual({ schemaVersion: 1, url, outcome: "none", reason: null, diagnostic: null, log: null, truncated: false });
    }
    const other = "https://github.com/ACME/Widgets/actions/runs/11/job/22?pr=1#step:4:1";
    expect((await readAppCheckLog(primary, other, services(serves("ok")))).log).toBe("ok");
  });
});

test("a job with no log is none, and an inaccessible repository is failed", async () => {
  await withOrigin(async primary => {
    const status = (code: number) => new Response(`no ${token}`, { status: code });
    const cases: [Answer, string[]][] = [
      [() => status(410), [`${api}/actions/jobs/22/logs`]],
      [url => status(url === api ? 200 : 404), [`${api}/actions/jobs/22/logs`, api]],
      [url => url === signed ? status(404) : redirect(), [`${api}/actions/jobs/22/logs`, signed]],
      [url => url === signed ? status(410) : redirect(), [`${api}/actions/jobs/22/logs`, signed]],
      [serves(""), [`${api}/actions/jobs/22/logs`, signed]],
    ];
    for (const [answer, urls] of cases) {
      const calls: Call[] = [];
      expect(await readAppCheckLog(primary, job, services(answer, calls)))
        .toMatchObject({ outcome: "none", reason: null, log: null, truncated: false });
      expect(calls.map(call => call.url)).toEqual(urls);
    }
    const record = await readAppCheckLog(primary, job, services(() => status(404)));
    expect(record).toMatchObject({ outcome: "failed", reason: "failed" });
    expect(record.diagnostic).toContain("missing or inaccessible");
  });
});

test("failures carry a reason and never the token or the download URL", async () => {
  await withOrigin(async primary => {
    const leak = () => { throw new Error(`cannot fetch ${signed} with ${token}`); };
    const status = (code: number) => new Response(`bad ${token} ${signed}`, { status: code });
    const download = (answer: () => Response): Answer => url => url === signed ? answer() : redirect();
    const broken = () => new ReadableStream<Uint8Array>({ pull: controller => controller.error(new Error(`lost ${signed}`)) });
    const cases: [Answer, string][] = [
      [leak, "offline"],
      [() => status(401), "sign-in-needed"],
      [() => status(403), "failed"],
      [() => status(429), "failed"],
      [() => status(500), "failed"],
      [url => status(url === api ? 401 : 404), "sign-in-needed"],
      [() => redirect(`${api}-renamed/actions/jobs/22/logs`, 301), "failed"],
      [() => redirect("http://logs.example.invalid/job"), "failed"],
      [() => redirect("::"), "failed"],
      [() => redirect(null), "failed"],
      [download(leak), "offline"],
      [download(() => status(401)), "failed"],
      [download(() => status(403)), "failed"],
      [download(() => redirect(signed)), "failed"],
      [serves(broken()), "offline"],
    ];
    for (const [answer, reason] of cases) {
      const record = await readAppCheckLog(primary, job, services(answer));
      expect(record).toMatchObject({ outcome: "failed", reason, log: null, truncated: false });
      expect(record.diagnostic).toBeString();
      expect(JSON.stringify(record)).not.toContain(token);
      expect(JSON.stringify(record)).not.toContain("SIGNED_URL_SECRET");
    }
    const unsigned = services(serves("ok"));
    unsigned.github.token = async () => { throw new Error("no login"); };
    expect(await readAppCheckLog(primary, job, unsigned)).toMatchObject({ outcome: "failed", reason: "sign-in-needed" });
  });
});

test("the time limit covers the download, which is then cancelled", async () => {
  await withOrigin(async primary => {
    let cancelled = false;
    const stalled = new ReadableStream<Uint8Array>({ cancel: () => { cancelled = true; } });
    const record = await readAppCheckLog(primary, job, services(serves(stalled), [], 500));
    expect(record).toMatchObject({ outcome: "failed", reason: "offline", log: null });
    expect(cancelled).toBe(true);
  });
});

test("Bitbucket is none for now, and another host is not-github", async () => {
  for (const [origin, expected] of [
    ["https://bitbucket.org/acme/widgets.git", { outcome: "none", reason: null }],
    ["https://example.invalid/acme/widgets.git", { outcome: "failed", reason: "not-github" }],
  ] as const) {
    await withOrigin(async primary => {
      const runtime = services(() => { throw new Error("must not contact a host"); });
      runtime.github.token = async () => { throw new Error("must not read a login"); };
      expect(await readAppCheckLog(primary, job, runtime)).toMatchObject({ ...expected, log: null });
    }, origin);
  }
});

test("the CLI prints one record, and refuses bad usage with no record", async () => {
  await withOrigin(async (primary, directory, tree) => {
    const run = (...args: string[]) => execa(process.execPath, ["--no-env-file", entry, "__app-pr", ...args], {
      cwd: tree, reject: false, timeout: 30_000, stdin: "ignore", env: { CI: "true", XDG_CONFIG_HOME: join(directory, "home") },
    });
    const before = await snapshot(directory, [primary, tree]);
    const none = await run("log", "--url", "https://ci.example.invalid/1", "--json");
    expect(none.exitCode).toBe(0);
    expect(JSON.parse(none.stdout)).toMatchObject({ url: "https://ci.example.invalid/1", outcome: "none" });
    for (const args of [["log", "--json"], ["log", "--url", " ", "--json"], ["log", "--url", job],
      ["log", "--url", job, "--branch", "trunk", "--json"], ["comments", "--branch", "trunk", "--url", job, "--json"],
      ["--url", job]]) {
      const refused = await run(...args);
      expect({ args, exitCode: refused.exitCode, stdout: refused.stdout }).toEqual({ args, exitCode: 1, stdout: "" });
      expect(refused.stderr).toContain("__app-pr");
    }
    expect(await snapshot(directory, [primary, tree])).toBe(before);
  });
});
