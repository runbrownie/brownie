import { spawn } from "node:child_process";
import { expect, test } from "vitest";
import { FakeDockerClient } from "./fake-docker.ts";

const text = async (r: AsyncIterable<Buffer | string>) => {
  let s = "";
  for await (const c of r) s += c.toString();
  return s;
};

test("the fake's runAttached runs a helperRun once stdin closes, and its files read while it runs", async () => {
  const docker = new FakeDockerClient();
  let seen = "";
  docker.helperRun = (_opts, stdin) => {
    seen = stdin ?? "";
    return { code: 2, stdout: "answer\n", files: { "/run/t/f": "kept\n" }, delayMs: 50 };
  };
  const run = await docker.runAttached({ name: "t-1", Image: "i" });
  const out = text(run.stdout);
  run.stdin.write("in\n");
  run.closeStdin();
  await new Promise((r) => setTimeout(r, 10));
  expect(await docker.execRun(run.id, { cmd: ["/bin/cat", "/run/t/f"], user: "1000" })).toEqual({
    code: 0,
    stdout: "kept\n",
  });
  expect(await run.exit).toBe(2);
  expect(await out).toBe("answer\n");
  expect(seen).toBe("in\n");
  await docker.remove(run.id, { force: true });
  expect(docker.files.has(run.id)).toBe(false);
});

test("the fake's runAttached kills a helperRun on abort and on removal", async () => {
  const docker = new FakeDockerClient();
  docker.helperRun = () => ({ delayMs: 60_000 });
  const ac = new AbortController();
  const a = await docker.runAttached({ Image: "i" }, { signal: ac.signal });
  a.closeStdin();
  ac.abort();
  expect(await a.exit).toBeNull();
  const b = await docker.runAttached({ Image: "i" });
  b.closeStdin();
  await docker.remove(b.id, { force: true });
  expect(await b.exit).toBeNull();
});

test("the fake's runAttached streams a stand-in process, which dies with the container", async () => {
  const docker = new FakeDockerClient();
  docker.attachedProcess = () =>
    spawn(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { stdio: "pipe" });
  const run = await docker.runAttached({ Image: "i" });
  const reader = run.stdout[Symbol.asyncIterator]();
  run.stdin.write("echo\n");
  expect(String((await reader.next()).value)).toBe("echo\n");
  await docker.remove(run.id, { force: true });
  expect(await run.exit).toBeNull();
});
