import { SHELL_DIRECTORY_VARIABLE } from "./directory";

/**
 * One function for Bash (from 3.2) and Zsh. Timber runs directly in the terminal, so
 * prompts, agents and Ctrl-C work as without it. Only interactive shells define it, so
 * scripts never see it.
 */
export function posixInitScript(shell: "bash" | "zsh"): string {
  return String.raw`# Timber shell function. Load with: eval "$(timber shell-init ${shell})"
if [[ $- == *i* ]]; then
function timber {
  if [[ "$\{1-}" != new && "$\{1-}" != open ]]; then
    command timber "$@"
    return
  fi
  # Ctrl-C can end this function early, so the next call removes the file it left.
  [[ -z "$\{_timber_directory_file-}" ]] || command rm -f -- "$_timber_directory_file"
  _timber_directory_file="$(command mktemp "$\{TMPDIR:-/tmp}/timber.XXXXXXXXXX")" || _timber_directory_file=
  local code=0 directory=
  ${SHELL_DIRECTORY_VARIABLE}="$\{_timber_directory_file:-none}" command timber "$@" || code=$?
  if [[ -n "$_timber_directory_file" ]]; then
    # Reads up to the end of the file, so any path arrives unchanged.
    [[ $code != 0 ]] || IFS= read -r -d '' directory < "$_timber_directory_file" || :
    command rm -f -- "$_timber_directory_file"
    _timber_directory_file=
  fi
  [[ -z "$directory" ]] || builtin cd -- "$directory"
  return $code
}
fi
`.replaceAll("$\\{", "${");
}
