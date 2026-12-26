import { randomBytes } from "node:crypto";
import { lstat, open, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { safeDisplay, shellQuoteForDisplay } from "./display";
import { setupRetryCommand } from "./hooks";
import type { CommandIO } from "./services";
import type { RepositoryContext, Worktree } from "./types";

/**
 * Handing a created worktree to the Timber app. The app's terminals set
 * TIMBER_APP_HANDOFF to a private folder it watches. In an interactive one,
 * `new` and `open` that create a worktree write one record there in place of
 * running the agent in the invoking terminal, and the app opens the worktree's
 * session: the agent, or a shell. The editor still runs here first, and so
 * does setup unless the app also sets TIMBER_APP_HANDOFF_SETUP to 1, saying it
 * runs setup itself in its own session.
 */
export const APP_HANDOFF_VARIABLE = "TIMBER_APP_HANDOFF";
/** Set to exactly "1" beside TIMBER_APP_HANDOFF by an app that runs setup itself. */
export const APP_HANDOFF_SETUP_VARIABLE = "TIMBER_APP_HANDOFF_SETUP";

/** The one record a handoff writes. Field names follow the --result-file record. */
export interface AppHandoffRecord {
  schemaVersion: 1;
  command: "new" | "open";
  repository: { primaryWorktreeRoot: string };
  worktree: { path: string; branch: string | null };
  /** Whether Timber would have started an agent: the workflow's, else the ordinary one. The record never names it. */
  agent: boolean;
  /** The selected workflow, independent of where setup runs. */
  workflow?: string;
  /**
   * Present only when configured setup scripts were skipped for the app to run.
   * `workflow` is the invocation's --workflow name, or null.
   */
  setup?: { skipped: true; workflow: string | null };
}

export interface AppHandoff {
  /** Whether the app runs setup itself, so a handoff that creates a worktree skips it here. */
  readonly setupInApp: boolean;
  /** Write the record once. Throws when it cannot be written. */
  handOff(record: AppHandoffRecord): Promise<void>;
}

export interface AppHandoffEnvironment {
  value: string | undefined;
  /** The raw TIMBER_APP_HANDOFF_SETUP value; only "1" opts in. */
  setup: string | undefined;
  interactive: boolean;
  /** The current user's id, or undefined where the platform has none. */
  uid: number | undefined;
}

/**
 * The handoff for this process, or null to behave as outside the app. Checked
 * before any command work, so an unusable folder is decided before Git changes.
 * Only an interactive terminal hands off: a tool running Timber without one
 * inside an app session keeps today's behavior and never moves the window.
 */
export async function resolveAppHandoff(environment: AppHandoffEnvironment, io: Pick<CommandIO, "stderr">): Promise<AppHandoff | null> {
  const directory = environment.value;
  if (directory === undefined || directory === "" || !environment.interactive) return null;
  const problem = await folderProblem(directory, environment.uid);
  if (problem !== null) {
    io.stderr(`warning: ${APP_HANDOFF_VARIABLE} ${problem}; running as outside the Timber app.\n`);
    return null;
  }
  return { setupInApp: environment.setup === "1", handOff: record => writeRecord(directory, record) };
}

/** Why a folder named by the app cannot be used, or null. Shared with `timber crew`. */
export async function folderProblem(directory: string, uid: number | undefined): Promise<string | null> {
  if (!isAbsolute(directory)) return "is not an absolute path";
  const info = await lstat(directory).catch(() => null);
  if (info === null) return "names a folder that does not exist";
  if (info.isSymbolicLink() || !info.isDirectory()) return "is not a folder";
  if (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0)) return "is not a private folder of this user";
  return null;
}

async function writeRecord(directory: string, record: AppHandoffRecord): Promise<void> {
  const name = `${Date.now()}-${process.pid}-${randomBytes(6).toString("hex")}`;
  // The app reads only *.json, so it never sees a record half written.
  const temporary = join(directory, `.${name}.tmp`);
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(`${JSON.stringify(record)}\n`);
    await file.sync();
  } catch (error) {
    await file.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  await file.close();
  try {
    await rename(temporary, join(directory, `${name}.json`));
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Whether a handoff that creates a worktree leaves its configured setup to the app. */
export function leavesSetupToApp(handoff: AppHandoff | undefined, hasSetup: boolean, runsSetup: boolean): boolean {
  return handoff?.setupInApp === true && hasSetup && runsSetup;
}

/**
 * Setup the invocation left to the app; `left` is false when it ran here or there was none.
 * `workflow` is the invocation's --workflow name whether or not `left` is true.
 */
interface LeftSetup {
  left: boolean;
  workflow: string | null | undefined;
}

/** A failure after setup was left to the app also names, on a line of its own, the setup that has not run. */
export function withSetupNotRun(message: string, setup: LeftSetup, path: string): string {
  return setup.left ? `${message}\nSetup has not run. Run it with: ${setupRetryCommand(path, setup.workflow ?? undefined)}` : message;
}

/**
 * Hand a worktree to the app and say so. A failure keeps the worktree and
 * never starts the agent or setup here instead: it reports the commands that
 * run them. Answers the exit status.
 */
export async function handOffToApp(
  handoff: AppHandoff, command: AppHandoffRecord["command"], repository: RepositoryContext, worktree: Worktree,
  agent: boolean, setup: LeftSetup, io: CommandIO,
): Promise<number> {
  try {
    await handoff.handOff({ schemaVersion: 1, command, repository: { primaryWorktreeRoot: repository.primaryWorktreeRoot },
      worktree: { path: worktree.path, branch: worktree.branch }, agent,
      ...(setup.workflow == null ? {} : { workflow: setup.workflow }),
      ...(setup.left ? { setup: { skipped: true, workflow: setup.workflow ?? null } } : {}) });
  } catch (error) {
    const reason = error instanceof Error && "code" in error ? ` (${String(error.code)})` : "";
    const retry = agent ? ` Start the agent with: timber open --agent --no-editor -- ${shellQuoteForDisplay(worktree.path)}` : "";
    io.stderr(`${withSetupNotRun(`error: Could not hand the worktree to the Timber app${reason}. Workspace retained at ${safeDisplay(worktree.path)}.${retry}`, setup, worktree.path)}\n`);
    return 1;
  }
  io.stdout(`Opening ${safeDisplay(worktree.path)} in the Timber app${agent ? " with its agent" : ""}.\n`);
  if (setup.left) io.stdout("Setup will run in the Timber app.\n");
  return 0;
}
