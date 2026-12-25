import type { ConfigDoc, ProfileConfigResponse } from "@brownie/shared";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CONFIG_PAGE_COPY, CONFIG_PAGE_MSG, PROFILE_TAB_COPY } from "@/features/config/messages";
import { harnessesBothBody } from "@/test/agent-screens-fixtures";
import { type Handler, json, type MockApi, mockApi } from "@/test/mock-api";
import { alice, renderApp } from "@/test/render-app";
import { pickOption } from "@/test/select-helpers";
import { runnersBody } from "@/test/session-fixtures";

// The editor's chunk fails, so each file tab is the textarea the editor falls back to.
vi.mock("@/components/code-editor/code-editor", () =>
  Promise.reject(new Error("Failed to fetch dynamically imported module")),
);
vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: () => ({ close() {}, status: () => "open", send: () => true }),
}));
afterEach(() => vi.unstubAllGlobals());

const yamlError = { severity: "error", file: "profile.yaml", message: "YAML: bad", line: 1 };
const SETTINGS = '{\n  "futureKey": { "x": [1, 2] }\n}\n';
const detail = (issues: unknown[] = [], settings = SETTINGS, hash = "h-s1") => ({
  profile: {
    name: "dev",
    issues,
    spawnableBy: [],
    avatar: { version: null, tooLarge: false },
    config: undefined as unknown,
    files: [
      { file: "profile.yaml", content: "description: Builds.\n", hash: "h-y1" },
      { file: "AGENTS.md", content: "# Dev\n", hash: "h-a1" },
      { file: "settings.json", content: settings, hash },
      { file: "mcp.json", content: null, hash: null },
    ],
  },
});
// `futureKey`: a settings.json key the form doesn't know, which a form save must keep (AC 12).
// Env lives in profile.yaml (spec §7.3): the form's Environment section reads it from the yaml part.
const DOC: ConfigDoc = {
  yaml: { description: "Builds.", env: { LOG_LEVEL: "debug" } },
  settings: { futureKey: { x: [1, 2] } },
  mcp: { mcpServers: {} },
};
const tcfg = (over: Partial<ProfileConfigResponse> = {}): ProfileConfigResponse => ({
  host: { sysbox: "present", defaultImage: "ghcr.io/usebrownie/brownie/base:main" },
  doc: DOC,
  hashes: {
    "profile.yaml": "h-y1",
    "settings.json": "h-s1",
    "codex.toml": null,
    "antigravity.json": null,
    "mcp.json": null,
  },
  issues: [],
  bundledSkills: [],
  ...over,
});

let tpl: ReturnType<typeof detail>;
let config: ProfileConfigResponse;
let putConfig: Handler;
let api: MockApi;

beforeEach(() => {
  tpl = detail();
  config = tcfg();
  putConfig = () =>
    json({
      hashes: {
        "profile.yaml": "h-y1",
        "settings.json": "h-s2",
        "codex.toml": null,
        "antigravity.json": null,
        "mcp.json": null,
      },
      issues: [],
    });
  api = mockApi({
    "GET /api/profiles/dev": () => json(tpl),
    "GET /api/profiles/dev/config": () => json(config),
    "PUT /api/profiles/dev/config": (b, u) => putConfig(b, u),
    "PUT /api/profiles/dev/files/settings.json": () => json({ hash: "h-s2", issues: [] }),
    "POST /api/profiles/dev/validate": () => json({ issues: [] }),
    "GET /api/library/skills": () => json({ hostDir: "/s", groups: [] }),
    "GET /api/secrets": () => json({ secrets: [] }),
    "GET /api/profiles": () => json({ dir: "/t", profiles: [] }),
    "GET /api/runners": () => json(runnersBody()),
  });
});

const tab = (name: RegExp) => screen.getByRole("tab", { name });
const calls = (method: string, url: string) =>
  api.calls.filter((c) => c.method === method && c.url === url);
/** The footer of the tab on screen (Configuration stays mounted, hidden, behind a file tab). */
const footer = () => screen.queryByRole("region", { name: "Save" }) as HTMLElement;

