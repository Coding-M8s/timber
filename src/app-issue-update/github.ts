import { z } from "zod";
import { githubHeaders, githubLogin, IssueReadFailure, json, send, unusable } from "../app-issue/trackers";
import type { MissingWording } from "../app-issue/trackers";
import { currentIteration } from "../app-issues/github";
import { NotConfigured } from "../app-issues/lists";
import { notAsked, pickName, written } from "./plan";
import type { PartPlan, UpdateContext, UpdatePlan, WriteWording } from "./plan";

const api = "https://api.github.com";

const issueWording: MissingWording = {
  forbidden: "The GitHub login cannot read this issue; check its access to the repository.",
  notFound: "GitHub has no issue with this number in the selected remote's repository, or it is hidden from this login.",
};

const restIssue = z.object({
  node_id: z.string().min(1),
  state: z.enum(["open", "closed"]),
  pull_request: z.unknown().optional(),
  labels: z.array(z.union([z.string(), z.object({ name: z.string() })])),
});

const statusRead = `query TimberProjectStatusItem($owner: String!, $number: Int!, $issue: ID!) {
  repositoryOwner(login: $owner) { ... on ProjectV2Owner { projectV2(number: $number) { id
    field(name: "Status") { ... on ProjectV2SingleSelectField { id options { id name } } } } } }
  node(id: $issue) { ... on Issue { projectItems(first: 50) { nodes { id project { id }
    status: fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } } } } } }
}`;
const statusAnswer = z.object({ data: z.object({
  repositoryOwner: z.object({ projectV2: z.object({ id: z.string().min(1),
    field: z.object({ id: z.string().min(1).optional(), options: z.array(z.object({ id: z.string().min(1), name: z.string() })).optional() }).nullable().optional(),
  }).nullable().optional() }).nullable(),
  node: z.object({ projectItems: z.object({ nodes: z.array(z.object({ id: z.string().min(1), project: z.object({ id: z.string() }),
    status: z.object({ name: z.string().optional() }).nullable().optional() }).nullable()) }) }).nullable(),
}) });

const addItem = `mutation TimberAddProjectItem($project: ID!, $content: ID!) {
  addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } } }`;
const setStatus = `mutation TimberSetProjectStatus($project: ID!, $item: ID!, $field: ID!, $option: String!) {
  updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id } } }`;

const boardFieldsRead = `query TimberProjectBoardFields($owner: String!, $number: Int!, $issue: ID!) {
  repositoryOwner(login: $owner) { ... on ProjectV2Owner { projectV2(number: $number) { id
    priority: field(name: "Priority") { ... on ProjectV2SingleSelectField { id options { id name } } ... on ProjectV2Field { id dataType } }
    fields(first: 50) { nodes { ... on ProjectV2IterationField { id configuration { iterations { id title startDate duration } } } } } } } }
  node(id: $issue) { ... on Issue { projectItems(first: 50) { nodes { id project { id } } } } }
}`;
const boardFieldsAnswer = z.object({ data: z.object({
  repositoryOwner: z.object({ projectV2: z.object({ id: z.string().min(1),
    priority: z.object({ id: z.string().min(1).optional(), options: z.array(z.object({ id: z.string().min(1), name: z.string() })).optional(),
      dataType: z.string().optional() }).nullable().optional(),
    fields: z.object({ nodes: z.array(z.object({ id: z.string().min(1).optional(), configuration: z.object({ iterations: z.array(z.object({
      id: z.string().min(1), title: z.string(), startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u), duration: z.number().int().positive() })) }).optional() }).nullable()) }),
  }).nullable().optional() }).nullable(),
  node: z.object({ projectItems: z.object({ nodes: z.array(z.object({ id: z.string().min(1), project: z.object({ id: z.string() }) }).nullable()) }) }).nullable(),
}) });
const setField = `mutation TimberSetProjectField($project: ID!, $item: ID!, $field: ID!, $value: ProjectV2FieldValue!) {
  updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: $value }) { projectV2Item { id } } }`;
const clearField = `mutation TimberClearProjectField($project: ID!, $item: ID!, $field: ID!) {
  clearProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field }) { projectV2Item { id } } }`;

const graphqlErrors = z.object({ errors: z.array(z.object({ type: z.string().optional() })).min(1) });

