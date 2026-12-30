import type { CommandServices } from "../../src/services";
import type { RepositoryContext, Worktree } from "../../src/types";

const unexpected = (name: keyof CommandServices) => async (): Promise<never> => {
  throw new Error(`Unexpected service call: ${name}`);
};

/** Override only what a test needs; accidental network/mutation paths fail closed. */
export function createServiceDouble(overrides: Partial<CommandServices> = {}): CommandServices {
  return {
    resolveLinearTicket: unexpected("resolveLinearTicket"),
    resolveGithubRepository: unexpected("resolveGithubRepository"),
    resolveGithubTicket: unexpected("resolveGithubTicket"),
    readTrackerUser: unexpected("readTrackerUser"),
    assignIssue: unexpected("assignIssue"),
    discoverRepository: unexpected("discoverRepository"),
    loadConfig: unexpected("loadConfig"),
    resolveJiraTicket: unexpected("resolveJiraTicket"),
    listWorktrees: unexpected("listWorktrees"),
    listBranches: unexpected("listBranches"),
    resolveBranch: unexpected("resolveBranch"),
    resolveBase: unexpected("resolveBase"),
    resolveOpenTarget: unexpected("resolveOpenTarget"),
    createWorktree: unexpected("createWorktree"),
    inspectNewBranchCollision: async (_repository, name) => ({ name, local: null, remotes: [] }),
    readBaseAssociation: async () => ({ kind: "unassigned" }),
    writeBaseAssociation: async () => {},
    clearBaseAssociation: async () => {},
    selectBaseRef: unexpected("selectBaseRef"),
    readIssueLink: async () => ({ kind: "none" }),
    writeIssueLink: async () => "saved",
    rebaseWorktree: unexpected("rebaseWorktree"),
    mergeWorktree: unexpected("mergeWorktree"),
    publishWorktree: unexpected("publishWorktree"),
    openPullRequest: unexpected("openPullRequest"),
    createBackup: unexpected("createBackup"),
    cleanupBackups: unexpected("cleanupBackups"),
    setBackupKeep: unexpected("setBackupKeep"),
    restoreBackup: unexpected("restoreBackup"),
    listBackups: unexpected("listBackups"),
    readBackupList: unexpected("readBackupList"),
    reviewBackupDeletion: unexpected("reviewBackupDeletion"),
    inspectCleanup: unexpected("inspectCleanup"),
    cleanupWorktree: unexpected("cleanupWorktree"),
    launchEditor: unexpected("launchEditor"),
    runSetup: unexpected("runSetup"),
    launchAgent: unexpected("launchAgent"),
    preflightEditorTerminals: async () => {},
    launchEditorTerminals: unexpected("launchEditorTerminals"),
    ...overrides,
  };
}

export function repositoryFixture(overrides: Partial<RepositoryContext> = {}): RepositoryContext {
  return {
    currentWorktreeRoot: "/repo",
    primaryWorktreeRoot: "/repo",
    commonGitDir: "/repo/.git",
    currentBranch: "main",
    remotes: [],
    ...overrides,
  };
}

export function worktreeFixture(overrides: Partial<Worktree> = {}): Worktree {
  return {
    path: "/repo", branch: "main", head: "a".repeat(40), isPrimary: true,
    pathExists: true, locked: null, prunable: null,
    status: { kind: "known", modified: [], untracked: [], ignored: [] },
    ...overrides,
  };
}
