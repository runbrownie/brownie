import { readFileSync } from "node:fs";
import path from "node:path";
import {
  type AgentConfigResponse,
  type ConfigureAgentResponse,
  IDENTITY_NOT_SAVED,
} from "@brownie/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { projectsOptions } from "@/features/projects/api";
import { json, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { agentSummary } from "@/test/session-fixtures";
import { agentConfigQueryOptions } from "./api";
import { useAgentConfigDraft } from "./use-config-draft";

test("the hook holds no effect", () => {
  const src = readFileSync(path.join(import.meta.dirname, "use-config-draft.ts"), "utf8");
  expect(src).not.toMatch(/use(Layout)?Effect/);
});

// --- useAgentConfigDraft: the agent's config files, saved together with the hashes they were read at ---

const ANA = refFor("ana");
const URL = `/api/agents/${ANA}/config`;
const CONF = `/api/agents/${ANA}/configure`;
const YAML = "# picked by Or\nrunner: this-machine-docker\nmodel: opus # keep\n";
const loaded = (over: Partial<AgentConfigResponse> = {}): AgentConfigResponse => ({
  host: { sysbox: "present", defaultImage: "ghcr.io/runbrownie/brownie/base:main" },
  files: {
    "agent.yaml": { content: YAML, hash: "y1" },
    "persona.md": { content: "# Role\n", hash: "a1" },
    "settings.json": { content: null, hash: null },
    "mcp.json": { content: '{ "mcpServers": {} }\n', hash: "m1" },
    "codex.toml": { content: null, hash: null },
    "antigravity.json": { content: null, hash: null },
  },
  issues: [],
  identity: {
    values: {
      displayName: "Ana",
      handle: "ana",
      description: "",
      reportsTo: { kind: "human", ref: "k7x2m9qd", handle: "or" },
      color: null,
    },
    version: "v1",
  },
  effective: null,
  status: null,
  changes: [],
  bundledSkills: [],
  capabilities: null,
  spawnedFrom: null,
  ...over,
});

afterEach(() => vi.unstubAllGlobals());

/** A configure response: what saved, the agent as it is now, and the restart asked for. */
const configured = (
  files?: AgentConfigResponse["files"],
  over: Partial<ConfigureAgentResponse> = {},
): ConfigureAgentResponse => ({
  agent: agentSummary({ handle: "ana", displayName: "Ana" }),
  ...(files ? { files } : {}),
  saved: { projects: false, identity: false, files: files !== undefined },
  restart: { self: false, reports: 0 },
  ...over,
});

/** The identity a save read back: the loaded values with `over`, at `version`. */
const savedIdentity = (
  over: Partial<AgentConfigResponse["identity"]["values"]>,
  version: string,
): AgentConfigResponse["identity"] => ({
  values: { ...loaded().identity.values, ...over },
  version,
});

function setupAgent(data = loaded()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // The page renders the draft once the GET is in the cache (the route loader puts it there).
  qc.setQueryData(agentConfigQueryOptions(ANA).queryKey, data);
  // No refetch on mount: each test says when the GET runs (a save, a reload).
  qc.setQueryDefaults(agentConfigQueryOptions(ANA).queryKey, { refetchOnMount: false });
  qc.setQueryData(projectsOptions.queryKey, {
    projects: [],
    archived: [],
    everyone: { blocked: false },
  });
  qc.setQueryDefaults(projectsOptions.queryKey, { refetchOnMount: false });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return { qc, ...renderHook(() => useAgentConfigDraft(ANA), { wrapper }) };
}

test("clean: the files are the loaded contents (an absent file is empty), nothing dirty", () => {
  mockApi({ [`GET ${URL}`]: () => json(loaded()) });
  const { result } = setupAgent(loaded({ status: "next_start" }));
  expect(result.current.state.files).toEqual({
    "agent.yaml": YAML,
    "persona.md": "# Role\n",
    "settings.json": "",
    "mcp.json": '{ "mcpServers": {} }\n',
    "codex.toml": "",
    "antigravity.json": "",
  });
  expect([...result.current.state.dirty]).toEqual([]);
  expect(result.current.state.status).toBe("next_start");
  expect(result.current.meta).toEqual({ saving: false, stale: false });
});

test("setFile marks a file dirty; editing it back to the loaded text makes it clean", () => {
  mockApi({});
  const { result } = setupAgent();
  act(() => result.current.actions.setFile("persona.md", (prev) => `${prev}More.\n`));
  expect(result.current.state.files["persona.md"]).toBe("# Role\nMore.\n");
  expect([...result.current.state.dirty]).toEqual(["persona.md"]);
  act(() => result.current.actions.setFile("persona.md", () => "# Role\n"));
  expect([...result.current.state.dirty]).toEqual([]);
});

test("setYaml edits agent.yaml as a record, keeping comments and the keys it didn't change", () => {
  mockApi({});
  const { result } = setupAgent();
  act(() =>
    result.current.actions.setYaml((y) => {
      expect(y).toEqual({ runner: "this-machine-docker", model: "opus" });
      return { ...y, env: { LOG_LEVEL: "debug" } };
    }),
  );
  expect(result.current.state.files["agent.yaml"]).toBe(
    "# picked by Or\nrunner: this-machine-docker\nmodel: opus # keep\nenv:\n  LOG_LEVEL: debug\n",
  );
  act(() => result.current.actions.setYaml(({ model: _m, ...rest }) => rest));
  expect(result.current.state.files["agent.yaml"]).not.toMatch(/model/);
  expect(result.current.state.files["agent.yaml"]).toMatch(
    /^# picked by Or\nrunner: this-machine-docker\n/,
  );
});

test("save sends only the dirty files, each with the hash it was loaded at", async () => {
  let server = loaded();
  const api = mockApi({
    [`PUT ${CONF}`]: (body) => {
      const c = (body as { files: Record<string, { content: string }> }).files;
      server = {
        ...server,
        files: {
          ...server.files,
          "persona.md": { content: c["persona.md"]?.content ?? null, hash: "a2" },
          "settings.json": { content: c["settings.json"]?.content ?? null, hash: "s2" },
        },
      };
      return json(configured(server.files));
    },
    [`GET ${URL}`]: () => json(server),
  });
  const { result } = setupAgent();
  act(() => {
    result.current.actions.setFile("persona.md", () => "# Role 2\n");
    result.current.actions.setFile("settings.json", () => '{ "a": 1 }\n');
  });
  let r: unknown;
  await act(async () => {
    r = await result.current.actions.save();
  });
  expect(api.calls.find((c) => c.method === "PUT")?.body).toEqual({
    files: {
      "persona.md": { content: "# Role 2\n", baseHash: "a1" },
      "settings.json": { content: '{ "a": 1 }\n', baseHash: null },
    },
  });
  expect(r).toMatchObject({ saved: { files: true, identity: false } });
  expect([...result.current.state.dirty]).toEqual([]);
  expect(result.current.state.files["persona.md"]).toBe("# Role 2\n");
});

test("a refetch while editing keeps the hash the edit started from, so the save is checked against it", async () => {
  const api = mockApi({
    [`PUT ${CONF}`]: () => json({ error: { code: "config_stale", message: "stale" } }, 409),
  });
  const { result, qc } = setupAgent();
  act(() => result.current.actions.setFile("persona.md", () => "mine\n"));
  act(() => {
    const next = loaded();
    next.files["persona.md"] = { content: "theirs\n", hash: "a9" };
    qc.setQueryData(agentConfigQueryOptions(ANA).queryKey, next);
  });
  expect(result.current.state.files["persona.md"]).toBe("mine\n");
  await act(async () => {
    await result.current.actions.save();
  });
  expect(api.calls.find((c) => c.method === "PUT")?.body).toEqual({
    files: { "persona.md": { content: "mine\n", baseHash: "a1" } },
  });
});

test("a 409 sets stale and keeps the draft; reload drops the edits and shows the files as they are now", async () => {
  const now = loaded();
  now.files["persona.md"] = { content: "theirs\n", hash: "a9" };
  mockApi({
    [`PUT ${CONF}`]: () => json({ error: { code: "config_stale", message: "stale" } }, 409),
    [`GET ${URL}`]: () => json(now),
  });
  const { result } = setupAgent();
  act(() => result.current.actions.setFile("persona.md", () => "mine\n"));
  await act(async () => {
    expect(await result.current.actions.save()).toBeNull();
  });
  expect(result.current.meta.stale).toBe(true);
  expect(result.current.state.files["persona.md"]).toBe("mine\n");
  await act(async () => {
    await result.current.actions.reload();
  });
  expect(result.current.meta.stale).toBe(false);
  expect(result.current.state.files["persona.md"]).toBe("theirs\n");
  expect([...result.current.state.dirty]).toEqual([]);
});

test("a 400 puts the save's issues in state, for the fields; the next save that passes clears them", async () => {
  const issue = { severity: "error", file: "agent.yaml", path: "model", message: "Unknown model." };
  const api = mockApi({
    [`PUT ${CONF}`]: () =>
      json({ error: { code: "config_invalid", message: "bad", issues: [issue] } }, 400),
    [`GET ${URL}`]: () => json(loaded()),
  });
  const { result } = setupAgent();
  act(() => result.current.actions.setYaml((y) => ({ ...y, model: "nope" })));
  await act(async () => {
    expect(await result.current.actions.save()).toBeNull();
  });
  expect(result.current.state.issues).toEqual([issue]);
  expect(result.current.meta.stale).toBe(false);
  expect([...result.current.state.dirty]).toEqual(["agent.yaml"]);
  api.on(`PUT ${CONF}`, () => json(configured(loaded().files)));
  await act(async () => {
    await result.current.actions.save();
  });
  expect(result.current.state.issues).toEqual([]);
});

test("any other save error is thrown to the page", async () => {
  mockApi({ [`PUT ${CONF}`]: () => json({ error: { code: "boom", message: "Boom" } }, 500) });
  const { result } = setupAgent();
  act(() => result.current.actions.setFile("persona.md", () => "x\n"));
  await act(async () => {
    await expect(result.current.actions.save()).rejects.toMatchObject({ code: "boom" });
  });
  expect([...result.current.state.dirty]).toEqual(["persona.md"]);
});

test("discard restores the loaded files and clears stale", async () => {
  mockApi({
    [`PUT ${CONF}`]: () => json({ error: { code: "config_stale", message: "stale" } }, 409),
  });
  const { result } = setupAgent();
  act(() => result.current.actions.setYaml((y) => ({ ...y, model: "haiku" })));
  await act(async () => {
    await result.current.actions.save();
  });
  act(() => result.current.actions.discard());
  expect(result.current.state.files["agent.yaml"]).toBe(YAML);
  expect([...result.current.state.dirty]).toEqual([]);
  expect(result.current.meta.stale).toBe(false);
});

test("saving reports while the PUT is in flight; a save with nothing dirty sends nothing", async () => {
  let release!: () => void;
  const api = mockApi({
    [`PUT ${CONF}`]: () =>
      new Promise((res) => {
        release = () => res(json(configured(loaded().files)));
      }),
    [`GET ${URL}`]: () => json(loaded()),
  });
  const { result } = setupAgent();
  await act(async () => {
    expect(await result.current.actions.save()).toBeNull();
  });
  expect(api.calls).toEqual([]);
  act(() => result.current.actions.setFile("persona.md", () => "x\n"));
  let done!: Promise<unknown>;
  act(() => {
    done = result.current.actions.save();
  });
  await waitFor(() => expect(result.current.meta.saving).toBe(true));
  await act(async () => {
    release();
    await done;
  });
  expect(result.current.meta.saving).toBe(false);
});

test("a second save after a first success sends the new content with the hash the first save returned", async () => {
  const api = mockApi({
    [`PUT ${CONF}`]: (body) => {
      const c = (body as { files: Record<string, { content: string }> }).files;
      const n = api.calls.filter((x) => x.method === "PUT").length;
      const files = {
        ...loaded().files,
        "persona.md": { content: c["persona.md"]?.content ?? null, hash: `a${n + 1}` },
      };
      return json(configured(files));
    },
    [`GET ${URL}`]: () => new Promise(() => {}),
  });
  const { result } = setupAgent();
  act(() => result.current.actions.setFile("persona.md", () => "one\n"));
  await act(async () => {
    await result.current.actions.save();
  });
  act(() => result.current.actions.setFile("persona.md", () => "two\n"));
  await act(async () => {
    await result.current.actions.save();
  });
  const puts = api.calls.filter((c) => c.method === "PUT").map((c) => c.body);
  expect(puts).toEqual([
    { files: { "persona.md": { content: "one\n", baseHash: "a1" } } },
    { files: { "persona.md": { content: "two\n", baseHash: "a2" } } },
  ]);
});

test("an edit made while a save is in flight is kept, rebased onto the saved file, so the next save isn't stale", async () => {
  let release!: () => void;
  const api = mockApi({
    [`PUT ${CONF}`]: () =>
      new Promise((res) => {
        const files = { ...loaded().files, "persona.md": { content: "one\n", hash: "a2" } };
        release = () => res(json(configured(files)));
      }),
    [`GET ${URL}`]: () => new Promise(() => {}),
  });
  const { result } = setupAgent();
  act(() => result.current.actions.setFile("persona.md", () => "one\n"));
  let first!: Promise<unknown>;
  act(() => {
    first = result.current.actions.save();
  });
  await waitFor(() => expect(result.current.meta.saving).toBe(true));
  act(() => result.current.actions.setFile("persona.md", () => "one and more\n"));
  await act(async () => {
    release();
    await first;
  });
  expect(result.current.state.files["persona.md"]).toBe("one and more\n");
  expect([...result.current.state.dirty]).toEqual(["persona.md"]);
  api.on(`PUT ${CONF}`, () => json(configured(loaded().files)));
  await act(async () => {
    await result.current.actions.save();
  });
  expect(api.calls.filter((c) => c.method === "PUT")[1]?.body).toEqual({
    files: { "persona.md": { content: "one and more\n", baseHash: "a2" } },
  });
});

test("a file edited only while a save is in flight keeps its old base, so a host change to it meanwhile still 409s", async () => {
  let release!: () => void;
  const api = mockApi({
    [`PUT ${CONF}`]: () =>
      new Promise((res) => {
        // agent.yaml changed on the host meanwhile (a hand-edit for the next start): the save returns its new hash.
        const files = {
          ...loaded().files,
          "persona.md": { content: "one\n", hash: "a2" },
          "agent.yaml": { content: "runner: this-machine-host\n", hash: "y9" },
        };
        release = () => res(json(configured(files)));
      }),
    [`GET ${URL}`]: () => new Promise(() => {}),
  });
  const { result } = setupAgent();
  act(() => result.current.actions.setFile("persona.md", () => "one\n"));
  let first!: Promise<unknown>;
  act(() => {
    first = result.current.actions.save();
  });
  await waitFor(() => expect(result.current.meta.saving).toBe(true));
  act(() =>
    result.current.actions.setFile(
      "agent.yaml",
      () => "runner: this-machine-docker\nmodel: sonnet\n",
    ),
  );
  await act(async () => {
    release();
    await first;
  });
  expect([...result.current.state.dirty]).toEqual(["agent.yaml"]);
  expect(result.current.state.files["agent.yaml"]).toBe(
    "runner: this-machine-docker\nmodel: sonnet\n",
  );
  api.on(`PUT ${CONF}`, () => json({ error: { code: "config_stale", message: "stale" } }, 409));
  await act(async () => {
    expect(await result.current.actions.save()).toBeNull();
  });
  expect(api.calls.filter((c) => c.method === "PUT")[1]?.body).toEqual({
    files: {
      "agent.yaml": { content: "runner: this-machine-docker\nmodel: sonnet\n", baseHash: "y1" },
    },
  });
  expect(result.current.meta.stale).toBe(true);
});

test("a reload whose refetch fails rejects and keeps the edits and the stale line", async () => {
  mockApi({
    [`PUT ${CONF}`]: () => json({ error: { code: "config_stale", message: "stale" } }, 409),
    [`GET ${URL}`]: () => json({ error: { code: "boom", message: "Boom" } }, 500),
  });
  const { result } = setupAgent();
  act(() => result.current.actions.setFile("persona.md", () => "mine\n"));
  await act(async () => {
    await result.current.actions.save();
  });
  await act(async () => {
    await expect(result.current.actions.reload()).rejects.toBeDefined();
  });
  expect(result.current.state.files["persona.md"]).toBe("mine\n");
  expect(result.current.meta.stale).toBe(true);
});

// --- The identity slice (spec §13.3a): one draft and one save with the files ---

const OR = "k7x2m9qd";

test("identity: the loaded values, the manager as its ref; a change is listed, and putting it back is clean", () => {
  mockApi({});
  const { result } = setupAgent();
  expect(result.current.identity.values).toEqual({
    displayName: "Ana",
    handle: "ana",
    description: "",
    reportsTo: OR,
    color: null,
  });
  expect(result.current.identity.changed).toEqual([]);
  act(() => result.current.identity.set("displayName", "Ana B"));
  expect(result.current.identity.values.displayName).toBe("Ana B");
  expect(result.current.identity.changed).toEqual(["displayName"]);
  act(() => result.current.identity.set("displayName", "Ana"));
  expect(result.current.identity.changed).toEqual([]);
});

test("identity: discard restores the loaded values", () => {
  mockApi({});
  const { result } = setupAgent();
  act(() => {
    result.current.identity.set("handle", "builder");
    result.current.identity.set("color", 3);
  });
  expect(result.current.identity.changed).toEqual(["handle", "color"]);
  act(() => result.current.actions.discard());
  expect(result.current.identity.values.handle).toBe("ana");
  expect(result.current.identity.changed).toEqual([]);
});

test("save: one request with identity.version and only the changed fields and files", async () => {
  const api = mockApi({
    [`PUT ${CONF}`]: () =>
      json(
        configured(
          { ...loaded().files, "persona.md": { content: "# Role 2\n", hash: "a2" } },
          {
            agent: agentSummary({ handle: "ana", displayName: "Ana B" }),
            identity: savedIdentity({ displayName: "Ana B" }, "v2"),
            saved: { projects: false, identity: true, files: true },
            restart: { self: true, reports: 0 },
          },
        ),
      ),
    [`GET ${URL}`]: () => new Promise(() => {}),
  });
  const { result } = setupAgent();
  act(() => {
    result.current.identity.set("displayName", "Ana B");
    result.current.actions.setFile("persona.md", () => "# Role 2\n");
  });
  await act(async () => {
    await result.current.actions.save();
  });
  const puts = api.calls.filter((c) => c.method === "PUT");
  expect(puts).toHaveLength(1);
  expect(puts[0]?.body).toEqual({
    identity: { version: "v1", displayName: "Ana B" },
    files: { "persona.md": { content: "# Role 2\n", baseHash: "a1" } },
  });
  expect(result.current.identity.changed).toEqual([]);
  expect(result.current.identity.values.displayName).toBe("Ana B");
  expect([...result.current.state.dirty]).toEqual([]);
});

test("save: an identity-only change sends no files", async () => {
  const api = mockApi({
    [`PUT ${CONF}`]: () =>
      json(
        configured(undefined, {
          identity: savedIdentity({ color: 5 }, "v2"),
          saved: { projects: false, identity: true, files: false },
        }),
      ),
    [`GET ${URL}`]: () => new Promise(() => {}),
  });
  const { result } = setupAgent();
  act(() => result.current.identity.set("color", 5));
  await act(async () => {
    await result.current.actions.save();
  });
  expect(api.calls.find((c) => c.method === "PUT")?.body).toEqual({
    identity: { version: "v1", color: 5 },
  });
});

/** A configure endpoint that, like the server, refuses an identity at any version but the current one. */
function identityServer() {
  let current = loaded().identity;
  let n = 1;
  return mockApi({
    [`PUT ${CONF}`]: (body) => {
      const { version, ...fields } = (body as { identity: Record<string, unknown> }).identity;
      if (version !== current.version)
        return json({ error: { code: "config_stale", message: "stale" } }, 409);
      n += 1;
      current = { values: { ...current.values, ...fields }, version: `v${n}` };
      return json(
        configured(undefined, {
          identity: current,
          saved: { projects: false, identity: true, files: false },
        }),
      );
    },
    // The refetch never lands: what follows the save runs on the response alone.
    [`GET ${URL}`]: () => new Promise(() => {}),
  });
}

test("an identity edit right after a save, before any refetch, is sent at the new version and isn't stale", async () => {
  const api = identityServer();
  const { result } = setupAgent();
  act(() => result.current.identity.set("displayName", "Ana B"));
  await act(async () => {
    await result.current.actions.save();
  });
  expect(result.current.identity.values.displayName).toBe("Ana B");
  act(() => result.current.identity.set("description", "Reviews code."));
  let r: unknown;
  await act(async () => {
    r = await result.current.actions.save();
  });
  expect(api.calls.filter((c) => c.method === "PUT").map((c) => c.body)).toEqual([
    { identity: { version: "v1", displayName: "Ana B" } },
    { identity: { version: "v2", description: "Reviews code." } },
  ]);
  expect(r).toMatchObject({ saved: { identity: true } });
  expect(result.current.meta.stale).toBe(false);
  expect(result.current.identity.changed).toEqual([]);
});

test("an identity edit made while a save is in flight stays, against the server's values at the new version", async () => {
  let release!: () => void;
  const api = mockApi({
    [`PUT ${CONF}`]: () =>
      new Promise((res) => {
        release = () =>
          res(
            json(
              configured(undefined, {
                // The server's values, not what was sent: the save is the base of the edit that follows.
                identity: savedIdentity({ displayName: "Ana Server" }, "v2"),
                saved: { projects: false, identity: true, files: false },
              }),
            ),
          );
      }),
    [`GET ${URL}`]: () => new Promise(() => {}),
  });
  const { result } = setupAgent();
  act(() => result.current.identity.set("displayName", "Ana B"));
  let first!: Promise<unknown>;
  act(() => {
    first = result.current.actions.save();
  });
  await waitFor(() => expect(result.current.meta.saving).toBe(true));
  act(() => result.current.identity.set("description", "Reviews code."));
  await act(async () => {
    release();
    await first;
  });
  expect(result.current.identity.saved.displayName).toBe("Ana Server");
  expect(result.current.identity.changed).toEqual(["displayName", "description"]);
  api.on(`PUT ${CONF}`, () =>
    json(
      configured(undefined, {
        identity: savedIdentity({ displayName: "Ana B", description: "Reviews code." }, "v3"),
        saved: { projects: false, identity: true, files: false },
      }),
    ),
  );
  await act(async () => {
    await result.current.actions.save();
  });
  expect(api.calls.filter((c) => c.method === "PUT")[1]?.body).toEqual({
    identity: { version: "v2", displayName: "Ana B", description: "Reviews code." },
  });
});

test("a partial save (files saved, identity failed): the files are the new baseline, only identity stays dirty", async () => {
  const api = mockApi({
    [`PUT ${CONF}`]: () =>
      json(
        configured(
          { ...loaded().files, "persona.md": { content: "# Role 2\n", hash: "a2" } },
          { failed: "identity", message: IDENTITY_NOT_SAVED },
        ),
      ),
    [`GET ${URL}`]: () => new Promise(() => {}),
  });
  const { result } = setupAgent();
  act(() => {
    result.current.identity.set("description", "Reviews code.");
    result.current.actions.setFile("persona.md", () => "# Role 2\n");
  });
  let r: unknown;
  await act(async () => {
    r = await result.current.actions.save();
  });
  expect(r).toMatchObject({ failed: "identity", message: IDENTITY_NOT_SAVED });
  expect([...result.current.state.dirty]).toEqual([]);
  expect(result.current.identity.changed).toEqual(["description"]);
  // Try again: identity alone, at the version it was read at.
  await act(async () => {
    await result.current.actions.save();
  });
  expect(api.calls.filter((c) => c.method === "PUT")[1]?.body).toEqual({
    identity: { version: "v1", description: "Reviews code." },
  });
});

test("a taken handle: save returns null and the handle carries the server's message; nothing is dropped", async () => {
  mockApi({
    [`PUT ${CONF}`]: () =>
      json(
        {
          error: {
            code: "handle_taken",
            message: "Handle taken.",
            fields: { handle: "Handle taken." },
          },
        },
        409,
      ),
  });
  const { result } = setupAgent();
  act(() => result.current.identity.set("handle", "bob"));
  await act(async () => {
    expect(await result.current.actions.save()).toBeNull();
  });
  expect(result.current.identity.refused?.fields).toEqual({ handle: "Handle taken." });
  expect(result.current.identity.changed).toEqual(["handle"]);
  expect(result.current.meta.stale).toBe(false);
});

test("a stale identity version: the same stale state as files", async () => {
  mockApi({
    [`PUT ${CONF}`]: () => json({ error: { code: "config_stale", message: "stale" } }, 409),
  });
  const { result } = setupAgent();
  act(() => result.current.identity.set("displayName", "Ana B"));
  await act(async () => {
    expect(await result.current.actions.save()).toBeNull();
  });
  expect(result.current.meta.stale).toBe(true);
});

test("an invalid handle is refused before sending, on the handle", async () => {
  const api = mockApi({});
  const { result } = setupAgent();
  act(() => result.current.identity.set("handle", "Bad_Handle"));
  await act(async () => {
    expect(await result.current.actions.save()).toBeNull();
  });
  expect(api.calls).toEqual([]);
  expect(result.current.identity.refused?.fields).toEqual({ handle: "Use a–z, 0–9 and -." });
});
