import type { ProfileIssue, SecretSummary } from "@brownie/shared";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { resetSheets } from "@/features/sheets/sheet-store";
import { installInputModality } from "@/lib/input-modality";
import { type HarnessProps, ScopeHarness } from "@/test/config-harness";
import { json, type MockApi, mockApi } from "@/test/mock-api";
import { alice } from "@/test/render-app";
import { renderInRouter } from "@/test/render-in-router";
import { EnvironmentSection } from "./environment-section";
import { CONFIG_COPY, CONFIG_FIELD_MSG, INVALID_SECRET_ENTRY } from "./messages";

const secret = (key: string, displayName: string): SecretSummary => ({
  key,
  displayName,
  updatedAt: "2026-11-01T00:00:00Z",
  usedBy: { kits: [], profiles: [], agents: [] },
});

let off = () => {};
let api: MockApi;
let secrets: SecretSummary[];
beforeEach(() => {
  off = installInputModality();
  resetSheets();
  secrets = [secret("acme-bot-token", "Acme bot token"), secret("npm-token", "NPM token")];
  api = mockApi({
    "GET /api/secrets": () => json({ secrets }),
    // The viewer is a signed-in person unless a test says otherwise.
    "GET /api/me": () => json(alice.user),
  });
});
afterEach(() => off());

function show(props: HarnessProps & { readOnly?: boolean } = {}) {
  const { readOnly, ...draft } = props;
  return render(
    <ScopeHarness yaml={{ runner: "this-machine-docker" }} readOnly={readOnly} {...draft}>
      <EnvironmentSection />
    </ScopeHarness>,
  );
}

const section = () => screen.getByRole("region", { name: "Environment and secrets" });
const nameBox = () => screen.getByRole("textbox", { name: "Add variable name" });
const valueBox = () => screen.getByRole("textbox", { name: "Add variable value" });
const secretEnvBox = () => screen.getByRole("textbox", { name: "Env name" });
const note = () => document.getElementById("field-env-error");
const rowOf = (env: string) =>
  screen.getByText(env, { selector: "span" }).closest("li") as HTMLElement;

async function pickSecret(label: RegExp) {
  await userEvent.click(screen.getByRole("combobox", { name: "Secret" }));
  const list = await screen.findByRole("listbox");
  await userEvent.click(await within(list).findByRole("option", { name: label }));
}

test("adding env LOG_LEVEL writes env.LOG_LEVEL in the yaml draft; its value edits in place; remove drops it", async () => {
  const onYaml = vi.fn();
  show({ onYaml });
  await userEvent.type(nameBox(), "LOG_LEVEL");
  await userEvent.type(valueBox(), "debug{Enter}");
  expect(onYaml).toHaveBeenLastCalledWith({
    runner: "this-machine-docker",
    env: { LOG_LEVEL: "debug" },
  });
  expect(nameBox()).toHaveFocus();
  await userEvent.type(screen.getByRole("textbox", { name: "Value of LOG_LEVEL" }), "!");
  expect(onYaml).toHaveBeenLastCalledWith({
    runner: "this-machine-docker",
    env: { LOG_LEVEL: "debug!" },
  });
  await userEvent.click(screen.getByRole("button", { name: "Remove variable LOG_LEVEL" }));
  expect(onYaml).toHaveBeenLastCalledWith({ runner: "this-machine-docker" });
});

test("one This agent group: literals and ENV: key secrets, counted once; a secret row is its env name, display name and key", async () => {
  show({
    yaml: {
      runner: "this-machine-docker",
      env: { LOG_LEVEL: "debug" },
      secrets: { GH_TOKEN: "acme-bot-token" },
    },
    files: { "settings.json": '{ "env": { "FROM_SETTINGS": "x" } }\n' },
  });
  const s = section();
  expect(within(s).getByText("This agent · 2")).toBeInTheDocument();
  expect(within(s).getByRole("textbox", { name: "Value of LOG_LEVEL" })).toHaveValue("debug");
  const row = rowOf("GH_TOKEN");
  expect(await within(row).findByText(/Acme bot token/)).toBeInTheDocument();
  expect(within(s).queryByText("FROM_SETTINGS")).toBeNull();
  expect(within(s).queryByText(/From profile/)).toBeNull();
});

test.each([
  ["BROWNIE_TOKEN", "Reserved by Brownie."],
  ["PATH", "Reserved by Brownie."],
  ["bad-name", "Use A–Z, 0–9 and _."],
])("the env name %s is refused: %s", async (name, message) => {
  const onYaml = vi.fn();
  show({ onYaml });
  await userEvent.type(nameBox(), `${name}{Enter}`);
  expect(note()).toHaveTextContent(message);
  expect(onYaml).not.toHaveBeenCalled();
});

