import { z } from "zod";
import { IssueReadFailure, jiraCategories, jiraLogin, json, send, unusable } from "../app-issue/trackers";
import type { IssueStatus, MissingWording } from "../app-issue/trackers";
import { markdownToAdf } from "../jira/adf";
import { jiraFields, resolveJiraField } from "../jira/fields";
import { categoryRank, pickName, written } from "./plan";
import type { FieldCheck, UpdateContext, UpdatePlan, WriteWording } from "./plan";

type Login = Awaited<ReturnType<typeof jiraLogin>>;

const issueWording: MissingWording = {
  forbidden: "The Jira login cannot read this issue; check its access to the project.",
  notFound: "Jira has no issue with this key, or it is hidden from this login.",
};

const category = (key: string | undefined): IssueStatus["category"] =>
  key !== undefined && key in jiraCategories ? jiraCategories[key as keyof typeof jiraCategories] : "open";

const status = z.object({ name: z.string(), statusCategory: z.object({ key: z.string() }).optional() });
const issue = z.object({ fields: z.object({ status, project: z.object({ id: z.string().min(1) }) }) });
const transitions = z.object({ transitions: z.array(z.object({ id: z.string().min(1), to: status })) });
const projectStatuses = z.array(z.object({ statuses: z.array(status.extend({ id: z.string().min(1) })) }));
const account = z.object({ accountId: z.string().min(1) });
const users = z.array(z.object({ accountId: z.string().min(1), displayName: z.string().optional(),
  accountType: z.string().optional(), active: z.boolean().optional() }));

async function get(ctx: UpdateContext, login: Login, path: string, wording: MissingWording = issueWording,
  query: Record<string, string> = {}): Promise<unknown> {
  const url = new URL(`${login.apiRoot}${path}`);
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
  const response = await send("jira", ctx.runtime, url.href, { method: "GET",
    headers: { Accept: "application/json", Authorization: login.authorization } }, ctx.signal);
  return json("jira", response, undefined, wording);
}

async function write(ctx: UpdateContext, login: Login, method: "POST" | "PUT", path: string, body: unknown, wording: WriteWording): Promise<void> {
  const response = await send("jira", ctx.runtime, `${login.apiRoot}${path}`, { method,
    headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: login.authorization },
    body: JSON.stringify(body) }, ctx.signal);
  await written("jira", response, wording);
}

const fieldWording: MissingWording = {
  forbidden: "The Jira login cannot read the site's field list, which --field needs; check the token's scopes.",
  notFound: "Jira did not answer for the site's field list, which --field needs.",
};
const userWording: MissingWording = {
  forbidden: "The Jira login cannot look up people, which a --field person name needs; it needs the Browse users and groups permission.",
  notFound: "Jira did not answer for the user search, which a --field person name needs.",
};

/**
 * The account a person field value names: `me` is the signed-in account; any other
 * value must be the display name, without case, of exactly one active Atlassian
 * account. Null when there is no such single account.
 */
async function person(ctx: UpdateContext, login: Login, value: string, me: () => Promise<string | null>): Promise<string | null> {
  if (value === "me") return me();
  const found = users.safeParse(await get(ctx, login, "/rest/api/3/user/search", userWording, { query: value, maxResults: "50" }));
  if (!found.success) throw unusable("jira");
  const wanted = value.trim().toLowerCase();
  const matches = found.data.filter(user => user.active !== false && (user.accountType ?? "atlassian") === "atlassian"
    && user.displayName?.trim().toLowerCase() === wanted);
  return matches.length === 1 ? matches[0]!.accountId : null;
}

/**
 * Reads the issue, the transition or status the move needs, and every field and
 * person, then returns the writes. A move goes only through a workflow transition
 * whose target has the status name; a transition is never forced.
 */
