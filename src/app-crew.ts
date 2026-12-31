import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, rm, type FileHandle } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { APP_HANDOFF_VARIABLE, folderProblem } from "./app-handoff";
import { safeDiagnostic, safeDisplay } from "./display";
import { windowsPrivacyProblem } from "./platform/windows-acl";
import type { CommandContext, CrewRequest } from "./services";

/**
 * How `timber crew` reaches the Timber app from one of its terminals: Timber
 * leaves one request file in the session's private folder and the app answers
 * there. Neither side needs a terminal. What each command sends and prints is in
 * app-crew-commands.ts; the contract is in docs/ide-contract.md, "Crew commands".
 */
const APP_CREW_VARIABLE = "TIMBER_APP_CREW";
/** Older apps set this or TIMBER_APP_HANDOFF, so it marks an app that is too old. */
const APP_STATUS_VARIABLE = "TIMBER_APP_STATUS";

const CREW_EXIT = { answered: 0, failed: 1, notYet: 3, noApp: 4, refused: 5 } as const;

/** The most an `app`, request or reply file may hold: a full text file with every byte escaped still fits. */
const RECORD_LIMIT = 128 * 1024;
/** The most the app's note on a waiting request may hold: a line or two. */
const NOTE_LIMIT = 4 * 1024;

export interface CrewTiming {
  pollMs: number;
  /** How long the app's heartbeat may stand still, over this command's polls, before the app counts as gone. */
  silenceMs: number;
  /** How long one run waits for an answer. */
  waitMs: number;
}

// Under the 120 s after which Claude Code and OpenCode move a command to the background.
const TIMING: CrewTiming = { pollMs: 250, silenceMs: 15_000, waitMs: 100_000 };

export interface CrewDependencies {
  env: Record<string, string | undefined>;
  /** The current user's id, or undefined where the platform has none. */
  uid: number | undefined;
  /** Write the reply to stdout, resolving once it is written. */
  deliver(text: string): Promise<void>;
  timing?: CrewTiming;
}

const appFile = z.object({ schemaVersion: z.number().int(), session: z.string().regex(/^[A-Za-z0-9-]{1,64}$/u),
  commands: z.array(z.string()) });
const requestFile = z.object({ schemaVersion: z.literal(1), id: z.string().regex(/^[0-9a-f]{32}$/u),
  command: z.string(), session: z.string() });
const replyFile = z.discriminatedUnion("outcome", [
  // The other fields of an answer differ by command, which checks them itself.
  z.looseObject({ schemaVersion: z.literal(1), id: z.string(), outcome: z.literal("answered") }),
  z.object({ schemaVersion: z.literal(1), id: z.string(), outcome: z.literal("refused"), reason: z.string() }),
]);
const noteFile = z.object({ schemaVersion: z.literal(1), id: z.string(), reason: z.string() });

/** A crew command, checked and ready to send. */
export interface CrewCommand {
  name: CrewRequest["command"];
  /** The arguments hashed after the command's name, so that running it again finds its request. */
  hashed: (string | null)[];
  /** The request's fields besides the ones every request has. */
  fields: Record<string, string | string[]>;
  /** Checks the fields of an `answered` reply and answers what to print: stdout, and a note for stderr. */
  answer: z.ZodType<{ stdout: string; note?: string }>;
  /** Said when one run ends before the app has replied. */
  notYet: string;
  /** Whether the app's note on why the request waits is added to `notYet`. */
  noted?: boolean;
  /** What the app keeps for a later run if it quits, such as "question". */
  kept: string;
  /** Said when the reply cannot be read: what may already have happened, and what to do. */
  unreadable: string;
}

/** Ends the command with this exit status and this line on stderr. */
export class CrewExit extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export const fail = (message: string) => new CrewExit(CREW_EXIT.failed, message);
const noApp = (message: string) => new CrewExit(CREW_EXIT.noApp, message);
const APP_GONE = "The Timber app is not running, so nobody can answer.";

const errorCode = (error: unknown): string =>
  error instanceof Error && "code" in error ? String(error.code) : "";

