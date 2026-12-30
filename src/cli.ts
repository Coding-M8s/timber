// App, machine-only, completion and arena parsing code loads inside its actions, so a
// command such as `ls --json` loads only what it runs.
import { runMachineCommand } from "./machine";
import type { ArenaGroupToken } from "./arena/types";
import type { ArenaNewOptions, ArenaResumeOptions, ArenaPickOptions } from "./arena/types";
import { Command, CommanderError } from "commander";
import { version } from "../package.json";
import { shellInitLines } from "./shell-init/lines";
import { FormattedError, safeDiagnostic } from "./display";
import type { CommandContext, CommandHandlers, CrewRequest, NewOptions, OpenOptions } from "./services";
import type { CleanupOptions } from "./types";
import type { AppIssuesOptions } from "./app-issues/read";
import type { IssueUpdateOptions } from "./app-issue-update/read";
import type { IssueCreateOptions } from "./app-issue-create/read";

function requireSuppressedLaunches(options: { editor?: boolean; agent?: boolean }): void {
  if (options.editor !== false || options.agent !== false) {
    throw new Error("--result-file requires explicit --no-editor and --no-agent. Setup hooks still run unless --no-setup is given.");
  }
}

const repeatedValue = (value: string, previous: string[] | undefined) => [...(previous ?? []), value];

const placeholder = (name: string, ticket: string) => async (): Promise<void> => {
  throw new Error(`timber ${name} is not implemented yet (${ticket}). See timber ${name} --help.`);
};

export const placeholderHandlers: CommandHandlers = {
  setup: placeholder("setup", "TIM-18"),
  new: placeholder("new", "TIM-12"),
  open: placeholder("open", "TIM-13"),
  list: placeholder("ls", "TIM-14"),
  done: placeholder("done", "TIM-15"),
};

export interface CliDependencies {
  context: CommandContext;
  handlers?: CommandHandlers;
}

