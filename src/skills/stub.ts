import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import stubText from "./stub.md" with { type: "text" };
import type { SkillTarget } from "./targets";

/** The SKILL.md that `skills install` writes. */
export const stubMarkdown: string = stubText;

/**
 * SHA-256 of every stub an earlier Timber release wrote, so an unedited old stub
 * is replaced on install instead of being taken for one the person edited.
 * When the stub changes, add the digest of the old text here.
 */
const previousStubDigests: readonly string[] = [
  "7f69368551a579bb46e6b2a197c47e5d69592cfd7c6073a95e679ff719fa5b20",
  "82d465e90ed591aaa111f52278bdc6b2e63968fb96e74a63d5128645e983ab2e",
  "4c4b425daeb4e765ef1e5ca2405b9f256367ace56da0864496e14582da569104",
  "b7479fe6cd8e1ce2757299dc7fe9a86f7b094439c252f8ad4f9a5711a0d29376",
];

/**
 * missing: no SKILL.md. current: this version's stub. outdated: an earlier
 * Timber stub. modified: anything else, including a symlink, a non-file or a
 * file of another user; Timber does not replace it without --force.
 */
export type StubState = "missing" | "current" | "outdated" | "modified";

export function stubDigest(text: string): string {
  return createHash("sha256").update(text.replace(/\r\n/gu, "\n")).digest("hex");
}

function code(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : undefined;
}

async function info(path: string) {
  try { return await lstat(path); }
  catch (error) { if (code(error) === "ENOENT" || code(error) === "ENOTDIR") return null; throw error; }
}

/** Why Timber must not touch this path, or null when it is absent or a plain entry of the current user. */
async function unsafeEntry(path: string, kind: "folder" | "file", uid: number | undefined): Promise<string | null> {
  const entry = await info(path);
  if (entry === null) return null;
  const plain = kind === "folder" ? entry.isDirectory() : entry.isFile();
  if (entry.isSymbolicLink() || !plain) return `${path} is not a plain ${kind}`;
  return uid !== undefined && entry.uid !== uid ? `${path} belongs to another user` : null;
}

/** Only the `timber` folder and its SKILL.md are checked: the skills folders above may be symlinks. */
export async function unsafeReason(target: SkillTarget, uid: number | undefined): Promise<string | null> {
  return await unsafeEntry(target.folder, "folder", uid) ?? await unsafeEntry(target.file, "file", uid);
}

export async function stubState(target: SkillTarget, uid: number | undefined,
  previousDigests: readonly string[] = previousStubDigests): Promise<StubState> {
  if (await unsafeReason(target, uid) !== null) return "modified";
  if (await info(target.file) === null) return "missing";
  const digest = stubDigest(await readFile(target.file, "utf8"));
  if (digest === stubDigest(stubMarkdown)) return "current";
  return previousDigests.includes(digest) ? "outdated" : "modified";
}

/** Write the stub through a temporary file and a rename, so no reader sees half of it. */
export async function writeStub(target: SkillTarget, uid: number | undefined): Promise<void> {
  const reason = await unsafeReason(target, uid);
  if (reason !== null) throw new Error(`Refusing to write the Timber skill: ${reason}. Nothing was written there.`);
  await mkdir(target.folder, { recursive: true });
  const temporary = join(target.folder, `.SKILL.md.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeFile(temporary, stubMarkdown, { flag: "wx", mode: 0o644 });
    await rename(temporary, target.file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Delete SKILL.md, then the `timber` folder only when nothing else is in it. */
export async function removeStub(target: SkillTarget, uid: number | undefined): Promise<void> {
  const reason = await unsafeReason(target, uid);
  if (reason !== null) throw new Error(`Refusing to remove the Timber skill: ${reason}. Nothing was removed there.`);
  await unlink(target.file);
  try { await rmdir(target.folder); }
  catch (error) { if (code(error) !== "ENOTEMPTY" && code(error) !== "EEXIST") throw error; }
}

/** Follows symlinks: a home config folder kept in a dotfiles checkout still counts. */
export async function folderExists(path: string): Promise<boolean> {
  try { return (await stat(path)).isDirectory(); }
  catch (error) { if (code(error) === "ENOENT" || code(error) === "ENOTDIR") return false; throw error; }
}
