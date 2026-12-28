import {
  type AgentConfigResponse,
  type AgentSummary,
  HARNESSES,
  type RunnerListItem,
  type RunnerView,
} from "@brownie/shared";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { claudeModelsBody, harnessesBothBody } from "@/test/agent-screens-fixtures";
import { json, type MockApi, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { pickOption } from "@/test/select-helpers";
import { agentSummary, detail, dockerRunner, hostRunner, runnerRow } from "@/test/session-fixtures";

// The editor's chunk fails, so the page uses its plain fallbacks.
vi.mock("@/components/code-editor/code-editor", () =>
  Promise.reject(new Error("Failed to fetch dynamically imported module")),
);
vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: () => ({ close() {}, status: () => "open", send: () => true }),
}));
afterEach(() => vi.unstubAllGlobals());

const gpuBox: RunnerView = { ...dockerRunner, name: "gpu-box", label: "gpu-box" };
const sshRow = (r: RunnerView): RunnerListItem =>
  runnerRow(r, { kind: "ssh", isolation: "docker", host: "gpu-box.lan", user: "ubuntu" });

const DEV = refFor("dev");
const KEPT = "Its drive folder, settings and sessions move with it.";
const file = (content: string | null, hash: string | null) => ({ content, hash });

let agent: Partial<AgentSummary>;
let yaml: string;
let runners: RunnerListItem[];
let others: AgentSummary[];
let api: MockApi;
// The agent's pending move in the save's response: set while a move waits for other sessions.
let savedPendingMove: AgentSummary["pendingMove"];

const config = (): AgentConfigResponse => ({
  host: { sysbox: "present", defaultImage: "ghcr.io/runbrownie/brownie/base:main" },
  files: {
    "agent.yaml": file(yaml, "h-yaml"),
    "persona.md": file("You build.\n", "h-md"),
    "settings.json": file(null, null),
    "mcp.json": file(null, null),
    "codex.toml": file(null, null),
    "antigravity.json": file(null, null),
  },
  issues: [],
  identity: {
    values: {
      displayName: "Dev",
      handle: "dev",
      description: "",
      reportsTo: { kind: "human", ref: refFor("or"), handle: "or" },
      color: null,
    },
    version: "v1",
  },
  effective: {
    values: {
      model: "sonnet",
      image: "ghcr.io/acme/base:latest",
      warmWindowMinutes: 70,
      credential: "work",
      runner: agent.runner ?? dockerRunner,
    },
    sources: { warmWindowMinutes: "default", image: "default" },
  },
  status: null,
  changes: [],
  bundledSkills: [],
  capabilities: null,
  spawnedFrom: null,
});

beforeEach(() => {
  agent = {
    handle: "dev",
    displayName: "Dev",
    status: "idle",
    runner: dockerRunner,
    browser: null,
  };
  yaml = "runner: this-machine-docker\nmodel: sonnet\n";
  runners = [runnerRow(dockerRunner), runnerRow(hostRunner), sshRow(gpuBox)];
  others = [];
  savedPendingMove = null;
  api = mockApi({
    [`GET /api/agents/${DEV}`]: () => json(detail(agent)),
    [`GET /api/agents/${DEV}/config`]: () => json(config()),
    [`PUT /api/agents/${DEV}/configure`]: (b) => {
      const files = (b as { files: Record<string, { content: string }> }).files;
      return json({
        agent: { ...detail(agent).agent, pendingMove: savedPendingMove },
        files: {
          ...config().files,
          ...Object.fromEntries(
            Object.entries(files).map(([f, c]) => [f, file(c.content, `h-${f}-2`)]),
          ),
        },
        saved: { projects: false, identity: false, files: true },
        restart: { self: false, reports: 0 },
      });
    },
    "GET /api/agents?ended=exclude": () =>
      json({ agents: [detail(agent).agent, ...others], running: { count: 0 } }),
    "GET /api/harnesses/claude/models": () => json(claudeModelsBody),
    "GET /api/credentials": () => json({ credentials: [] }),
    "GET /api/runners": () => json({ runners, defaultRunner: dockerRunner.name }),
  });
});

const puts = () => api.calls.filter((c) => c.method === "PUT");
const save = () => screen.getByRole("button", { name: "Save changes" });

async function moveTo(label: string) {
  renderApp(`/agents/${DEV}/config`, alice);

  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  await userEvent.click(await screen.findByRole("button", { name: "Change runner" }));
  await pickOption(screen.getByRole("combobox", { name: "Runner" }), label);
}

/** The confirm Save opens; nothing is sent while it is open. */
async function confirmShown(title: string) {
  await userEvent.click(save());
  const dialog = await screen.findByRole("alertdialog", { name: title });
  expect(puts()).toHaveLength(0);
  return dialog;
}

const spawned = (handle: string, reportsTo: string, over: Partial<AgentSummary> = {}) =>
  agentSummary({
    handle,
    kind: "ephemeral",
    reportsTo: { kind: "agent", ref: refFor(reportsTo), handle: reportsTo },
    ...over,
  });