/** A failed read or write in the app's folder, naming the sandbox when that is what blocks it. */
function folderError(directory: string, error: unknown): CrewExit {
  if (error instanceof CrewExit) return error;
  const code = errorCode(error);
  // The session ended while the command was at work.
  if (code === "ENOENT") return noApp(APP_GONE);
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
    return fail(`Could not use the Timber app's folder ${safeDisplay(directory)} (${code}). Your agent's sandbox may be blocking it; it needs to read and write there.`);
  }
  return fail(`Could not use the Timber app's folder ${safeDisplay(directory)}${code ? ` (${code})` : ""}.`);
}

/** The file's bytes, up to one past `limit`, so that a longer file shows as such. */
async function readUpTo(file: FileHandle, limit: number): Promise<Buffer> {
  const buffer = Buffer.alloc(limit + 1);
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return buffer.subarray(0, length);
}

/** The text of a regular file of at most `limit` bytes, or null when there is none. Never follows a link unless asked. */
export async function readText(path: string, limit: number, follow = false): Promise<string | null> {
  let file: FileHandle;
  try {
    // O_NONBLOCK so that a FIFO cannot hold the command. Windows has no O_NOFOLLOW.
    file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (follow ? 0 : constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
  try {
    if (!(await file.stat()).isFile()) throw fail(`${safeDisplay(path)} is not a regular file.`);
    const bytes = await readUpTo(file, limit);
    if (bytes.length > limit) throw fail(`${safeDisplay(path)} is larger than ${limit / 1024} KiB.`);
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw fail(`${safeDisplay(path)} is not UTF-8 text.`);
    }
  } finally {
    await file.close();
  }
}

/** Parse one of the folder's JSON files; null when it is absent, undefined when it is not what the contract says. */
async function readRecord<T>(path: string, schema: z.ZodType<T>, limit = RECORD_LIMIT): Promise<T | null | undefined> {
  try {
    const text = await readText(path, limit);
    return text === null ? null : schema.safeParse(JSON.parse(text)).data;
  } catch (error) {
    // Too large, not a file, not UTF-8, a link or not JSON. A blocked read is reported as such.
    if (error instanceof CrewExit || error instanceof SyntaxError || errorCode(error) === "ELOOP") return undefined;
    throw error;
  }
}

/**
 * Why another Windows account may be able to use the folder, or null. Windows has no user ids or
 * modes for `folderProblem` to check. The handoff folder is not held to this: the app makes it in
 * the temporary folder, where other accounts, such as an agent's sandbox users, can have access.
 */
async function windowsFolderProblem(directory: string): Promise<string | null> {
  let reason: string;
  try {
    const problem = await windowsPrivacyProblem(directory);
    if (problem === null) return null;
    reason = problem === "Unexpected owner" ? "it has another owner"
      : problem === "Nonprivate ACL" ? "another account has access to it" : "its access list has an entry Timber cannot check";
  } catch {
    reason = "its owner and access list could not be read";
  }
  return `is not a private folder of this user: ${reason}. On Windows it must be owned by you, with access only for you, SYSTEM and Administrators`;
}

/** The app's folder for this session, or why there is no app to talk to. */
async function appFolder(env: CrewDependencies["env"], uid: number | undefined): Promise<string> {
  const directory = env[APP_CREW_VARIABLE];
  if (!directory) {
    if (env[APP_HANDOFF_VARIABLE] || env[APP_STATUS_VARIABLE]) {
      throw noApp("This Timber app is too old for timber crew. Update the app.");
    }
    throw noApp("timber crew works only in a terminal of the Timber app. In one already, your agent may not pass TIMBER_APP_ variables to its commands.");
  }
  // Before the lookup, so that a relative path is not reported as a gone app.
  if (!isAbsolute(directory)) throw fail(`${APP_CREW_VARIABLE} is not an absolute path.`);
  try {
    await lstat(directory);
  } catch (error) {
    if (errorCode(error) === "ENOENT") throw noApp(APP_GONE);
    throw folderError(directory, error);
  }
  const problem = await folderProblem(directory, uid)
    ?? (process.platform === "win32" ? await windowsFolderProblem(directory) : null);
  if (problem !== null) throw fail(`${APP_CREW_VARIABLE} ${problem}.`);
  return directory;
}

/** The session id from the running app's `app` file, once it says the app can answer this command. */
async function appSession(directory: string, command: string): Promise<string> {
  const app = await readRecord(join(directory, "app"), appFile);
  if (app === null) throw noApp(APP_GONE);
  if (app === undefined) throw fail("The Timber app's `app` file could not be read.");
  if (app.schemaVersion > 1) throw noApp("The Timber app is newer than this timber. Run: timber update");
  if (app.schemaVersion < 1 || !app.commands.includes(command)) {
    throw noApp(`This Timber app is too old for timber crew ${command}. Update the app.`);
  }
  return app.session;
}

/**
 * Leave the request, or join the one an earlier run of the same command left,
 * and answer its id. `link` puts the finished file in place only when there is
 * none, so two runs at once share one request.
 */
async function leaveRequest(directory: string, path: string, session: string, { name, fields }: CrewCommand): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = await readRecord(path, requestFile);
    if (existing === undefined) throw fail(`${safeDisplay(path)} is not a request Timber wrote. Delete it and run again.`);
    if (existing !== null) {
      if (existing.session === session) return existing.id;
      // The app never accepts it, so waiting on it would never end.
      await rm(path, { force: true });
    }
    const id = randomBytes(16).toString("hex");
    const temporary = join(directory, `.${id}.tmp`);
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(`${JSON.stringify({ schemaVersion: 1, id, command: name, session, ...fields })}\n`);
      await file.sync();
      await file.close();
      await link(temporary, path);
      return id;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    } finally {
      await file.close().catch(() => undefined);
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }
  throw fail("Another run of this command kept changing the request. Run it again.");
}

