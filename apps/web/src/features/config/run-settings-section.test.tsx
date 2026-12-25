import {
  type AgentConfigResponse,
  HARNESSES,
  type HarnessId,
  type RunnerView,
} from "@brownie/shared";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { installInputModality } from "@/lib/input-modality";
import { type HarnessProps, ScopeHarness } from "@/test/config-harness";
import { json, mockApi } from "@/test/mock-api";
import { renderInRouter } from "@/test/render-in-router";
import { pickOption } from "@/test/select-helpers";
import {
  dockerRunner,
  runnerRow as listRow,
  runnersBody,
  sshHostRunner,
} from "@/test/session-fixtures";
import type { IdentityDraft } from "./identity";
import { RUN_SETTINGS_COPY } from "./messages";
import { ProfileRunSettingsSection, RunSettingsSection } from "./run-settings-section";
import { SandboxRiskContext } from "./sandbox-risk-state";
import type { RawTarget } from "./scope";

let off = () => {};
let teamSettings: Record<string, unknown>;
beforeEach(() => {
  off = installInputModality();
  teamSettings = {
    warmWindowMinutes: 70,
    loopGuardMessages: 10,
    loopGuardWindowMinutes: 10,
    updatedAt: null,
    updatedBy: null,
  };
  mockApi({
    "GET /api/settings/team": () => json(teamSettings),
    "GET /api/runners": () => json(runnersBody()),
    "GET /api/harnesses/claude/models": () =>
      json({ models: ["opus", "sonnet", "haiku"].map((id) => ({ id })) }),
    "GET /api/credentials": () =>
      json({
        credentials: [
          credential("team-max"),
          credential("personal"),
          credential("openai-key", "codex"),
        ],
      }),
  });
});
afterEach(() => off());

const credential = (name: string, harness = "claude") => ({
  name,
  harness,
  kind: "oauth_token",
  lastVerifiedAt: null,
  lastError: null,
  expiresAt: null,
  rejected: false,
  usedBy: [],
  archivedUsedBy: [],
  profilesUsing: 0,
  createdBy: null,
  createdAt: "2026-11-01T00:00:00.000Z",
  rateLimit: null,
});

const EFFECTIVE: NonNullable<AgentConfigResponse["effective"]> = {
  values: {
    model: "opus",
    effort: "low",
    image: "ghcr.io/acme/base:latest",
    warmWindowMinutes: 70,
    credential: "team-max",
    runner: dockerRunner,
  },
  sources: { warmWindowMinutes: "default", image: "default" },
};

function show(
  props: HarnessProps & {
    readOnly?: boolean;
    disabledReason?: string;
    harness?: HarnessId | null;
    onShowRaw?: (at: RawTarget) => void;
  } = {},
) {
  const { harness = "claude", ...rest } = props;
  return renderInRouter(
    <ScopeHarness
      yaml={{ runner: "this-machine-docker", effort: "low" }}
      effective={EFFECTIVE}
      {...rest}
    >
      <RunSettingsSection harness={harness} />
    </ScopeHarness>,
  );
}

const LABELS: Record<"model" | "effort" | "credential" | "image", string> = {
  model: "Model",
  effort: "Effort",
  credential: "Credential",
  image: "Image",
};

/** A run setting's row, found by its label. */
const row = (label: string) =>
  screen
    .getByText(label, { selector: "[data-run-setting] *" })
    .closest("[data-run-setting]") as HTMLElement;

const harnessRow = () =>
  screen.getByText(/^Harness · /).closest("[data-run-setting]") as HTMLElement;
const runnerRow = () =>
  screen.getByText("Runner · This machine (Docker)").closest("[data-run-setting]") as HTMLElement;

test("an unset model reads Claude Code default, with no default link or Override", async () => {
  show({ yaml: { runner: "this-machine-docker" } });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  const model = row("Model");
  expect(within(model).getByRole("combobox", { name: "Model" })).toHaveTextContent(
    RUN_SETTINGS_COPY.claudeDefault,
  );
  expect(screen.queryByRole("link", { name: "Team default for model" })).toBeNull();
  for (const k of ["model", "effort", "credential", "image"] as const)
    expect(
      within(row(LABELS[k])).queryByRole("button", { name: /Override|Use default/ }),
    ).toBeNull();
});

