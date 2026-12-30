#!/usr/bin/env bun
// Every Timber process starts here, including the many short-lived ones that
// editors, completion and the app run. Modules load on first use, so a command
// only pays for the code it actually runs.
import type { CommandHandlers, CommandIO } from "./services";
import { isStandaloneMain } from "./platform/standalone";
import { isInside, takeShellDirectoryFile, writeShellDirectory } from "./shell-init/directory";

// Before anything can start a process.
const shellDirectoryFile = takeShellDirectoryFile();

if (process.argv[2] === "__editor-task") {
  const { runEditorTask } = await import("./editor-terminals/runner");
  process.exit(await runEditorTask(process.argv.length === 4 ? process.argv[3]! : ""));
}

/** Build a handler on its first call and reuse it afterwards. */
function lazy<A extends unknown[], R>(build: () => Promise<(...args: A) => Promise<R>>): (...args: A) => Promise<R> {
  let handler: Promise<(...args: A) => Promise<R>> | undefined;
  return async (...args: A) => (await (handler ??= build()))(...args);
}

const io: CommandIO = {
  stdout: text => { process.stdout.write(text); },
  stderr: text => { process.stderr.write(text); },
};

const { createTerminalChooser, createTerminalTextPrompt, shouldEnableInteractiveSelection } = await import("./selection");
const completing = process.argv[2] === "completion"
  || process.argv[2] === "shell-init"
  || process.argv[2] === "__complete"
  || process.argv[2] === "__complete-words";
const choose = !completing && shouldEnableInteractiveSelection({
  stdinIsTTY: process.stdin.isTTY === true,
  stdoutIsTTY: process.stdout.isTTY === true,
  ...(process.env.CI === undefined ? {} : { ci: process.env.CI }),
}) ? createTerminalChooser(process.stdin, process.stdout) : undefined;
const ask = choose ? createTerminalTextPrompt(process.stdin, process.stdout) : undefined;

const ci = process.env.CI?.toLowerCase();
const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true
  && (!ci || ci === "0" || ci === "false");
// Only commands that can create a worktree hand off, so others never warn about the folder.
// A run that writes a --result-file belongs to a program, not a person, so it never moves the app or the terminal.
const personOpens = (process.argv[2] === "new" || process.argv[2] === "open")
  && !process.argv.slice(3).some(argument => argument === "--result-file" || argument.startsWith("--result-file=")
    || argument === "-h" || argument === "--help");
const appHandoff = personOpens
  ? await (async () => {
    const { APP_HANDOFF_SETUP_VARIABLE, APP_HANDOFF_VARIABLE, resolveAppHandoff } = await import("./app-handoff");
    return resolveAppHandoff({ value: process.env[APP_HANDOFF_VARIABLE], setup: process.env[APP_HANDOFF_SETUP_VARIABLE],
      interactive, uid: process.getuid?.() },
      { stderr: text => { process.stderr.write(text); } });
  })()
  : null;
const preflightEditorTerminals = lazy(async () => (await import("./editor-terminals/preflight")).preflightEditorTerminals);
/** A launched tool can run for hours, so plain logins move to the keyring before it starts. */
function afterKeyringMoves<A extends unknown[], R>(launch: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return async (...args) => {
    await (await import("./platform/keyring-move")).runScheduledKeyringMoves();
    return launch(...args);
  };
}
const launchEditorTerminals = afterKeyringMoves(lazy(async () => {
  const { createEditorTerminalLauncher } = await import("./editor-terminals/launch");
  return createEditorTerminalLauncher({ self: { executable: process.execPath,
    ...(isStandaloneMain() ? {} : { entry: Bun.main }) } });
}));

const machineListing = (process.argv[2] === "ls" && process.argv.slice(3).includes("--json"))
  || (process.argv[2] === "backup" && process.argv[3] === "list" && process.argv.slice(4).includes("--json"))
  || process.argv[2] === "__app-config"
  || process.argv[2] === "__app-backup"
  || process.argv[2] === "__app-arena"
  || process.argv[2] === "__app-bot"
  || (process.argv[2] === "arena" && process.argv[3] === "pick" && process.argv.slice(4).includes("--json"))
  || process.argv[2] === "uninstall"
  // Agents and the app run these; first-use setup advice is noise to them.
  || process.argv[2] === "skills"
  || process.argv[2] === "crew";
