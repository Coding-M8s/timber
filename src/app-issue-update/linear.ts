import { z } from "zod";
import { IssueReadFailure, json, linearCategories, linearLogin, send, throwLinearErrors, unusable } from "../app-issue/trackers";
import { missingIssue } from "../linear/client";
import { categoryRank, notAsked, pickName } from "./plan";
import type { PartPlan, UpdateContext, UpdatePlan } from "./plan";

const forbidden = "The Linear login cannot change this issue; check its Write permission and team access.";

async function graphql(ctx: UpdateContext, token: string, query: string, variables: Record<string, unknown>, change: string | null): Promise<unknown> {
  const response = await send("linear", ctx.runtime, "https://api.linear.app/graphql", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: token },
    body: JSON.stringify({ query, variables }),
  }, ctx.signal);
  // Linear reports a missing issue and some login problems as GraphQL errors with HTTP 400.
  const body = await json("linear", response, status => status === 400);
  if (missingIssue(body)) throw new IssueReadFailure("not-found", "Linear has no issue with this key, or it is hidden from this login.");
  try { throwLinearErrors(body, forbidden); } catch (error) {
    // Other errors on a change, such as a label group Linear refuses, are Linear refusing it.
    if (change !== null && error instanceof IssueReadFailure && error.reason === "failed"
      && error.message === "Linear could not answer the issue query; try again later.") {
      throw new IssueReadFailure("failed", `Linear refused the ${change}.`);
    }
    throw error;
  }
  if (!response.ok) throw unusable("linear");
  return body;
}

/** Runs one change and checks Linear said it succeeded. */
async function change(ctx: UpdateContext, token: string, query: string, variables: Record<string, unknown>, what: string, field: string): Promise<void> {
  const parsed = z.object({ data: z.record(z.string(), z.object({ success: z.boolean() }).nullable()) })
    .safeParse(await graphql(ctx, token, query, variables, what));
  if (!parsed.success) throw unusable("linear");
  if (parsed.data.data[field]?.success !== true) throw new IssueReadFailure("failed", `Linear refused the ${what}.`);
}

const state = z.object({ id: z.string().min(1), name: z.string(), type: z.string() });
const issueRead = z.object({ data: z.object({ issue: z.object({
  id: z.string().min(1),
  trashed: z.boolean().nullable().optional(),
  state,
  team: z.object({ id: z.string().min(1), states: z.object({ nodes: z.array(state) }) }),
  labels: z.object({ nodes: z.array(z.object({ id: z.string().min(1), name: z.string() })) }),
}).nullable() }) });
/** GraphQL types of the `issueUpdate` inputs Timber sets one at a time. */
const linearTypes: Record<string, string> = { assigneeId: "String", priority: "Int", cycleId: "String", projectId: "String" };

const label = z.object({ id: z.string().min(1), name: z.string(), isGroup: z.boolean().optional(), team: z.object({ id: z.string() }).nullable().optional() });

/**
 * Reads the issue, its team's workflow states and the labels to add, then
 * returns the writes. A label to add must already exist in the issue's team or
 * the workspace; Timber never creates one. Linear issues have no custom fields
 * Timber writes, so every `--field` is unknown and nothing is written.
 */