test("clearing the model removes the key from agent.yaml", async () => {
  const onYaml = vi.fn();
  show({ yaml: { runner: "this-machine-docker", model: "my-model" }, onYaml });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  await userEvent.clear(await screen.findByRole("textbox", { name: "Custom model" }));
  expect(onYaml).toHaveBeenLastCalledWith({ runner: "this-machine-docker" });
});

test("the image is always an input: the server's image is its placeholder, and clearing removes the key", async () => {
  const onYaml = vi.fn();
  show({ yaml: { runner: "this-machine-docker", image: "ghcr.io/acme/own:1" }, onYaml });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  const image = screen.getByRole("textbox", { name: "Image" });
  expect(image).toHaveAttribute("placeholder", "ghcr.io/acme/base:latest");
  await userEvent.clear(image);
  expect(onYaml).toHaveBeenLastCalledWith({ runner: "this-machine-docker" });
});

test("an empty image shows the resolved reference middle-truncated over the field, full in its tooltip", async () => {
  show({ yaml: { runner: "this-machine-docker" } });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  const image = screen.getByRole("textbox", { name: "Image" });
  expect(image).toHaveAttribute("title", "ghcr.io/acme/base:latest");
  const shown = document.querySelector("[data-image-placeholder]");
  expect(shown).toHaveAttribute("aria-hidden", "true");
  expect(shown?.textContent).toContain("base:latest");
  expect(screen.getByText(RUN_SETTINGS_COPY.imageNote)).toBeInTheDocument();
  await userEvent.type(image, "x");
  expect(document.querySelector("[data-image-placeholder]")).toBeNull();
});

test("with no effective config (a profile) the placeholder is the server's default image", async () => {
  show({ effective: null });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  expect(screen.getByRole("textbox", { name: "Image" })).toHaveAttribute(
    "placeholder",
    "ghcr.io/usebrownie/brownie/base:main",
  );
});

test("before any image is known the field shows no placeholder, not prose drawn as a reference", async () => {
  show({ effective: null, noHost: true });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  expect(screen.getByRole("textbox", { name: "Image" })).not.toHaveAttribute("placeholder");
  expect(document.querySelector("[data-image-placeholder]")).toBeNull();
});

test("the credential is always its picker", async () => {
  const onYaml = vi.fn();
  show({ onYaml });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  await userEvent.click(screen.getByRole("combobox", { name: "Credential" }));
  await userEvent.click(await screen.findByRole("option", { name: "personal" }));
  expect(onYaml).toHaveBeenLastCalledWith({
    runner: "this-machine-docker",
    effort: "low",
    credential: "personal",
  });
});

test("the credential picker lists only the agent's harness's credentials", async () => {
  show();
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  await userEvent.click(screen.getByRole("combobox", { name: "Credential" }));
  expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual([
    "team-max",
    "personal",
  ]);
});

// T-23 spec §16 M3 (CPO 8): a picker hides another person's Google sign-in; Settings › Credentials still lists it.
test("an Antigravity agent's credential picker leaves out another person's Google sign-in", async () => {
  mockApi({
    "GET /api/settings/team": () => json(teamSettings),
    "GET /api/runners": () => json(runnersBody()),
    "GET /api/me": () =>
      json({
        id: "u-me",
        email: "me@example.invalid",
        name: "Me",
        handle: "me",
        ref: "m3m3m3m3",
        onboarding: "done",
        chiefOfStaff: null,
      }),
    "GET /api/harnesses/antigravity/models": () => json({ models: [] }),
    "GET /api/credentials": () =>
      json({
        credentials: [
          { ...credential("my-google", "antigravity"), kind: "google", createdBy: "u-me" },
          { ...credential("their-google", "antigravity"), kind: "google", createdBy: "u-them" },
          { ...credential("nobodys-google", "antigravity"), kind: "google", createdBy: null },
          { ...credential("gem-key", "antigravity"), kind: "api_key", createdBy: "u-them" },
        ],
      }),
  });
  show({ harness: "antigravity" });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  await userEvent.click(screen.getByRole("combobox", { name: "Credential" }));
  await waitFor(async () =>
    expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual([
      "my-google",
      "gem-key",
    ]),
  );
});

test("an inherited warm window shows the team's value, 'Team setting' linked to Settings, and Override", async () => {
  show();
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  const warm = row("Warm window");
  expect(await within(warm).findByText("70 minutes")).toBeInTheDocument();
  expect(within(warm).getByRole("link", { name: "Team setting" })).toHaveAttribute(
    "href",
    "/settings/team",
  );
  expect(within(warm).getByRole("button", { name: "Override warm window" })).toBeInTheDocument();
});

