import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import { makeTestApp, signUp } from "../test/helpers.ts";

// T-11 §8.2: Agent details reads Docker inside from the agent summary over HTTP, before any start: the setting and the
// host's Sysbox reading. The fake daemon's runtime list is what the Sysbox probe reads.
type App = Awaited<ReturnType<typeof makeTestApp>>;
let h: App;
let docker: FakeDockerClient;
let cookie: string;
const refs: Record<string, string> = {};

beforeAll(async () => {
  docker = new FakeDockerClient();
  docker.runtimes = ["runc"];
  h = await makeTestApp({ docker });
  cookie = (await signUp(h.app, { handle: "or", name: "Or" })).cookie;
  for (const [handle, yaml] of [
    ["off", { runner: "this-machine-docker" }],
    ["on", { runner: "this-machine-docker", docker: { enabled: true } }],
  ] as const)
    refs[handle] = (await h.seedAgent({ handle, yaml })).ref;
});
afterAll(() => h.close());

const summary = async (handle: string) => {
  const r = await h.app.inject({
    method: "GET",
    url: `/api/agents/${refs[handle]}`,
    headers: { cookie },
  });
  expect(r.statusCode).toBe(200);
  return r.json().agent as { dockerInside: string | null };
};

test("an agent with the setting off reads off", async () => {
  expect((await summary("off")).dockerInside).toBe("off");
});

test("an agent with the setting on, on a host without Sysbox, reads no_sysbox once the host is read", async () => {
  // A cold reading is null and starts the read; the next summary has it.
  await vi.waitFor(async () => expect((await summary("on")).dockerInside).toBe("no_sysbox"), {
    timeout: 10_000,
    interval: 20,
  });
});
