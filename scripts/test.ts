/** The only way to start tests; see docs/testing.md. Plain `bun test` is stopped by tests/helpers/environment.ts. */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import timings from "../tests/timings.json";
import { budgetMs, filesForOs, namedFiles, relatedFiles, repositoryRoot as root, skipReason, withinBudget } from "./test-selection";

const usage = `Usage: bun run test [options] [test files]

Without files, runs the tests closest to your change that are meant for this OS.

  --base <ref>       compare with this commit or branch (default: origin/main)
  --all              every test file for this OS; slow, meant for CI
  --shard <n/total>  one part of --all
  --update-timings   with --all, record how long each file took
  --serial           one file at a time
  --limit <minutes>  stop the whole run after this long (default: 5, with --all 20)
  --list             print the chosen files and run nothing`;

function git(...args: string[]): string {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${(result.stderr ?? "").trim() || result.error?.message}`);
  return result.stdout;
}
const paths = (output: string) => output.split("\0").filter(Boolean);

function changedFiles(base: string): string[] {
  let from: string;
  try { from = git("merge-base", "--end-of-options", base, "HEAD").trim(); }
  catch { throw new Error(`Cannot compare with ${base}. Fetch it, or name another commit with --base.`); }
  return [
    ...paths(git("diff", "--name-only", "--no-renames", "-z", from, "--")),
    ...paths(git("ls-files", "--others", "--exclude-standard", "-z")),
  ];
}

/** Test files whose worker started them and has not finished; see tests/helpers/environment.ts. */
function runningFiles(markers: string): string[] {
  return readdirSync(markers).map(name => relative(root, readFileSync(join(markers, name), "utf8")).replaceAll("\\", "/")).sort();
}

async function run(files: string[], minutes: number, serial: boolean, extra: string[]): Promise<number> {
  const windows = process.platform === "win32";
  const markers = mkdtempSync(join(tmpdir(), "timber-test-run-"));
  const args = ["test", serial ? "--parallel=1" : "--parallel", `--timeout=${process.platform === "linux" ? 30_000 : 120_000}`,
    "--timings", "tests/timings.json", ...extra, ...files.map(file => `./${file}`)];
  const child = spawn(process.execPath, args, {
    cwd: root, stdio: "inherit", detached: !windows, env: { ...process.env, TIMBER_TEST_RUN: markers },
  });
  const stop = () => {
    if (child.pid === undefined) return;
    if (windows) spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { stop(); process.exit(130); });
  let late: string[] | null = null;
  const timer = setTimeout(() => { late = runningFiles(markers); stop(); }, minutes * 60_000);
  try {
    const code = await new Promise<number>((done, fail) => {
      child.once("error", fail);
      child.once("close", status => done(status ?? 1));
    });
    if (late === null) return code;
    console.error(`\nStopped: the run passed its limit of ${minutes} minutes. Running at that moment:\n${(late as string[]).map(file => `  ${file}`).join("\n") || "  no test file"}`);
    return 124;
  } finally {
    clearTimeout(timer);
    rmSync(markers, { recursive: true, force: true });
  }
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      base: { type: "string" }, all: { type: "boolean" }, shard: { type: "string" }, "update-timings": { type: "boolean" }, serial: { type: "boolean" },
      limit: { type: "string" }, list: { type: "boolean" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) { console.log(usage); return 0; }
  if (values.all && (positionals.length > 0 || values.base !== undefined)) throw new Error("--all takes no files and no --base.");
  if (positionals.length > 0 && values.base !== undefined) throw new Error("Give either test files or --base, not both.");
  if (values.shard !== undefined && !values.all) throw new Error("--shard needs --all.");
  if (values["update-timings"] && !values.all) throw new Error("--update-timings needs --all.");
  if (values.shard !== undefined && !/^[1-9]\d*\/[1-9]\d*$/u.test(values.shard)) throw new Error("--shard looks like 1/3.");
  const minutes = Number(values.limit ?? (values.all ? 20 : 5));
  if (!(minutes > 0 && minutes <= 600)) throw new Error("--limit is a number of minutes, up to 600.");

  const tracked = new Set([...paths(git("ls-files", "-z")), ...paths(git("ls-files", "--others", "--exclude-standard", "-z"))]);
  for (const path of paths(git("ls-files", "--deleted", "-z"))) tracked.delete(path);
  let files: string[];
  if (values.all) files = filesForOs(tracked, process.platform);
  else if (positionals.length > 0) {
    const named = namedFiles(positionals, tracked, process.platform);
    files = named.files;
    for (const file of named.skipped) console.log(`${file} does not run on ${process.platform}: ${skipReason(file, process.platform)}.`);
  }
  else {
    const base = values.base ?? "origin/main";
    const changed = changedFiles(base);
    const selection = relatedFiles(root, changed, tracked, process.platform);
    const chosen = withinBudget(selection.files, changed, timings.files, budgetMs(process.platform));
    files = chosen.files;
    if (chosen.left.length > 0) console.log(`Left to CI, to keep this run short (name a file to run it):\n  ${chosen.left.join("\n  ")}`);
    for (const { file, tests } of selection.shared) console.log(`${file} is used by ${tests} test files; only the smoke tests run here, CI runs the rest.`);
    for (const file of selection.untested) console.log(`No test is close to ${file}.`);
    if (files.length === 0) { console.log(`No test for ${process.platform} is related to the changes since ${base}. Nothing to run.`); return 0; }
  }
  if (files.length === 0) throw new Error("No test file to run.");
  if (values.list) { console.log(files.join("\n")); return 0; }
  console.log(`Running ${files.length} test file${files.length === 1 ? "" : "s"} for ${process.platform}${values.shard ? `, part ${values.shard}` : ""}, for at most ${minutes} minutes.`);
  return run(files, minutes, values.serial ?? false, [
    ...(values.shard ? [`--shard=${values.shard}`] : []), ...(values["update-timings"] ? ["--update-timings"] : []),
  ]);
}

try { process.exitCode = await main(); }
catch (error) { console.error(`${(error as Error).message}\n\n${usage}`); process.exitCode = 2; }