test("Save asks to move with the old runner named in the body", async () => {
  await moveTo("gpu-box");
  const dialog = await confirmShown("Move @dev to gpu-box?");
  expect(
    within(dialog).getByText(
      "Files in its home on This machine (Docker) are deleted. Push code first.",
    ),
  ).toBeInTheDocument();
  expect(within(dialog).getByText(KEPT)).toBeInTheDocument();
  await userEvent.click(within(dialog).getByRole("button", { name: "Move @dev" }));
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(puts()[0]?.body).toEqual({
    files: { "agent.yaml": { content: "runner: gpu-box\nmodel: sonnet\n", baseHash: "h-yaml" } },
  });
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
});

test("Cancel in the move confirm sends nothing and keeps the draft", async () => {
  await moveTo("gpu-box");
  const dialog = await confirmShown("Move @dev to gpu-box?");
  await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(puts()).toHaveLength(0);
  expect(screen.getByText("Moves @dev to gpu-box when idle.")).toBeInTheDocument();
});

test("a runner change's save bar says it moves when idle", async () => {
  await moveTo("gpu-box");
  expect(
    within(screen.getByRole("region", { name: "Save" })).getByText(
      "Moves @dev to gpu-box when idle.",
    ),
  ).toBeInTheDocument();
});

test("with a browser profile the body says the browser is signed out", async () => {
  agent = { ...agent, browser: { state: "sleeping" } };
  await moveTo("gpu-box");
  const dialog = await confirmShown("Move @dev to gpu-box?");
  expect(
    within(dialog).getByText(
      "Files in its home on This machine (Docker) are deleted, and its browser is signed out of every site. Push code first.",
    ),
  ).toBeInTheDocument();
});

test.each([
  [
    false,
    "gpu-box is unreachable, so code it hasn't pushed is lost. Its home is deleted when gpu-box is back.",
  ],
  [
    true,
    "gpu-box is unreachable, so code it hasn't pushed is lost and its browser is signed out of every site. Its home is deleted when gpu-box is back.",
  ],
])(
  "an unreachable old runner says its unpushed code is lost and its home goes when it's back (browser %s)",
  async (browserOn, body) => {
    runners = [
      runnerRow(dockerRunner),
      runnerRow(hostRunner),
      sshRow({ ...gpuBox, status: "unreachable", reason: "Can't connect." }),
    ];
    agent = {
      ...agent,
      runner: { ...gpuBox, status: "unreachable" },
      ...(browserOn ? { browser: { state: "sleeping" as const } } : {}),
    };
    yaml = "runner: gpu-box\nmodel: sonnet\n";
    await moveTo("This machine (Docker)");
    const dialog = await confirmShown("Move @dev to This machine (Docker)?");
    expect(dialog).toHaveTextContent(body);
    expect(dialog).not.toHaveTextContent("Push code first.");
  },
);

test("a runner's name never breaks at its hyphen in the move body", async () => {
  runners = [
    runnerRow(dockerRunner),
    runnerRow(hostRunner),
    sshRow({ ...gpuBox, status: "unreachable", reason: "Can't connect." }),
  ];
  agent = { ...agent, runner: { ...gpuBox, status: "unreachable" } };
  yaml = "runner: gpu-box\nmodel: sonnet\n";
  await moveTo("This machine (Docker)");
  const dialog = await confirmShown("Move @dev to This machine (Docker)?");
  for (const name of within(dialog).getAllByText("gpu-box"))
    expect(name.closest("[data-nobreak]")).not.toBeNull();
});

