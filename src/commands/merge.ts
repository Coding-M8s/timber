import type { CommandHandlers, CommandServices } from "../services";
import { createMergeReport } from "../git/merge";
import { runBaseUpdate } from "./base-update";

export function createMergeHandler(
  services: Pick<CommandServices, "discoverRepository" | "loadConfig" | "resolveOpenTarget" | "mergeWorktree">,
): NonNullable<CommandHandlers["merge"]> {
  return (input, options, context) => runBaseUpdate(services, input, context, {
    command: "merge", past: "merged", createReport: createMergeReport,
    attach: report => context.machine?.merge(report),
    update: (repository, worktree, config, ...report) =>
      services.mergeWorktree(repository, worktree, config, options.base, context.io, ...report),
  });
}