test("a literal name already set here as a secret is refused: Already set here: pick one.", async () => {
  const onYaml = vi.fn();
  show({
    yaml: { runner: "this-machine-docker", secrets: { GH_TOKEN: "acme-bot-token" } },
    onYaml,
  });
  await userEvent.type(nameBox(), "GH_TOKEN{Enter}");
  expect(note()).toHaveTextContent(CONFIG_FIELD_MSG.alreadySetHere);
  expect(CONFIG_FIELD_MSG.alreadySetHere).toBe("Already set here: pick one.");
  expect(onYaml).not.toHaveBeenCalled();
});

test('picking secret "Acme bot token" with env GH_TOKEN adds secrets.GH_TOKEN = "acme-bot-token"; remove drops it', async () => {
  const onYaml = vi.fn();
  show({ onYaml });
  await userEvent.type(secretEnvBox(), "GH_TOKEN");
  await pickSecret(/Acme bot token/);
  expect(onYaml).toHaveBeenLastCalledWith({
    runner: "this-machine-docker",
    secrets: { GH_TOKEN: "acme-bot-token" },
  });
  expect(secretEnvBox()).toHaveValue("");
  await userEvent.click(screen.getByRole("button", { name: "Remove secret GH_TOKEN" }));
  expect(onYaml).toHaveBeenLastCalledWith({ runner: "this-machine-docker" });
});

test("the secret options show the display name, then the key in mono", async () => {
  show();
  await userEvent.click(screen.getByRole("combobox", { name: "Secret" }));
  expect(
    await within(await screen.findByRole("listbox")).findByRole("option", {
      name: /Acme bot token/,
    }),
  ).toBeInTheDocument();
});

test("two env names may use one key (GH_TOKEN and GITHUB_TOKEN)", async () => {
  const onYaml = vi.fn();
  show({
    yaml: { runner: "this-machine-docker", secrets: { GH_TOKEN: "acme-bot-token" } },
    onYaml,
  });
  await userEvent.type(secretEnvBox(), "GITHUB_TOKEN");
  await pickSecret(/Acme bot token/);
  expect(onYaml).toHaveBeenLastCalledWith({
    runner: "this-machine-docker",
    secrets: { GH_TOKEN: "acme-bot-token", GITHUB_TOKEN: "acme-bot-token" },
  });
});

test("with no env name typed, a pick pre-fills the uppercased key as editable text; Add confirms it", async () => {
  const onYaml = vi.fn();
  show({ onYaml });
  await pickSecret(/Acme bot token/);
  expect(secretEnvBox()).toHaveValue("ACME_BOT_TOKEN");
  expect(onYaml).not.toHaveBeenCalled();
  await userEvent.clear(secretEnvBox());
  await userEvent.type(secretEnvBox(), "GH_TOKEN{Enter}");
  expect(onYaml).toHaveBeenLastCalledWith({
    runner: "this-machine-docker",
    secrets: { GH_TOKEN: "acme-bot-token" },
  });
});

test("env GH_TOKEN already in env: shows Already set here: pick one. and writes nothing", async () => {
  const onYaml = vi.fn();
  show({ yaml: { runner: "this-machine-docker", env: { GH_TOKEN: "x" } }, onYaml });
  await userEvent.type(secretEnvBox(), "GH_TOKEN");
  await pickSecret(/Acme bot token/);
  expect(screen.getByText("Already set here: pick one.")).toBeInTheDocument();
  expect(secretEnvBox()).toHaveAccessibleDescription("Already set here: pick one.");
  expect(onYaml).not.toHaveBeenCalled();
});

test.each([
  ["PATH", "Reserved by Brownie."],
  ["bad-name", "Use A–Z, 0–9 and _."],
])("a secret's env name %s is refused in the note slot: %s", async (name, message) => {
  const onYaml = vi.fn();
  show({ onYaml });
  await userEvent.type(secretEnvBox(), name);
  await pickSecret(/Acme bot token/);
  expect(secretEnvBox()).toHaveAccessibleDescription(message);
  expect(onYaml).not.toHaveBeenCalled();
});

test("New secret creates the secret inline, then picks it", async () => {
  const onYaml = vi.fn();
  api.on("POST /api/secrets", (body) => {
    const b = body as { key: string; displayName: string };
    const s = secret(b.key, b.displayName);
    secrets = [...secrets, s];
    return json({ secret: s }, 201);
  });
  show({ onYaml });
  await userEvent.type(secretEnvBox(), "FIGMA_TOKEN");
  await userEvent.click(await screen.findByRole("button", { name: "New secret" }));
  const g = await screen.findByRole("group", { name: "Add secret" });
  await userEvent.type(within(g).getByLabelText("Display name"), "Figma token");
  await userEvent.type(within(g).getByLabelText("Value"), "v");
  await userEvent.click(within(g).getByRole("button", { name: "Add secret" }));
  await waitFor(() => expect(screen.queryByRole("group", { name: "Add secret" })).toBeNull());
  expect(onYaml).toHaveBeenLastCalledWith({
    runner: "this-machine-docker",
    secrets: { FIGMA_TOKEN: "figma-token" },
  });
});

