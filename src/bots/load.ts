import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { RepositoryContext } from "../types";
import { BOT_FILE_BYTES, botNameError, parseBotFile, type BotSettings } from "./file";
import { readBounded } from "./read-bounded";
import { cleanLine } from "./text";
import { unlistedRunFile } from "./watch-files";

/** Bot files live here, relative to the primary checkout, which is where an approval digest is defined. */
export const BOTS_DIRECTORY = [".timber", "bots"] as const;
/** The most bot files one repository may hold; past it the list fails rather than drop bots. */
export const BOT_FILE_LIMIT = 100;

export type LoadedBot =
  | { name: string; path: string; digest: string; settings: BotSettings; error: null }
  | { name: string; path: string; digest: string; settings: null; error: string };

export class BotDirectoryError extends Error {}

export function botsDirectory(repository: RepositoryContext): string {
  return join(repository.primaryWorktreeRoot, ...BOTS_DIRECTORY);
}

/**
 * Whether the bots folder exists. A `.timber` or `.timber/bots` that is not a
 * real folder (a symbolic link, a file) is refused, so a bot file is always
 * the repository's own and `new` never writes outside the checkout.
 */
export async function botsDirectoryExists(repository: RepositoryContext): Promise<boolean> {
  let path = repository.primaryWorktreeRoot;
  for (const part of BOTS_DIRECTORY) {
    path = join(path, part);
    let stats;
    try { stats = await lstat(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw new BotDirectoryError(`Cannot read ${BOTS_DIRECTORY.slice(0, BOTS_DIRECTORY.indexOf(part) + 1).join("/")} in the primary checkout.`);
    }
    if (!stats.isDirectory()) throw new BotDirectoryError(`${BOTS_DIRECTORY.slice(0, BOTS_DIRECTORY.indexOf(part) + 1).join("/")} in the primary checkout is not a folder; a symbolic link is not followed.`);
  }
  return true;
}

/** The bot names in the folder, from files ending `.md`, sorted. Other entries are ignored. */
export async function listBotFileNames(repository: RepositoryContext): Promise<string[]> {
  if (!(await botsDirectoryExists(repository))) return [];
  let entries: string[];
  try { entries = await readdir(botsDirectory(repository)); }
  catch { throw new BotDirectoryError("Cannot read .timber/bots in the primary checkout."); }
  const names = entries.filter(entry => entry.endsWith(".md") && entry.length > 3).map(entry => entry.slice(0, -3)).sort();
  if (names.length > BOT_FILE_LIMIT) throw new BotDirectoryError(`.timber/bots holds more than ${BOT_FILE_LIMIT} bot files.`);
  return names;
}

/** A name from the file system, made safe to put in a record. */
function shownName(name: string): string {
  return cleanLine(Array.from(name).slice(0, 80).join(""));
}

/**
 * Read and parse one bot. The digest is SHA-256 of exactly the bytes parsed,
 * so a digest approved from this record always describes these settings.
 * `digest` is "" when the file could not be read. Never throws for the
 * file itself; the folder must already have been checked.
 */
export async function loadBotFile(repository: RepositoryContext, name: string): Promise<LoadedBot> {
  const path = join(botsDirectory(repository), `${name}.md`);
  const failed = (error: string, digest = ""): LoadedBot => ({ name: shownName(name), path: join(botsDirectory(repository), `${shownName(name)}.md`), digest, settings: null, error });
  // The name is checked before it is joined to a path, so `../x` never reads outside the folder.
  const nameError = botNameError(name);
  if (nameError) return failed(nameError);
  let bytes: Uint8Array | "too-large" | "not-a-file";
  try { bytes = await readBounded(path, BOT_FILE_BYTES); }
  catch (error) {
    return failed((error as NodeJS.ErrnoException).code === "ENOENT" ? `No bot file .timber/bots/${name}.md.` : "Cannot read the bot file.");
  }
  if (bytes === "not-a-file") return failed("The bot file is not a regular file; a symbolic link is not followed.");
  if (bytes === "too-large") return failed(`The bot file is larger than ${BOT_FILE_BYTES / 1024} KiB.`);
  const digest = createHash("sha256").update(bytes).digest("hex");
  let source: string;
  try { source = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return { ...failed("The bot file is not valid UTF-8.", digest), path }; }
  const parsed = parseBotFile(name, source.replace(/^\ufeff/u, ""));
  const watch = parsed.ok ? parsed.settings.watch : undefined;
  const error = parsed.ok ? watch === undefined ? null : await unlistedRunFile(repository.primaryWorktreeRoot, watch) : parsed.error;
  return parsed.ok && error === null
    ? { name, path, digest, settings: parsed.settings, error: null }
    : { name, path, digest, settings: null, error: error! };
}

/**
 * Every bot in the folder. Names that differ only in case are both invalid:
 * a macOS or Windows checkout holds only one of the two files, so teammates
 * would read different bots under one name.
 */
export async function loadBots(repository: RepositoryContext): Promise<LoadedBot[]> {
  const names = await listBotFileNames(repository);
  const loaded = await Promise.all(names.map(name => loadBotFile(repository, name)));
  return loaded.map((bot, index) => {
    const other = names.find((name, at) => at !== index && name.toLowerCase() === names[index]!.toLowerCase());
    return other === undefined ? bot
      : { ...bot, settings: null, error: `Another bot file, ${shownName(other)}.md, has the same name ignoring case; rename one.` };
  });
}
