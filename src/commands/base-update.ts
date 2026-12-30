import type { BaseUpdateReport } from "../git/base-update";
import type { CommandContext, CommandServices } from "../services";
import type { RepositoryConfig, RepositoryContext, Worktree } from "../types";
import { selectRegisteredWorktree } from "./select-worktree";

interface BaseUpdateCommand<Done extends string> {
  command: "rebase" | "merge";
  past: "rebased" | "merged";
  createReport(): BaseUpdateReport<Done>;
  /** Attach the live report to the machine record, when there is one. */
  attach(report: BaseUpdateReport<Done>, context: CommandContext): void;
  /** `report` is passed only with a machine record. */
  update(repository: RepositoryContext, worktree: Worktree, config: RepositoryConfig, ...report: [BaseUpdateReport<Done>?]): Promise<number>;
}

/** Select only registered worktrees; execution owns fresh preflight and mutation. */
export async function runBaseUpdate<Done extends string>(
  services: Pick<CommandServices, "discoverRepository" | "loadConfig" | "resolveOpenTarget">,
  input: string, context: CommandContext, operation: BaseUpdateCommand<Done>,
): Promise<number> {
  const { command, past } = operation;
  // Result-file mode reports through the record; a stop before Git runs is a refusal.
  const report = context.machine ? operation.createReport() : undefined;
  if (report) operation.attach(report, context);
  if (!input.trim()) throw new Error(`Provide an existing branch or absolute worktree path to ${command}.`);
  const repository = await services.discoverRepository(context.cwd);
  await context.machine?.repository(repository);
  const config = await services.loadConfig(repository);
  // A machine consumer gets exact-selection guidance, never a chooser.
  const { choose: _choose, ...withoutChooser } = context;
  const selectionContext = report ? withoutChooser : context;
  const selected = await selectRegisteredWorktree(services, repository, config, input, selectionContext,
    { command, past, rerun: `timber ${command}` },
    // Only the machine record snapshots status; a plain run inspects at preflight.
    { inspectStatus: report !== undefined });
  if (selected === null) { context.io.stdout("Cancelled.\n"); return 0; }
  if (!report) return operation.update(repository, selected, config);
  // Snapshot before the update; the saved base is read again afterwards.
  await context.machine?.worktree(selected, false);
  try {
    return await operation.update(repository, selected, config, report);
  } finally {
    await context.machine?.refreshMetadata();
  }
}
