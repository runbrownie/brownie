import type { AgentConfigResponse, SysboxSupport } from "@brownie/shared";
import { AGENT_CONFIG_FILES, type AgentConfigFile } from "@brownie/shared";
import { QueryClient } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { installInputModality } from "@/lib/input-modality";
import { type HarnessProps, QueryWrap, ScopeHarness } from "@/test/config-harness";
import { json, type MockApi, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { agentSummary, detail } from "@/test/session-fixtures";
import { DockerSection } from "./docker-section";
import type { IdentityDraft } from "./identity";
import { SectionNav } from "./section-nav";
import { sectionMarks } from "./sections";

vi.mock("@/components/code-editor/code-editor", () =>
  Promise.reject(new Error("Failed to fetch dynamically imported module")),
);
vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: () => ({ close() {}, status: () => "open", send: () => true }),
}));

/** The note as a prefix match: a held checkbox's description also carries its docs link's text. */
const described = (note: string) => new RegExp(`^${note.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);

const BLANK_FILES = Object.fromEntries(AGENT_CONFIG_FILES.map((f) => [f, ""])) as Record<
  AgentConfigFile,
  string
>;

const DOCKER_ON = { runner: "this-machine-docker", docker: { enabled: true } };
const LOCAL_ON = { runner: "this-machine-host", docker: { enabled: true } };

function show(props: HarnessProps & { readOnly?: boolean } = {}) {
  const { readOnly, ...draft } = props;
  return render(
    <ScopeHarness yaml={{ runner: "this-machine-docker" }} readOnly={readOnly} {...draft}>
      <DockerSection />
    </ScopeHarness>,
  );
}

const section = () => screen.findByRole("region", { name: "Docker inside" });
const checkbox = () => screen.getByRole("checkbox", { name: "Docker inside" });

let off = () => {};
let api: MockApi;
beforeEach(() => {
  off = installInputModality();
  // The viewer is a signed-in person unless a test says otherwise.
  api = mockApi({ "GET /api/me": () => json(alice.user) });
});
afterEach(() => off());

test.each<{ name: string; props: HarnessProps; held: boolean; note: string }>([
  {
    name: "Docker with no Sysbox, off: a held checkbox that says why",
    props: { sysbox: "absent" },
    held: true,
    note: "Needs Sysbox on This machine (Docker). How to install Sysbox",
  },
  {
    name: "Docker with no Sysbox, on: an enabled checkbox with the warning",
    props: { sysbox: "absent", yaml: DOCKER_ON },
    held: false,
    note: "This host has no Sysbox; it starts without Docker inside.",
  },
  {
    name: "Docker with Sysbox unknown, on: enabled, with the couldn't-check warning",
    props: { sysbox: "unknown", yaml: DOCKER_ON },
    held: false,
    note: "This host's Docker couldn't be checked; it starts without Docker inside.",
  },
  {
    name: "Docker with Sysbox unknown, off: enabled, makes no claim",
    props: { sysbox: "unknown" },
    held: false,
    note: "Its own Docker for tests and builds.",
  },
  {
    name: "Docker with Sysbox present, off: enabled, with its description",
    props: { sysbox: "present" },
    held: false,
    note: "Its own Docker for tests and builds.",
  },
  {
    name: "a Host runner, on: enabled, ignored on Host runners",
    props: { yaml: LOCAL_ON },
    held: false,
    note: "Ignored on Host runners.",
  },
])("$name", async ({ props, held, note }) => {
  show(props);
  await section();
  if (held) expect(checkbox()).toHaveAttribute("aria-disabled", "true");
  else expect(checkbox()).not.toHaveAttribute("aria-disabled");
  expect(checkbox()).toHaveAccessibleDescription(described(note));
});

test("a Host runner with the setting off is a read-only line with no checkbox, its note saying where Docker comes from", async () => {
  show({ yaml: { runner: "this-machine-host" } });
  const region = await section();
  expect(screen.queryByRole("checkbox")).toBeNull();
  const line = within(region).getByText("Docker inside · Off");
  expect(line).toHaveAccessibleDescription("Agents on Host runners use the machine's own Docker.");
});

test("a held checkbox ignores click and Space, stays focusable, and is described by its reason and docs link", async () => {
  const onYaml = vi.fn();
  show({ sysbox: "absent", onYaml });
  await section();
  const box = checkbox();
  expect(box).toHaveAccessibleDescription(
    described("Needs Sysbox on This machine (Docker). How to install Sysbox"),
  );
  expect(screen.getByRole("link", { name: /^How to install Sysbox/ })).toHaveAttribute(
    "href",
    "https://runbrownie.com/self-hosting/docker-inside/",
  );
  await userEvent.click(box);
  expect(box).toHaveAttribute("aria-checked", "false");
  box.focus();
  await userEvent.keyboard(" ");
  expect(box).toHaveAttribute("aria-checked", "false");
  expect(box).toHaveFocus();
  expect(onYaml).not.toHaveBeenCalled();
});

test("a held checkbox that Sysbox appearing enables is the same element and keeps focus", async () => {
  const view = show({ sysbox: "absent" });
  await section();
  const box = checkbox();
  box.focus();
  expect(box).toHaveAttribute("aria-disabled", "true");
  view.rerender(
    <ScopeHarness yaml={{ runner: "this-machine-docker" }} sysbox="present">
      <DockerSection />
    </ScopeHarness>,
  );
  expect(checkbox()).toBe(box);
  expect(box).not.toHaveAttribute("aria-disabled");
  expect(box).toHaveFocus();
});

test("checking an enabled Docker box writes docker.enabled, and unchecking removes the key", async () => {
  const onYaml = vi.fn();
  show({ sysbox: "present", onYaml });
  await section();
  await userEvent.click(checkbox());
  expect(onYaml).toHaveBeenLastCalledWith({
    runner: "this-machine-docker",
    docker: { enabled: true },
  });
  await userEvent.click(checkbox());
  expect(onYaml).toHaveBeenLastCalledWith({ runner: "this-machine-docker" });
});

test("a saved-on setting on a Host runner stays an enabled checkbox while it is unchecked and re-checked, and focus stays on it", async () => {
  const onYaml = vi.fn();
  show({ yaml: LOCAL_ON, onYaml });
  await section();
  const box = checkbox();
  box.focus();
  await userEvent.click(box);
  expect(onYaml).toHaveBeenLastCalledWith({ runner: "this-machine-host" });
  // The control is the same checkbox: the turning-off note takes the note's slot, and nothing is held or hidden.
  expect(checkbox()).toBe(box);
  expect(checkbox()).toHaveAccessibleDescription(
    described(
      "Its inner containers stop. Its Docker data is kept; turn this on again and ask the agent to prune, or delete the folder on the host.",
    ),
  );
  expect(box).toHaveFocus();
  await userEvent.click(box);
  expect(onYaml).toHaveBeenLastCalledWith({
    runner: "this-machine-host",
    docker: { enabled: true },
  });
  expect(checkbox()).toBe(box);
  expect(box).toHaveFocus();
  expect(checkbox()).toHaveAccessibleDescription(described("Ignored on Host runners."));
});

test("a read-only page shows the setting as text, with no controls", async () => {
  show({ yaml: DOCKER_ON, readOnly: true });
  await section();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.getByText("On")).toBeInTheDocument();
});

test("an agent viewer never sees the section", async () => {
  api.on("GET /api/me", () => json({ error: { code: "unauthorized", message: "x" } }, 401));
  show({ yaml: DOCKER_ON });
  await waitFor(() => expect(api.calls.some((c) => c.url === "/api/me")).toBe(true));
  expect(screen.queryByRole("region", { name: "Docker inside" })).toBeNull();
  expect(screen.queryByRole("checkbox", { name: "Docker inside" })).toBeNull();
});

// --- The page: the nav, the arrival and the last start.

let config: AgentConfigResponse;
const ANA = refFor("ana");
const file = (content: string | null, hash: string | null) => ({ content, hash });

/** Opens the agent's Configuration page as a human (or as an agent viewer, which has no session). */
function openAgent(
  search: string,
  {
    sysbox = "present",
    yaml = "runner: this-machine-docker\n",
    dockerInside,
    human = true,
  }: {
    sysbox?: SysboxSupport;
    yaml?: string;
    dockerInside?: "failed" | "no_engine";
    human?: boolean;
  },
) {
  config = {
    host: { sysbox, defaultImage: "ghcr.io/runbrownie/brownie/base:main" },
    files: {
      "agent.yaml": file(yaml, "h-yaml"),
      "persona.md": file("You review.\n", "h-md"),
      "settings.json": file(null, null),
      "mcp.json": file(null, null),
      "codex.toml": file(null, null),
      "antigravity.json": file(null, null),
    },
    issues: [],
    identity: {
      values: {
        displayName: "Ana",
        handle: "ana",
        description: "Reviews code.",
        reportsTo: { kind: "human", ref: refFor("or"), handle: "or" },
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
  };
  api = mockApi({
    [`GET /api/agents/${ANA}`]: () =>
      json(detail({ ref: ANA, handle: "ana", displayName: "Ana", dockerInside })),
    [`GET /api/agents/${ANA}/config`]: () => json(config),
    "GET /api/agents?ended=exclude": () =>
      json({ agents: [agentSummary({ ref: ANA, handle: "ana" })], running: { count: 0 } }),
    "GET /api/settings/team": () =>
      json({
        warmWindowMinutes: 70,
        loopGuardMessages: 10,
        loopGuardWindowMinutes: 10,
        updatedAt: null,
        updatedBy: null,
      }),
    "GET /api/credentials": () => json({ credentials: [] }),
    // `/api/me` answers only a signed-in person: an agent holds no session here.
    "GET /api/me": () =>
      human ? json(alice.user) : json({ error: { code: "unauthorized", message: "x" } }, 401),
  });
  renderApp(`/agents/${ANA}/config${search}`, human ? alice : undefined);
}

const nav = () => screen.findByRole("navigation", { name: "Sections" });

test("the agent's nav has a Docker inside entry for a human", async () => {
  openAgent("", {});
  await screen.findByRole("heading", { level: 2, name: "Identity" });
  expect(within(await nav()).getByRole("button", { name: "Docker inside" })).toBeInTheDocument();
});

test("the jump nav has no Docker inside entry for an agent viewer", async () => {
  api.on("GET /api/me", () => json({ error: { code: "unauthorized", message: "x" } }, 401));
  const none = sectionMarks({
    files: BLANK_FILES,
    saved: BLANK_FILES,
    issues: [],
    identityChanged: [],
  });
  render(
    <QueryWrap>
      <SectionNav marks={none} selected={null} onJump={() => {}} />
    </QueryWrap>,
  );
  await waitFor(() => expect(api.calls.some((c) => c.url === "/api/me")).toBe(true));
  await waitFor(() =>
    expect(screen.getByRole("navigation", { name: "Sections" })).toBeInTheDocument(),
  );
  expect(screen.queryByRole("button", { name: "Docker inside" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Browser" })).toBeNull();
});

test("the jump nav lists Docker inside for a human, after Browser", async () => {
  const none = sectionMarks({
    files: BLANK_FILES,
    saved: BLANK_FILES,
    issues: [],
    identityChanged: [],
  });
  render(
    <QueryWrap>
      <SectionNav marks={none} selected={null} onJump={() => {}} />
    </QueryWrap>,
  );
  const nav = await screen.findByRole("navigation", { name: "Sections" });
  // The viewer resolves as a person: the human-only entries join the list.
  await within(nav).findByRole("button", { name: "Docker inside" });
  const names = within(nav)
    .getAllByRole("button")
    .map((b) => b.textContent);
  expect(names).toContain("Docker inside");
  expect(names.indexOf("Docker inside")).toBe(names.indexOf("Browser") + 1);
});

test.each([
  {
    name: "off, no Sysbox (held)",
    yaml: "runner: this-machine-docker\n",
    sysbox: "absent" as const,
  },
  {
    name: "on, Sysbox present",
    yaml: "runner: this-machine-docker\ndocker:\n  enabled: true\n",
    sysbox: "present" as const,
  },
  {
    name: "Host runner, off (read-only)",
    yaml: "runner: this-machine-host\n",
    sysbox: "present" as const,
  },
])("?section=docker arrives at the section in every state: $name", async ({ yaml, sysbox }) => {
  openAgent("?section=docker", { yaml, sysbox });
  await waitFor(() => expect(screen.getByRole("region", { name: "Docker inside" })).toHaveFocus());
  expect(document.getElementById("docker")).toHaveAttribute("data-arrived");
  expect(within(await nav()).getByRole("button", { name: "Docker inside" })).toHaveAttribute(
    "aria-current",
  );
});

test("the no-Docker-Engine warning links Run settings → Image to the run section", async () => {
  openAgent("", {
    yaml: "runner: this-machine-docker\ndocker:\n  enabled: true\n",
    dockerInside: "no_engine",
  });
  const link = await screen.findByRole("link", { name: "Run settings → Image" });
  expect(link).toHaveAttribute("href", `/agents/${ANA}/config?section=run-settings`);
  expect(link.closest("p")).toHaveTextContent(
    "The image has no Docker Engine, so the last start ran without Docker inside. Change the image in Run settings → Image.",
  );
});

test("a last start that failed says so under the checkbox, pointing at the session", async () => {
  openAgent("", {
    yaml: "runner: this-machine-docker\ndocker:\n  enabled: true\n",
    dockerInside: "failed",
  });
  await screen.findByRole("heading", { level: 2, name: "Identity" });
  const box = await screen.findByRole("checkbox", { name: "Docker inside" });
  await waitFor(() =>
    expect(box).toHaveAccessibleDescription(
      "Docker inside didn't start last time; see the agent's session.",
    ),
  );
});

// --- The data line: the agent's Docker data folder, measured by the server (agents only).

const GIB = 1024 ** 3;
const usageUrl = () => `GET /api/agents/${ANA}/docker-usage`;
const agentIdentity: IdentityDraft = {
  agentRef: ANA,
  values: {
    displayName: "Ana",
    handle: "ana",
    description: "Reviews code.",
    reportsTo: refFor("or"),
    color: null,
  },
  saved: {
    displayName: "Ana",
    handle: "ana",
    description: "Reviews code.",
    reportsTo: refFor("or"),
    color: null,
  },
  set() {},
  changed: [],
  refused: null,
};

/** The section for an agent's own form: the identity is what makes it an agent's, not a profile's. */
function showAgent(props: HarnessProps = {}) {
  return render(
    <ScopeHarness yaml={{ runner: "this-machine-docker" }} identity={agentIdentity} {...props}>
      <DockerSection />
    </ScopeHarness>,
  );
}

/** The data line: its own text starts with its label, and its value sits in a span beside it. */
const dataLine = () => screen.queryByText(/^Docker data/);
const notMeasured = () => screen.queryByRole("img", { name: "Not measured" });

test("a measured size reads as Docker data in the file browser's units", async () => {
  api.on(usageUrl(), () => json({ bytes: Math.round(3.2 * GIB) }));
  showAgent({ yaml: DOCKER_ON });
  await waitFor(() => expect(dataLine()).toHaveTextContent(/^Docker data · 3\.2 GB$/));
});

test("while the size is measured, the line shows with its value slot empty, and no dash", async () => {
  api.on(usageUrl(), () => new Promise<Response>(() => {}));
  showAgent({ yaml: DOCKER_ON });
  await waitFor(() => expect(dataLine()).not.toBeNull());
  expect(dataLine()).toHaveTextContent(/^Docker data ·$/);
  expect(notMeasured()).toBeNull();
});

test("a failed measure shows the dash on its first failure, with no retry", async () => {
  api.on(usageUrl(), () => json({ error: { code: "server_error", message: "x" } }, 500));
  // The app's own client: the harness default turns retries off, which would hide the very thing under test.
  showAgent({ yaml: DOCKER_ON, client: new QueryClient() });
  await waitFor(() => expect(notMeasured()).toHaveAttribute("title", "Not measured"), {
    timeout: 500,
  });
  expect(api.calls.filter((c) => c.url.includes("/docker-usage"))).toHaveLength(1);
});

describe("with fake timers", () => {
  // Only the timeouts are faked: a response body is read through real I/O, which a faked setImmediate would stall.
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => vi.useRealTimers());
  // Lets queued fetches, body reads and zero-delay timers run, without moving the fake clock.
  const flush = async () => {
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
        await new Promise((r) => setImmediate(r));
      });
    }
  };

  test("a size still out after 1 s shows a dash named Not measured", async () => {
    api.on(usageUrl(), () => new Promise<Response>(() => {}));
    showAgent({ yaml: DOCKER_ON });
    await flush();
    expect(dataLine()).not.toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(999));
    expect(notMeasured()).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(notMeasured()).toHaveAttribute("title", "Not measured");
  });

  test("a failed measure shows the dash at once", async () => {
    let answer: (r: Response) => void = () => {};
    api.on(usageUrl(), () => new Promise<Response>((r) => (answer = r)));
    showAgent({ yaml: DOCKER_ON });
    await flush();
    await act(async () => answer(json({ error: { code: "server_error", message: "x" } }, 500)));
    await flush();
    expect(notMeasured()).toHaveAttribute("title", "Not measured");
  });

  test("a late size replaces the dash", async () => {
    let answer: (r: Response) => void = () => {};
    api.on(usageUrl(), () => new Promise<Response>((r) => (answer = r)));
    showAgent({ yaml: DOCKER_ON });
    await flush();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(notMeasured()).not.toBeNull();
    await act(async () => answer(json({ bytes: Math.round(3.2 * GIB) })));
    await flush();
    expect(notMeasured()).toBeNull();
    expect(dataLine()).toHaveTextContent(/^Docker data · 3\.2 GB$/);
  });

  test("a folder that doesn't exist has no Docker data line", async () => {
    let answer: (r: Response) => void = () => {};
    api.on(usageUrl(), () => new Promise<Response>((r) => (answer = r)));
    showAgent({ yaml: DOCKER_ON });
    await flush();
    expect(api.calls.some((c) => c.url.includes("/docker-usage"))).toBe(true);
    await act(async () => answer(json({ folder: false })));
    await flush();
    expect(dataLine()).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Docker inside" })).toBeInTheDocument();
  });
});

test("with the setting off and its data kept, a muted line says how to get the space back", async () => {
  api.on(usageUrl(), () => json({ bytes: Math.round(3.2 * GIB) }));
  showAgent({ yaml: { runner: "this-machine-docker" } });
  await waitFor(() => expect(dataLine()).toHaveTextContent(/^Docker data · 3\.2 GB$/));
  expect(
    screen.getByText("To free it, turn Docker inside on again and ask @ana to prune."),
  ).toBeInTheDocument();
});

test("a profile's turning-off note says the agent, with no handle to name", async () => {
  show({ yaml: DOCKER_ON });
  await section();
  await userEvent.click(checkbox());
  expect(checkbox()).toHaveAccessibleDescription(
    "Its inner containers stop. Its Docker data is kept; turn this on again and ask the agent to prune, or delete the folder on the host.",
  );
});

test("an agent's turning-off note names its handle", async () => {
  api.on(usageUrl(), () => json({ folder: false }));
  showAgent({ yaml: DOCKER_ON });
  await section();
  await userEvent.click(checkbox());
  expect(checkbox()).toHaveAccessibleDescription(
    "Its inner containers stop. Its Docker data is kept; turn this on again and ask @ana to prune, or delete the folder on the host.",
  );
});

test("a profile's form never asks for Docker data", async () => {
  show({ yaml: DOCKER_ON });
  await section();
  expect(api.calls.some((c) => c.url.includes("/docker-usage"))).toBe(false);
  expect(dataLine()).toBeNull();
});

test("an agent viewer never asks for Docker data", async () => {
  api.on("GET /api/me", () => json({ error: { code: "unauthorized", message: "x" } }, 401));
  showAgent({ yaml: DOCKER_ON });
  await waitFor(() => expect(api.calls.some((c) => c.url === "/api/me")).toBe(true));
  expect(api.calls.some((c) => c.url.includes("/docker-usage"))).toBe(false);
  expect(dataLine()).toBeNull();
});
