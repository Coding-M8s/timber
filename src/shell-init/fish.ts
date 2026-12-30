import { SHELL_DIRECTORY_VARIABLE } from "./directory";

/** Fish reads config.fish for scripts too, so only an interactive shell defines the function. */
export function fishInitScript(): string {
  return String.raw`# Timber shell function. Load with: timber shell-init fish | source
if status is-interactive
    function timber
        if not contains -- "$argv[1]" new open
            command timber $argv
            return
        end
        # Ctrl-C can end this function early, so the next call removes the file it left.
        test -z "$__timber_directory_file"; or command rm -f -- $__timber_directory_file
        set -l parent $TMPDIR
        test -n "$parent"; or set parent /tmp
        set -g __timber_directory_file (command mktemp "$parent/timber.XXXXXXXXXX")
        set -l setting $__timber_directory_file
        test -n "$setting"; or set setting none
        ${SHELL_DIRECTORY_VARIABLE}="$setting" command timber $argv
        set -l code $status
        set -l directory
        if test -n "$__timber_directory_file"
            if test $code -eq 0
                # Reads up to the end of the file, so any path arrives unchanged.
                read --null directory <$__timber_directory_file
            end
            command rm -f -- $__timber_directory_file
        end
        set -e __timber_directory_file
        # Not the builtin: Fish's own cd function keeps the history that "cd -" uses.
        test -z "$directory"; or cd $directory
        return $code
    end
end
`;
}