async function open() {
  const r = renderApp("/profiles/dev", alice);
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  return r;
}
async function toFile(name: string) {
  await userEvent.click(tab(new RegExp(name.replace(".", "\\."))));
  return waitFor(() => {
    const t = screen.getByRole("textbox", { name }) as HTMLTextAreaElement;
    expect(t).toHaveAttribute("aria-labelledby");
    return t;
  });
}
const warmWindow = () => screen.getByRole("textbox", { name: "Warm window" });
/** Unset, the warm window is an inherited run setting: Override opens its editor. */
const setWarmWindow = async (minutes: string) => {
  const override = screen.queryByRole("button", { name: "Override warm window" });
  if (override) await userEvent.click(override);
  await userEvent.clear(warmWindow());
  await userEvent.type(warmWindow(), minutes);
};
const noRunSettingActions = () =>
  expect(screen.queryByRole("button", { name: /^(Override|Use default)/ })).toBeNull();

test("a valid profile opens on Configuration, first, set apart from the file tabs", async () => {
  await open();
  const tabs = screen.getAllByRole("tab");
  expect(tabs[0]).toHaveAccessibleName("Configuration");
  expect(tabs[0]).toHaveAttribute("aria-selected", "true");
  expect(tabs[0]?.nextElementSibling).toHaveAttribute("aria-hidden", "true");
  // Env from profile.yaml, and no spawnable profiles (can_spawn is gone).
  expect(screen.getByText("LOG_LEVEL")).toBeInTheDocument();
  expect(screen.queryByText(/Spawnable profiles/)).toBeNull();
});

test("the Harness row's profile.yaml link (a profile.yaml with no valid harness) opens that tab", async () => {
  await open();
  await userEvent.click(screen.getByRole("button", { name: "profile.yaml" }));
  await waitFor(() => expect(tab(/profile\.yaml/)).toHaveAttribute("aria-selected", "true"));
});

test("the profile's own skills/ folders are bundled skill rows", async () => {
  config = tcfg({ bundledSkills: ["review"] });
  await open();
  const skills = screen.getByRole("heading", { level: 2, name: /^Skills/ }).closest("section");
  expect(within(skills as HTMLElement).getByText("review")).toBeInTheDocument();
  expect(within(skills as HTMLElement).getByText("bundled")).toBeInTheDocument();
});

test("a broken profile opens on profile.yaml, and its Configuration form is read-only", async () => {
  tpl = detail([yamlError]);
  config = tcfg({ doc: null });
  renderApp("/profiles/dev", alice);
  await waitFor(() => expect(tab(/profile\.yaml/)).toHaveAttribute("aria-selected", "true"));
  await userEvent.click(tab(/^Configuration/));
  expect(await screen.findByText(PROFILE_TAB_COPY.broken)).toBeInTheDocument();
  noRunSettingActions();
  // Nothing to save: no save bar.
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
});

test("a dirty form makes the config file tabs read-only, and marks the Configuration tab", async () => {
  await open();
  await setWarmWindow("30");
  expect(tab(/^Configuration/)).toHaveAccessibleName(/^Configuration\s*\(unsaved\)$/);
  const settings = await toFile("settings.json");
  expect(settings).toHaveAttribute("readonly");
  expect(screen.getByText("Unsaved changes in Configuration.")).toBeInTheDocument();
  // AGENTS.md isn't configuration: it stays editable.
  await userEvent.click(tab(/AGENTS\.md/));
  expect(screen.queryByText("Unsaved changes in Configuration.")).toBeNull();
});

test("a dirty config file makes the form read-only, with a jump to it", async () => {
  await open();
  const settings = await toFile("settings.json");
  expect(footer()).toBeNull();
  fireEvent.change(settings, { target: { value: `${SETTINGS} ` } });
  // The file tabs have a save bar too: shown while dirty.
  expect(footer()).toHaveTextContent("Unsaved changes");
  await userEvent.click(tab(/^Configuration/));
  // The form is clean and read-only, so it has no bar: the page says why, once, beside the jump.
  expect(footer()).toBeNull();
  expect(
    screen.getAllByText("settings.json has unsaved edits. Save or discard them first."),
  ).toHaveLength(1);
  noRunSettingActions();
  await userEvent.click(screen.getByRole("button", { name: "Open settings.json" }));
  expect(tab(/settings\.json/)).toHaveAttribute("aria-selected", "true");
});

