import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { planArena } from "../src/arena/plan";
import { resolveArenaParticipants } from "../src/arena/participants";
import { listArenaNames, readArena, reserveArena, validateArenaAttempt } from "../src/arena/storage";
import { readAppArenaList } from "../src/app-arena/read";
import { clearBaseAssociation, writeBaseAssociation } from "../src/git/base-metadata";
import { resolveBase } from "../src/git/branches";
import { createWorktree } from "../src/git/create-worktree";
import { discoverRepository } from "../src/git/repository";
import { listWorktrees } from "../src/git/worktrees";
import { ensurePrivateFolder, PrivateFolderError } from "../src/platform/private-storage";
import type { RepositoryConfig } from "../src/types";
import { git, withRepository } from "./helpers/git";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const cli = (cwd: string, ...args: string[]) => execa(process.execPath, ["--no-env-file", entry, ...args], {
  cwd, reject: false, timeout: 60_000, env: { CI: "true", XDG_CONFIG_HOME: "/nonexistent/timber-test-config" },
});
const config: RepositoryConfig = { baseBranch: null, remote: null, worktreeDir: null, editor: null, agent: null };

const mode = async (path: string) => (await fs.lstat(path)).mode & 0o777;
const folders = (primary: string) => ({ timber: join(primary, ".git/timber"), backups: join(primary, ".git/timber/backups") });
const made = (path: string) => `Made ${path} private (mode 0700); other users could read it.`;

async function linked(primary: string, directory: string): Promise<string> {
  const target = join(directory, "feature worktree");
  await git(primary, "worktree", "add", "-b", "feature", target);
  return target;
}

async function created(primary: string): Promise<string> {
  const result = await cli(primary, "backup", "create", "feature");
  expect(result.exitCode).toBe(0);
  return /^Backup created: (\S+)$/mu.exec(result.stdout)![1]!;
}

