import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { processIdentity } from "../editor-terminals/process-identity";
import { assertPrivateStorage } from "../platform/private-storage";
import {
  BackupRecordError, blobPattern, digest, readPrivateBytes, validateRecord, writePrivateFile, type BackupRecord,
} from "./storage";

/*
 * An `.incomplete-<id>` directory is a backup being made, or what a forced stop left of one.
 * Creation names its process in owner.json so the two can be told apart, and removes that
 * file just before publishing. Releases before this one wrote no owner.
 */

export const ownerFile = "owner.json";

const ownerSchema = z.strictObject({
  // Zero and negative numbers would address process groups.
  pid: z.number().int().positive().max(0x7fffffff),
  /** Kernel start time, which tells a reused pid apart; null where it cannot be read. */
  start: z.string().min(1).nullable(),
  /** Where the pid means something; null never matches. */
  scope: z.string().min(1).nullable(),
});

/** Without a process to check, a directory is left alone until nothing in it has changed for this long. */
const quietMs = 24 * 60 * 60 * 1000;

/** Files a creation can leave, in removal order: the record and owner go last, so a partial removal can be repeated. */
const removalOrder = [blobPattern, /^index$/u, /^index\.lock$/u, /^manifest\.json$/u, /^record\.json$/u, /^owner\.json$/u];

/** One boot's pid namespace on Linux, so a container or another machine is never judged by local pids. */
async function processScope(): Promise<string | null> {
  if (process.platform !== "linux") return `${process.platform} ${hostname()}`;
  try {
    return `${(await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim()} ${await readlink("/proc/self/ns/pid")}`;
  } catch { return null; }
}

export async function writeOwner(directory: string): Promise<void> {
  const owner = { pid: process.pid, start: (await processIdentity())?.start ?? null, scope: await processScope() };
  try { await writePrivateFile(join(directory, ownerFile), JSON.stringify(owner) + "\n"); }
  catch { throw new BackupRecordError("Could not write backup storage; check Git directory permissions and free space. No backup was created."); }
}

async function ownerState(directory: string): Promise<"running" | "gone" | "unknown"> {
  let owner;
  try { owner = ownerSchema.parse(JSON.parse((await readPrivateBytes(join(directory, ownerFile))).toString("utf8"))); }
  catch { return "unknown"; }
  if (owner.scope === null || owner.scope !== await processScope()) return "unknown";
  const current = owner.start === null ? null : await processIdentity(owner.pid);
  if (current) return current.start === owner.start ? "running" : "gone";
  // Anything but "no such process" counts as running.
  try { process.kill(owner.pid, 0); return "running"; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "running"; }
}

export interface LeftoverContents {
  /** File names in removal order. */
  files: string[];
  bytes: number;
  /** Null when record.json is absent or was only partly written. */
  record: BackupRecord | null;
  recordSha256: string | null;
  device: number;
  inode: number;
}

async function readLeftoverRecord(directory: string, id: string): Promise<Pick<LeftoverContents, "record" | "recordSha256">> {
  try {
    const content = await readPrivateBytes(join(directory, "record.json"));
    return { record: validateRecord(JSON.parse(content.toString("utf8")), id), recordSha256: digest(content) };
  } catch { return { record: null, recordSha256: null }; }
}

const rank = (name: string) => removalOrder.findIndex(pattern => pattern.test(name));

/** Read one `.incomplete-<id>` directory. Returns why it must stay, or what removing it would delete. */
export async function inspectLeftover(directory: string, id: string): Promise<LeftoverContents | string> {
  try {
    const info = await lstat(directory);
    await assertPrivateStorage(directory, info, true);
    // Asked first: a running backup changes its files while they are being read.
    const owner = await ownerState(directory);
    if (owner === "running") return "incomplete creation of a backup that is still being made";
    const entries = await readdir(directory, { withFileTypes: true });
    if (entries.some(entry => !entry.isFile() || rank(entry.name) === -1)) {
      return "incomplete creation with unexpected contents; inspect it manually";
    }
    const files = entries.map(entry => entry.name).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    let bytes = 0;
    let changed = files.length ? 0 : info.mtimeMs;
    for (const name of files) {
      const file = await lstat(join(directory, name));
      bytes += file.size;
      changed = Math.max(changed, file.mtimeMs);
    }
    // A time in the future counts as recent.
    if (owner === "unknown" && Date.now() - changed < quietMs) {
      return "incomplete creation that may still be running; not removable until nothing in it has changed for 24 hours";
    }
    return { files, bytes, ...await readLeftoverRecord(directory, id), device: info.dev, inode: info.ino };
  } catch {
    return "incomplete creation that cannot be inspected; inspect it manually";
  }
}