test("Override writes the team's warm window into agent.yaml; 'Use default' removes the key and refocuses Override", async () => {
  const onYaml = vi.fn();
  show({ onYaml });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  await userEvent.click(await screen.findByRole("button", { name: "Override warm window" }));
  expect(onYaml).toHaveBeenLastCalledWith({
    runner: "this-machine-docker",
    effort: "low",
    warm_window_minutes: 70,
  });
  expect(screen.getByRole("textbox", { name: "Warm window" })).toHaveFocus();
  expect(within(row("Warm window")).getByText(RUN_SETTINGS_COPY.setHere)).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Use default warm window" }));
  expect(onYaml).toHaveBeenLastCalledWith({ runner: "this-machine-docker", effort: "low" });
  expect(await screen.findByRole("button", { name: "Override warm window" })).toHaveFocus();
});

test("rows: Harness, Runner with a ghost Change, then Model, Effort, Credential, Image, Warm window", async () => {
  show();
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  const labels = [...document.querySelectorAll("[data-run-setting]")].map((r) =>
    r.getAttribute("data-run-setting"),
  );
  expect(labels).toEqual([
    "harness",
    "runner",
    "model",
    "effort",
    "credential",
    "image",
    "warmWindowMinutes",
  ]);
  const runner = await waitFor(runnerRow);
  expect(runner).toHaveTextContent("Runner · This machine (Docker)");
  expect(await within(runner).findByRole("button", { name: "Change runner" })).toBeInTheDocument();
  expect(within(runner).queryByRole("link")).toBeNull();
});

test("Change opens the runner field; picking This machine (Host) writes its runner (Task 27)", async () => {
  const onYaml = vi.fn();
  show({ onYaml });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  await userEvent.click(await screen.findByRole("button", { name: "Change runner" }));
  const field = screen.getByRole("combobox", { name: "Runner" });
  expect(field).toHaveTextContent("This machine (Docker)");
  await pickOption(field, "This machine (Host)");
  expect(onYaml).toHaveBeenLastCalledWith({ runner: "this-machine-host", effort: "low" });
});

test("switching to a runner that isn't sandboxed takes Bypass back to Auto", async () => {
  const onYaml = vi.fn();
  show({
    yaml: { runner: "this-machine-docker", effort: "low", permission_mode: "bypass" },
    onYaml,
  });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  await userEvent.click(await screen.findByRole("button", { name: "Change runner" }));
  await pickOption(screen.getByRole("combobox", { name: "Runner" }), "This machine (Host)");
  expect(onYaml).toHaveBeenLastCalledWith({
    runner: "this-machine-host",
    effort: "low",
    permission_mode: "auto",
  });
});

test("a read-only config (a spawned agent) shows the runner and no Change", async () => {
  show({ readOnly: true });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  expect(await waitFor(runnerRow)).toHaveTextContent("Runner · This machine (Docker)");
  expect(within(runnerRow()).queryByRole("button")).toBeNull();
});

test("a spawned agent's runner line says it runs on its spawner's, from the first render", async () => {
  renderInRouter(
    <ScopeHarness
      yaml={{ runner: "this-machine-docker" }}
      effective={EFFECTIVE}
      readOnly
      identity={{ ...identity, spawned: true }}
    >
      <RunSettingsSection harness="claude" />
    </ScopeHarness>,
  );
  expect(
    await within(await waitFor(runnerRow)).findByText("Runs on its spawner's runner."),
  ).toBeInTheDocument();
});

