import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { FIELD_MSG } from "../field-messages.ts";
import { makeTestApp, NO_DOCKER_IN_TESTS, NO_NETWORK_IN_TESTS, noNetworkFetch } from "./helpers.ts";

/** A test app fails closed: with no fake passed, it reaches neither the network nor a Docker daemon. */
let t: Awaited<ReturnType<typeof makeTestApp>>;
beforeAll(async () => {
  t = await makeTestApp();
});
afterAll(async () => {
  await t?.close();
});

test("the default fetch rejects every call", async () => {
  await expect(noNetworkFetch("https://api.anthropic.com/v1/models")).rejects.toThrow(
    NO_NETWORK_IN_TESTS,
  );
});

test("an API key's check never reaches the global fetch: the default fetch refuses it", async () => {
  const global = vi.fn(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", global);
  try {
    const { cookie } = await t.signUpUser({ handle: "or" });
    const res = await t.app.inject({
      method: "POST",
      url: "/api/credentials",
      headers: { cookie },
      payload: { harness: "claude", kind: "api_key", name: "key", value: "sk-ant-FAKE" },
    });
    expect(res.statusCode).not.toBe(201);
    expect(res.body).toContain(FIELD_MSG.claudeUnreachable);
    expect(global).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

test("starting a container with no fake DockerClient fails with the Docker error", async () => {
  const ref = "a1b2c3d4";
  await expect(
    t.app.containers.ensure({
      agentId: "00000000-0000-4000-8000-000000000001",
      ref,
      image: t.config.defaultImage,
      names: await t.app.containers.names(ref),
      drive: false,
    }),
  ).rejects.toThrow(NO_DOCKER_IN_TESTS);
  await expect(
    t.app.containers.pullLatest(t.config.defaultImage, AbortSignal.timeout(5_000)),
  ).rejects.toThrow(NO_DOCKER_IN_TESTS);
});