test("after a file-tab save with the form clean, the form reloads silently", async () => {
  await open();
  const before = calls("GET", "/api/profiles/dev/config").length;
  const settings = await toFile("settings.json");
  const next = '{\n  "futureKey": { "x": [1, 2, 3] }\n}\n';
  fireEvent.change(settings, { target: { value: next } });
  // What the form then reads (a stand-in for any change the files make to it).
  config = tcfg({
    doc: {
      ...DOC,
      yaml: { description: "Builds.", env: { FROM_FILE: "1" } },
      settings: { futureKey: { x: [1, 2, 3] } },
    },
    hashes: {
      "profile.yaml": "h-y1",
      "settings.json": "h-s2",
      "codex.toml": null,
      "antigravity.json": null,
      "mcp.json": null,
    },
  });
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() =>
    expect(calls("GET", "/api/profiles/dev/config").length).toBeGreaterThan(before),
  );
  await userEvent.click(tab(/^Configuration/));
  expect(await screen.findByText("FROM_FILE")).toBeInTheDocument();
  // Silent: the form shows no outcome, so it has no save bar.
  expect(footer()).toBeNull();
});

test("a Configuration save sends the doc with the base hashes, then the file tabs read the files again", async () => {
  await open();
  await setWarmWindow("30");
  tpl = detail([], SETTINGS, "h-s2");
  tpl.profile.files[0] = {
    file: "profile.yaml",
    content: "description: Builds.\nwarm_window_minutes: 30\n",
    hash: "h-y2",
  };
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(await within(footer()).findByText(CONFIG_PAGE_MSG.saved)).toBeInTheDocument();
  expect(calls("PUT", "/api/profiles/dev/config")[0]?.body).toEqual({
    doc: { ...DOC, yaml: { ...DOC.yaml, warm_window_minutes: 30 } },
    baseHashes: {
      "profile.yaml": "h-y1",
      "settings.json": "h-s1",
      "codex.toml": null,
      "antigravity.json": null,
      "mcp.json": null,
    },
  });
  const yaml = await toFile("profile.yaml");
  expect(yaml.value).toContain("warm_window_minutes: 30");
  expect(yaml).not.toHaveAttribute("readonly");
});

test("a second Configuration save sends the hashes the first one returned", async () => {
  await open();
  await setWarmWindow("30");
  // The server as the first save leaves it (the refetch after it reads this).
  config = tcfg({
    doc: { ...DOC, yaml: { ...DOC.yaml, warm_window_minutes: 30 } },
    hashes: {
      "profile.yaml": "h-y1",
      "settings.json": "h-s2",
      "codex.toml": null,
      "antigravity.json": null,
      "mcp.json": null,
    },
  });
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(await within(footer()).findByText(CONFIG_PAGE_MSG.saved)).toBeInTheDocument();
  await setWarmWindow("45");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(calls("PUT", "/api/profiles/dev/config")).toHaveLength(2));
  expect(calls("PUT", "/api/profiles/dev/config")[1]?.body).toMatchObject({
    doc: { yaml: { warm_window_minutes: 45 } },
    baseHashes: {
      "profile.yaml": "h-y1",
      "settings.json": "h-s2",
      "codex.toml": null,
      "antigravity.json": null,
      "mcp.json": null,
    },
  });
});

test("changed on disk: the stale line with Reload, which drops the edits and shows the files as they are", async () => {
  await open();
  await setWarmWindow("30");
  putConfig = () => json({ error: { code: "changed_on_disk", message: "Changed on disk." } }, 409);
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(await within(footer()).findByText(CONFIG_PAGE_COPY.stale)).toBeInTheDocument();
  config = tcfg({
    doc: { ...DOC, yaml: { description: "Builds.", model: "opus", warm_window_minutes: 45 } },
    hashes: {
      "profile.yaml": "h-y2",
      "settings.json": "h-s1",
      "codex.toml": null,
      "antigravity.json": null,
      "mcp.json": null,
    },
  });
  putConfig = () =>
    json({
      hashes: {
        "profile.yaml": "h-y3",
        "settings.json": "h-s1",
        "codex.toml": null,
        "antigravity.json": null,
        "mcp.json": null,
      },
      issues: [],
    });
  await userEvent.click(within(footer()).getByRole("button", { name: "Reload" }));
  await waitFor(() => expect(screen.queryByText(CONFIG_PAGE_COPY.stale)).toBeNull());
  expect(warmWindow()).toHaveValue("45");
  await setWarmWindow("50");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(calls("PUT", "/api/profiles/dev/config")).toHaveLength(2));
  expect(calls("PUT", "/api/profiles/dev/config")[1]?.body).toEqual({
    doc: {
      yaml: { description: "Builds.", model: "opus", warm_window_minutes: 50 },
      settings: { futureKey: { x: [1, 2] } },
      mcp: { mcpServers: {} },
    },
    baseHashes: {
      "profile.yaml": "h-y2",
      "settings.json": "h-s1",
      "codex.toml": null,
      "antigravity.json": null,
      "mcp.json": null,
    },
  });
});