export async function updateLinear(ctx: UpdateContext): Promise<UpdatePlan> {
  const { input } = ctx;
  const token = await linearLogin(ctx.runtime, ctx.signal);
  const read = issueRead.safeParse(await graphql(ctx, token, `query TimberLinearUpdateIssue($id: String!) { issue(id: $id) {
    id trashed state { id name type } team { id states(first: 100) { nodes { id name type } } } labels(first: 100) { nodes { id name } } } }`,
  { id: input.key }, null));
  if (!read.success) throw unusable("linear");
  const issue = read.data.data.issue;
  if (issue === null) throw new IssueReadFailure("not-found", "Linear has no issue with this key, or it is hidden from this login.");
  if (issue.trashed) throw new IssueReadFailure("not-found", "The Linear issue was deleted.");
  const rank = (type: string) => {
    const category = linearCategories[type];
    if (category === undefined) throw new IssueReadFailure("failed", "The Linear issue's team has a state type Timber does not know.");
    return categoryRank[category];
  };

  let status: UpdatePlan["status"] = { outcome: "not-asked", name: null };
  let target: string | null = null;
  if (input.status !== null) {
    const wanted = pickName(issue.team.states.nodes, input.status, entry => entry.name);
    if (wanted === undefined) status = { outcome: "no-transition", name: input.status };
    else if (wanted.id === issue.state.id) status = { outcome: "already-there", name: wanted.name };
    else if (!input.anyDirection && rank(wanted.type) < rank(issue.state.type)) status = { outcome: "already-further", name: wanted.name };
    else {
      status = { outcome: "move", name: wanted.name };
      target = wanted.id;
    }
  }

  const added: string[] = [];
  if (input.addLabels.length > 0) {
    const variables = Object.fromEntries(input.addLabels.map((name, index) => [`n${index}`, name]));
    const parts = input.addLabels.map((_name, index) => `l${index}: issueLabels(first: 20, filter: { name: { eqIgnoreCase: $n${index} } }) { nodes { id name isGroup team { id } } }`);
    const declarations = input.addLabels.map((_name, index) => `$n${index}: String!`).join(", ");
    const parsed = z.object({ data: z.record(z.string(), z.object({ nodes: z.array(label) })) })
      .safeParse(await graphql(ctx, token, `query TimberLinearLabels(${declarations}) { ${parts.join(" ")} }`, variables, null));
    if (!parsed.success) throw unusable("linear");
    input.addLabels.forEach((name, index) => {
      const nodes = parsed.data.data[`l${index}`]?.nodes ?? [];
      // A team's own label comes before a workspace label of the same name; another team's never counts.
      const usable = [...nodes.filter(node => node.team?.id === issue.team.id), ...nodes.filter(node => !node.team)];
      const found = pickName(usable, name, node => node.name);
      if (found === undefined) {
        throw new IssueReadFailure("failed", "Linear has no label with an --add-label name in the issue's team or the workspace; Timber does not create labels.");
      }
      if (found.isGroup) throw new IssueReadFailure("failed", "An --add-label name is a Linear label group, which an issue cannot carry.");
      added.push(found.id);
    });
  }
  // A label the issue does not carry is already removed.
  const removed = input.removeLabels.flatMap(name => {
    const found = pickName(issue.labels.nodes, name, node => node.name);
    return found === undefined ? [] : [found.id];
  });

  // One input a mutation, so a failure says which part Linear refused; null clears it.
  const set = (variables: Record<string, string | number | null>, what: string) => () => change(ctx, token,
    `mutation TimberLinearSet($id: String!, ${Object.keys(variables).map(name => `$${name}: ${linearTypes[name]}`).join(", ")}) { issueUpdate(id: $id, input: { ${
      Object.keys(variables).map(name => `${name}: $${name}`).join(", ")} }) { success } }`,
    { id: issue.id, ...variables }, what, "issueUpdate");
  const ask = (query: string, variables: Record<string, unknown>) => graphql(ctx, token, query, variables, null);

  let assignee: PartPlan<"unknown-person"> = notAsked();
  if (input.assignee === "none") assignee = { outcome: "ready", name: null, write: set({ assigneeId: null }, "assignee change") };
  else if (input.assignee !== null) {
    let person = input.assignee;
    if (person === "me") {
      const viewer = z.object({ data: z.object({ viewer: z.object({ id: z.string().min(1) }) }) })
        .safeParse(await ask("query TimberLinearViewer { viewer { id } }", {}));
      if (!viewer.success) throw unusable("linear");
      person = viewer.data.data.viewer.id;
    }
    // The people an issue can be assigned to are its team's active members, as `__app-issues people` lists them.
    const members = z.object({ data: z.object({ team: z.object({ members: z.object({ nodes: z.array(z.object({
      id: z.string(), active: z.boolean().optional() })) }) }).nullable() }) })
      .safeParse(await ask(`query TimberLinearAssignee($team: String!, $user: ID!) { team(id: $team) {
        members(filter: { id: { eq: $user } }) { nodes { id active } } } }`, { team: issue.team.id, user: person }));
    if (!members.success) throw unusable("linear");
    const found = members.data.data.team?.members.nodes.some(node => node.id === person && node.active !== false) ?? false;
    assignee = found ? { outcome: "ready", name: person, write: set({ assigneeId: person }, "assignee change") }
      : { outcome: "unknown-person", name: person, write: async () => {} };
  }

  let priority: PartPlan<"unknown-priority"> = notAsked();
  if (input.priority !== null) {
    const values = z.object({ data: z.object({ issuePriorityValues: z.array(z.object({ priority: z.number().int(), label: z.string() })) }) })
      .safeParse(await ask("query TimberLinearPriorities { issuePriorityValues { priority label } }", {}));
    if (!values.success) throw unusable("linear");
    const found = pickName(values.data.data.issuePriorityValues, input.priority, value => value.label);
    priority = found === undefined ? { outcome: "unknown-priority", name: input.priority, write: async () => {} }
      : { outcome: "ready", name: found.label, write: set({ priority: found.priority }, "priority change") };
  }

  let sprint: PartPlan<"no-sprint"> = notAsked();
  if (input.sprint === "none") sprint = { outcome: "ready", name: null, write: set({ cycleId: null }, "cycle change") };
  else if (input.sprint === "current") {
    const cycle = z.object({ data: z.object({ team: z.object({ activeCycle: z.object({ id: z.string().min(1), name: z.string().nullable().optional(),
      number: z.number() }).nullable().optional() }).nullable() }) })
      .safeParse(await ask("query TimberLinearCycle($team: String!) { team(id: $team) { activeCycle { id name number } } }", { team: issue.team.id }));
    if (!cycle.success) throw unusable("linear");
    const active = cycle.data.data.team?.activeCycle;
    // Named as `__app-issues sprint` names the cycle.
    sprint = active ? { outcome: "ready", name: active.name?.trim() || `Cycle ${active.number}`, write: set({ cycleId: active.id }, "cycle change") }
      : { outcome: "no-sprint", name: null, write: async () => {} };
  }

  let milestone: PartPlan<"unknown-milestone"> = notAsked();
  if (input.milestone === "none") milestone = { outcome: "ready", name: null, write: set({ projectId: null }, "project change") };
  else if (input.milestone !== null) {
    const projects = z.object({ data: z.object({ projects: z.object({ nodes: z.array(z.object({ id: z.string(), name: z.string(),
      teams: z.object({ nodes: z.array(z.object({ id: z.string() })) }) })) }) }) })
      .safeParse(await ask(`query TimberLinearProject($project: ID!) { projects(first: 1, filter: { id: { eq: $project } }) {
        nodes { id name teams(first: 100) { nodes { id } } } } }`, { project: input.milestone }));
    if (!projects.success) throw unusable("linear");
    // A project takes only issues of its own teams.
    const found = projects.data.data.projects.nodes.find(node => node.id === input.milestone && node.teams.nodes.some(team => team.id === issue.team.id));
    milestone = found === undefined ? { outcome: "unknown-milestone", name: null, write: async () => {} }
      : { outcome: "ready", name: found.name, write: set({ projectId: found.id }, "project change") };
  }

  return {
    status,
    assignee, priority, sprint, milestone,
    fields: input.fields.map(() => "unknown-field"),
    move: () => change(ctx, token, "mutation TimberLinearMove($id: String!, $state: String!) { issueUpdate(id: $id, input: { stateId: $state }) { success } }",
      { id: issue.id, state: target }, "state change", "issueUpdate"),
    labels: async done => {
      if (added.length > 0 || removed.length > 0) {
        await change(ctx, token, "mutation TimberLinearSetLabels($id: String!, $add: [String!], $remove: [String!]) { issueUpdate(id: $id, input: { addedLabelIds: $add, removedLabelIds: $remove }) { success } }",
          { id: issue.id, add: added, remove: removed }, "label change", "issueUpdate");
      }
      done.added.push(...input.addLabels);
      done.removed.push(...input.removeLabels);
    },
    setFields: async () => {},
    comment: () => change(ctx, token, "mutation TimberLinearComment($id: String!, $body: String!) { commentCreate(input: { issueId: $id, body: $body }) { success } }",
      { id: issue.id, body: input.comment }, "comment", "commentCreate"),
  };
}