test("the New secret disclosure is absent for an agent viewer", async () => {
  // `/api/me` answers only a signed-in person: an agent holds no session here.
  api.on("GET /api/me", () => json({ error: { code: "unauthorized", message: "x" } }, 401));
  show();
  await screen.findByRole("combobox", { name: "Secret" });
  await waitFor(() => expect(api.calls.some((c) => c.url === "/api/me")).toBe(true));
  expect(screen.queryByRole("button", { name: "New secret" })).toBeNull();
});

test("a secret whose key doesn't exist is the crimson row: Secret for GH_TOKEN isn't set · Add it", async () => {
  show({
    yaml: { runner: "this-machine-docker", secrets: { GH_TOKEN: "gone-token" } },
    issues: [
      {
        severity: "error",
        file: "agent.yaml",
        path: "secrets.GH_TOKEN",
        message: "No such secret.",
      },
    ],
  });
  const row = rowOf("GH_TOKEN");
  const line = await within(row).findByText(/isn't set/);
  expect(line).toHaveTextContent("Secret for GH_TOKEN isn't set · Add it");
  // The crimson line says it once; the key is not shown.
  expect(within(row).queryByText("No such secret.")).toBeNull();
  expect(within(row).queryByText(/gone-token/)).toBeNull();
});

test("Add it opens the inline create with the missing key; creating it fills the row", async () => {
  api.on("POST /api/secrets", (body) => {
    const b = body as { key: string; displayName: string };
    const s = secret(b.key, "Gone token");
    secrets = [...secrets, s];
    return json({ secret: s }, 201);
  });
  show({ yaml: { runner: "this-machine-docker", secrets: { GH_TOKEN: "gone-token" } } });
  const row = rowOf("GH_TOKEN");
  await userEvent.click(await within(row).findByRole("button", { name: "Add it" }));
  const g = await screen.findByRole("group", { name: "Add secret" });
  expect(within(g).getByLabelText("Display name")).toHaveValue("gone-token");
  await userEvent.type(within(g).getByLabelText("Value"), "v");
  await userEvent.click(within(g).getByRole("button", { name: "Add secret" }));
  expect(await within(row).findByText(/Gone token/)).toBeInTheDocument();
  expect(within(row).queryByText(/isn't set/)).toBeNull();
});

test("Add it assigns the created key, whatever display name was typed; the row is no longer crimson", async () => {
  api.on("POST /api/secrets", (body) => {
    const b = body as { key: string; displayName: string };
    const s = secret(b.key, b.displayName);
    secrets = [...secrets, s];
    return json({ secret: s }, 201);
  });
  const onYaml = vi.fn();
  show({ yaml: { runner: "this-machine-docker", secrets: { GH_TOKEN: "gone-token" } }, onYaml });
  const row = rowOf("GH_TOKEN");
  await userEvent.click(await within(row).findByRole("button", { name: "Add it" }));
  const g = await screen.findByRole("group", { name: "Add secret" });
  const name = within(g).getByLabelText("Display name");
  await userEvent.clear(name);
  await userEvent.type(name, "Other token");
  await userEvent.type(within(g).getByLabelText("Value"), "v");
  await userEvent.click(within(g).getByRole("button", { name: "Add secret" }));
  expect(await within(row).findByText(/Other token/)).toBeInTheDocument();
  expect(onYaml).toHaveBeenLastCalledWith({
    runner: "this-machine-docker",
    secrets: { GH_TOKEN: "other-token" },
  });
  expect(within(row).queryByText(/isn't set/)).toBeNull();
});

test("a non-human viewer's crimson row links to Settings → Secrets instead of Add it", async () => {
  api.on("GET /api/me", () => json({ error: { code: "unauthorized", message: "x" } }, 401));
  renderInRouter(
    <ScopeHarness yaml={{ runner: "this-machine-docker", secrets: { GH_TOKEN: "gone-token" } }}>
      <EnvironmentSection />
    </ScopeHarness>,
  );
  const link = await screen.findByRole("link", { name: "Open Settings → Secrets" });
  expect(link).toHaveAttribute("href", "/settings/secrets");
  expect(screen.queryByRole("button", { name: "Add it" })).toBeNull();
});

test("the missing row echoes the env name only when it is plain upper case; otherwise the constant", async () => {
  show({ yaml: { runner: "this-machine-docker", secrets: { ghp_abc123: "gone-token" } } });
  const row = rowOf("ghp_abc123");
  expect(await within(row).findByText(INVALID_SECRET_ENTRY, { exact: false })).toBeInTheDocument();
  expect(within(row).queryByText(/Secret for/)).toBeNull();
  expect(INVALID_SECRET_ENTRY).toBe("A secret entry in this agent's config is invalid.");
});

test("a reserved name made in the file shows the error on its row, literal and secret", () => {
  show({
    yaml: {
      runner: "this-machine-docker",
      env: { ANTHROPIC_API_KEY: "x" },
      secrets: { CLAUDE_CONFIG_DIR: "acme-bot-token" },
    },
  });
  expect(screen.getAllByText("Reserved by Brownie.")).toHaveLength(2);
});

test("server issues land under their rows by name; one at secrets goes to the group's note", () => {
  const issue = (path: string, message: string): ProfileIssue => ({
    severity: "error",
    file: "agent.yaml",
    path,
    message,
  });
  show({
    yaml: {
      runner: "this-machine-docker",
      env: { LOG: "debug" },
      secrets: { GH_TOKEN: "acme-bot-token" },
    },
    issues: [
      issue("env.LOG", "Bad env."),
      issue("secrets.GH_TOKEN", "Only a human can set this."),
      issue("secrets", "Use A–Z, 0–9 and _."),
    ],
  });
  expect(within(rowOf("LOG")).getByText("Bad env.")).toBeInTheDocument();
  expect(within(rowOf("GH_TOKEN")).getByText("Only a human can set this.")).toBeInTheDocument();
  expect(note()).toHaveTextContent("Use A–Z, 0–9 and _.");
});

test("secrets in the old list shape can't be edited here: Edit this in its file tab.", () => {
  show({ yaml: { runner: "this-machine-docker", secrets: ["GH_TOKEN"] } });
  expect(screen.getByText(CONFIG_FIELD_MSG.editInRaw)).toBeInTheDocument();
});

test("read-only shows each value as text: no input, no add row and no remove", () => {
  show({ yaml: { runner: "this-machine-docker", env: { LOG: "debug" } }, readOnly: true });
  expect(screen.queryByRole("textbox", { name: "Add variable name" })).toBeNull();
  expect(screen.queryByRole("textbox", { name: "Env name" })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Remove/ })).toBeNull();
  expect(screen.queryAllByRole("textbox")).toEqual([]);
  expect(screen.getByText("debug")).toBeInTheDocument();
});

test("read-only: a secret shows its display name and key, never a value; a missing one offers Open secrets, not Add it", async () => {
  renderInRouter(
    <ScopeHarness
      yaml={{ runner: "this-machine-docker", secrets: { GH_TOKEN: "acme-bot-token", NPM: "gone" } }}
      readOnly
    >
      <EnvironmentSection />
    </ScopeHarness>,
  );
  await screen.findByText("GH_TOKEN", { selector: "span" });
  expect(await within(rowOf("GH_TOKEN")).findByText("acme-bot-token")).toBeInTheDocument();
  expect(within(rowOf("GH_TOKEN")).getByText(/Acme bot token/)).toBeInTheDocument();
  const missing = await within(rowOf("NPM")).findByText(/isn't set/);
  expect(within(missing).queryByRole("button", { name: "Add it" })).toBeNull();
  expect(within(missing).getByRole("link", { name: CONFIG_COPY.openSecrets })).toBeInTheDocument();
  expect(screen.queryAllByRole("textbox")).toEqual([]);
});

/** jsdom has no layout: pin the structure that makes every row share one set of columns (Or's kit Environment). */
test("listed rows and both add rows are column subgrids of one grid, so their value and action columns line up at every width", async () => {
  show({
    yaml: {
      runner: "this-machine-docker",
      env: { LOG_LEVEL: "debug" },
      secrets: { GH_TOKEN: "acme-bot-token" },
    },
  });
  const rows = [
    rowOf("LOG_LEVEL"),
    rowOf("GH_TOKEN"),
    nameBox().parentElement as HTMLElement,
    secretEnvBox().parentElement as HTMLElement,
  ];
  const isRows = (el: Element) =>
    el.className.includes(
      "grid-cols-[minmax(0,1fr)_auto] md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto]",
    );
  const grids = new Set<Element>();
  for (const row of rows) {
    // Every level from the row up to the grid that holds the columns passes them down.
    let el: Element | null = row;
    while (el && !isRows(el)) {
      expect(el).toHaveClass("col-span-full", "grid-cols-subgrid");
      el = el.parentElement;
    }
    expect(el).not.toBeNull();
    if (el) grids.add(el);
  }
  expect(grids.size).toBe(1);
});