test("moving off This machine (Host) saves with no confirm", async () => {
  agent = { ...agent, runner: hostRunner };
  yaml = "runner: this-machine-host\nmodel: sonnet\n";
  await moveTo("gpu-box");
  await userEvent.click(save());
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

test("moving off This machine (Host) with a browser profile confirms the sign-out", async () => {
  agent = { ...agent, runner: hostRunner, browser: { state: "awake" } };
  yaml = "runner: this-machine-host\nmodel: sonnet\n";
  await moveTo("gpu-box");
  const dialog = await confirmShown("Move @dev to gpu-box?");
  expect(within(dialog).getByText("Its browser is signed out of every site.")).toBeInTheDocument();
  expect(within(dialog).getByText(KEPT)).toBeInTheDocument();
  expect(within(dialog).queryByText(/Files in its home/)).toBeNull();
  await userEvent.click(within(dialog).getByRole("button", { name: "Move @dev" }));
  await waitFor(() => expect(puts()).toHaveLength(1));
});

test("live spawned agents are counted in the muted line", async () => {
  const session = agentSummary({
    handle: "dev-s1",
    kind: "session",
    reportsTo: { kind: "agent", ref: DEV, handle: "dev" },
    session: {
      name: null,
      firstLine: "Look at the build",
      parentRef: DEV,
      startedAt: "2026-12-19T10:00:00.000Z",
      parentArchived: false,
    },
  });
  others = [
    // Its own spawned agent, and one its session spawned: both move with it (runners spec §6.6).
    spawned("helper", "dev", { status: "working" }),
    session,
    spawned("scout", "dev-s1"),
    // Neither moves: another agent's spawned agent, and a persistent report.
    spawned("stranger", "ana"),
    agentSummary({ handle: "lead", reportsTo: { kind: "agent", ref: DEV, handle: "dev" } }),
  ];
  await moveTo("gpu-box");
  const dialog = await confirmShown("Move @dev to gpu-box?");
  expect(
    within(dialog).getByText(
      "Its drive folder, settings and sessions move with it, and so do its 2 spawned agents. Running ones are stopped, and their homes are deleted too.",
    ),
  ).toBeInTheDocument();
});

test("a Host target validates the risk checkbox before the confirm", async () => {
  agent = { ...agent, harness: "codex", harnessCapabilities: HARNESSES.codex.capabilities };
  yaml = "harness: codex\nrunner: this-machine-docker\n";
  api.on("GET /api/harnesses", () => json(harnessesBothBody));
  api.on("GET /api/harnesses/codex/models", () => json({ models: [] }));
  await moveTo("This machine (Host)");
  await userEvent.click(save());
  expect(await screen.findByText("Confirm you understand the risk first.")).toBeInTheDocument();
  expect(screen.queryByRole("alertdialog")).toBeNull();
  await userEvent.click(
    screen.getByRole("checkbox", {
      name: "I understand this agent can read and change anything on this machine that the user running Brownie can.",
    }),
  );
  const dialog = await confirmShown("Move @dev to This machine (Host)?");
  await userEvent.click(within(dialog).getByRole("button", { name: "Move @dev" }));
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(puts()[0]?.body).toMatchObject({ acknowledgedRisk: "codex-local" });
});

test.each([
  {
    setting: "on",
    browser: { state: "sleeping" as const },
    body: "Files in its home on This machine (Docker) are deleted, and its browser is signed out of every site. Push code first.",
  },
  {
    setting: "off",
    browser: null,
    body: "Files in its home on This machine (Docker) are deleted. Push code first.",
  },
])(
  "the browser clause follows the agent's browser setting ($setting)",
  async ({ browser, body }) => {
    agent = { ...agent, browser };
    await moveTo("gpu-box");
    const dialog = await confirmShown("Move @dev to gpu-box?");
    expect(within(dialog).getByText(body)).toBeInTheDocument();
  },
);

test("a saved move shows the move line under Saved., not the restart line", async () => {
  await moveTo("gpu-box");
  const dialog = await confirmShown("Move @dev to gpu-box?");
  await userEvent.click(within(dialog).getByRole("button", { name: "Move @dev" }));
  const bar = screen.getByRole("region", { name: "Save" });
  expect(await within(bar).findByText("Moving @dev to gpu-box when idle.")).toBeInTheDocument();
  expect(within(bar).queryByText("Restarting @dev when idle.")).toBeNull();
});

test("a saved move that waits on other live sessions says so", async () => {
  savedPendingMove = { to: "gpu-box", from: "This machine (Docker)" };
  await moveTo("gpu-box");
  const dialog = await confirmShown("Move @dev to gpu-box?");
  await userEvent.click(within(dialog).getByRole("button", { name: "Move @dev" }));
  const bar = screen.getByRole("region", { name: "Save" });
  expect(
    await within(bar).findByText("Moves to gpu-box once its other sessions stop."),
  ).toBeInTheDocument();
  expect(within(bar).queryByText("Moving @dev to gpu-box when idle.")).toBeNull();
  expect(within(bar).queryByText("Restarting @dev when idle.")).toBeNull();
});

/** The page with the runner list failing, and agent.yaml edited by hand to `next`. */
async function editYamlWithoutRunners(next: string) {
  api.on("GET /api/runners", () => json({ error: { code: "internal", message: "down" } }, 500));
  renderApp(`/agents/${DEV}/config`, alice);
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  await userEvent.click(screen.getByRole("tab", { name: "agent.yaml" }));
  // The editor's plain fallback is the tab's only text box.
  const editor = await screen.findByRole("textbox");
  fireEvent.change(editor, { target: { value: next } });
}

test("with the runner list unavailable a runner change still asks first, naming what is known", async () => {
  await editYamlWithoutRunners("runner: gpu-box\nmodel: sonnet\n");
  const dialog = await confirmShown("Move @dev to gpu-box?");
  expect(
    within(dialog).getByText(
      "Files in its home on This machine (Docker) are deleted. Push code first.",
    ),
  ).toBeInTheDocument();
}, 15_000);

test("with the runner list unavailable a change to an unknown target is refused, not saved", async () => {
  await editYamlWithoutRunners("model: sonnet\n");
  await userEvent.click(save());
  expect(await screen.findByText("Couldn't save. Try again.")).toBeInTheDocument();
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(puts()).toHaveLength(0);
}, 15_000);
