import { isatty } from "node:tty";
import { run } from "./commands.ts";
import { ask, askHidden, closePrompt } from "./prompt.ts";

const code = await run(process.argv.slice(2), {
  out: (s) => console.log(s),
  err: (s) => console.error(s),
  ask,
  askHidden,
  env: process.env,
  stdin: async () => {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  },
  fetch,
  proc: {
    stdout: process.stdout,
    stderr: process.stderr,
    // isatty(0) rather than process.stdin.isTTY: no stdin stream is created for an fd that
    // belongs to `bwn run`'s child.
    stdinIsTTY: isatty(0),
    onSignal(sig, fn) {
      process.on(sig, fn);
      return () => process.off(sig, fn);
    },
  },
});
closePrompt();
// process.exit drops what an asynchronous stdout or stderr (a pipe) still buffers, such as the
// tail of `bwn run`'s output: an empty write's callback runs once everything before it is out.
await Promise.all(
  [process.stdout, process.stderr].map((s) => new Promise<void>((r) => s.write("", () => r()))),
);
process.exit(code);