test("an unparseable agent.yaml (a hand edit) shows the warm window with no Override, and never throws", async () => {
  show({ files: { "agent.yaml": "model: [\n" }, effective: null });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  expect(await within(row("Warm window")).findByText("70 minutes")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Override warm window" })).toBeNull();
});

test("the Harness row names the harness, fixed at creation", async () => {
  show();
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  expect(harnessRow()).toHaveTextContent("Harness · Claude Code");
  expect(harnessRow()).toHaveTextContent("Fixed at creation.");
});

test("an unparseable agent.yaml shows the harness as Unknown (never a guessed one), still fixed", async () => {
  show({ files: { "agent.yaml": "model: [\n" }, effective: null, harness: null });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  expect(harnessRow()).toHaveTextContent("Harness · Unknown");
  expect(harnessRow()).toHaveTextContent(
    "Couldn't read agent.yaml. Fix the file to see the harness.",
  );
  expect(harnessRow()).not.toHaveTextContent("Fixed at creation.");
  expect(harnessRow().querySelector("svg")).not.toBeNull();
  expect(screen.queryByText(/Claude Code$/)).toBeNull();
});

test("the unreadable-file note links agent.yaml to its tab", async () => {
  const onShowRaw = vi.fn();
  show({ files: { "agent.yaml": "model: [\n" }, effective: null, harness: null, onShowRaw });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  await userEvent.click(within(harnessRow()).getByRole("button", { name: "agent.yaml" }));
  expect(onShowRaw).toHaveBeenCalledWith({ file: "agent.yaml" });
});

test("Fixed at creation. sits under Harness only; Runner has exactly its one reserved note line, no extra slot", async () => {
  show();
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  expect(screen.getAllByText("Fixed at creation.")).toHaveLength(1);
  expect(runnerRow().querySelectorAll(".field-note")).toHaveLength(1);
  expect(runnerRow().querySelector("p[aria-hidden='true']")).toBeNull();
  // The row sits in the field-stack's own gap: no wrapper margin or gap of its own.
});

test("an unreadable agent.yaml shows the Credential as a muted Unknown, not Pick a credential", async () => {
  show({
    files: { "agent.yaml": "model: [\n" },
    effective: null,
    harness: null,
    disabledReason: "Unreadable.",
  });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  const select = screen.getByRole("combobox", { name: "Credential" });
  expect(select).toHaveTextContent("Unknown");
  expect(select).toBeDisabled();
  expect(select).toHaveAttribute("data-placeholder");
  expect(screen.queryByText("Pick a credential")).toBeNull();
  expect(screen.getAllByText("Fix agent.yaml to change these.").length).toBeGreaterThan(0);
});

test("an unreadable agent.yaml shows Model and Effort as a muted Unknown, not Claude Code default", async () => {
  show({
    files: { "agent.yaml": "model: [\n" },
    effective: null,
    harness: null,
    disabledReason: "Unreadable.",
  });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  for (const name of ["Model", "Effort"]) {
    const select = screen.getByRole("combobox", { name });
    expect(select).toHaveTextContent("Unknown");
    expect(select).toBeDisabled();
    expect(select).toHaveAttribute("data-placeholder");
  }
  expect(screen.queryByText(RUN_SETTINGS_COPY.claudeDefault)).toBeNull();
});

test("read-only page: set rows are text (credential, image, warm window), with no input or select", async () => {
  show({
    yaml: {
      runner: "this-machine-docker",
      model: "sonnet",
      effort: "low",
      credential: "work",
      image: "ghcr.io/acme/own:1",
      warm_window_minutes: 30,
    },
    effective: { ...EFFECTIVE, values: { ...EFFECTIVE.values, credential: "work" } },
    readOnly: true,
  });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  const value = (label: string) =>
    within(row(label)).getByText(label, { selector: "dt" }).nextElementSibling;
  expect(value("Model")).toHaveTextContent("sonnet");
  expect(value("Effort")).toHaveTextContent("Low");
  expect(value("Credential")).toHaveTextContent("work");
  expect(value("Image")).toHaveTextContent("ghcr.io/acme/own:1");
  expect(value("Warm window")).toHaveTextContent("30 minutes");
  expect(screen.queryAllByRole("combobox")).toEqual([]);
  expect(screen.queryAllByRole("textbox")).toEqual([]);
  expect(screen.queryAllByRole("button")).toEqual([]);
});

const codexModels = {
  models: [
    {
      id: "gpt-6.2-sol",
      label: "GPT-6.2 Sol",
      default: true,
      efforts: ["low", "medium", "high"],
      defaultEffort: "medium",
    },
    { id: "gpt-6-luna", label: "GPT-6 Luna", efforts: ["low", "ultra"] },
  ],
};
const withCodexModels = (route: () => Response | Promise<Response>) =>
  mockApi({
    "GET /api/settings/team": () => json(teamSettings),
    "GET /api/runners": () => json(runnersBody()),
    "GET /api/credentials": () => json({ credentials: [] }),
    "GET /api/harnesses/codex/models": route,
  });

test("a Codex agent's Model reads the default model's name, and lists the harness's own models", async () => {
  withCodexModels(() => json(codexModels));
  show({ harness: "codex", yaml: { runner: "this-machine-docker" } });
  const model = await screen.findByRole("combobox", { name: "Model" });
  await waitFor(() => expect(model).toHaveTextContent("Codex default (gpt-6.2-sol)"));
  await userEvent.click(model);
  expect(await screen.findByRole("option", { name: "GPT-6 Luna" })).toBeInTheDocument();
  expect(screen.queryByRole("option", { name: "opus" })).toBeNull();
});

test("a Codex agent's model list is the one for its credential, and follows a change of it", async () => {
  const api = mockApi({
    "GET /api/settings/team": () => json(teamSettings),
    "GET /api/runners": () => json(runnersBody()),
    "GET /api/credentials": () =>
      json({ credentials: [credential("work", "codex"), credential("other", "codex")] }),
    "GET /api/harnesses/codex/models?credential=work": () =>
      json({ models: [{ id: "gpt-work", default: true }] }),
    "GET /api/harnesses/codex/models?credential=other": () =>
      json({ models: [{ id: "gpt-other", default: true }] }),
  });
  show({
    harness: "codex",
    yaml: { runner: "this-machine-docker", credential: "work" },
  });
  const model = await screen.findByRole("combobox", { name: "Model" });
  await waitFor(() => expect(model).toHaveTextContent("Codex default (gpt-work)"));
  await pickOption(screen.getByRole("combobox", { name: "Credential" }), "other");
  await waitFor(() => expect(model).toHaveTextContent("Codex default (gpt-other)"));
  expect(api.calls.map((c) => c.url).filter((u) => u.includes("/models"))).toEqual([
    "/api/harnesses/codex/models?credential=work",
    "/api/harnesses/codex/models?credential=other",
  ]);
});

test("a Codex agent's Effort lists the efforts of its model (the default model's when unset)", async () => {
  withCodexModels(() => json(codexModels));
  show({ harness: "codex", yaml: { runner: "this-machine-docker" } });
  const effort = await screen.findByRole("combobox", { name: "Effort" });
  await userEvent.click(effort);
  const names = (await screen.findAllByRole("option")).map((o) => o.textContent);
  expect(names).toEqual(["Model default", "Low", "Medium", "High"]);
});

test("when the model list fails the Codex model reads Codex default, with no spinner", async () => {
  withCodexModels(() => json({ error: { code: "boom", message: "boom" } }, 500));
  show({ harness: "codex", yaml: { runner: "this-machine-docker" } });
  const model = await screen.findByRole("combobox", { name: "Model" });
  expect(model).toHaveTextContent("Codex default");
  expect(screen.queryByRole("progressbar")).toBeNull();
  await waitFor(() => expect(model).toHaveTextContent(/^Codex default$/));
});

test("a set Codex model isn't Custom while the list loads, and isn't once it has", async () => {
  let land: () => void = () => {};
  const gate = new Promise<void>((r) => {
    land = r;
  });
  withCodexModels(async () => {
    await gate;
    return json(codexModels);
  });
  show({ harness: "codex", yaml: { runner: "this-machine-docker", model: "gpt-6-luna" } });
  const model = await screen.findByRole("combobox", { name: "Model" });
  expect(model).not.toHaveTextContent("Custom");
  expect(screen.queryByRole("textbox", { name: "Custom model" })).toBeNull();
  land();
  await waitFor(() => expect(model).toHaveTextContent("GPT-6 Luna"));
  expect(screen.queryByRole("textbox", { name: "Custom model" })).toBeNull();
});

// --- Codex on a Host runner: the risk acknowledgement of a runner change (spec §17.1a, §17.2) ---

const HARNESS_LIST = {
  harnesses: [
    {
      id: "claude",
      label: "Claude Code",
      installed: true,
      harnessCapabilities: HARNESSES.claude.capabilities,
      credentialKinds: ["oauth_token"],
    },
    {
      id: "codex",
      label: "Codex",
      installed: true,
      harnessCapabilities: HARNESSES.codex.capabilities,
      credentialKinds: ["api_key"],
      localRisk: "codex-local",
    },
  ],
};
const withHarnesses = () =>
  mockApi({
    "GET /api/settings/team": () => json(teamSettings),
    "GET /api/runners": () => json(runnersBody()),
    "GET /api/credentials": () => json({ credentials: [] }),
    "GET /api/harnesses": () => json(HARNESS_LIST),
    "GET /api/harnesses/codex/models": () => json({ models: [] }),
  });
const block = () => document.querySelector("[data-sandbox-risk]");
const ACK =
  "I understand this agent can read and change anything on this machine that the user running Brownie can.";

async function pickHost() {
  await userEvent.click(await screen.findByRole("button", { name: "Change runner" }));
  await pickOption(screen.getByRole("combobox", { name: "Runner" }), "This machine (Host)");
}
const pickDocker = () =>
  pickOption(screen.getByRole("combobox", { name: "Runner" }), "This machine (Docker)");

test("a Codex agent saved on This machine (Docker): picking a Host runner opens the risk block under the row; Docker removes it and resets the box", async () => {
  withHarnesses();
  show({ harness: "codex", yaml: { harness: "codex", runner: "this-machine-docker" } });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  await pickHost();
  await waitFor(() => expect(block()).not.toBeNull());
  expect(runnerRowAny()).toContainElement(block() as HTMLElement);
  expect(
    screen.getByText(/^Codex will run directly on this machine with full access\./),
  ).toBeInTheDocument();
  await userEvent.click(screen.getByRole("checkbox", { name: ACK }));
  expect(screen.getByRole("checkbox", { name: ACK })).toBeChecked();
  expect(screen.getByRole("status")).toHaveTextContent(
    "A Host runner needs your confirmation below.",
  );
  await pickDocker();
  expect(block()).toBeNull();
  await pickOption(screen.getByRole("combobox", { name: "Runner" }), "This machine (Host)");
  expect(screen.getByRole("checkbox", { name: ACK })).not.toBeChecked();
});

test("an unchecked box refused by Save shows its error in the Runner row's note line", async () => {
  withHarnesses();
  const risk = { checked: false, refused: true, setChecked() {}, refuse() {}, reset() {} };
  renderInRouter(
    <SandboxRiskContext value={risk}>
      <ScopeHarness yaml={{ harness: "codex", runner: "this-machine-docker" }} identity={identity}>
        <RunSettingsSection harness="codex" />
      </ScopeHarness>
    </SandboxRiskContext>,
  );
  await pickHost();
  expect(screen.getByRole("checkbox", { name: ACK })).toHaveAttribute("aria-invalid", "true");
  expect(screen.getByText("Confirm you understand the risk first.")).toBeInTheDocument();
});

test("a yaml naming no runner is judged on the team's default runner: a Host default carries the Host · full access badge", async () => {
  mockApi({
    "GET /api/settings/team": () => json(teamSettings),
    "GET /api/runners": () => json(runnersBody({ defaultRunner: "this-machine-host" })),
    "GET /api/credentials": () => json({ credentials: [] }),
    "GET /api/harnesses": () => json(HARNESS_LIST),
    "GET /api/harnesses/codex/models": () => json({ models: [] }),
  });
  show({ harness: "codex", yaml: { harness: "codex" }, effective: null });
  expect(await screen.findByText("Host · full access")).toBeInTheDocument();
});

test("a Codex agent saved on a Host runner shows the Host · full access badge and its note; picking it again asks nothing", async () => {
  withHarnesses();
  show({ harness: "codex", yaml: { harness: "codex", runner: "this-machine-host" } });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  await screen.findByText("Host · full access");
  const runner = screen
    .getByText("Runner · This machine (Host)")
    .closest("[data-run-setting]") as HTMLElement;
  expect(within(runner).getByText("Host · full access")).toBeInTheDocument();
  expect(within(runner).getByRole("img", { name: "Warning" })).toBeInTheDocument();
  expect(runner).toHaveTextContent("Runs directly on this machine.");
  expect(block()).toBeNull();
  await userEvent.click(within(runner).getByRole("button", { name: "Change runner" }));
  await pickDocker();
  await pickOption(screen.getByRole("combobox", { name: "Runner" }), "This machine (Host)");
  expect(block()).toBeNull();
});

test("a Codex agent saved on an SSH Host runner says it runs on that machine as its user", async () => {
  withSshRunner();
  show({ harness: "codex", yaml: { harness: "codex", runner: "gpu-box" } });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  const runner = (await screen.findByText("Runner · gpu-box")).closest(
    "[data-run-setting]",
  ) as HTMLElement;
  expect(runner).toHaveTextContent("Runs directly on gpu-box as ubuntu.");
  expect(runner).not.toHaveTextContent("Runs directly on this machine.");
});

test("a harness with no local risk (Claude Code) asks nothing for a Host runner", async () => {
  const api = withHarnesses();
  show({ harness: "claude", yaml: { harness: "claude", runner: "this-machine-docker" } });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  await waitFor(() => expect(api.calls.some((c) => c.url === "/api/harnesses")).toBe(true));
  await act(async () => {});
  await pickHost();
  expect(block()).toBeNull();
});

test("the profile editor's block names the profile's agents", async () => {
  withHarnesses();
  renderInRouter(
    <ScopeHarness yaml={{ harness: "codex", runner: "this-machine-docker" }}>
      <ProfileRunSettingsSection />
    </ScopeHarness>,
  );
  await pickHost();
  expect(
    screen.getByRole("checkbox", {
      name: "I understand agents from this profile can read and change anything on this machine that the user running Brownie can.",
    }),
  ).toBeInTheDocument();
});

const identity: IdentityDraft = {
  agentRef: "a1b2c3d4",
  values: {
    displayName: "Ana",
    handle: "ana",
    description: "",
    reportsTo: "k7x2m9qd",
    color: null,
  },
  saved: {
    displayName: "Ana",
    handle: "ana",
    description: "",
    reportsTo: "k7x2m9qd",
    color: null,
  },
  set() {},
  changed: [],
  refused: null,
};
const runnerRowAny = () => document.querySelector("[data-run-setting=runner]") as HTMLElement;

// --- An SSH Host runner names the runner and its user ---

const sshRow = listRow(sshHostRunner, { kind: "ssh", host: "gpu-box.lan", user: "ubuntu" });
const withSshRunner = (docker: Partial<RunnerView> = {}) =>
  mockApi({
    "GET /api/settings/team": () => json(teamSettings),
    "GET /api/runners": () => json(runnersBody({ docker, more: [sshRow] })),
    "GET /api/credentials": () => json({ credentials: [] }),
    "GET /api/harnesses": () => json(HARNESS_LIST),
    "GET /api/harnesses/codex/models": () => json({ models: [] }),
  });
const SSH_ACK = "I understand this agent can read and change anything on gpu-box that ubuntu can.";
const DOCKER_GONE: Partial<RunnerView> = {
  status: "unavailable",
  reason: "Docker is not installed.",
};
const SSH_PARAGRAPH =
  "Codex will run on gpu-box as ubuntu with full access. It has no approval prompts and no sandbox. Forbidden commands are a guard against mistakes, not a boundary. Choose a sandboxed runner, such as This machine (Docker), unless you trust everything this agent will read and run.";

const HOST_PARAGRAPH =
  "Codex will run directly on this machine with full access. It has no approval prompts and no sandbox. Forbidden commands are a guard against mistakes, not a boundary. Choose a sandboxed runner, such as This machine (Docker), unless you trust everything this agent will read and run.";

test("picking an SSH Host runner opens the risk block naming the runner and its user", async () => {
  withSshRunner();
  show({ harness: "codex", yaml: { harness: "codex", runner: "this-machine-docker" } });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  await userEvent.click(await screen.findByRole("button", { name: "Change runner" }));
  await pickOption(screen.getByRole("combobox", { name: "Runner" }), "gpu-box");
  expect(await screen.findByText(SSH_PARAGRAPH)).toBeInTheDocument();
  expect(screen.getByRole("checkbox", { name: SSH_ACK })).not.toBeChecked();
});

test("the SSH Host risk paragraph drops This machine (Docker) when Docker is unavailable", async () => {
  withSshRunner(DOCKER_GONE);
  show({ harness: "codex", yaml: { harness: "codex", runner: "this-machine-host" } });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  await userEvent.click(await screen.findByRole("button", { name: "Change runner" }));
  await pickOption(screen.getByRole("combobox", { name: "Runner" }), "gpu-box");
  expect(
    await screen.findByText(SSH_PARAGRAPH.replace(", such as This machine (Docker),", "")),
  ).toBeInTheDocument();
});

test("the This machine (Host) risk paragraph names This machine (Docker) when it is available", async () => {
  withSshRunner();
  show({ harness: "codex", yaml: { harness: "codex", runner: "this-machine-docker" } });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  await userEvent.click(await screen.findByRole("button", { name: "Change runner" }));
  await pickOption(screen.getByRole("combobox", { name: "Runner" }), "This machine (Host)");
  expect(await screen.findByText(HOST_PARAGRAPH)).toBeInTheDocument();
});

test("the This machine (Host) risk paragraph drops This machine (Docker) when Docker is unavailable", async () => {
  withSshRunner(DOCKER_GONE);
  show({ harness: "codex", yaml: { harness: "codex", runner: "this-machine-docker" } });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  await userEvent.click(await screen.findByRole("button", { name: "Change runner" }));
  await pickOption(screen.getByRole("combobox", { name: "Runner" }), "This machine (Host)");
  expect(
    await screen.findByText(HOST_PARAGRAPH.replace(", such as This machine (Docker),", "")),
  ).toBeInTheDocument();
});

test("moving from This machine (Host) to an SSH Host runner asks for the confirmation again", async () => {
  withSshRunner();
  show({ harness: "codex", yaml: { harness: "codex", runner: "this-machine-host" } });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  await userEvent.click(await screen.findByRole("button", { name: "Change runner" }));
  await pickOption(screen.getByRole("combobox", { name: "Runner" }), "gpu-box");
  expect(await screen.findByRole("checkbox", { name: SSH_ACK })).toBeInTheDocument();
});

test("the profile editor's block names the runner, its user and the profile's agents", async () => {
  withSshRunner();
  renderInRouter(
    <ScopeHarness yaml={{ harness: "codex", runner: "this-machine-docker" }}>
      <ProfileRunSettingsSection />
    </ScopeHarness>,
  );
  await userEvent.click(await screen.findByRole("button", { name: "Change runner" }));
  await pickOption(screen.getByRole("combobox", { name: "Runner" }), "gpu-box");
  expect(
    await screen.findByRole("checkbox", {
      name: "I understand agents from this profile can read and change anything on gpu-box that ubuntu can.",
    }),
  ).toBeInTheDocument();
});

// --- Antigravity: models per credential (spec S11) ---

const agyModels = {
  models: [
    {
      id: "gemini-3-pro",
      label: "Gemini 3 Pro",
      default: true,
      efforts: ["low", "high"],
    },
    { id: "gemini-3-flash", label: "Gemini 3 Flash", efforts: ["minimal", "low", "medium"] },
  ],
};

const withAgyModels = (route: () => Response | Promise<Response>) =>
  mockApi({
    "GET /api/settings/team": () => json(teamSettings),
    "GET /api/runners": () => json(runnersBody()),
    "GET /api/credentials": () => json({ credentials: [credential("my-key", "antigravity")] }),
    "GET /api/harnesses/antigravity/models?credential=my-key": route,
  });

test("an Antigravity agent's Model offers only Antigravity's default before the list arrives", async () => {
  let land: () => void = () => {};
  const gate = new Promise<void>((r) => {
    land = r;
  });
  withAgyModels(async () => {
    await gate;
    return json(agyModels);
  });
  show({ harness: "antigravity", yaml: { runner: "this-machine-docker", credential: "my-key" } });
  const model = await screen.findByRole("combobox", { name: "Model" });
  expect(model).toHaveTextContent(RUN_SETTINGS_COPY.agyDefault);
  await userEvent.click(model);
  const names = (await screen.findAllByRole("option")).map((o) => o.textContent);
  expect(names).toEqual([RUN_SETTINGS_COPY.agyDefault, "Custom…"]);
  land();
});

test("an Antigravity agent's Model lists the credential's ACP names, and Effort its thought levels", async () => {
  withAgyModels(() => json(agyModels));
  show({
    harness: "antigravity",
    yaml: { runner: "this-machine-docker", credential: "my-key", model: "gemini-3-flash" },
  });
  const model = await screen.findByRole("combobox", { name: "Model" });
  await waitFor(() => expect(model).toHaveTextContent("Gemini 3 Flash"));
  await userEvent.click(model);
  expect(await screen.findByRole("option", { name: "Gemini 3 Pro" })).toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  const effort = screen.getByRole("combobox", { name: "Effort" });
  await userEvent.click(effort);
  const names = (await screen.findAllByRole("option")).map((o) => o.textContent);
  expect(names).toEqual(["Model default", "Minimal", "Low", "Medium"]);
});

test("a saved Antigravity model the credential doesn't offer warns with its name and stays selected", async () => {
  withAgyModels(() => json(agyModels));
  show({
    harness: "antigravity",
    yaml: { runner: "this-machine-docker", credential: "my-key", model: "gemini-2-old" },
  });
  const model = await screen.findByRole("combobox", { name: "Model" });
  expect(await screen.findByText("Not offered by credential my-key.")).toBeInTheDocument();
  expect(model).toHaveTextContent("gemini-2-old");
  expect(screen.queryByRole("textbox", { name: "Custom model" })).toBeNull();
});
