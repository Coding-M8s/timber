// Markdown files imported with `with { type: "text" }` are embedded as strings,
// in source runs and in standalone builds alike.
declare module "*.md" {
  const text: string;
  export default text;
}
