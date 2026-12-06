import { homedir } from "node:os";
import { posix, win32 } from "node:path";

export type SkillScope = "global" | "local";

/**
 * Agents whose skill folders were checked against their own documentation.
 * Every agent here reads the shared `.agents/skills` folder except where a
 * target below says otherwise.
 */
export const skillAgents = ["claude", "codex", "copilot", "gemini", "grok", "amp", "opencode", "qwen", "pi"] as const;
export type SkillAgent = (typeof skillAgents)[number];

export interface SkillTarget {
  /** "shared", or the agent whose own folder this is. */
  id: "shared" | SkillAgent;
  /** Agents that read the stub from this folder. */
  agents: readonly SkillAgent[];
  /** The skills folder; the stub lives in `<skillsDirectory>/timber/SKILL.md`. */
  skillsDirectory: string;
  folder: string;
  file: string;
  /** Folder whose presence means the agent is set up on this machine; null for the shared target. */
  marker: string | null;
}

interface TargetEnvironment {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
}

export function homeDirectory({ platform, env }: TargetEnvironment): string {
  // On Windows, agents find home through the operating system, which uses USERPROFILE.
  return (platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME) || homedir();
}

/** An absolute override such as CLAUDE_CONFIG_DIR, else the default folder under home. */
function configFolder(environment: TargetEnvironment, variable: string, fallback: string): string {
  const path = environment.platform === "win32" ? win32 : posix;
  const value = environment.env[variable];
  return value && path.isAbsolute(value) ? value : path.join(homeDirectory(environment), fallback);
}

/**
 * The folders `skills install` writes for a scope. `root` is the home folder for
 * global and the worktree root for local. Claude Code reads neither
 * `.agents/skills` folder, and Grok Build reads only the global one, so they get
 * their own; every other agent reads the shared one.
 */
export function skillTargets(scope: SkillScope, root: string, environment: TargetEnvironment): SkillTarget[] {
  const path = environment.platform === "win32" ? win32 : posix;
  const shared = skillAgents.filter(agent => agent !== "claude" && (scope === "global" || agent !== "grok"));
  const claudeHome = configFolder(environment, "CLAUDE_CONFIG_DIR", ".claude");
  const grokHome = path.join(homeDirectory(environment), ".grok");
  const target = (id: SkillTarget["id"], agents: readonly SkillAgent[], skillsDirectory: string, marker: string | null): SkillTarget => {
    const folder = path.join(skillsDirectory, "timber");
    return { id, agents, skillsDirectory, folder, file: path.join(folder, "SKILL.md"), marker };
  };
  const targets = [
    target("shared", shared, path.join(root, ".agents", "skills"), null),
    target("claude", ["claude"], scope === "global" ? path.join(claudeHome, "skills") : path.join(root, ".claude", "skills"), claudeHome),
  ];
  if (scope === "local") targets.push(target("grok", ["grok"], path.join(root, ".grok", "skills"), grokHome));
  return targets;
}

export function isSkillAgent(value: string): value is SkillAgent {
  return (skillAgents as readonly string[]).includes(value);
}