describe.skipIf(process.platform === "win32")("Timber folders that other users can read", () => {
  test("backup commands repair both folders at 0755", async () => {
    const names = ["timber", "backups"] as const;
    await withRepository(async (primary, directory) => {
      await linked(primary, directory);
      await created(primary);
      const paths = folders(primary);
      const widen = async () => { for (const name of names) await fs.chmod(paths[name], 0o755); };
      for (const args of [["backup", "create", "feature"], ["backup", "list"], ["backup", "list", "--json"]]) {
        await widen();
        const result = await cli(primary, ...args);
        expect(result.exitCode).toBe(0);
        for (const name of names) {
          expect(result.stderr).toContain(made(paths[name]));
          expect(await mode(paths[name])).toBe(0o700);
        }
        if (args.includes("--json")) expect(JSON.parse(result.stdout)).toMatchObject({ outcome: "succeeded" });
      }
    });
  });

  test("folders others can write to are refused and left unchanged", async () => {
    const bits = 0o775;
    await withRepository(async (primary, directory) => {
      await linked(primary, directory);
      await created(primary);
      const { backups } = folders(primary);
      await fs.chmod(backups, bits);
      for (const args of [["backup", "create", "feature"], ["backup", "list"]]) {
        const result = await cli(primary, ...args);
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain(`Unsafe Timber folder ${backups}: others can write to it.`);
        expect(result.stderr).toContain(`chmod 700 '${backups}'`);
        expect(await mode(backups)).toBe(bits);
      }
      for (const other of [0o777, 0o720]) {
        await fs.chmod(backups, other);
        await expect(ensurePrivateFolder(backups)).rejects.toThrow("others can write to it");
        expect(await mode(backups)).toBe(other);
      }
    });
  });

  test("a repaired parent does not excuse a writable backups folder, and list --json stays one record", async () => {
    await withRepository(async (primary, directory) => {
      await linked(primary, directory);
      await created(primary);
      const { timber, backups } = folders(primary);
      await fs.chmod(timber, 0o755);
      await fs.chmod(backups, 0o777);
      const result = await cli(primary, "backup", "list", "--json");
      expect(result.exitCode).toBe(1);
      const record = JSON.parse(result.stdout);
      expect(record).toMatchObject({ outcome: "failed", backups: [] });
      expect(record.diagnostic).toContain(backups);
      expect(result.stderr).toBe(made(timber));
      expect(await mode(timber)).toBe(0o700);
      expect(await mode(backups)).toBe(0o777);
    });
  });

  test("a linked folder is refused and its target keeps its mode", async () => {
    await withRepository(async (primary, directory) => {
      await linked(primary, directory);
      const elsewhere = join(directory, "elsewhere");
      await fs.mkdir(elsewhere);
      await fs.chmod(elsewhere, 0o755);
      await fs.symlink(elsewhere, folders(primary).timber);
      for (const args of [["backup", "create", "feature"], ["backup", "list"]]) {
        const result = await cli(primary, ...args);
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain(`Unsafe Timber folder ${folders(primary).timber}: it is a link or not a folder.`);
      }
      expect(await mode(elsewhere)).toBe(0o755);
      expect(await fs.readdir(elsewhere)).toEqual([]);
    });
  });

  test.each([0o700, 0o755])("another user's folder (%d) is refused without a command to run", async bits => {
    await withRepository(async (_primary, directory) => {
      const folder = join(directory, "owned");
      await fs.mkdir(folder);
      await fs.chmod(folder, bits);
      const getuid = spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
      try {
        const refused = await ensurePrivateFolder(folder).then(() => null, (error: unknown) => error);
        expect(refused).toBeInstanceOf(PrivateFolderError);
        expect((refused as Error).message).toContain(`${folder}: it belongs to another user.`);
        expect((refused as Error).message).not.toContain("chmod");
      } finally { getuid.mockRestore(); }
      expect(await mode(folder)).toBe(bits);
    });
  });

  test("checks on each backup inside stay strict", async () => {
    await withRepository(async (primary, directory) => {
      await linked(primary, directory);
      const id = await created(primary);
      const inside = join(folders(primary).backups, id);
      await fs.chmod(inside, 0o755);
      const result = await cli(primary, "backup", "list", "--json");
      expect(JSON.parse(result.stdout)).toMatchObject({ backups: [], notUsable: [{ name: id }] });
      expect(await mode(inside)).toBe(0o755);
    });
  });

  test("arena storage is repaired, or refused by name when others can write to it", async () => {
    await withRepository(async primary => {
      const repository = await discoverRepository(primary);
      const plan = async (name: string) => planArena(repository, config, name,
        resolveArenaParticipants(config, ["manual:2"]), await resolveBase(repository, config, "trunk"));
      await (await reserveArena(repository, await plan("demo"), Buffer.from("task\n"))).close();
      const { timber } = folders(primary);
      const paths = [timber, join(timber, "arenas"), join(timber, "arenas/demo")];
      const widen = async () => { for (const path of paths) await fs.chmod(path, 0o755); };
      const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        await widen();
        expect((await readArena(repository, "demo")).manifest.name).toBe("demo");
        for (const path of paths) expect(await mode(path)).toBe(0o700);
        await widen();
        expect(await listArenaNames(repository)).toEqual(["demo"]);
        await widen();
        await (await reserveArena(repository, await plan("other"), Buffer.from("task\n"))).close();
        expect(await mode(timber)).toBe(0o700);
      } finally { stderr.mockRestore(); }
      await fs.chmod(paths[2]!, 0o777);
      await expect(readArena(repository, "demo")).rejects.toThrow(`${paths[2]}: others can write to it.`);
      expect(await mode(paths[2]!)).toBe(0o777);
    });
  });

  test("app arena reads and attempt checks name a refused folder", async () => {
    await withRepository(async primary => {
      const repository = await discoverRepository(primary);
      const base = await resolveBase(repository, config, "trunk");
      const plan = await planArena(repository, config, "demo", resolveArenaParticipants(config, ["manual:2"]), base);
      const session = await reserveArena(repository, plan, Buffer.from("task\n"));
      try {
        const attempt = plan.attempts[0]!;
        await session.bind(attempt.id, await createWorktree(repository, { kind: "new", branch: attempt.branch, base }, config));
        const bound = session.manifest.attempts[0]!;
        const marker = join(bound.worktreeGitDir!, "timber");
        await fs.chmod(marker, 0o777);
        await expect(validateArenaAttempt(repository, session.manifest, bound)).rejects.toThrow(`${marker}: others can write to it.`);
      } finally { await session.close(); }
      const arenas = join(folders(primary).timber, "arenas");
      await fs.chmod(arenas, 0o777);
      const list = await readAppArenaList(primary, { discoverRepository });
      expect(list.diagnostic).toContain(`${arenas}: others can write to it.`);
      expect(await mode(arenas)).toBe(0o777);
    });
  });

  test.each(["primary", "linked"])("saving and clearing a saved base follow the same rule in the %s worktree", async which => {
    await withRepository(async (primary, directory) => {
      const path = which === "primary" ? primary : await linked(primary, directory);
      const repository = await discoverRepository(path);
      const tree = (await listWorktrees(repository)).find(item => item.path === path)!;
      const folder = join(await git(path, "rev-parse", "--absolute-git-dir"), "timber");
      const record = join(folder, "base.json");
      await writeBaseAssociation(repository, tree, "refs/heads/trunk");
      await fs.chmod(folder, 0o755);
      const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        await writeBaseAssociation(repository, tree, "refs/heads/trunk");
        expect(await mode(folder)).toBe(0o700);
        await fs.chmod(folder, 0o755);
        await clearBaseAssociation(repository, tree);
        expect(await mode(folder)).toBe(0o700);
        expect(stderr).toHaveBeenCalledTimes(2);
      } finally { stderr.mockRestore(); }
      await writeBaseAssociation(repository, tree, "refs/heads/trunk");
      await fs.chmod(folder, 0o777);
      await expect(clearBaseAssociation(repository, tree)).rejects.toThrow("others can write to it");
      await expect(writeBaseAssociation(repository, tree, "refs/heads/trunk")).rejects.toThrow("others can write to it");
      expect(await fs.readFile(record, "utf8")).toContain("refs/heads/trunk");
      expect(await mode(folder)).toBe(0o777);
    });
  });
});

// Real Windows temporary folders can inherit a private ACL, so no refusal is guaranteed there.
test.skipIf(process.platform === "win32")("Windows permissions are only checked, and the refusal names the folder", async () => {
  await withRepository(async (_primary, directory) => {
    const folder = join(directory, "windows");
    await fs.mkdir(folder);
    await fs.chmod(folder, 0o755);
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    let refused: unknown;
    try { refused = await ensurePrivateFolder(folder).then(() => null, (error: unknown) => error); }
    finally { Object.defineProperty(process, "platform", platform); }
    expect(refused).toBeInstanceOf(PrivateFolderError);
    expect((refused as Error).message).toContain(`Unsafe Timber folder ${folder}: Cannot establish private Windows storage.`);
    expect(await mode(folder)).toBe(0o755);
  });
});
