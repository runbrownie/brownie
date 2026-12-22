/** Server field messages. Spec §8: at most 40 characters, no interpolated user value, one rule each. */
export const FIELD_MSG = {
  noFolder: "No folder at this path.",
  folderInUse: "Another project uses this folder.",
  chooseCredential: "Choose a credential.",
  chooseManager: "Choose an active agent or person.",
  projectRemoved: "A chosen project was removed.",
  handleInvalid: "Invalid handle.",
  handleTaken: "Handle taken.",
  handleFolderExists: "This agent's folder already exists.",
  profileExists: "A profile with this name exists.",
  reportsCycle: "Can't report to its own report.",
  invalidTime: "Not a valid time.",
  tokenRejected: "Claude rejected this token.",
  apiKeyRejected: "Claude rejected this API key.",
  claudeUnreachable: "Couldn't reach Claude. Try again.",
  bypassNeedsSandbox: "Bypass mode needs a sandboxed runner.",
} as const;

const RUNNER_KIND_LABEL: Record<string, string> = { host: "Host" };

/** An image on a runner whose isolation takes none; names the runner kind. */
export const noImageMessage = (kind: string): string =>
  `${RUNNER_KIND_LABEL[kind] ?? kind} runners don't use an image: agents there run on the machine itself.`;