test("Undo after Reload is not offered once the form has edits (one draft per file)", async () => {
  await open();
  const settings = await toFile("settings.json");
  fireEvent.change(settings, { target: { value: `${SETTINGS} ` } });
  api.on("PUT /api/profiles/dev/files/settings.json", () =>
    json({ error: { code: "changed_on_disk", message: "x", currentHash: "h-s9" } }, 409),
  );
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await userEvent.click(await screen.findByRole("button", { name: "Reload" }));
  expect(await screen.findByRole("button", { name: "Undo" })).toBeInTheDocument();
  await userEvent.click(tab(/^Configuration/));
  await setWarmWindow("30");
  await toFile("settings.json");
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
});

test("Discard drops the edits", async () => {
  await open();
  await setWarmWindow("30");
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  // Back to inherited: the row offers Override again.
  expect(screen.getByRole("button", { name: "Override warm window" })).toBeInTheDocument();
  expect(within(footer()).getByText(CONFIG_PAGE_MSG.discarded)).toBeInTheDocument();
});

test("Discard drops a dismissed MCP server draft, and a draft survives a visit to mcp.json", async () => {
  await open();
  await userEvent.click(screen.getByRole("button", { name: "Add server" }));
  await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "gh");
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await userEvent.click(tab(/mcp\.json/));
  await userEvent.click(tab(/^Configuration/));
  await userEvent.click(screen.getByRole("button", { name: "Add server" }));
  expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("gh");
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await setWarmWindow("30");
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  await userEvent.click(screen.getByRole("button", { name: "Add server" }));
  expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("");
});

test("the File select lists every tab with its marks, and choosing one selects that tab", async () => {
  tpl = detail([{ severity: "error", file: "settings.json", message: "JSON: bad", line: 1 }]);
  renderApp("/profiles/dev", alice);
  // An error in settings.json opens profile.yaml; the form (its doc mocked valid) is a click away.
  await userEvent.click(await screen.findByRole("tab", { name: /^Configuration/ }));
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  await setWarmWindow("30");
  const picker = screen.getByRole("combobox", { name: "File" });
  await userEvent.click(picker);
  const names = screen.getAllByRole("option").map((o) => o.textContent);
  expect(names).toEqual([
    "Configuration (unsaved)",
    "profile.yaml",
    "AGENTS.md",
    "settings.json (has errors)",
    "mcp.json",
  ]);
  await userEvent.click(screen.getByRole("option", { name: "AGENTS.md" }));
  expect(tab(/AGENTS\.md/)).toHaveAttribute("aria-selected", "true");
});

// --- A Codex profile (spec §17.1a profile editor variant, §17.2) ---

const TOML = 'web_search = "live"\n';
function codexProfile() {
  tpl = {
    profile: {
      ...tpl.profile,
      config: {
        displayName: "Dev",
        description: "Builds.",
        harness: "codex",
        runner: "this-machine-docker",
        permissionMode: "auto",
        skills: [],
        kits: [],
        secrets: {},
        env: {},
      },
      files: [
        {
          file: "profile.yaml",
          content: "harness: codex\nrunner: this-machine-docker\ndescription: Builds.\n",
          hash: "h-y1",
        },
        { file: "AGENTS.md", content: "# Dev\n", hash: "h-a1" },
        { file: "mcp.json", content: null, hash: null },
        { file: "codex.toml", content: TOML, hash: "h-t1" },
      ],
    },
  };
  config = tcfg({
    doc: {
      yaml: { harness: "codex", runner: "this-machine-docker", description: "Builds." },
      settings: { web_search: "live" },
      mcp: { mcpServers: {} },
    },
    hashes: {
      "profile.yaml": "h-y1",
      "settings.json": null,
      "codex.toml": "h-t1",
      "antigravity.json": null,
      "mcp.json": null,
    },
  });
  api.on("GET /api/harnesses", () => json(harnessesBothBody));
  api.on("GET /api/harnesses/codex/models", () => json({ models: [] }));
}
const PROFILE_ACK =
  "I understand agents from this profile can read and change anything on this machine that the user running Brownie can.";

test("a Codex profile's form edit sends the codex.toml table as the doc's settings, with the codex.toml hash", async () => {
  codexProfile();
  await open();
  expect(screen.queryByText("Permission mode")).toBeNull();
  await userEvent.click(screen.getByRole("radio", { name: "Off" }));
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(calls("PUT", "/api/profiles/dev/config")).toHaveLength(1));
  const body = calls("PUT", "/api/profiles/dev/config")[0]?.body as ConfigDoc & {
    doc: ConfigDoc;
    baseHashes: unknown;
  };
  expect(body.doc.settings).toEqual({ web_search: "disabled" });
  expect(body.baseHashes).toMatchObject({ "settings.json": null, "codex.toml": "h-t1" });
});