if (!completing && !machineListing) {
  const { showInstallationHint } = await import("./guidance");
  await showInstallationHint(io);
}

// Dependencies most commands share. Bun caches each module after its first import.
async function common() {
  const [{ discoverRepository }, { loadRepositoryConfig }] = await Promise.all([
    import("./git/repository"), import("./config"),
  ]);
  return { discoverRepository, loadConfig: loadRepositoryConfig };
}

async function launchers() {
  const [{ runSetup }, { launchEditor }, { launchAgent }] = await Promise.all([
    import("./hooks"), import("./editor"), import("./agent"),
  ]);
  return { runSetup: afterKeyringMoves(runSetup), launchEditor: afterKeyringMoves(launchEditor),
    launchAgent: afterKeyringMoves(launchAgent) };
}

async function trackers() {
  const [jira, linear, github, githubRepository] = await Promise.all([
    import("./jira/client"), import("./linear/client"), import("./github/client"), import("./github/repository"),
  ]);
  return {
    resolveGithubRepository: githubRepository.resolveGithubRepository,
    resolveGithubTicket: github.resolveGithubTicket,
    resolveLinearTicket: (key: string, allowClosed: boolean, repository?: { commonGitDir: string }) =>
      linear.resolveLinearTicket(key, linear.linearRuntime(repository?.commonGitDir), allowClosed),
    resolveJiraTicket: (config: Parameters<typeof jira.resolveJiraTicket>[0], key: string, allowClosed: boolean,
      repository?: { commonGitDir: string }) =>
      jira.resolveJiraTicket(config, key, jira.jiraRuntime(repository?.commonGitDir), allowClosed),
  };
}

const prompt = async () => {
  const { createSetupPrompt } = await import("./setup/terminal");
  return () => createSetupPrompt(process.stdin, process.stdout);
};

const openHandler = lazy(async () => {
  const [{ createOpenHandler }, shared, launch, tracked, { resolveOpenTarget }, issueLink, { createWorktree },
    { resolveBase }, { writeBaseAssociation }] = await Promise.all([
    import("./commands/open"), common(), launchers(), trackers(), import("./git/open-target"),
    import("./git/issue-link"), import("./git/create-worktree"), import("./git/branches"), import("./git/base-metadata"),
  ]);
  return createOpenHandler({
    ...shared, ...launch, ...tracked, resolveOpenTarget,
    readIssueLink: issueLink.readIssueLink, writeIssueLink: issueLink.writeIssueLink,
    createWorktree, resolveBase, writeBaseAssociation, preflightEditorTerminals, launchEditorTerminals,
  });
});

const backup = async () => {
  const [commands, shared, lifecycle, service] = await Promise.all([
    import("./commands/backup"), common(), import("./backup/lifecycle"), import("./backup/service"),
  ]);
  return { commands, discoverRepository: shared.discoverRepository, loadConfig: shared.loadConfig, lifecycle, service };
};