/** One Projects request; a mutation needs the `project` scope, which reading does not. */
async function graphql(ctx: UpdateContext, token: string, query: string, variables: Record<string, unknown>, mutation: boolean): Promise<unknown> {
  const response = await send("github", ctx.runtime, `${api}/graphql`, {
    method: "POST", headers: { ...githubHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  }, ctx.signal);
  const body = await json("github", response, undefined, {
    forbidden: "The GitHub login cannot use this project; check its access.",
    notFound: "GitHub has no such project, or it is hidden from this login.",
  });
  const errors = graphqlErrors.safeParse(body);
  if (errors.success) {
    const types = errors.data.errors.map(error => error.type);
    if (types.includes("NOT_FOUND")) throw new IssueReadFailure("not-found", "GitHub has no project at [github].project, or it is hidden from this login.");
    if (types.includes("INSUFFICIENT_SCOPES")) {
      throw new IssueReadFailure("forbidden", mutation
        ? "The GitHub login cannot change Projects. Run gh auth refresh -s project, or use a token with project write access."
        : "The GitHub login cannot read Projects. Run gh auth refresh -s read:project, or use a token with project read access.");
    }
    if (types.includes("FORBIDDEN")) throw new IssueReadFailure("forbidden", "The GitHub login cannot change this project; check its access.");
    if (types.includes("RATE_LIMITED")) throw new IssueReadFailure("failed", "GitHub is rate limiting requests; try again later.");
    throw new IssueReadFailure("failed", mutation ? "GitHub refused the project change." : "GitHub could not answer the project query; try again later.");
  }
  return body;
}

/**
 * Reads the issue and, for `--status`, the Status field of `[github].project` and
 * the issue's item on it, then returns the writes. GitHub issues have no custom
 * fields Timber writes, so every `--field` is unknown and nothing is written.
 */
export async function updateGithub(ctx: UpdateContext): Promise<UpdatePlan> {
  const { input } = ctx;
  const setting = ctx.settings.github.project;
  if (input.status !== null && setting === undefined) {
    throw new NotConfigured("--status on GitHub sets the Status field of a Projects board. Set [github].project to one.");
  }
  if ((input.priority !== null || input.sprint !== null) && setting === undefined) {
    throw new NotConfigured(`${input.priority !== null ? "--priority" : "--sprint"} on GitHub sets a field of a Projects board. Set [github].project to one.`);
  }
  // The repository is local Git state, read before the login so a bad remote never reads one.
  const repo = await ctx.githubRepository();
  const token = await githubLogin(ctx.runtime, ctx.signal);
  const path = `${api}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/issues/${input.key}`;
  const rest = async (method: "POST" | "PATCH" | "DELETE", url: string, body: unknown, wording: WriteWording, allowMissing = false) => {
    const response = await send("github", ctx.runtime, url, { method,
      headers: { ...githubHeaders(token), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, ctx.signal);
    // A label already gone is removed.
    if (allowMissing && response.status === 404) { void response.body?.cancel().catch(() => {}); return; }
    await written("github", response, wording);
  };
  const read = restIssue.safeParse(await json("github", await send("github", ctx.runtime, path,
    { method: "GET", headers: githubHeaders(token) }, ctx.signal), undefined, issueWording));
  if (!read.success) throw unusable("github");
  if (read.data.pull_request !== undefined) throw new IssueReadFailure("not-found", "GitHub issue numbers here name a pull request, not an issue.");
  const issue = read.data;
  const open = issue.state === "open";

  // The issue's item on [github].project, shared by Status, Priority and the iteration; added once when missing.
  let itemId: string | undefined;
  let adding: Promise<string> | undefined;
  const boardItem = async (project: string) => itemId ?? (itemId = await (adding ??= (async () => {
    const added = z.object({ data: z.object({ addProjectV2ItemById: z.object({ item: z.object({ id: z.string().min(1) }) }) }) })
      .safeParse(await graphql(ctx, token, addItem, { project, content: issue.node_id }, true));
    if (!added.success) throw unusable("github");
    return added.data.data.addProjectV2ItemById.item.id;
  })()));
  /** One project field change, checked for an answer naming the item. */
  const projectChange = async (query: string, variables: Record<string, unknown>) => {
    const changed = z.object({ data: z.record(z.string(), z.object({ projectV2Item: z.object({ id: z.string() }).nullable() })) })
      .safeParse(await graphql(ctx, token, query, variables, true));
    if (!changed.success) throw unusable("github");
  };

  let status: UpdatePlan["status"] = { outcome: "not-asked", name: null };
  let move = async () => {};
  if (input.status !== null) {
    const [owner, numberText] = setting!.split("/") as [string, string];
    const parsed = statusAnswer.safeParse(await graphql(ctx, token, statusRead, { owner, number: Number(numberText), issue: issue.node_id }, false));
    if (!parsed.success) throw unusable("github");
    const board = parsed.data.data.repositoryOwner?.projectV2;
    if (!board) throw new IssueReadFailure("not-found", "GitHub has no project at [github].project, or it is hidden from this login.");
    // A field of another type named Status answers as an empty object.
    if (board.field?.id === undefined || board.field.options === undefined) {
      throw new NotConfigured("The GitHub project at [github].project has no single select field named Status.");
    }
    const field = board.field.id;
    const option = pickName(board.field.options, input.status, entry => entry.name);
    const item = parsed.data.data.node?.projectItems.nodes.find(node => node?.project.id === board.id) ?? undefined;
    itemId ??= item?.id;
    // Only --any-direction moves a closed issue back, and then the issue is reopened first.
    const reopen = !open && !input.close && input.anyDirection;
    if (option === undefined) status = { outcome: "no-transition", name: input.status };
    else {
      const same = item?.status?.name?.toLowerCase() === option.name.toLowerCase();
      // A closed issue is as far along as an issue goes; only a move that closes it may still set its Status.
      if (same && (!open || !input.close)) status = { outcome: "already-there", name: option.name };
      else if (!open && !input.close && !reopen) status = { outcome: "already-further", name: option.name };
      else {
        status = { outcome: "move", name: option.name };
        move = async () => {
          // Closed first: a close that fails leaves the Status as it was, so the bot can try the whole move again.
          if (open && input.close) {
            await rest("PATCH", path, { state: "closed", state_reason: "completed" }, { ...issueWording,
              forbidden: "The GitHub login cannot close this issue; it needs write access to the repository.",
              rejected: "GitHub refused to close the issue." });
          }
          if (reopen) {
            await rest("PATCH", path, { state: "open", state_reason: "reopened" }, { ...issueWording,
              forbidden: "The GitHub login cannot reopen this issue; it needs write access to the repository.",
              rejected: "GitHub refused to reopen the issue." });
          }
          if (same) return;
          const changed = open && input.close ? "closed" : reopen ? "reopened" : null;
          try { await setOption(); } catch (error) {
            if (changed === null || ctx.signal.aborted) throw error;
            // The close or reopen already went through, so the record must not read as if nothing changed.
            throw new IssueReadFailure(error instanceof IssueReadFailure ? error.reason : "failed",
              `The issue was ${changed}, but its project Status was not set: ${error instanceof Error ? error.message : "GitHub refused the change."}`);
          }
        };
        const setOption = async () => {
          const set = z.object({ data: z.object({ updateProjectV2ItemFieldValue: z.object({ projectV2Item: z.object({ id: z.string() }) }) }) })
            .safeParse(await graphql(ctx, token, setStatus, { project: board.id, item: await boardItem(board.id), field, option: option.id }, true));
          if (!set.success) throw unusable("github");
        };
      }
    }
  }

  const parts = await boardParts();
  async function boardParts(): Promise<Pick<UpdatePlan, "assignee" | "priority" | "sprint" | "milestone">> {
    const repoPath = `${api}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
    const editWording = (what: string): WriteWording => ({ ...issueWording,
      forbidden: `The GitHub login cannot change this issue's ${what}; it needs write access to the repository.`,
      rejected: `GitHub refused the ${what}.` });
    /** A read where 404 means the thing asked for does not exist (null); a 204 is true, else the body. */
    const exists = async (url: string, wording: MissingWording): Promise<unknown> => {
      const response = await send("github", ctx.runtime, url, { method: "GET", headers: githubHeaders(token) }, ctx.signal);
      if (response.status === 404) { void response.body?.cancel().catch(() => {}); return null; }
      if (response.status === 204) return true;
      return json("github", response, undefined, wording);
    };

    let assignee: PartPlan<"unknown-person"> = notAsked();
    const assign = (logins: string[]) => async () => {
      const response = await send("github", ctx.runtime, path, { method: "PATCH",
        headers: { ...githubHeaders(token), "Content-Type": "application/json" }, body: JSON.stringify({ assignees: logins }) }, ctx.signal);
      const after = z.object({ assignees: z.array(z.object({ login: z.string() })) }).safeParse(await written("github", response, editWording("assignee"), true));
      if (!after.success) throw unusable("github");
      // GitHub drops an assignee it will not take without saying so.
      const now = after.data.assignees.map(person => person.login.toLowerCase());
      if (now.length !== logins.length || logins.some(login => !now.includes(login.toLowerCase()))) {
        throw new IssueReadFailure("failed", "GitHub did not take the assignee.");
      }
    };
    if (input.assignee === "none") assignee = { outcome: "ready", name: null, write: assign([]) };
    else if (input.assignee !== null) {
      let person = input.assignee;
      if (person === "me") {
        const account = z.object({ login: z.string().min(1) }).safeParse(await json("github", await send("github", ctx.runtime, `${api}/user`,
          { method: "GET", headers: githubHeaders(token) }, ctx.signal), undefined, {
          forbidden: "The GitHub login cannot read its own account.", notFound: "GitHub could not find the signed-in account." }));
        if (!account.success) throw unusable("github");
        person = account.data.login;
      }
      const assignable = await exists(`${repoPath}/assignees/${encodeURIComponent(person)}`, {
        forbidden: "The GitHub login cannot check this repository's assignees; check its access.", notFound: issueWording.notFound });
      assignee = assignable === null ? { outcome: "unknown-person", name: person, write: async () => {} }
        : { outcome: "ready", name: person, write: assign([person]) };
    }

    let milestone: PartPlan<"unknown-milestone"> = notAsked();
    const setMilestone = (number: number | null) => () => rest("PATCH", path, { milestone: number }, editWording("milestone"));
    if (input.milestone === "none") milestone = { outcome: "ready", name: null, write: setMilestone(null) };
    else if (input.milestone !== null) {
      const found = await exists(`${repoPath}/milestones/${input.milestone}`, {
        forbidden: "The GitHub login cannot read this repository's milestones; check its access.", notFound: issueWording.notFound });
      if (found === null) milestone = { outcome: "unknown-milestone", name: null, write: async () => {} };
      else {
        const parsed = z.object({ number: z.number().int().positive(), title: z.string() }).safeParse(found);
        if (!parsed.success) throw unusable("github");
        milestone = { outcome: "ready", name: parsed.data.title, write: setMilestone(parsed.data.number) };
      }
    }

    let priority: PartPlan<"unknown-priority"> = notAsked();
    let sprint: PartPlan<"no-sprint"> = notAsked();
    if (input.priority !== null || input.sprint !== null) {
      const [owner, numberText] = setting!.split("/") as [string, string];
      const parsed = boardFieldsAnswer.safeParse(await graphql(ctx, token, boardFieldsRead, { owner, number: Number(numberText), issue: issue.node_id }, false));
      if (!parsed.success) throw unusable("github");
      const board = parsed.data.data.repositoryOwner?.projectV2;
      if (!board) throw new IssueReadFailure("not-found", "GitHub has no project at [github].project, or it is hidden from this login.");
      itemId ??= parsed.data.data.node?.projectItems.nodes.find(node => node?.project.id === board.id)?.id;
      const setValue = (field: string, value: object) => async () =>
        projectChange(setField, { project: board.id, item: await boardItem(board.id), field, value });

      if (input.priority !== null) {
        const field = board.priority;
        const text = field?.id !== undefined && field.dataType === "TEXT";
        if (field?.id === undefined || (!text && field.options === undefined)) {
          throw new NotConfigured("The GitHub project at [github].project has no single select or text field named Priority.");
        }
        const option = text ? undefined : pickName(field.options!, input.priority, entry => entry.name);
        priority = text ? { outcome: "ready", name: input.priority, write: setValue(field.id, { text: input.priority }) }
          : option === undefined ? { outcome: "unknown-priority", name: input.priority, write: async () => {} }
            : { outcome: "ready", name: option.name, write: setValue(field.id, { singleSelectOptionId: option.id }) };
      }
      if (input.sprint !== null) {
        // The first iteration field, as `__app-issues sprint` reads it.
        const field = board.fields.nodes.find(node => node?.id !== undefined && node.configuration !== undefined);
        if (!field) throw new NotConfigured("The GitHub project at [github].project has no iteration field.");
        const fieldId = field.id!;
        if (input.sprint === "none") {
          sprint = { outcome: "ready", name: null, write: async () => {
            // An issue not on the project has no iteration to clear.
            if (itemId === undefined && adding === undefined) return;
            await projectChange(clearField, { project: board.id, item: await boardItem(board.id), field: fieldId });
          } };
        } else {
          const iteration = currentIteration(field.configuration!.iterations, ctx.now());
          sprint = iteration === undefined ? { outcome: "no-sprint", name: null, write: async () => {} }
            : { outcome: "ready", name: iteration.title, write: setValue(fieldId, { iterationId: iteration.id }) };
        }
      }
    }
    return { assignee, priority, sprint, milestone };
  }

  const present = issue.labels.map(label => typeof label === "string" ? label : label.name);
  const labelWording: WriteWording = { ...issueWording,
    forbidden: "The GitHub login cannot change this issue's labels; it needs write access to the repository.",
    rejected: "GitHub refused the label change." };
  return {
    status,
    ...parts,
    fields: input.fields.map(() => "unknown-field"),
    move,
    labels: async done => {
      // GitHub adds a label the repository does not have yet.
      if (input.addLabels.length > 0) await rest("POST", `${path}/labels`, { labels: input.addLabels }, labelWording);
      done.added.push(...input.addLabels);
      for (const label of input.removeLabels) {
        const name = present.find(known => known.toLowerCase() === label.toLowerCase());
        if (name !== undefined) await rest("DELETE", `${path}/labels/${encodeURIComponent(name)}`, undefined, labelWording, true);
        done.removed.push(label);
      }
    },
    setFields: async () => {},
    comment: () => rest("POST", `${path}/comments`, { body: input.comment }, { ...issueWording,
      forbidden: "The GitHub login cannot comment on this issue; check its access to the repository.",
      rejected: "GitHub refused the comment." }),
  };
}
