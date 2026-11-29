import { z } from "zod";
import { IssueReadFailure, json, linearCategories, linearLogin, send, throwLinearErrors, unusable } from "../app-issue/trackers";
import { missingIssue } from "../linear/client";
import { categoryRank, pickName } from "./plan";
import type { UpdateContext, UpdatePlan } from "./plan";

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
    else if (rank(wanted.type) < rank(issue.state.type)) status = { outcome: "already-further", name: wanted.name };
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

  return {
    status,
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