const handlers: CommandHandlers = {
  update: lazy(async () => (await import("./update/runtime")).updateHandlers.update!),
  updateCheck: lazy(async () => (await import("./update/runtime")).updateHandlers.updateCheck!),
  arenaNew: lazy(async () => {
    const [{ createArenaNewHandler }, shared, launch, source, { createWorktree }, { planArenaDraft }, storage,
      { checkExecutable }, { collectArenaInput }, arenaPrompt, setupPrompt, { writeBaseAssociation }, { writeIssueLink },
      { resolveArenaIssue }, tracked] = await Promise.all([
      import("./commands/arena-new"), common(), launchers(), import("./arena/source"), import("./git/create-worktree"),
      import("./arena/plan"), import("./arena/storage"), import("./setup/executable"), import("./arena/input"),
      import("./arena/prompt"), prompt(), import("./git/base-metadata"), import("./git/issue-link"),
      import("./arena/issue"), trackers(),
    ]);
    return createArenaNewHandler({
      ...shared, ...launch, resolveSource: source.resolveArenaSource, finalizeSource: source.finalizeArenaSource, createWorktree,
      writeBaseAssociation, writeIssueLink,
      resolveIssue: (repository, config, request) => resolveArenaIssue(tracked, repository, config, request),
      planDraft: planArenaDraft, reserveArena: storage.reserveArena, validateArenaAttempt: storage.validateArenaAttempt, checkExecutable,
      collectInput: (options, config, context) => collectArenaInput(options, config, context, setupPrompt),
      confirmPlan: (plan, review) => review ? review(plan) : arenaPrompt.confirmArenaPlan(plan, setupPrompt),
      chooseSource: async candidates => {
        const terminal = setupPrompt();
        try {return await arenaPrompt.chooseArenaSource(candidates, terminal);} finally {terminal.close();}
      },
    });
  }),
  arenaResume: lazy(async () => {
    const [{ createArenaResumeHandler }, shared, launch, storage, { checkExecutable }] = await Promise.all([
      import("./commands/arena-resume"), common(), launchers(), import("./arena/storage"), import("./setup/executable"),
    ]);
    return createArenaResumeHandler({
      ...shared, ...launch, readArena: storage.readArena, openArenaForResume: storage.openArenaForResume,
      validateArenaAttempt: storage.validateArenaAttempt, checkExecutable,
    });
  }),
  arenaPick: lazy(async () => {
    const [{ createArenaPickHandler }, shared, storage, summary, { archiveArenaAttempt }, { cleanupWorktree }, rename,
      { relocateBaseAssociation }, { relocateIssueLink }] = await Promise.all([
      import("./commands/arena-pick"), common(), import("./arena/storage"), import("./arena/summary"),
      import("./arena/archive"), import("./git/cleanup"), import("./arena/rename"), import("./git/base-metadata"),
      import("./git/issue-link"),
    ]);
    return createArenaPickHandler({
      ...shared, readArena: storage.readArena, readArenaPick: storage.readArenaPick, openArenaForPick: storage.openArenaForPick,
      validateArenaAttempt: storage.validateArenaAttempt, summarizeArenaAttempt: summary.summarizeArenaAttempt,
      inspectArenaRemoval: summary.inspectArenaRemoval, archiveArenaAttempt, cleanupWorktree,
      planArenaRename: rename.planArenaRename, renameArenaBranch: rename.renameArenaBranch, moveArenaWorktree: rename.moveArenaWorktree,
      relocateBaseAssociation, relocateIssueLink,
    });
  }),
  crew: lazy(async () => {
    const { runCrewCommand } = await import("./app-crew-commands");
    return (request, context) => runCrewCommand(request, context, { env: process.env, uid: process.getuid?.(),
      deliver: text => new Promise((resolve, reject) => {
        // A closed pipe also emits "error", which unheard would print a stack trace after the command's own message.
        process.stdout.once("error", () => {});
        process.stdout.write(text, error => error ? reject(error) : resolve());
      }) });
  }),
  uninstall: lazy(async () => {
    const { createUninstallHandler } = await import("./commands/uninstall");
    return createUninstallHandler({ executablePath: process.execPath, standalone: isStandaloneMain(),
      uid: process.getuid?.() });
  }),
  setup: lazy(async () => {
    const [{ createSetupHandler }, storage, { checkExecutable }, jira, github, linear, bitbucket, { installCompletions }, { showShellInit }, setupPrompt] = await Promise.all([
      import("./commands/setup"), import("./setup/storage"), import("./setup/executable"), import("./setup/jira"),
      import("./setup/github"), import("./setup/linear"), import("./setup/bitbucket"), import("./completion/install"),
      import("./shell-init/scripts"), prompt(),
    ]);
    return createSetupHandler({ inspectTarget: storage.inspectSetupTarget, save: storage.saveSetupConfig, checkExecutable,
      jira: commonGitDir => jira.createJiraSetupSession(process.env, undefined, commonGitDir),
      github: github.createGithubSetupSession,
      linear: commonGitDir => linear.createLinearSetupSession(process.env, undefined, commonGitDir),
      bitbucket: bitbucket.createBitbucketSetupSession,
      installCompletions: io => installCompletions(io),
      showShellInit: io => showShellInit(io),
      prompt: setupPrompt });
  }),
  new: lazy(async () => {
    const [{ createNewHandler }, shared, launch, tracked, { resolveBase }, { createWorktree }, { inspectNewBranchCollision },
      { writeBaseAssociation }, { writeIssueLink }, assignment] = await Promise.all([
      import("./commands/new"), common(), launchers(), trackers(), import("./git/branches"), import("./git/create-worktree"),
      import("./git/new-collision"), import("./git/base-metadata"), import("./git/issue-link"), import("./issue-assignment"),
    ]);
    return createNewHandler({
      ...shared, ...launch, ...tracked, resolveBase,
      createWorktree, inspectNewBranchCollision, writeBaseAssociation, writeIssueLink, preflightEditorTerminals, launchEditorTerminals,
      readTrackerUser: assignment.readTrackerUser, assignIssue: assignment.assignIssue,
      openExisting: openHandler,
    });
  }),
  open: openHandler,
  list: lazy(async () => {
    const [{ createListHandler }, shared, { listWorktrees }, { readBaseAssociation }, { readIssueLink }] = await Promise.all([
      import("./commands/list"), common(), import("./git/worktrees"), import("./git/base-metadata"), import("./git/issue-link"),
    ]);
    return createListHandler({ ...shared, listWorktrees, readBaseAssociation, readIssueLink });
  }),
  backupCreate: lazy(async () => {
    const [{ commands, discoverRepository, loadConfig, service }, { resolveRebaseTarget }] = await Promise.all([
      backup(), import("./git/rebase"),
    ]);
    return commands.createBackupCreateHandler({
      discoverRepository, loadConfig, createBackup: service.createBackup,
      // Backup selection must not run status: it can execute repository clean filters.
      resolveOpenTarget: (repository, input, config) => resolveRebaseTarget(repository, input, config, { inspectStatus: false }),
    });
  }),
  backupRestore: lazy(async () => {
    const { commands, discoverRepository, service } = await backup();
    return commands.createBackupRestoreHandler({ discoverRepository, restoreBackup: service.restoreBackup });
  }),
  backupList: lazy(async () => {
    const { commands, discoverRepository, lifecycle } = await backup();
    return commands.createBackupListHandler({ discoverRepository, listBackups: lifecycle.listBackups, readBackupList: lifecycle.readBackupList });
  }),
  backupDone: lazy(async () => {
    const { commands, discoverRepository, lifecycle } = await backup();
    return commands.createBackupDoneHandler({ discoverRepository, reviewBackupDeletion: lifecycle.reviewBackupDeletion });
  }),
  backupCleanup: lazy(async () => {
    const { commands, discoverRepository, lifecycle } = await backup();
    return commands.createBackupCleanupHandler({ discoverRepository,
      cleanupBackups: (repository, backupIo) => lifecycle.cleanupBackups(repository, backupIo) });
  }),
  backupKeep: lazy(async () => {
    const { commands, discoverRepository, lifecycle } = await backup();
    return commands.createBackupKeepHandler({ discoverRepository,
      setBackupKeep: (repository, id, keep, backupIo) => lifecycle.setBackupKeep(repository, id, keep, backupIo) });
  }),
  rebase: lazy(async () => {
    const [{ createRebaseHandler }, shared, rebase, { createBackup }, { launchAgent }, { startRebaseRetention }] = await Promise.all([
      import("./commands/rebase"), common(), import("./git/rebase"), import("./backup/service"), import("./agent"),
      import("./backup/lifecycle"),
    ]);
    return createRebaseHandler({
      ...shared, resolveOpenTarget: rebase.resolveRebaseTarget, rebaseWorktree: rebase.rebaseWorktree, createBackup, launchAgent: afterKeyringMoves(launchAgent),
      startRebaseRetention: (repository, rebaseIo, observed) => startRebaseRetention(repository, rebaseIo, new Date(), observed),
    });
  }),
  // Shares rebase selection, so a branch paused in a rebase is refused with its recovery commands.
  merge: lazy(async () => {
    const [{ createMergeHandler }, shared, { mergeWorktree }, { resolveRebaseTarget }] = await Promise.all([
      import("./commands/merge"), common(), import("./git/merge"), import("./git/rebase"),
    ]);
    return createMergeHandler({ ...shared, mergeWorktree, resolveOpenTarget: resolveRebaseTarget });
  }),
  // Shares rebase selection so a paused rebase's branch reports its detached worktree.
  base: lazy(async () => {
    const [{ createBaseHandler }, shared, rebase, { selectBaseRef }, metadata] = await Promise.all([
      import("./commands/base"), common(), import("./git/rebase"), import("./git/base-update"), import("./git/base-metadata"),
    ]);
    return createBaseHandler({
      ...shared, resolveOpenTarget: rebase.resolveRebaseTarget, selectBaseRef,
      readBaseAssociation: metadata.readBaseAssociation, writeBaseAssociation: metadata.writeBaseAssociation,
      clearBaseAssociation: metadata.clearBaseAssociation,
    });
  }),
  publish: lazy(async () => {
    const [{ createPublishHandler }, shared, { publishWorktree }, { resolveRebaseTarget }] = await Promise.all([
      import("./commands/publish"), common(), import("./git/publish"), import("./git/rebase"),
    ]);
    return createPublishHandler({ ...shared, publishWorktree, resolveOpenTarget: resolveRebaseTarget });
  }),
  pr: lazy(async () => {
    const [{ createPullRequestHandler }, shared, { openPullRequest }, { resolveRebaseTarget }] = await Promise.all([
      import("./commands/pr"), common(), import("./github/pull-request"), import("./git/rebase"),
    ]);
    return createPullRequestHandler({ ...shared, openPullRequest, resolveOpenTarget: resolveRebaseTarget });
  }),
  branchDelete: lazy(async () => {
    const [{ createBranchDeleteHandler }, shared, { inspectBranchDeletion, deleteInspectedBranch }, { cleanUpReview },
      { reviewAuthorship }, { defaultGithubRuntime, defaultAppBitbucketRuntime }, { listBranches }] = await Promise.all([
      import("./commands/branch-delete"), common(), import("./git/branch-delete"), import("./review/cleanup"),
      import("./review/authorship"), import("./app-pr/read"), import("./git/branches"),
    ]);
    return createBranchDeleteHandler({ ...shared, inspectBranchDeletion, deleteBranch: deleteInspectedBranch, cleanUpReview, listBranches,
      readReviewAuthorship: reviewAuthorship({ github: defaultGithubRuntime(process.env), bitbucket: defaultAppBitbucketRuntime(process.env) }) });
  }),
  done: lazy(async () => {
    const [{ createDoneHandler }, shared, { resolveOpenTarget }, { cleanupWorktree }, { retainedBackups }, { cleanUpReview },
      { reviewAuthorship }, { defaultGithubRuntime, defaultAppBitbucketRuntime }, { listBranches }] = await Promise.all([
      import("./commands/done"), common(), import("./git/open-target"), import("./git/cleanup"), import("./backup/lifecycle"),
      import("./review/cleanup"), import("./review/authorship"), import("./app-pr/read"), import("./git/branches"),
    ]);
    return createDoneHandler({ ...shared, resolveOpenTarget, cleanupWorktree, retainedBackups, cleanUpReview, listBranches,
      readReviewAuthorship: reviewAuthorship({ github: defaultGithubRuntime(process.env), bitbucket: defaultAppBitbucketRuntime(process.env) }) });
  }),
};

