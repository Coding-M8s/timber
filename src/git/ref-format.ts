/**
 * The rules `git check-ref-format <ref>` applies to a full ref name, without
 * --allow-onelevel, --refspec-pattern or --normalize. Checking in process saves
 * one Git start per saved base that `ls` reads.
 */
export function isValidRefName(ref: string): boolean {
  if (ref === "@" || !ref.includes("/")) return false;
  // Control characters, space, ~ ^ : ? * [ and backslash are never allowed.
  if (/[\u0000- \u007f~^:?*[\\]/u.test(ref)) return false;
  if (ref.includes("..") || ref.includes("@{") || ref.endsWith(".")) return false;
  // Splitting also rejects a leading, trailing or doubled slash as an empty component.
  return ref.split("/").every(component => component !== "" && !component.startsWith(".") && !component.endsWith(".lock"));
}