export async function updateJira(ctx: UpdateContext): Promise<UpdatePlan> {
  const { input } = ctx;
  const login = await jiraLogin(ctx.jira, ctx.runtime, ctx.signal);
  const key = encodeURIComponent(input.key);
  const read = issue.safeParse(await get(ctx, login, `/rest/api/3/issue/${key}`, issueWording, { fields: "status,project" }));
  if (!read.success) throw unusable("jira");
  const current = read.data.fields.status;
  const projectId = read.data.fields.project.id;

  let plan: UpdatePlan["status"] = { outcome: "not-asked", name: null };
  let transition: string | null = null;
  if (input.status !== null) {
    if (current.name.toLowerCase() === input.status.toLowerCase()) plan = { outcome: "already-there", name: current.name };
    else {
      const offered = transitions.safeParse(await get(ctx, login, `/rest/api/3/issue/${key}/transitions`));
      if (!offered.success) throw unusable("jira");
      const reach = pickName(offered.data.transitions, input.status, entry => entry.to.name);
      // A status no transition reaches may still be one the issue is past, which is no failure.
      let target: { name: string; key: string | undefined } | null = reach?.to.statusCategory ? { name: reach.to.name, key: reach.to.statusCategory.key } : null;
      // A transition target without a category is looked up in the project's statuses like a name no transition reaches.
      if (target === null) {
        const listed = projectStatuses.safeParse(await get(ctx, login, `/rest/api/3/project/${encodeURIComponent(projectId)}/statuses`, {
          forbidden: "The Jira login cannot read the project's statuses; check its access to the project.",
          notFound: "Jira did not answer for the project's statuses." }));
        if (!listed.success) throw unusable("jira");
        const known = pickName(listed.data.flatMap(type => type.statuses), input.status, entry => entry.name);
        if (known !== undefined) {
          let key = known.statusCategory?.key;
          if (key === undefined) {
            const detail = z.object({ statusCategory: z.object({ key: z.string() }) })
              .safeParse(await get(ctx, login, `/rest/api/3/status/${encodeURIComponent(known.id)}`, {
                forbidden: "The Jira login cannot read the status.", notFound: "Jira has no such status." }));
            if (!detail.success) throw unusable("jira");
            key = detail.data.statusCategory.key;
          }
          target = { name: known.name, key };
        }
      }
      if (target === null) plan = { outcome: "no-transition", name: input.status };
      else if (categoryRank[category(target.key)] < categoryRank[category(current.statusCategory?.key)]) {
        plan = { outcome: "already-further", name: target.name };
      } else if (reach === undefined) plan = { outcome: "no-transition", name: target.name };
      else {
        plan = { outcome: "move", name: target.name };
        transition = reach.id;
      }
    }
  }

  const checks: FieldCheck[] = [];
  const values: Record<string, unknown> = {};
  if (input.fields.length > 0) {
    const definitions = await jiraFields({ runtime: ctx.runtime.fetch, site: login.apiRoot,
      read: () => get(ctx, login, "/rest/api/3/field", fieldWording) })
      .catch(error => { if (error instanceof IssueReadFailure || ctx.signal.aborted) throw error; throw unusable("jira"); });
    let me: Promise<string | null> | undefined;
    const myself = () => me ??= get(ctx, login, "/rest/api/3/myself", { forbidden: "The Jira login cannot read its own account.",
      notFound: "Jira could not find the signed-in account." }).then(body => {
      const parsed = account.safeParse(body);
      return parsed.success ? parsed.data.accountId : null;
    });
    for (const field of input.fields) {
      const found = resolveJiraField(definitions, field.name, projectId);
      // Assignee and reporter are people too, but assigning has its own path and rules.
      if (found === null) { checks.push("unknown-field"); continue; }
      if (found.type === "other" || (found.type === "users" && !found.id.startsWith("customfield_"))) { checks.push("unsupported-type"); continue; }
      if (found.type === "adf") {
        values[found.id] = field.value === "" ? null : markdownToAdf(field.value);
        checks.push("ready");
        continue;
      }
      if (field.value === "") {
        values[found.id] = found.multiple ? [] : null;
        checks.push("ready");
        continue;
      }
      const id = await person(ctx, login, field.value, myself);
      if (id === null) { checks.push("unknown-user"); continue; }
      values[found.id] = found.multiple ? [{ accountId: id }] : { accountId: id };
      checks.push("ready");
    }
  }

  return {
    status: plan,
    fields: checks,
    move: () => write(ctx, login, "POST", `/rest/api/3/issue/${key}/transitions`, { transition: { id: transition } }, {
      ...issueWording,
      forbidden: "The Jira login cannot move this issue; it needs the Transition Issues permission and a write scope.",
      rejected: "Jira refused the transition; it may need a field on its screen, such as a resolution, that Timber does not set." }),
    labels: async done => {
      await write(ctx, login, "PUT", `/rest/api/3/issue/${key}`, { update: { labels: [
        ...input.addLabels.map(label => ({ add: label })), ...input.removeLabels.map(label => ({ remove: label }))] } }, {
        ...issueWording,
        forbidden: "The Jira login cannot edit this issue; it needs the Edit Issues permission and a write scope.",
        rejected: "Jira refused the label change; the labels field may not be on the issue's edit screen." });
      done.added.push(...input.addLabels);
      done.removed.push(...input.removeLabels);
    },
    setFields: () => write(ctx, login, "PUT", `/rest/api/3/issue/${key}`, { fields: values }, {
      ...issueWording,
      forbidden: "The Jira login cannot edit this issue; it needs the Edit Issues permission and a write scope.",
      rejected: "Jira refused the field values; a field may not be on the issue's edit screen, or a person may not be allowed in it." }),
    comment: () => write(ctx, login, "POST", `/rest/api/3/issue/${key}/comment`, { body: markdownToAdf(input.comment ?? "") }, {
      ...issueWording,
      forbidden: "The Jira login cannot comment on this issue; it needs the Add Comments permission and a write scope.",
      rejected: "Jira refused the comment." }),
  };
}
