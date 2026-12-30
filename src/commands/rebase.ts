import type { CommandContext, CommandHandlers, CommandServices, RebaseOptions } from "../services";
import { createRebaseReport } from "../git/rebase";
import { assertResolveTerminal, resolveHandoff, resolveRebase } from "../git/rebase-resolve";
import { runBaseUpdate } from "./base-update";
import { selectRegisteredWorktree } from "./select-worktree";
import { resolveInstructionsSchema } from "../config";

export function createRebaseHandler(
  services: Pick<CommandServices, "discoverRepository" | "loadConfig" | "resolveOpenTarget" | "rebaseWorktree">
    & Partial<Pick<CommandServices, "createBackup" | "launchAgent" | "startRebaseRetention">>,
): NonNullable<CommandHandlers["rebase"]> {
  return async (input, options, context) => {
    if (options.resolve) {
      if (context.machine) throw new Error("--resolve cannot be combined with --result-file; assisted resolution needs an interactive terminal.");
      return resolveCommand(input, options, context);
    }
    if (options.resolveNote !== undefined) throw new Error("--resolve-note requires --resolve.");
    return runBaseUpdate(services, input, context, {
      command: "rebase", past: "rebased", createReport: createRebaseReport,
      attach: report => context.machine?.rebase(report),
      update: (repository, worktree, config, ...report) =>
        services.rebaseWorktree(repository, worktree, config, options.base, context.io, ...report),
    });
  };

  /** Explicit per-invocation opt-in; every refusal here happens before any Git change. */
  async function resolveCommand(input: string, options: RebaseOptions, context: CommandContext): Promise<number> {
    const { createBackup, launchAgent } = services;
    if (!createBackup || !launchAgent) throw new Error("--resolve is unavailable in this embedding.");
    assertResolveTerminal(context);
    if (options.resolveNote !== undefined && !resolveInstructionsSchema.safeParse(options.resolveNote).success) {
      throw new Error("--resolve-note must be nonempty text of at most 4000 characters.");
    }
    if (!input.trim()) throw new Error("Provide an existing branch or absolute worktree path to rebase.");
    const repository = await services.discoverRepository(context.cwd);
    const config = await services.loadConfig(repository);
    const handoff = resolveHandoff(config);
    const selected = await selectRegisteredWorktree(services, repository, config, input, context,
      { command: "rebase", past: "rebased", rerun: "timber rebase --resolve" });
    if (selected === null) { context.io.stdout("Cancelled.\n"); return 0; }
    const { startRebaseRetention } = services;
    return resolveRebase({ rebaseWorktree: services.rebaseWorktree, createBackup, launchAgent, ...startRebaseRetention ? { startRebaseRetention } : {} }, repository, selected, config, handoff,
      { ...(options.base === undefined ? {} : { base: options.base }), ...(options.resolveNote === undefined ? {} : { note: options.resolveNote.trim() }) },
      context);
  }
}
