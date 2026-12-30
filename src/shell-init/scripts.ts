import type { CommandIO } from "../services";
import { fishInitScript } from "./fish";
import { shellInitLines, type InitShell } from "./lines";
import { posixInitScript } from "./posix";
import { powershellInitScript } from "./powershell";

const isInitShell = (shell: string): shell is InitShell => Object.hasOwn(shellInitLines, shell);

export function shellInitScript(shell: string): string | undefined {
  if (shell === "bash" || shell === "zsh") return posixInitScript(shell);
  if (shell === "fish") return fishInitScript();
  if (shell === "powershell") return powershellInitScript();
  return undefined;
}

/** The person's shell as far as the environment tells: SHELL is their login shell, which Git Bash also sets on Windows. */
function currentShell(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): InitShell | undefined {
  const name = env.SHELL?.split(/[\\/]/u).at(-1)?.replace(/\.exe$/iu, "");
  if (!name) return platform === "win32" ? "powershell" : undefined;
  if (name === "pwsh") return "powershell";
  return isInitShell(name) ? name : undefined;
}

/** What `new` and `open` say when no function is loaded. */
export function shellInitHint(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const shell = currentShell(env, platform);
  if (shell === undefined) return "To have Timber move your terminal into the worktree, see: timber shell-init --help\n";
  const { file, line } = shellInitLines[shell];
  return `To have Timber move your terminal into the worktree, add this line to ${file} and open a new terminal:\n  ${line}\n`;
}

/** Setup prints the lines to add; Timber never edits a startup file. */
export function showShellInit(io: Pick<CommandIO, "stdout">, platform: NodeJS.Platform = process.platform): void {
  const shells: InitShell[] = platform === "win32" ? ["powershell"] : ["bash", "zsh", "fish"];
  io.stdout("To have timber open and timber new move your terminal into the worktree, add the line for your shell to its startup file (Timber does not edit it):\n"
    + shells.map(shell => `  ${shellInitLines[shell].file}\n    ${shellInitLines[shell].line}\n`).join(""));
}
