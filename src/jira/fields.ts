import { z } from "zod";

/** How Timber reads and writes a Jira field: rich text (ADF), people, or anything else. */
export type JiraFieldType = "adf" | "users" | "other";

/**
 * One field from `GET /rest/api/3/field`. `projectId` is set for a team-managed project's own field.
 * `multiple` is true for a list of people, which Jira writes as an array; a single person is one object.
 */
export interface JiraFieldDefinition { id: string; name: string; type: JiraFieldType; projectId: string | null; multiple?: boolean }

/**
 * Where the field list comes from. `runtime` keys the cache: pass an object that
 * lives as long as the process's tracker access, such as its fetch function, so a
 * site's fields are read once. `read` answers the body of `GET <site>/rest/api/3/field`.
 */
export interface JiraFieldSource { runtime: object; site: string; read: () => Promise<unknown> }

const definition = z.object({
  id: z.string().min(1),
  name: z.string(),
  schema: z.object({ type: z.string().optional(), items: z.string().optional(), custom: z.string().optional(),
    system: z.string().optional() }).optional(),
  scope: z.object({ type: z.string().optional(), project: z.object({ id: z.string().min(1) }).optional() }).optional(),
});

/** Atlassian's rich text fields in API version 3: paragraph custom fields and the system description and environment. */
function fieldType(schema: z.infer<typeof definition>["schema"]): JiraFieldType {
  if (schema?.type === "user" || (schema?.type === "array" && schema.items === "user")) return "users";
  if (schema?.custom === "com.atlassian.jira.plugin.system.customfieldtypes:textarea"
    || schema?.system === "description" || schema?.system === "environment") return "adf";
  return "other";
}

/** Reads a field list body; entries Timber cannot read are skipped. Null when the body is not a list. */
export function parseJiraFields(body: unknown): JiraFieldDefinition[] | null {
  if (!Array.isArray(body)) return null;
  return body.flatMap(entry => {
    const parsed = definition.safeParse(entry);
    if (!parsed.success) return [];
    const { id, name, schema, scope } = parsed.data;
    const type = fieldType(schema);
    return [{ id, name, type, projectId: scope?.type === "PROJECT" ? scope.project?.id ?? null : null,
      ...(type === "users" ? { multiple: schema?.type === "array" } : {}) }];
  });
}

const cache = new WeakMap<object, Map<string, Promise<JiraFieldDefinition[]>>>();

/**
 * A site's fields, read once per runtime and site. A failed read is not kept,
 * so the next call reads again. Rejects when the body is not a field list.
 */
export function jiraFields(source: JiraFieldSource): Promise<JiraFieldDefinition[]> {
  let sites = cache.get(source.runtime);
  if (sites === undefined) cache.set(source.runtime, sites = new Map());
  const known = sites.get(source.site);
  if (known !== undefined) return known;
  const read = source.read().then(body => {
    const fields = parseJiraFields(body);
    if (fields === null) throw new Error("Jira sent a field list Timber cannot read.");
    return fields;
  });
  sites.set(source.site, read);
  read.catch(() => { if (sites.get(source.site) === read) sites.delete(source.site); });
  return read;
}

/**
 * Every field that may be the one named, of one type when `type` is given: those
 * with exactly that name, or, when none has it, those whose name differs only in case.
 */
export function jiraFieldCandidates(fields: readonly JiraFieldDefinition[], name: string, type?: JiraFieldType): JiraFieldDefinition[] {
  const typed = type === undefined ? fields : fields.filter(field => field.type === type);
  const exact = typed.filter(field => field.name === name);
  if (exact.length > 0) return exact;
  const lower = name.toLowerCase();
  return typed.filter(field => field.name.toLowerCase() === lower);
}

/**
 * The field a name means on one project. A team-managed project's own field
 * wins; otherwise the one field shared across the site. Null when there is no
 * such field, or the name is ambiguous there. With `type`, fields of other types
 * are not counted, so a text field never hides a user field of the same name.
 */
export function resolveJiraField(fields: readonly JiraFieldDefinition[], name: string, projectId: string | null,
  type?: JiraFieldType): { id: string; type: JiraFieldType; multiple: boolean } | null {
  const candidates = jiraFieldCandidates(fields, name, type);
  const own = projectId === null ? [] : candidates.filter(field => field.projectId === projectId);
  const shared = candidates.filter(field => field.projectId === null);
  const pick = own.length > 0 ? own : shared;
  return pick.length === 1 ? { id: pick[0]!.id, type: pick[0]!.type, multiple: pick[0]!.multiple === true } : null;
}