const { runCli } = await import("./cli");
let enteredWorktree: string | undefined;
process.exitCode = await runCli(process.argv.slice(2), {
  handlers,
  context: {
    cwd: process.cwd(),
    interactive,
    io,
    ...(choose ? { choose } : {}),
    ...(ask ? { ask } : {}),
    ...(appHandoff ? { appHandoff } : {}),
    ...(personOpens ? { enter: (path: string) => { enteredWorktree = path; } } : {}),
  },
});
// A failed command, including an agent that ended with an error, leaves the terminal where it was.
if (enteredWorktree !== undefined && process.exitCode === 0) {
  if (shellDirectoryFile !== undefined) {
    try {
      await writeShellDirectory(shellDirectoryFile, enteredWorktree);
    } catch (error) {
      const { safeDiagnostic } = await import("./display");
      io.stderr(`warning: Could not move the terminal into the worktree: ${safeDiagnostic(error instanceof Error ? error.message : String(error))}\n`);
    }
  } else if (interactive && !isInside(process.cwd(), enteredWorktree)) {
    io.stderr((await import("./shell-init/scripts")).shellInitHint());
  }
}
const { notifyAfterCommand } = await import("./update/runtime");
await notifyAfterCommand(process.argv.slice(2), io);
await (await import("./platform/keyring-move")).runScheduledKeyringMoves();
// A keyring call that never answered would keep the process alive, so end it once output is out.
if ((await import("./platform/keyring")).keyringPending()) {
  // Only ending a stream waits for everything queued on it; an empty write does not.
  await Promise.all([process.stdout, process.stderr].map(stream => new Promise<void>(done => stream.end(done))));
  process.exit(process.exitCode ?? 0);
}