test("a Codex profile's tabs are its own: profile.yaml, AGENTS.md, mcp.json and codex.toml, no settings.json", async () => {
  codexProfile();
  await open();
  const names = screen.getAllByRole("tab").map((t) => t.textContent ?? "");
  expect(names.some((n) => /settings\.json/.test(n))).toBe(false);
  expect(names.some((n) => /codex\.toml/.test(n))).toBe(true);
  expect(names.some((n) => /mcp\.json/.test(n))).toBe(true);
});

test("saving the codex.toml tab refreshes the form, whose next edit saves with no 409 and the new hash", async () => {
  codexProfile();
  api.on("PUT /api/profiles/dev/files/codex.toml", () => json({ hash: "h-t2", issues: [] }));
  await open();
  const toml = await toFile("codex.toml");
  fireEvent.change(toml, { target: { value: 'web_search = "disabled"\n' } });
  // What the files now hold, as the form reads them after the refetch.
  config = {
    ...config,
    doc: config.doc && { ...config.doc, settings: { web_search: "disabled" } },
    hashes: { ...config.hashes, "codex.toml": "h-t2" },
  };
  const before = calls("GET", "/api/profiles/dev/config").length;
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() =>
    expect(calls("GET", "/api/profiles/dev/config").length).toBeGreaterThan(before),
  );
  await userEvent.click(tab(/^Configuration/));
  await waitFor(() => expect(screen.getByRole("radio", { name: "Off" })).toBeChecked());
  await userEvent.click(screen.getByRole("radio", { name: "On" }));
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(calls("PUT", "/api/profiles/dev/config")).toHaveLength(1));
  expect(calls("PUT", "/api/profiles/dev/config")[0]?.body).toMatchObject({
    baseHashes: { "codex.toml": "h-t2" },
  });
});

test("a Codex profile: a dirty codex.toml tab locks the form, and a dirty form locks the codex.toml tab", async () => {
  codexProfile();
  await open();
  const toml = await toFile("codex.toml");
  fireEvent.change(toml, { target: { value: 'web_search = "disabled"\n' } });
  await userEvent.click(tab(/^Configuration/));
  expect(
    await screen.findByText("codex.toml has unsaved edits. Save or discard them first."),
  ).toBeInTheDocument();
  // Discard the file edit, then dirty the form: the tab is read-only.
  await userEvent.click(tab(/codex\.toml/));
  await userEvent.click(screen.getByRole("button", { name: /Discard/ }));
  await userEvent.click(tab(/^Configuration/));
  await userEvent.click(screen.getByRole("radio", { name: "Off" }));
  expect(await toFile("codex.toml")).toHaveAttribute("readonly");
});

test("a Codex profile on a Host runner needs the box before saving: refused in the Runner note, then sent with acknowledgedRisk", async () => {
  codexProfile();
  await open();
  await userEvent.click(await screen.findByRole("button", { name: "Change runner" }));
  await pickOption(screen.getByRole("combobox", { name: "Runner" }), "This machine (Host)");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(await screen.findByText("Confirm you understand the risk first.")).toBeInTheDocument();
  expect(calls("PUT", "/api/profiles/dev/config")).toHaveLength(0);
  await userEvent.click(screen.getByRole("checkbox", { name: PROFILE_ACK }));
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(calls("PUT", "/api/profiles/dev/config")).toHaveLength(1));
  expect(calls("PUT", "/api/profiles/dev/config")[0]?.body).toMatchObject({
    acknowledgedRisk: "codex-local",
  });
});

test("Save waits for the harness list before judging the acknowledgement on a profile", async () => {
  codexProfile();
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  api.on("GET /api/harnesses", async () => {
    await gate;
    return json(harnessesBothBody);
  });
  await open();
  await userEvent.click(await screen.findByRole("button", { name: "Change runner" }));
  await pickOption(screen.getByRole("combobox", { name: "Runner" }), "This machine (Host)");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(calls("PUT", "/api/profiles/dev/config")).toHaveLength(0);
  release();
  expect(await screen.findByText("Confirm you understand the risk first.")).toBeInTheDocument();
  expect(calls("PUT", "/api/profiles/dev/config")).toHaveLength(0);
});