/** App text on the terminal: line breaks and tabs stay, every other control character is shown escaped. */
export function printable(text: string): string {
  return text.replaceAll("\r\n", "\n").split("\n").map(line => line.split("\t").map(safeDiagnostic).join("\t")).join("\n");
}

interface Waiting {
  command: CrewCommand;
  directory: string;
  requestPath: string;
  id: string;
}

const notePath = (directory: string, id: string) => join(directory, `${id}.note.json`);

/** What a run that got no reply says: `notYet`, with the reason from the app's note when there is a usable one. */
async function stillWaiting({ command, directory, id }: Waiting): Promise<string> {
  if (!command.noted) return command.notYet;
  // The note only explains the wait, so one that cannot be used, for any cause, is no note.
  const note = await readRecord(notePath(directory, id), noteFile, NOTE_LIMIT).catch(() => null);
  const reason = note?.id === id ? note.reason.trim() : "";
  if (reason === "") return command.notYet;
  return `${command.notYet.replace(/\.$/u, ":")} ${safeDiagnostic(reason)}${/[.!?]$/u.test(reason) ? "" : "."}`;
}

/** Print the reply to this request if the app has written it; answers the exit status, or null when there is none yet. */
async function takeReply({ command, directory, requestPath, id }: Waiting, context: CommandContext,
  deliver: CrewDependencies["deliver"]): Promise<number | null> {
  const path = join(directory, `${id}.reply.json`);
  const reply = await readRecord(path, replyFile);
  if (reply === null) return null;
  // The request goes first: a run that finds it gone looks for the reply once more.
  const discard = async () => {
    if ((await readRecord(requestPath, requestFile))?.id === id) await rm(requestPath, { force: true });
    await rm(path, { force: true });
    // Whatever cannot be removed here must not fail a reply that was delivered.
    await rm(notePath(directory, id), { force: true }).catch(() => undefined);
  };
  if (reply?.id === id && reply.outcome === "refused") {
    await discard();
    throw new CrewExit(CREW_EXIT.refused, `The Timber app refused: ${safeDiagnostic(reply.reason)}`);
  }
  const output = reply?.id === id ? command.answer.safeParse(reply).data : undefined;
  if (output === undefined) {
    await discard();
    throw fail(`The Timber app's reply could not be read. ${command.unreadable}`);
  }
  // Deleted only once written, so a closed pipe does not lose the reply.
  try {
    await deliver(output.stdout);
  } catch (error) {
    throw fail(`Could not print the app's reply (${errorCode(error)}). Run the command again to get it.`);
  }
  if (output.note !== undefined) context.io.stderr(output.note);
  await discard();
  return CREW_EXIT.answered;
}

