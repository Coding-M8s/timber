import type { completionShells } from "../completion/shells";

export type InitShell = typeof completionShells[number];

/** The line that loads the function, and the startup file it belongs in. */
export const shellInitLines: Record<InitShell, { file: string; line: string }> = {
  // Not `source <(...)`: the Bash 3.2 of macOS reads nothing from it.
  bash: { file: "~/.bashrc", line: 'eval "$(timber shell-init bash)"' },
  zsh: { file: "~/.zshrc", line: 'eval "$(timber shell-init zsh)"' },
  fish: { file: "~/.config/fish/config.fish", line: "timber shell-init fish | source" },
  powershell: { file: "$PROFILE", line: "timber shell-init powershell | Out-String | Invoke-Expression" },
};
