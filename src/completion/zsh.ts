/**
 * Zsh uses its parsed completion words and quotes matches during insertion.
 * The script works autoloaded from fpath as _timber, or sourced before or after compinit.
 */
export function zshCompletionScript(): string {
  return [
    "#compdef timber",
    "# Zsh completion for Timber. Load with: source <(timber completion zsh)",
    "_timber_complete() {",
    "  emulate -L zsh",
    "  local candidate index prefix",
    "  local -a completed candidates",
    "  for (( index = 2; index < CURRENT; index++ )); do",
    '    completed+=("${(Q)words[index]}")',
    "  done",
    '  prefix="${QIPREFIX}${PREFIX}${compstate[quote]}"',
    '  prefix="${(Q)prefix}"',
    "  while IFS= read -r -d '' candidate; do",
    '    candidates+=("$candidate")',
    '  done < <("${words[1]}" __complete-words -- "$prefix" "${completed[@]}" 2>/dev/null)',
    "  (( ${#candidates[@]} )) && compadd -a candidates",
    "}",
    // Only the first autoloaded call has this context, so it also registers the function for later Tabs.
    "if [[ ${zsh_eval_context[-1]} == loadautofunc ]]; then",
    "  compdef _timber_complete timber",
    '  _timber_complete "$@"',
    "elif (( ${+functions[compdef]} )); then",
    "  compdef _timber_complete timber",
    "elif (( ! ${+functions[_timber_register]} )); then",
    "  # Sourced before compinit: register at the first prompt where compdef exists.",
    "  _timber_register() {",
    "    emulate -L zsh",
    "    (( ${+functions[compdef]} )) || return 0",
    "    compdef _timber_complete timber",
    "    precmd_functions=(${precmd_functions:#_timber_register})",
    "    unfunction _timber_register",
    "  }",
    "  typeset -ga precmd_functions",
    "  precmd_functions+=(_timber_register)",
    "fi",
    "",
  ].join("\n");
}
