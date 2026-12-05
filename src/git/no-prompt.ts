/**
 * Every prompt path closed for Git network commands: terminal, askpass helpers,
 * credential manager UI, and SSH, which would otherwise read a passphrase from
 * the controlling terminal.
 */
export const noPromptEnvironment = {
  GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "false", SSH_ASKPASS: "false", SSH_ASKPASS_REQUIRE: "force",
  GCM_INTERACTIVE: "Never", GIT_EDITOR: "true",
};

/** Git output that means the remote wanted a sign-in Timber will not give. */
export const signInNeeded = /terminal prompts disabled|could not read (?:Username|Password)|Authentication failed|Permission denied \(|Host key verification failed|returned error: 40[13]|HTTP 40[13]|Invalid username or (?:password|token)|Bad credentials/iu;
