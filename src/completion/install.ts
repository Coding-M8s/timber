import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { completionDirectory } from "../config-paths";
import { safeDiagnostic, safeDisplay, shellQuoteForDisplay } from "../display";
import type { CommandIO } from "../services";
import { completionScript } from "./shells";

/** PowerShell has no file: its profile line runs timber completion powershell directly. */
const fileShells = ["bash", "zsh", "fish"] as const;
type CompletionShell = typeof fileShells[number];

const fileNames: Record<CompletionShell, string> = { bash: "completion.bash", zsh: "_timber", fish: "completion.fish" };
const startupFiles: Record<CompletionShell, string> = {
  bash: "~/.bashrc", zsh: "~/.zshrc", fish: "~/.config/fish/config.fish",
};

/** Where setup writes each shell's completion file. */
export function completionFiles(env: NodeJS.ProcessEnv = process.env): { shell: CompletionShell; path: string }[] {
  return fileShells.map(shell => ({ shell, path: join(completionDirectory(env), fileNames[shell]) }));
}

/** The startup line a user adds by hand. It stays quiet when the file is gone, for example after uninstall. */
export function completionStartupLine(shell: CompletionShell, path: string): string {
  if (shell === "fish") {
    const quoted = "'" + path.replace(/[\\']/gu, "\\$&") + "'";
    return `test -r ${quoted}; and source ${quoted}`;
  }
  const quoted = shellQuoteForDisplay(path);
  return `[[ -r ${quoted} ]] && source ${quoted}`;
}

async function writeCompletionFile(path: string, source: string): Promise<void> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (info && !info.isFile()) throw new Error("it is a symlink or not a regular file");
  if (info && await readFile(path, "utf8") === source) return;
  await mkdir(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.timber-completion-${randomUUID()}.tmp`);
  try {
    const file = await open(temporary, "wx", 0o644);
    try { await file.writeFile(source); } finally { await file.close(); }
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

/**
 * Write every shell's completion file and print the line that loads it. Never edits a startup file.
 * A file that cannot be written is a warning, because setup has already saved its settings.
 */
export async function installCompletions(io: CommandIO, env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform === "win32") return;
  const lines: string[] = [];
  for (const { shell, path } of completionFiles(env)) {
    try {
      await writeCompletionFile(path, completionScript(shell)!);
      lines.push(`  ${startupFiles[shell]}\n    ${safeDisplay(completionStartupLine(shell, path))}\n`);
    } catch (error) {
      io.stderr(`warning: could not write ${shell} completion at ${safeDisplay(path)}: ${safeDiagnostic(error instanceof Error ? error.message : String(error))}\n`);
    }
  }
  if (lines.length) {
    io.stdout(`Wrote shell completion files. For Tab completion, add the line for your shell to its startup file (Timber does not edit it):\n${lines.join("")}`
      + "Zsh also needs this in ~/.zshrc unless a framework already runs it: autoload -Uz compinit; compinit\n");
  }
}
