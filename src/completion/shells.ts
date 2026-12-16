import { bashCompletionScript } from "./bash";
import { fishCompletionScript } from "./fish";
import { powershellCompletionScript } from "./powershell";
import { zshCompletionScript } from "./zsh";

export const completionShells = ["bash", "zsh", "fish", "powershell"] as const;

export function completionScript(shell: string): string | undefined {
  if (shell === "bash") return bashCompletionScript();
  if (shell === "zsh") return zshCompletionScript();
  if (shell === "fish") return fishCompletionScript();
  if (shell === "powershell") return powershellCompletionScript();
  return undefined;
}
