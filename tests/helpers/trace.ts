import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { nativePath } from "./platform";

const entry = fileURLToPath(new URL("../../src/index.ts", import.meta.url));
export type TraceEvent = { event: string; sid: string; argv?: string[]; worktree?: string };

/** Run the CLI with a Git trace2 log, and return the log's events and the worktrees status ran in. */
export async function traced(cwd: string, directory: string, args: string[]) {
  const trace = join(directory, "trace.jsonl");
  await writeFile(trace, "");
  const result = await execa(process.execPath, ["--no-env-file", entry, ...args], {
    cwd, reject: false, env: { CI: "true", GIT_TRACE2_EVENT: trace }, timeout: 90_000,
  });
  const events: TraceEvent[] = (await readFile(trace, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  const statuses = new Set(events.filter(event => event.event === "start" && event.argv?.includes("status")).map(event => event.sid));
  return { result, events, statusPaths: events.filter(event => event.event === "def_repo" && statuses.has(event.sid)).map(event => event.worktree === undefined ? undefined : nativePath(event.worktree)) };
}
