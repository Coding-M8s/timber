import { expect, test } from "bun:test";
import { jiraFields, parseJiraFields, resolveJiraField } from "../src/jira/fields";

const list = [
  { id: "description", name: "Description", schema: { type: "string", system: "description" } },
  { id: "customfield_1", name: "Context", schema: { type: "string", custom: "com.atlassian.jira.plugin.system.customfieldtypes:textarea" } },
  { id: "customfield_2", name: "Initial Reviewer", schema: { type: "array", items: "user" } },
  { id: "customfield_3", name: "Initial Reviewer", schema: { type: "user" }, scope: { type: "PROJECT", project: { id: "20" } } },
  { id: "customfield_4", name: "Initial Reviewer", schema: { type: "user" }, scope: { type: "PROJECT", project: { id: "30" } } },
  { id: "customfield_5", name: "Points", schema: { type: "number" } },
  { name: "No ID" },
];

test("Jira fields are typed as rich text, people or other, and unreadable entries are skipped", () => {
  expect(parseJiraFields(list)?.map(field => [field.id, field.type, field.projectId])).toEqual([
    ["description", "adf", null], ["customfield_1", "adf", null], ["customfield_2", "users", null],
    ["customfield_3", "users", "20"], ["customfield_4", "users", "30"], ["customfield_5", "other", null]]);
  // A list of people is written as an array, a single person as one object.
  expect(parseJiraFields(list)?.filter(field => field.type === "users").map(field => field.multiple)).toEqual([true, false, false]);
  expect(parseJiraFields({ fields: [] })).toBeNull();
});

test("a field name resolves to the project's own field, else the one shared field", () => {
  const fields = parseJiraFields(list)!;
  expect(resolveJiraField(fields, "Initial Reviewer", "20")).toEqual({ id: "customfield_3", type: "users", multiple: false });
  expect(resolveJiraField(fields, "Initial Reviewer", "99")).toEqual({ id: "customfield_2", type: "users", multiple: true });
  expect(resolveJiraField(fields, "Initial Reviewer", null)).toEqual({ id: "customfield_2", type: "users", multiple: true });
  // Case is ignored only when no field has the exact name.
  expect(resolveJiraField(fields, "context", "20")).toEqual({ id: "customfield_1", type: "adf", multiple: false });
  expect(resolveJiraField(fields, "Nobody", "20")).toBeNull();
  // With a type, a field of another type never makes the name ambiguous or hides a case variant.
  const mixed = [...fields, { id: "customfield_7", name: "Reviewer", type: "other" as const, projectId: null },
    { id: "customfield_8", name: "reviewer", type: "users" as const, projectId: null }];
  expect(resolveJiraField(mixed, "Reviewer", null)).toEqual({ id: "customfield_7", type: "other", multiple: false });
  expect(resolveJiraField(mixed, "Reviewer", null, "users")).toEqual({ id: "customfield_8", type: "users", multiple: false });
  // Two shared fields of one name are ambiguous.
  expect(resolveJiraField([...fields, { id: "customfield_9", name: "Points", type: "other", projectId: null }], "Points", null)).toBeNull();
});

test("the field list is read once per runtime and site, and a failed read is tried again", async () => {
  const runtime = {};
  let reads = 0;
  const source = (site: string, fail = false) => ({ runtime, site, read: async () => {
    reads++;
    if (fail) throw new Error("offline");
    return list;
  } });
  await expect(jiraFields(source("https://a.example", true))).rejects.toThrow("offline");
  expect((await jiraFields(source("https://a.example"))).length).toBe(6);
  await jiraFields(source("https://a.example"));
  await jiraFields(source("https://b.example"));
  await jiraFields({ ...source("https://a.example"), runtime: {} });
  expect(reads).toBe(4);
  await expect(jiraFields({ runtime, site: "https://c.example", read: async () => "not a list" })).rejects.toThrow();
});
