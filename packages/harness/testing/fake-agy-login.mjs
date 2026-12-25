#!/usr/bin/env node
// Test double for `agy login` 1.6.4 (spec §8, findings F§7). Never a real sign-in: no network, no account, and the token
// file it writes holds fixed fake bytes. Run it in a PTY with HOME set to a scratch folder.
//   login --no-browser  prints agy's prompt lines (the URL on example.com), reads one line: `good-code`, or an address
//                       containing it, writes $HOME/.gemini/<FAKE_AGY_TOKEN_FILE ?? AGY_TOKEN_FILE> and exits 0;
//                       anything else prints "Invalid code" and exits 1; no line at all is agy's "login cancelled".
//   login --status      with the token file there (and file token storage on, as agy needs headless), prints
//                       "Signed in as Person@Example.com (Google OAuth)." and exits 0; otherwise "Error: not signed in", 1.
//                       A token file holding `revoked` is not signed in; one holding `rotate` is rewritten with new
//                       fake bytes first (a refresh that rotates the token, which agy 1.6.4 was not seen to do).
//   --version           prints the pinned version, as the server's boot probe asks.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

/** apps/server's AGY_TOKEN_FILE (drive/layout.ts), relative to the gemini dir. */
const AGY_TOKEN_FILE = "antigravity-cli/antigravity-oauth-token-unified";
const GOOD_CODE = "good-code";

const home = process.env.HOME ?? "";
const tokenFile = path.join(home, ".gemini", process.env.FAKE_AGY_TOKEN_FILE || AGY_TOKEN_FILE);
const args = process.argv.slice(2);

if (args[0] === "--version") {
  process.stdout.write("1.6.4\n");
  process.exit(0);
} else if (args[0] === "login" && args[1] === "--status") {
  const held = existsSync(tokenFile) ? readFileSync(tokenFile, "utf8") : undefined;
  if (held?.includes("rotate")) writeFileSync(tokenFile, '{"fake":"agy-token-rotated"}\n');
  if (
    process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === "1" &&
    held !== undefined &&
    !held.includes("revoked")
  ) {
    process.stdout.write("Signed in as Person@Example.com (Google OAuth).\n");
    process.exit(0);
  }
  process.stdout.write("Error: not signed in\n");
  process.exit(1);
} else if (args[0] === "login" && args[1] === "--no-browser") {
  process.stdout.write(
    "Open this URL in a browser to sign in with Google:\n\n" +
      "  https://accounts.example.com/o/oauth2/auth?x=1\n\n" +
      "Paste the authorization code (or full callback URL) and press Enter: ",
  );
  const rl = createInterface({ input: process.stdin });
  let answered = false;
  rl.once("line", (line) => {
    answered = true;
    rl.close();
    if (line.trim() === GOOD_CODE || line.includes(`code=${GOOD_CODE}`)) {
      mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
      writeFileSync(tokenFile, '{"fake":"agy-token"}\n', { mode: 0o600 });
      process.exit(0);
    }
    process.stdout.write("Invalid code\n");
    process.exit(1);
  });
  rl.once("close", () => {
    if (answered) return;
    process.stdout.write("Error: login cancelled: no authorization code was entered\n");
    process.exit(1);
  });
} else {
  process.stderr.write(`fake-agy-login: unsupported arguments ${JSON.stringify(args)}\n`);
  process.exit(2);
}