/** Build one source of truth for dispatch, help and completion metadata. */
export function createCli(dependencies: CliDependencies, onExitCode: (code: number) => void = () => {}): Command {
  const { context, handlers = placeholderHandlers } = dependencies;
  const program = new Command()
    .name("timber")
    .version(version)
    .description("Manage Git worktrees.")
    .exitOverride()
    // Lets `timber update --version <tag>` reach the subcommand instead of printing Timber's own version.
    .enablePositionalOptions()
    .configureOutput({ writeOut: context.io.stdout, writeErr: context.io.stderr });

  function resultOptions(command: Command): Command {
    return command.option("--result-file <path>", "Write an experimental v1 JSON outcome to a new file; requires --no-editor --no-agent");
  }

  function agentOptions(command: Command): Command {
    const choices = new Set<string>();
    return command
      .option("--agent", "Run the configured agent in this terminal, or in an editor terminal with an enabled Orca or VS Code integration")
      .option("--no-agent", "Skip the configured agent")
      .on("option:agent", () => { choices.add("enable"); })
      .on("option:no-agent", () => { choices.add("disable"); })
      .hook("preAction", () => {
        if (choices.size > 1) command.error("Conflicting options: --agent and --no-agent.");
      });
  }

  function editorOptions(command: Command): Command {
    const choices = new Set<string>();
    return command
      .option("--editor", "Open the configured editor for this command")
      .option("--no-editor", "Skip opening the configured editor")
      .on("option:editor", () => { choices.add("enable"); })
      .on("option:no-editor", () => { choices.add("disable"); })
      .hook("preAction", () => {
        if (choices.size > 1) command.error("Conflicting options: --editor and --no-editor.");
      });
  }

  function workflowOptions(command: Command): Command {
    let count = 0;
    return command
      .option("-w, --workflow <name>", "Select a named worktree workflow")
      .option("--w <name>", "Alias for --workflow")
      .on("option:workflow", () => { count++; })
      .on("option:w", () => { count++; })
      .hook("preAction", () => {
        if (count > 1) command.error("Specify a workflow only once; workflow aliases conflict.");
      });
  }

  resultOptions(workflowOptions(agentOptions(editorOptions(program.command("new <branch...>")))))
    .description("Create a worktree from a branch, sentence, or default tracker issue; explicit github:<number>, linear:<KEY>, jira:<KEY> and named workflows are supported")
    .option("--base <ref>", "Override the configured base branch, or start from a tag or full commit hash; a remote branch is fetched first")
    .option("--branch <name>", "Use this branch name for an issue selector instead of generating one; must start with the issue ID, for example GH-12- or ENG-42-")
    .option("--remote <name>", "Select the GitHub issue remote only; does not change --base")
    .option("-c", "Allow a closed or completed GitHub, Linear, or Jira issue; does not reopen it")
    .option("--no-setup", "Skip post_create hooks; run them later with timber open --setup")
    .option("--assign", "Assign the issue to your tracker account after creating the worktree; refuses if someone else has it")
    .option("--reassign", "Like --assign, but replace another assignee (GitHub: you become the only assignee)")
    .addHelpText("after", "\nChecks local branches and the configured (or every) remote before creating, so it needs network access when remotes exist.\nIf the name already exists on a remote, asks whether you meant timber open (Cancel is the default); without a terminal it refuses and prints the exact timber open command.\nA remote that cannot be checked also refuses. --base cannot be combined with an existing branch.\n--branch keeps the issue link and skips max_generated_branch_name_length. It is refused without an issue,\nincluding when a default tracker lookup finds no issue.")
    .action(async (branch: string[], options: { resultFile?: string; base?: string; workflow?: string; w?: string; editor?: boolean; agent?: boolean; remote?: string; branch?: string; c?: boolean; setup?: boolean; assign?: boolean; reassign?: boolean }) => {
      const normalized: NewOptions = {
        ...(options.branch === undefined ? {} : { branch: options.branch }),
        ...(options.setup === false ? { setup: false as const } : {}),
        ...(options.assign === true ? { assign: true } : {}),
        ...(options.reassign === true ? { reassign: true } : {}),
        ...(options.remote === undefined ? {} : { remote: options.remote }),
        ...(options.c === true ? { allowClosed: true } : {}),
        ...(options.base === undefined ? {} : { base: options.base }),
        ...(options.workflow === undefined && options.w === undefined ? {} : { workflow: options.workflow ?? options.w }),
        ...(options.editor === undefined ? {} : { editor: options.editor }),
        ...(options.agent === undefined ? {} : { agent: options.agent }),
      };
      if (options.resultFile !== undefined) {
        requireSuppressedLaunches(normalized);
        onExitCode(await runMachineCommand("new", context, machineContext => handlers.new(branch.join(" "), normalized, machineContext), options.resultFile));
      } else {
        onExitCode((await handlers.new(branch.join(" "), normalized, context)) ?? 0);
      }
    });

  const setupChoices = new Set<string>();
  resultOptions(workflowOptions(agentOptions(editorOptions(program.command("open <input>")))))
    .description("Open an existing branch or worktree; a worktree it creates saves a base")
    .option("--base <ref>", "Base to save when this creates the worktree (same forms as timber new --base); refused for an existing worktree")
    .option("--setup", "Rerun ordinary and workflow post_create hooks in the selected worktree")
    .option("--no-setup", "Skip post_create hooks even when this creates the worktree")
    .option("--issue <selector>", "Link a tracker issue (github:<number>, jira:<KEY>, linear:<KEY>) to the worktree")
    .option("--replace-issue", "Replace a different existing issue link instead of refusing; requires --issue")
    .addHelpText("after", "\nWhen open creates a worktree for an existing branch, it saves --base, or the base timber new would use by default.\nThe base is checked offline: unlike timber new --base, a remote branch is not fetched. Without --base, a default that cannot be resolved,\nor that is the branch itself, saves no base and prints a warning. Opening an existing worktree never changes\nits base and refuses --base; change it with timber base --set <ref>.")
    .on("option:setup", () => { setupChoices.add("enable"); })
    .on("option:no-setup", () => { setupChoices.add("disable"); })
    .hook("preAction", command => {
      if (setupChoices.size > 1) command.error("Conflicting options: --setup and --no-setup.");
      const chosen = command.opts<{ issue?: string; replaceIssue?: boolean }>();
      if (chosen.replaceIssue === true && chosen.issue === undefined) command.error("--replace-issue requires --issue <selector>.");
    })
    .action(async (input: string, options: { resultFile?: string; workflow?: string; w?: string; editor?: boolean; setup?: boolean; agent?: boolean; issue?: string; replaceIssue?: boolean; base?: string }) => {
      const normalized: OpenOptions = {
        ...(options.base === undefined ? {} : { base: options.base }),
        ...(options.issue === undefined ? {} : { issue: options.issue }),
        ...(options.replaceIssue === true ? { replaceIssue: true } : {}),
        ...(options.workflow === undefined && options.w === undefined ? {} : { workflow: options.workflow ?? options.w }),
        ...(options.editor === undefined ? {} : { editor: options.editor }),
        ...(options.setup === undefined ? {} : { setup: options.setup }),
        ...(options.agent === undefined ? {} : { agent: options.agent }),
      };
      if (options.resultFile !== undefined) {
        requireSuppressedLaunches(normalized);
        onExitCode(await runMachineCommand("open", context, machineContext => handlers.open(input, normalized, machineContext), options.resultFile));
      } else {
        onExitCode((await handlers.open(input, normalized, context)) ?? 0);
      }
    });

  program.command("rebase <branch-or-worktree>")
    .description("Rebase an existing worktree onto its saved base; leave conflicts for manual resolution, or --resolve with your assistant")
    .option("--base <ref>", "Override and remember the base (remote/branch, plain remote branch, refs/heads/local-branch, tag, or full commit hash)")
    .option("--resolve", "Ask the configured [agent] to resolve conflicts; attaches to an already-paused rebase")
    .option("--resolve-note <text>", "Extra instructions for the assistant in this run (requires --resolve)")
    .option("--result-file <path>", "Write an experimental v1 JSON outcome to a new file")
    .addHelpText("after", "\nRewrites commit IDs, including published commits. No automatic stash, abort, push or tool launch.\nResolve and stage conflicts, then use native git rebase --continue or --abort in the target worktree.\nRemote bases are fetched; local bases are used as-is and must be up to date.\nWith --resolve, Timber backs up the paused worktree, then runs the assistant in this terminal.\nIt asks before continuing a staged rebase. The assistant's limits are instructed, not enforced.")
    .action(async (input: string, options: { base?: string; resolve?: boolean; resolveNote?: string; resultFile?: string }) => {
      const rebase = handlers.rebase;
      if (!rebase) throw new Error("Rebase handler is unavailable in this embedding.");
      const normalized = {
        ...(options.base === undefined ? {} : { base: options.base }),
        ...(options.resolve === true ? { resolve: true } : {}),
        ...(options.resolveNote === undefined ? {} : { resolveNote: options.resolveNote }),
      };
      onExitCode(options.resultFile === undefined
        ? await rebase(input, normalized, context)
        : await runMachineCommand("rebase", context, machineContext => rebase(input, normalized, machineContext), options.resultFile));
    });

  program.command("merge <branch-or-worktree>")
    .description("Merge a worktree's saved base into its branch; leave conflicts for manual resolution")
    .option("--base <ref>", "Override and remember the base (remote/branch, plain remote branch, refs/heads/local-branch, tag, or full commit hash)")
    .option("--result-file <path>", "Write an experimental v1 JSON outcome to a new file")
    .addHelpText("after", "\nKeeps existing commit IDs: fast-forwards a branch with no commits of its own, otherwise adds one merge\ncommit. Use this for a branch others are built on; use rebase for a linear history. The base never changes.\nNo automatic stash, abort, push or tool launch. Resolve and stage conflicts, then use native\ngit merge --continue or --abort in the target worktree.\nRemote bases are fetched; local bases are used as-is and must be up to date.")
    .action(async (input: string, options: { base?: string; resultFile?: string }) => {
      const merge = handlers.merge;
      if (!merge) throw new Error("Merge handler is unavailable in this embedding.");
      const normalized = options.base === undefined ? {} : { base: options.base };
      onExitCode(options.resultFile === undefined
        ? await merge(input, normalized, context)
        : await runMachineCommand("merge", context, machineContext => merge(input, normalized, machineContext), options.resultFile));
    });

  program.command("base <branch-or-worktree>")
    .description("Set or clear a worktree's saved base without rebasing; changes only Timber's metadata")
    .option("--set <ref>", "Save this base (remote/branch, plain remote branch, refs/heads/local-branch, tag, or full commit hash)")
    .option("--clear", "Remove the saved base")
    .option("--result-file <path>", "Write an experimental v1 JSON outcome to a new file")
    .addHelpText("after", "\nAccepts the same base forms and checks as rebase --base. Remote bases are checked against the\nlive remote without fetching, so they need network access; refs/heads/..., tags and commit bases are checked\noffline. A tag is saved as its commit. Abbreviated commit hashes are refused.\nNever touches the branch, the index or files, and never prompts. Ambiguous input is refused.")
    .hook("preAction", command => {
      const chosen = command.opts<{ set?: string; clear?: boolean }>();
      if ((chosen.set === undefined) === (chosen.clear !== true)) command.error("Use exactly one of --set <ref> or --clear.");
    })
    .action(async (input: string, options: { set?: string; clear?: boolean; resultFile?: string }) => {
      const base = handlers.base;
      if (!base) throw new Error("Base handler is unavailable in this embedding.");
      const normalized = options.clear === true ? { clear: true as const } : { set: options.set! };
      onExitCode(options.resultFile === undefined
        ? await base(input, normalized, context)
        : await runMachineCommand("base", context, machineContext => base(input, normalized, machineContext), options.resultFile));
    });

  program.command("publish <branch-or-worktree>")
    .description("Push an existing worktree's branch to its remote and set its upstream")
    .option("--force-with-lease <commit>", "Replace the remote branch, only if it is still at this full commit ID")
    .option("--result-file <path>", "Write an experimental v1 JSON outcome to a new file")
    .addHelpText("after", "\nPushes the branch under its own name to its upstream remote, or to the configured or only remote.\nNever pushes tags or prompts for credentials. A remote that has moved on is refused.\nNever force-pushes, except with --force-with-lease=<commit>: that updates a branch you rebased or amended after\npublishing it, and is refused if the remote branch is at any other commit, has no upstream here, or is the\nremote's default branch. Agents: use it only when the person asks for it.")
    .action(async (input: string, options: { forceWithLease?: string; resultFile?: string }) => {
      const publish = handlers.publish;
      if (!publish) throw new Error("Publish handler is unavailable in this embedding.");
      const normalized = options.forceWithLease === undefined ? {} : { forceWithLease: options.forceWithLease };
      onExitCode(options.resultFile === undefined
        ? await publish(input, normalized, context)
        : await runMachineCommand("publish", context, machineContext => publish(input, normalized, machineContext), options.resultFile));
    });

  program.command("pr <branch-or-worktree>")
    .description("Publish an existing worktree's branch and open a GitHub or Bitbucket pull request for it")
    .option("--title <text>", "Pull request title (required)")
    .option("--body <text>", "Pull request description")
    .option("--base <ref>", "Base branch (remote/branch or branch name); defaults to the worktree's saved base")
    .option("--draft", "Open the pull request as a draft")
    .option("--reviewer <login|org/team|account-id>", "Request review from a GitHub user or team, or a Bitbucket account ID; repeat for more",
      (value: string, previous: string[] | undefined) => [...previous ?? [], value])
    .option("--result-file <path>", "Write an experimental v1 JSON outcome to a new file")
    .addHelpText("after", "\nPublishes the branch first with the rules of timber publish, then opens the pull request on github.com\nwith your GitHub CLI login or GH_TOKEN, or on bitbucket.org with BITBUCKET_EMAIL and BITBUCKET_API_TOKEN\nor the login saved by timber setup. Reports an already open pull request instead of creating another.\nThe worktree's linked issue, or one its branch is named for (GH-123-...), is mentioned in the body. Never prompts for credentials.\n--reviewer requests review after the pull request is created or found: from a user login or org/team on GitHub,\nor from an Atlassian account ID on Bitbucket.")
    .action(async (input: string, options: { title?: string; body?: string; base?: string; draft?: boolean; reviewer?: string[]; resultFile?: string }) => {
      const pr = handlers.pr;
      if (!pr) throw new Error("Pull request handler is unavailable in this embedding.");
      const { resultFile, reviewer, ...named } = options;
      const rest = { ...named, reviewers: reviewer };
      const normalized = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined));
      onExitCode(resultFile === undefined
        ? await pr(input, normalized, context)
        : await runMachineCommand("pr", context, machineContext => pr(input, normalized, machineContext), resultFile));
    });

  const backup = program.command("backup")
    .description("Create, list, restore and delete private recovery backups of a worktree");
  backup.command("create <branch-or-worktree>")
    .description("Snapshot a worktree's commit and files, including modified, untracked and ignored files")
    .option("--keep", "Keep this backup indefinitely instead of applying backup_retention_days")
    .option("--paused-rebase", "Back up a worktree whose rebase is paused, as rebase --resolve does before its assistant")
    .option("--result-file <path>", "Write an experimental v1 JSON outcome to a new file")
    .addHelpText("after", "\nStored privately in the repository's Git directory, so removing the worktree keeps the backup.\nIgnored files such as .env are copied, except with --paused-rebase. The Git index and in-progress operations are not captured.\nRefuses worktrees with an in-progress rebase, merge or similar operation.\n--paused-rebase backs up a worktree whose rebase is paused, and refuses any other. It stores tracked and\nuntracked files in the repository's Git objects; ignored files are not included. Never runs hooks, editors or agents.\nFirst deletes expired, unprotected backups. Backups expire after backup_retention_days (default 7);\na --paused-rebase backup's retention starts once that rebase is seen to finish or be aborted.\nWarns before backups exceed backup_storage_warning (default 5GiB) and refuses without a terminal.")
    .action(async (input: string, options: { keep?: boolean; pausedRebase?: boolean; resultFile?: string }) => {
      const create = handlers.backupCreate;
      if (!create) throw new Error("Backup handler is unavailable in this embedding.");
      const createOptions = { keep: options.keep === true, pausedRebase: options.pausedRebase === true };
      onExitCode(options.resultFile === undefined
        ? await create(input, context, createOptions)
        : await runMachineCommand("backup-create", context, machineContext => create(input, machineContext, createOptions), options.resultFile));
    });
  backup.command("restore <id> <destination>")
    .description("Recover a backup into a new directory on branch recovery/<id>")
    .option("--result-file <path>", "Write an experimental v1 JSON outcome to a new file")
    .addHelpText("after", "\nThe destination must not exist. Restored changes appear as unstaged or untracked files.\nNever overwrites existing files, changes the source worktree or runs hooks, setup, editors or agents.")
    .action(async (id: string, destination: string, options: { resultFile?: string }) => {
      const restore = handlers.backupRestore;
      if (!restore) throw new Error("Backup handler is unavailable in this embedding.");
      onExitCode(options.resultFile === undefined
        ? await restore(id, destination, context)
        : await runMachineCommand("backup-restore", context, machineContext => restore(id, destination, machineContext), options.resultFile));
    });
  backup.command("list")
    .description("Show this repository's backups with branch, creation time, size, protection and expiry")
    .option("--json", "Print experimental v1 backup list JSON")
    .addHelpText("after", "\nRead-only. Missing, malformed or unrecognized entries are reported and never deleted.")
    .action(async (options: { json?: boolean }) => {
      if (!handlers.backupList) throw new Error("Backup handler is unavailable in this embedding.");
      onExitCode(await handlers.backupList(context, { json: options.json === true }));
    });
  backup.command("cleanup")
    .description("Delete expired backups that are not protected, without asking")
    .addHelpText("after", "\nNever deletes kept, unexpired, protected or unusable backups. Each deletion rechecks the backup first.\nThe retention policy is captured in each backup when it is created.")
    .action(async () => {
      if (!handlers.backupCleanup) throw new Error("Backup handler is unavailable in this embedding.");
      onExitCode(await handlers.backupCleanup(context));
    });
  backup.command("keep <id>")
    .description("Keep a backup indefinitely so expiry cleanup never deletes it")
    .action(async (id: string) => {
      if (!handlers.backupKeep) throw new Error("Backup handler is unavailable in this embedding.");
      onExitCode(await handlers.backupKeep(id, true, context));
    });
  backup.command("unkeep <id>")
    .description("Restore a kept backup's original retention; it may then be expired")
    .action(async (id: string) => {
      if (!handlers.backupKeep) throw new Error("Backup handler is unavailable in this embedding.");
      onExitCode(await handlers.backupKeep(id, false, context));
    });
  backup.command("done")
    .description("Review backups one at a time and delete each only after y then Enter")
    .option("--all", "Select every eligible backup and ask once, showing the count and total size")
    .addHelpText("after", "\nRequires an interactive terminal; the default answer is No. Backups of an active or uncertain\nrebase are protected and never offered. Deletes the snapshot directory, private ref and record together.\nAlso offers what an interrupted backup left behind, once no process is still making it.")
    .action(async (options: { all?: boolean }) => {
      if (!handlers.backupDone) throw new Error("Backup handler is unavailable in this embedding.");
      onExitCode(await handlers.backupDone({ all: options.all === true }, context));
    });

  const arena = program.command("arena")
    .description("Prepare isolated attempts with the same task and base; sequential agents");
  const arenaTokens: ArenaGroupToken[] = [];
  editorOptions(arena.command("new <name-or-ticket>"))
    .description("Create at least 2 attempts; task entry and tool/model/effort/run selection are interactive by default")
    .option("--prompt-file <path>", "Read task instructions from a UTF-8 file; alternative to --prompt")
    .option("--name <name>", "Override arena name, including for another portion of a ticket")
    .option("--tool <name>", "Start an ordered native tool (codex, claude, cursor, gemini, grok, opencode, copilot, qwen, amp, pi, antigravity) or manual attempt group")
    .option("--model <id>", "Select model for preceding native tool; omission uses its configured default")
    .option("--default-effort <level>", "Arena effort default; validated for each native tool/model that supports effort")
    .option("--effort <level>", "Override preceding tool/model effort; default keeps its native setting")
    .option("--runs <count>", "Number of runs in preceding tool or preset group (default: 1)")
    .option("--preset <name>", "Select a saved agent preset (searchable name)")
    .option("--prompt <text>", "Use quoted task instructions instead of --prompt-file")
    .on("option:tool", (value: string) => arenaTokens.push({option: "tool", value}))
    .on("option:model", (value: string) => arenaTokens.push({option: "model", value}))
    .on("option:effort", (value: string) => arenaTokens.push({option: "effort", value}))
    .on("option:runs", (value: string) => arenaTokens.push({option: "runs", value}))
    .on("option:preset", (value: string) => arenaTokens.push({option: "preset", value}))
    .option("--base <ref>", "Resolve one starting commit for every attempt")
    .option("--no-agent", "Prepare workspaces without launching agents; required for agent presets without a terminal")
    .option("--result-file <path>", "Write an experimental v1 JSON outcome to a new file; requires --no-editor --no-agent")
    .addHelpText("after", "\nAll worktrees and setup finish before sequential editor/foreground-agent launches. Failures retain completed state. No automatic cleanup or background sessions. Use arena resume to revisit retained attempts, or arena pick to compare and explicitly keep a winner.")
    .action(async (name: string, options: { promptFile?: string; prompt?: string; defaultEffort?: string; name?: string; base?: string; agent?: boolean; editor?: boolean; resultFile?: string }) => {
      const normalized: ArenaNewOptions = {
        ...(options.defaultEffort === undefined ? {} : { defaultEffort: options.defaultEffort }),
        ...(options.promptFile === undefined ? {} : { taskFile: options.promptFile }),
        ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
        ...(arenaTokens.length ? { groups: (await import("./arena/participants")).parseArenaGroups(arenaTokens) } : {}),
        ...(options.name === undefined ? {} : { name: options.name }),
        ...(options.base === undefined ? {} : { base: options.base }),
        ...(options.agent === false ? { agent: false as const } : {}),
        ...(options.editor === undefined ? {} : { editor: options.editor }),
      };
      const arenaNew = handlers.arenaNew;
      if (arenaNew === undefined) throw new Error("Arena handler is unavailable in this embedding.");
      if (options.resultFile !== undefined) {
        requireSuppressedLaunches(options);
        onExitCode(await runMachineCommand("arena-new", context, machineContext => arenaNew(name, normalized, machineContext), options.resultFile));
      } else onExitCode(await arenaNew(name, normalized, context));
    });

  editorOptions(arena.command("resume <name>"))
    .description("Revisit an existing attempt and launch its recorded agent without recreating work")
    .option("--attempt <label>", "Exact recorded attempt label; required without an interactive terminal")
    .option("--setup", "Deliberately rerun ALL ordinary post_create hooks, then launch unless --no-agent")
    .option("--no-agent", "Revisit or retry setup without launching an agent; required for unattended agent attempts")
    .addHelpText("after", "\nWorkspace continuation preserves current commits and files. Agent conversation restoration is tool-specific, not guaranteed. Incomplete setup requires --setup; existing locks and uncertain launch stages require inspection. Missing/changed agent configuration is never substituted. Agents remain in this foreground terminal.")
    .action(async (name: string, options: { attempt?: string; setup?: boolean; agent?: boolean; editor?: boolean }) => {
      const normalized: ArenaResumeOptions = {
        ...(options.attempt === undefined ? {} : { attempt: options.attempt }),
        ...(options.setup === true ? { setup: true as const } : {}),
        ...(options.agent === false ? { agent: false as const } : {}),
        ...(options.editor === undefined ? {} : { editor: options.editor }),
      };
      if (handlers.arenaResume === undefined) throw new Error("Arena resume handler is unavailable in this embedding.");
      onExitCode(await handlers.arenaResume(name, normalized, context));
    });

  arena.command("pick <name>")
    .description("BETA (incomplete): compare attempts, keep a winner, archive and remove the others")
    .option("--inspect", "Compare attempts and print diff commands without changing anything")
    .option("--winner <label>", "Attempt to keep; required without an interactive terminal")
    .option("--keep-branch", "Keep local branches of removed attempts")
    .option("--keep-ignored", "Keep attempts that contain ignored files such as .env instead of deleting those files")
    .option("--take-name", "Once the other attempts are removed, rename the winner's branch and folder to the arena's name")
    .option("--json", "With --inspect, print an experimental v1 JSON comparison instead")
    .option("--result-file <path>", "Write an experimental v1 JSON outcome to a new file")
    .addHelpText("after", "\nBeta: incomplete and under active testing; behavior may change.\n\nNothing is merged or pushed. The winner's branch and workspace are untouched unless --take-name is given: then, once every other attempt is removed, its branch arena/<name>/<label> is renamed to <name> and its folder moves to the one timber new <name> would use. A local branch, known remote branch or folder that already has that name stops the pick before anything changes. Timber cannot see processes in the winner, so stop its terminals and agents before the rename and reopen them in the new folder afterwards. Before removing another attempt, its commits and uncommitted (non-ignored) files are saved under refs/timber/arena/<name>/<label>, so they can be restored with git worktree add. Ignored files are deleted unless --keep-ignored. Running attempts are kept. Attempts that cannot be archived or verified are kept with a reason; the command then exits nonzero and can be rerun. Removal frees disk; RAM is freed when agent processes exit, and Timber never kills them.")
    .action(async (name: string, { resultFile, ...options }: ArenaPickOptions & { resultFile?: string }) => {
      const arenaPick = handlers.arenaPick;
      if (arenaPick === undefined) throw new Error("Arena pick handler is unavailable in this embedding.");
      if (resultFile !== undefined && options.inspect) throw new Error("--result-file records a pick; use --inspect --json to compare.");
      onExitCode(resultFile === undefined
        ? await arenaPick(name, options, context)
        : await runMachineCommand("arena-pick", context, machineContext => arenaPick(name, options, machineContext), resultFile));
    });

  const crew = program.command("crew").description("Talk to the Timber app from one of its terminals");
  const crewCommand = (usage: string, description: string) => crew.command(usage).description(description)
    .addHelpText("after", "\nNeeds no interactive terminal. The reply goes to stdout.\nExit status: 0 done, 1 failed, 3 nothing yet (run the same command again), 4 no Timber app to talk to, 5 the app refused.");
  const runCrew = async (request: CrewRequest) => {
    if (!handlers.crew) throw new Error("Crew handler is unavailable in this embedding.");
    onExitCode(await handlers.crew(request, context));
  };
  crewCommand("propose <file>", "Send the plan in a file and print the person's decision")
    .action((file: string) => runCrew({ command: "propose", file }));
  crewCommand("delegate <worker> <file>", "Give the task brief in a file to an issue or worker:<name>")
    .option("--role <name>", "Give it to this role")
    .option("--agent <name>", "Give it to this agent instead of a role")
    .option("--model <name>", "Model for --agent")
    .action((worker: string, file: string, options: { role?: string; agent?: string; model?: string }) =>
      runCrew({ command: "delegate", worker, file, ...options }));
  crewCommand("wait", "Wait until a worker finishes, fails or asks, and print that event as JSON")
    .action(() => runCrew({ command: "wait" }));
  crewCommand("send <worker> <file>", "Send the follow-up in a file to a worker, or answer its question")
    .option("--question <id>", "Answer the question with this questionId")
    .action((worker: string, file: string, options: { question?: string }) =>
      runCrew({ command: "send", worker, file, ...options }));
  crewCommand("add <worker> [file]", "Ask the person at the app to add an issue or worker:<name> to the orchestrator's plan")
    .action((worker: string, file: string | undefined) => runCrew({ command: "add", worker, file }));
  crewCommand("land <worker...>", "Ask the app to land these workers' branches as one tested stack, and print how it ended")
    .action((workers: string[]) => runCrew({ command: "land", workers }));
  crewCommand("status", "Print workers, queue, pull requests, checks and plan limits")
    .requiredOption("--json", "Print one JSON object")
    .action(() => runCrew({ command: "status" }));
  crewCommand("ask <file>", "Ask the orchestrator, or the person at the app, the question in a file and print the answer")
    .action((file: string) => runCrew({ command: "ask", file }));
  program.command("setup")
    .description("Guide repository settings or machine defaults without launching tools")
    .option("--global", "Configure defaults for all repositories on this machine", false)
    .action((options: { global: boolean }) => handlers.setup({ global: options.global }, context));

  program.command("uninstall")
    .description("Remove the running standalone Timber executable; settings are kept unless requested")
    .option("--remove-settings", "Also remove machine config, saved Jira, Linear and Bitbucket credentials, the setup hint marker, the update check cache and shell completion files")
    .option("--yes", "Confirm without a prompt; required without an interactive terminal")
    .addHelpText("after", "\nOnly a standalone release build is removed, never a Bun source run. Symlinks, files owned by another user and paths inside Git are refused. Unknown files are never deleted. Repositories, worktrees, branches, .timber.toml and <git common dir>/timber/ are never touched.")
    .action(async (options: { removeSettings?: boolean; yes?: boolean }) => {
      if (!handlers.uninstall) throw new Error("Uninstall handler is unavailable in this embedding.");
      onExitCode(await handlers.uninstall({
        ...(options.removeSettings === true ? { removeSettings: true } : {}),
        ...(options.yes === true ? { yes: true } : {}),
      }, context));
    });

  program.command("ls")
    .description("List this repository's worktrees with branches, workflows, and file status (read-only)")
    .option("--json", "Print experimental v1 repository/worktree JSON")
    .action(async (options: { json?: boolean }) => {
      if (options.json) {
        onExitCode(await runMachineCommand("ls", context, machineContext => handlers.list(machineContext)));
      } else {
        await handlers.list(context);
      }
    });

  const skills = program.command("skills")
    .description("Print the guide for coding agents that matches this Timber, and install a stub skill that points agents to it")
    .addHelpText("after", "\nThe stub is timber/SKILL.md in the shared .agents/skills folder, and in the skill folder of each agent\nthat does not read that one (Claude Code; Grok Build for --local). Only Timber's own timber/ folder is written.\nA stub someone edited is left alone unless --force is given.");
  const skillsModule = () => import("./commands/skills");
  skills.command("get <topic>")
    .description("Print a guide as Markdown")
    .option("--json", "Print one JSON object with the guide's Markdown")
    .action(async (topic: string, options: { json?: boolean }) => {
      onExitCode((await skillsModule()).runSkillsGet(topic, options, context));
    });
  skills.command("list")
    .description("List the guide topics")
    .option("--json", "Print one JSON object")
    .action(async (options: { json?: boolean }) => {
      onExitCode((await skillsModule()).runSkillsList(options, context));
    });
  skills.command("install")
    .description("Write the stub skill for the shared folder and each agent found, or each --agent")
    .option("--global", "Install under the home folder (the default)")
    .option("--local", "Install under the current worktree; commit the files to share them")
    .option("--agent <id>", "Install for this agent instead of every agent found; repeat for more", repeatedValue)
    .option("--force", "Replace a stub that was edited or is not Timber's")
    .action(async (options: { global?: boolean; local?: boolean; agent?: string[]; force?: boolean }) => {
      onExitCode(await (await skillsModule()).runSkillsInstall(options, context));
    });
  skills.command("status")
    .description("Show, for each skill folder, whether the stub is installed and current")
    .option("--global", "Check under the home folder (the default)")
    .option("--local", "Check under the current worktree")
    .option("--json", "Print one JSON object")
    .action(async (options: { global?: boolean; local?: boolean; json?: boolean }) => {
      onExitCode(await (await skillsModule()).runSkillsStatus(options, context));
    });
  skills.command("remove")
    .description("Delete Timber's stub skill; other skills and edited stubs are kept")
    .option("--global", "Remove from under the home folder (the default)")
    .option("--local", "Remove from under the current worktree")
    .option("--force", "Also remove a stub that was edited")
    .action(async (options: { global?: boolean; local?: boolean; force?: boolean }) => {
      onExitCode(await (await skillsModule()).runSkillsRemove(options, context));
    });

  program.command("__ide-done <action> <target>", { hidden: true })
    .option("--keep-branch")
    .option("--keep-ignored")
    .option("--delete-review")
    .option("--keep-review")
    .option("--base <ref>")
    .option("--approval-file <path>")
    .option("--result-file <path>")
    .action(async (action: string, target: string, options) => {
      onExitCode(await (await import("./machine-done")).runNativeCleanup(action, target, options, context));
    });

  program.command("__app-branch-delete <action> <branch>", { hidden: true })
    .option("--base <ref>")
    .option("--delete-review")
    .option("--keep-review")
    .option("--approval-file <path>")
    .option("--result-file <path>")
    .action(async (action: string, name: string, options) => {
      onExitCode(await (await import("./machine-branch-delete")).runNativeBranchDelete(action, name, options, context));
    });

  program.command("__app-config <action> [integration]", { hidden: true })
    .option("--scope <scope>")
    .option("--input-file <path>")
    .option("--result-file <path>")
    .option("--edit-tracked")
    .action(async (action: string, integration: string | undefined, options) => {
      onExitCode(await (await import("./commands/app-config")).runAppConfig(action, integration, options, context));
    });

  program.command("__app-pr [action]", { hidden: true })
    .option("--branch <branch>")
    .option("--url <url>")
    .option("--json")
    .action(async (action: string | undefined, options: { branch?: string; url?: string; json?: boolean }) => {
      onExitCode(await (await import("./commands/app-pr")).runAppPullRequestAction(action, options, context));
    });

  program.command("__app-backup <action>", { hidden: true })
    .option("--id <id>")
    .option("--record-sha256 <digest>")
    .option("--name <name>")
    .option("--result-file <path>")
    .action(async (action: string, options) => {
      onExitCode(await (await import("./commands/app-backup")).runAppBackup(action, options, context));
    });

  program.command("__app-arena <action> [name]", { hidden: true })
    .option("--attempt <label>")
    .action(async (action: string, name: string | undefined, options: { attempt?: string }) => {
      onExitCode(await (await import("./commands/app-arena")).runAppArena(action, name, options, context));
    });

  program.command("__app-bot <action> [operands...]", { hidden: true })
    .option("--skip <key>", "", (value: string, previous: string[] | undefined) => [...(previous ?? []), value])
    .option("--digest <hex>")
    .option("--workflow-digest <hex>")
    .option("--with-answer-bots")
    .option("--with-watch-bots")
    .option("--slack")
    .action(async (action: string, operands: string[], options: { skip?: string[]; digest?: string; workflowDigest?: string; withAnswerBots?: boolean; withWatchBots?: boolean; slack?: boolean }) => {
      const bot = await import("./commands/app-bot");
      onExitCode(await bot.runAppBot(action, operands, context, undefined, undefined, { options }));
    });

  program.command("__app-reviewers <worktree>", { hidden: true })
    .action(async (worktree: string) => { onExitCode(await (await import("./commands/app-reviewers")).runAppReviewers(worktree, context)); });

  program.command("__app-review <action> <worktree>", { hidden: true })
    .option("--finding <slug>")
    .option("--pick <choice>")
    .option("--note <text>")
    .option("--question <slug>")
    .option("--answer <text>")
    .action(async (action: string, worktree: string, options: { finding?: string; pick?: string; note?: string; question?: string; answer?: string }) => {
      onExitCode(await (await import("./commands/app-review")).runAppReview(action, worktree, options, context));
    });

  // With --details the argument is an issue key; without it, a worktree whose linked issue is read.
  program.command("__app-issue <worktree-or-key>", { hidden: true })
    .option("--details")
    .option("--tracker <tracker>")
    .action(async (target: string, options: { details?: boolean; tracker?: string }, command: Command) => {
      if (options.details !== true) {
        if (options.tracker !== undefined) command.error("--tracker requires --details.");
        onExitCode(await (await import("./commands/app-issue")).runAppIssue(target, context));
        return;
      }
      onExitCode(await (await import("./commands/app-issue-details")).runAppIssueDetails(target, options.tracker === undefined ? {} : { tracker: options.tracker }, context));
    });

  program.command("__app-issues <query> [text]", { hidden: true })
    .option("--tracker <tracker>")
    .option("--limit <count>")
    .option("--assigned")
    .option("--label <name>")
    .option("--status <name>")
    .option("--unblocked")
    .option("--person-field <name>", "", repeatedValue)
    .option("--board-filter <id>", "", repeatedValue)
    .option("--filter <id>", "", repeatedValue)
    .option("--milestone <id>")
    .action(async (query: string, text: string | undefined, options: AppIssuesOptions) => {
      onExitCode(await (await import("./commands/app-issues")).runAppIssues(query, text, options, context));
    });

  program.command("__app-issue-update <key>", { hidden: true })
    .option("--tracker <tracker>")
    .option("--status <name>")
    .option("--close")
    .option("--any-direction")
    .option("--assignee <person-id|me|none>")
    .option("--priority <name>")
    .option("--sprint <current|none>")
    .option("--milestone <id|none>")
    .option("--add-label <name>", "", repeatedValue)
    .option("--remove-label <name>", "", repeatedValue)
    .option("--field <name=value>", "", repeatedValue)
    .option("--comment <text>")
    .action(async (key: string, options: IssueUpdateOptions) => {
      onExitCode(await (await import("./commands/app-issue-update")).runAppIssueUpdate(key, options, context));
    });

  program.command("__app-issue-create", { hidden: true })
    .option("--tracker <tracker>")
    .requiredOption("--title <text>")
    .option("--body <markdown>")
    .option("--body-file <path>")
    .option("--type <name>")
    .option("--label <name>", "", repeatedValue)
    .option("--assignee <person-id|me>")
    .option("--priority <name>")
    .option("--sprint <current>")
    .option("--milestone <id|name>")
    .action(async (options: IssueCreateOptions) => {
      onExitCode(await (await import("./commands/app-issue-create")).runAppIssueCreate(options, context));
    });

  const review = program.command("review")
    .description("Share review reports and each reviewer's decisions on a hidden ref")
    .addHelpText("after", "\nA branch's review lives on refs/timber/reviews/<branch> of the configured remote, origin, or the only remote. It never appears on a branch, in a pull request, or in normal git fetch and git push. Every command works on the current worktree's branch unless --branch is given.\ntimber done deletes the branch's local review refs when it deletes the branch, and keeps them with --keep-branch. It also deletes the review on the remote,\nwith every reviewer's decisions, for everyone, when your own GitHub or Bitbucket pull request from the branch merged; see timber done --help.\nA review deleted on the remote stays deleted: sync and the other review commands delete its local refs once they see it gone.\ntimber review delete deletes one branch's review for everyone, only when you opened its pull request.");
  const reviewRun = async (run: (module: typeof import("./commands/review"), services: import("./commands/review").ReviewCommandServices) => Promise<number>) => {
    const module = await import("./commands/review");
    onExitCode(await run(module, await module.defaultReviewServices()));
  };
  review.command("publish")
    .description("Validate a review document and push it as a new round, or replace a round")
    .requiredOption("--file <review.json>", "Review document, version 1")
    .option("--shot <image>", "Evidence image the document names; repeat for each", repeatedValue)
    .option("--round <new|n>", "Publish a new round (default), or replace round n")
    .option("--branch <branch>", "Branch the review is for, instead of the current one")
    .action(async options => reviewRun((module, services) => module.runReviewPublish(options, context, services)));
  review.command("show")
    .description("Print the latest review, or one round")
    .option("--round <n>", "Round to print")
    .option("--json", "Print one JSON object")
    .option("--branch <branch>", "Branch the review is for, instead of the current one")
    .action(async options => reviewRun((module, services) => module.runReviewShow(options, context, services)));
  review.command("decide")
    .description("Record your own decision on a finding, or your answer to a question")
    .option("--finding <slug>", "Finding to decide on")
    .option("--pick <choice>", "fix, leave, other, or one of the finding's alternative keys")
    .option("--note <text>", "Note with the pick; needed with other")
    .option("--question <slug>", "Question to answer")
    .option("--answer <text>", "Answer to the question")
    .option("--branch <branch>", "Branch the review is for, instead of the current one")
    .action(async options => reviewRun((module, services) => module.runReviewDecide(options, context, services)));
  review.command("decisions")
    .description("Print every reviewer's decisions")
    .option("--json", "Print one JSON object")
    .option("--branch <branch>", "Branch the review is for, instead of the current one")
    .action(async options => reviewRun((module, services) => module.runReviewDecisions(options, context, services)));
  review.command("sync")
    .description("Fetch the review, merge decisions, and push")
    .option("--branch <branch>", "Branch the review is for, instead of the current one")
    .action(async options => reviewRun((module, services) => module.runReviewSync(options, context, services)));
  review.command("list")
    .description("List the reviews on the review remote, with each branch's pull request")
    .option("--json", "Print one JSON object")
    .addHelpText("after", "\nFetches every review, screenshots included, to count rounds, then deletes the fetched copies.\nPull requests are read from github.com with your GitHub CLI login or GH_TOKEN, or from bitbucket.org with your Bitbucket login;\nwhen they cannot be read, the reviews are still listed.")
    .action(async options => reviewRun((module, services) => module.runReviewList(options, context, services)));
  review.command("delete")
    .description("Delete one branch's review on the review remote, with every reviewer's decisions, for everyone")
    .option("--branch <branch>", "Branch the review is for, instead of the current one; needs no worktree")
    .option("--yes", "Skip the confirmation; the author check still applies")
    .option("--json", "Print one JSON object")
    .addHelpText("after", "\nDeletes only when the signed-in GitHub login or Bitbucket account opened the pull request from the branch. It refuses, touching nothing,\nwhen you are not the author, there is no pull request, or authorship cannot be read (offline, sign-in needed, neither github.com nor bitbucket.org,\nor a Bitbucket API token without the read:user:bitbucket scope).\nAsks to confirm; without a terminal it needs --yes. Then deletes the branch's local review refs, so a later sync cannot push it back.\nExits 1 when refused or when the remote deletion fails.")
    .action(async options => reviewRun((module, services) => module.runReviewDelete(options, context, services)));

  const branch = program.command("branch").description("Manage local branches");
  branch.command("delete <branch>")
    .description("Delete a local branch that has no worktree, after checking its commits are kept elsewhere")
    .option("--base <ref>", "Check integration against this ref instead of the configured or default base")
    .option("--dry-run", "Show what would happen and delete nothing")
    .option("--delete-review", "Also delete the branch's review on the remote, with every reviewer's decisions")
    .option("--keep-review", "Keep the branch's review on the remote")
    .addHelpText("after", "\nDeletes without asking when the work is in the base, on the live upstream, or in another local branch or tag.\nOtherwise it lists the commits and asks, defaulting to No; without a terminal it refuses. A deleted upstream does\nnot authorize deletion here. The default branch and checked-out branches are refused. The remote branch is never\ndeleted. Prints the last commit and the command that restores the branch. --dry-run may fetch the remote base.")
    .action(async (name: string, options: { base?: string; dryRun?: boolean; deleteReview?: boolean; keepReview?: boolean }) => {
      if (!handlers.branchDelete) throw new Error("Branch handler is unavailable in this embedding.");
      await handlers.branchDelete(name, {
        ...(options.base === undefined ? {} : { base: options.base }),
        ...(options.dryRun === true ? { dryRun: true } : {}),
        ...(options.deleteReview === true ? { deleteReview: true } : {}),
        ...(options.keepReview === true ? { keepReview: true } : {}),
      }, context);
    });

  program.command("done <branch-or-worktree>")
    .option("--base <ref>", "Verify integration against this base, tag or full commit hash instead of the saved/configured/default branch")
    .description("Remove a linked worktree and its local branch; discard ignored files by default")
    .option(
      "--keep-branch",
      "Retain the local branch after removing the worktree",
      false,
    )
    .option("--keep-ignored", "Refuse removal when ignored files exist; leave them in the worktree", false)
    .option("--discard-ignored", "Discard ignored files, including .env (the default)")
    .option("--delete-review", "Also delete the branch's review on the review remote, with every reviewer's decisions, for everyone")
    .option("--keep-review", "Keep the branch's review on the review remote, even when your own pull request from it merged")
    .addHelpText("after", "\nPublished or integrated commits allow ordinary clean cleanup.\nA confirmed deleted upstream automatically discards local commits and modified/untracked files.\nOther file or commit refusals offer an interactive delete-anyway prompt (default No).\nNoninteractive runs refuse when confirmation is required. Remote branches are never deleted.\nDeleting the local branch also deletes its local review refs (refs/timber/reviews/<branch> and fetched copies);\n--keep-branch keeps them. When the branch is deleted and the GitHub or Bitbucket pull request from it merged, was opened by you,\nand merged the branch's last commit, the review on the remote is deleted too, with every reviewer's decisions, for everyone.\nIn every other case it is kept, with the reason printed. --keep-review or delete_review_after_merge = false keeps it;\n--delete-review deletes it with no author check. A remote deletion runs only after the worktree and branch are gone,\nand one the remote refuses exits non-zero naming the ref to delete by hand.\nConfigured pre_delete hooks run after initial safety checks and before removal, including with --keep-branch.\nHook failure retains the worktree and branch; hook side effects remain. Safety is rechecked after hooks.\n")
    .action((input: string, options: { base?: string; keepBranch?: boolean; keepIgnored?: boolean; discardIgnored?: boolean; deleteReview?: boolean; keepReview?: boolean }) => {
      if (options.keepIgnored && options.discardIgnored) {
        throw new Error("Cannot combine --keep-ignored and --discard-ignored.");
      }
      if (options.keepBranch && options.deleteReview) {
        throw new Error("Cannot combine --keep-branch and --delete-review; the review is deleted only with its branch.");
      }
      if (options.keepReview && options.deleteReview) throw new Error("Cannot combine --keep-review and --delete-review.");
      const normalized: CleanupOptions = {
        ...(options.base === undefined ? {} : { base: options.base }),
        keepBranch: options.keepBranch === true,
        discardIgnored: options.keepIgnored !== true,
        ...(options.deleteReview === true ? { deleteReview: true } : {}),
        ...(options.keepReview === true ? { keepReview: true } : {}),
      };
      return handlers.done(input, normalized, context);
    });

  program.command("update")
    .description("Install the latest Timber release, or --check for one without installing")
    .option("--check", "Check for a newer release and refresh the cached result; installs nothing")
    .option("--version <tag>", "Install a specific release tag such as v0.1.0")
    .addHelpText("after", "\nStandalone executable only. Runs the release's install.sh, which verifies checksums and leaves the existing install in place on failure.")
    .action(async (options: { check?: boolean; version?: string }) => {
      if (!handlers.update) throw new Error("Update handler is unavailable in this embedding.");
      onExitCode(await handlers.update({
        ...(options.check === true ? { check: true } : {}),
        ...(options.version === undefined ? {} : { version: options.version }),
      }, context));
    });

  program.command("__update-check", { hidden: true })
    .action(async () => { onExitCode(await (handlers.updateCheck?.(context) ?? 0)); });

  program.command("completion")
    .argument("<shell>", "bash, zsh, fish, or powershell")
    .description("Print a completion script for Bash, Zsh, Fish, or PowerShell; does not modify shell startup files")
    .action(async (shell: string) => {
      const { completionScript } = await import("./completion/shells");
      const script = completionScript(shell);
      if (script === undefined) {
        throw new Error("Supported completion shells: Bash, Zsh, Fish, and PowerShell. Run timber completion bash, timber completion zsh, timber completion fish, or timber completion powershell.");
      }
      context.io.stdout(script);
    });

  program.command("shell-init")
    .argument("<shell>", "bash, zsh, fish, or powershell")
    .description("Print a shell function that moves the terminal into the worktree after timber open and timber new; does not modify shell startup files")
    .addHelpText("after", `\nAdd the line for your shell to its startup file, then open a new terminal:\n${Object.values(shellInitLines)
      .map(({ file, line }) => `  ${file}\n    ${line}\n`).join("")}`)
    .action(async (shell: string) => {
      const { shellInitScript } = await import("./shell-init/scripts");
      const script = shellInitScript(shell);
      if (script === undefined) {
        throw new Error("Supported shells: Bash, Zsh, Fish, and PowerShell. Run timber shell-init bash, timber shell-init zsh, timber shell-init fish, or timber shell-init powershell.");
      }
      context.io.stdout(script);
    });

  program.command("__complete-words <prefix> [words...]", { hidden: true })
    .action(async (prefix: string, words: string[]) => {
      const { completionCandidates } = await import("./completion/candidates");
      for (const candidate of await completionCandidates(program, { cwd: context.cwd, words, prefix })) {
        context.io.stdout(candidate + "\0");
      }
    });

  program.command("__complete <input> [words...]", { hidden: true })
    .option("--bash", "Format candidates for literal Bash insertion")
    .option("--fish", "Accept Fish-tokenized arguments")
    .option("--word-breaks <characters>", "Bash Readline word separators")
    .action(async (input: string, words: string[], options: { bash?: boolean; fish?: boolean; wordBreaks?: string }) => {
      if (options.bash && options.fish) throw new Error("Cannot combine --bash and --fish.");
      const [{ completionCandidates }, { formatBashCandidate, parseBashCompletion }] = await Promise.all([
        import("./completion/candidates"), import("./completion/bash"),
      ]);
      if (options.fish) {
        for (const candidate of await completionCandidates(program, { cwd: context.cwd, words, prefix: input })) {
          // Fish treats a tab as a description separator, which would truncate a path.
          if (!candidate.includes("\t")) context.io.stdout(candidate + "\0");
        }
        return;
      }
      const request = { cwd: context.cwd, ...parseBashCompletion(input, options.wordBreaks) };
      // Already typed expansion syntax is not a literal selector. In particular,
      // quoting a suffix cannot protect an unquoted prefix retained by Readline.
      if (options.bash && request.hasExpansion) return;
      for (const candidate of await completionCandidates(program, request)) {
        const insertion = candidate.slice(request.replacementPrefix.length);
        context.io.stdout((options.bash ? formatBashCandidate(insertion, request.quote) : candidate) + "\0");
      }
    });
  return program;
}

/** argv contains user arguments only. No process exit or terminal reads. */
export async function runCli(argv: readonly string[], dependencies: CliDependencies): Promise<number> {
  const { context } = dependencies;
  let exitCode = 0;
  const program = createCli(dependencies, code => { exitCode = code; });
  try {
    await program.parseAsync(argv.length === 0 ? ["--help"] : [...argv], { from: "user" });
    return exitCode;
  } catch (error) {
    // Commander already wrote help or its diagnostic to the configured stream.
    if (error instanceof CommanderError) return error.exitCode;
    // Service and Git errors can carry raw bytes; every diagnostic leaves here terminal-safe.
    const message = error instanceof Error ? error.message : "Command failed unexpectedly";
    const rendered = error instanceof FormattedError
      ? message.split("\n").map(safeDiagnostic).join("\n")
      : safeDiagnostic(message);
    context.io.stderr(`error: ${rendered}\n`);
    return 1;
  }
}