/**
 * Whether the app has stopped touching its `app` file: removed, or unchanged
 * for `silenceMs` of polling. Each poll counts for at most two intervals, so
 * time the machine slept does not count, whatever the clock does during sleep.
 */
function heartbeat(path: string, { pollMs, silenceMs }: CrewTiming): () => Promise<boolean> {
  let beat: number | null = null;
  let last = performance.now();
  let silent = 0;
  return async () => {
    const app = await lstat(path).catch(error => {
      if (errorCode(error) === "ENOENT") return null;
      throw error;
    });
    if (app === null) return true;
    const now = performance.now();
    silent = app.mtimeMs === beat ? silent + Math.min(now - last, 2 * pollMs) : 0;
    beat = app.mtimeMs;
    last = now;
    return silent >= silenceMs;
  };
}

/** Why the wait ends once the app is gone, saying the request is kept only while its folder is there. */
async function appQuit({ directory, command }: Waiting): Promise<CrewExit> {
  const there = await lstat(directory).then(() => true, () => false);
  return noApp(there ? `${APP_GONE} Your ${command.kept} is kept; run the same command again once the app is back.` : APP_GONE);
}

async function awaitReply(waiting: Waiting, context: CommandContext, deliver: CrewDependencies["deliver"],
  timing: CrewTiming): Promise<number> {
  const { directory, requestPath, id } = waiting;
  const started = performance.now();
  const appGone = heartbeat(join(directory, "app"), timing);
  for (;;) {
    const status = await takeReply(waiting, context, deliver);
    if (status !== null) return status;
    if (await appGone()) {
      // The app may have answered and then quit since the look above.
      const last = await takeReply(waiting, context, deliver);
      if (last !== null) return last;
      throw await appQuit(waiting);
    }
    if ((await readRecord(requestPath, requestFile))?.id !== id) {
      const last = await takeReply(waiting, context, deliver);
      if (last !== null) return last;
      // A session folder being deleted can lose the request before its `app` file, so look again after a poll.
      await new Promise(done => setTimeout(done, timing.pollMs));
      if (await appGone()) throw await appQuit(waiting);
      throw fail("Another run of this command already received the answer.");
    }
    if (performance.now() - started >= timing.waitMs) {
      throw new CrewExit(CREW_EXIT.notYet, `${await stillWaiting(waiting)} Run the same command again to keep waiting.`);
    }
    await new Promise(done => setTimeout(done, timing.pollMs));
  }
}

/**
 * Send one crew command and print its reply. `prepare` checks the arguments and
 * reads the file, and runs only once there is an app that can answer. Answers
 * the exit status; the reply goes to stdout, everything else to stderr.
 */
export async function throughApp(name: CrewCommand["name"], prepare: () => Promise<CrewCommand>, context: CommandContext,
  dependencies: CrewDependencies): Promise<number> {
  const { env, uid, deliver, timing = TIMING } = dependencies;
  try {
    const directory = await appFolder(env, uid);
    try {
      const session = await appSession(directory, name);
      const command = await prepare();
      const hash = createHash("sha256").update(JSON.stringify([name, ...command.hashed])).digest("hex").slice(0, 32);
      const requestPath = join(directory, `${name}-${hash}.request.json`);
      const id = await leaveRequest(directory, requestPath, session, command);
      return await awaitReply({ command, directory, requestPath, id }, context, deliver, timing);
    } catch (error) {
      throw folderError(directory, error);
    }
  } catch (error) {
    if (!(error instanceof CrewExit)) throw error;
    context.io.stderr(`${error.status === CREW_EXIT.notYet ? "" : "error: "}${error.message}\n`);
    return error.status;
  }
}
