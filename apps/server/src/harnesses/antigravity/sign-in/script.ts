import { AGY_TOKEN_FILE } from "../../../drive/layout.ts";

/** How long the script keeps its HOME (a container's tmpfs) after the status, for the server to read the token. */
export const AGY_READ_WINDOW_S = 60;

/** An absolute path with nothing a single-quoted shell word can't hold. */
const SAFE_BIN = /^\/[A-Za-z0-9._+/-]+$/;

/**
 * Spec §8, F§7: the sign-in in one HOME, run as `/bin/sh -c AGY_LOGIN_SCRIPT(bin)` on the host PTY and in the
 * throwaway. Every program is named by absolute path (#362); the PATH is the caller's fixed one. It prints only fixed
 * marker lines of its own, never a file's content: `agy login --no-browser`; on exit 0 `BWN-STATUS`, then
 * `agy login --status` and `BWN-STATUS-EXIT <code>`; then `BWN-TOKEN yes|no` for the token file; then it sleeps so the
 * server can read the token before it kills the PTY (and removes the container). A failed login exits with its code.
 */
export function AGY_LOGIN_SCRIPT(bin: string): string {
  if (!SAFE_BIN.test(bin)) throw new Error("agy's path must be absolute");
  const agy = `'${bin}'`;
  return [
    `${agy} login --no-browser || exit $?`,
    "printf '\\nBWN-STATUS\\n'",
    "c=0",
    `${agy} login --status || c=$?`,
    "printf 'BWN-STATUS-EXIT %s\\n' \"$c\"",
    "t=no",
    `if test -f "$HOME/.gemini/${AGY_TOKEN_FILE}"; then t=yes; fi`,
    "printf 'BWN-TOKEN %s\\n' \"$t\"",
    `exec /usr/bin/sleep ${AGY_READ_WINDOW_S}`,
  ].join("\n");
}
