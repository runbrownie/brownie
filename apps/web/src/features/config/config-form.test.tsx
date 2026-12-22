import type { ProfileIssue } from "@brownie/shared";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ProfileConfigForm } from "@/features/profiles/profile-config-tab";
import { installInputModality } from "@/lib/input-modality";
import { DraftHarness, type HarnessProps } from "@/test/config-harness";
import { json, type MockApi, mockApi } from "@/test/mock-api";
import { alice } from "@/test/render-app";
import { renderInRouter } from "@/test/render-in-router";
import { AgentConfigForm } from "./config-form";
import type { RawTarget } from "./scope";

let api: MockApi;
let off = () => {};
beforeEach(() => {
  off = installInputModality();
  api = mockApi({
    "GET /api/settings/team": () =>
      json({
        warmWindowMinutes: 70,
        loopGuardMessages: 10,
        loopGuardWindowMinutes: 10,
        updatedAt: null,
        updatedBy: null,
      }),
  });
});
afterEach(() => off());

const issue = (over: Partial<ProfileIssue> & Pick<ProfileIssue, "message">): ProfileIssue => ({
  severity: "error",
  file: "agent.yaml",
  ...over,
});

function showAgent(
  props: HarnessProps & { readOnly?: boolean; onShowRaw?: (at: RawTarget) => void } = {},
) {
  const { readOnly, onShowRaw, ...draft } = props;
  return renderInRouter(
    <DraftHarness yaml={{ runner: "this-machine-docker" }} {...draft}>
      {(d) => <AgentConfigForm {...d} harness="claude" readOnly={readOnly} onShowRaw={onShowRaw} />}
    </DraftHarness>,
  );
}

const headings = () => screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);

test("the agent's form: Run settings first, then its sections; no Runner or Model section of its own", async () => {
  showAgent();
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  expect(headings()).toEqual([
    "Run settings",
    "Kits",
    "Environment and secrets",
    "MCP servers",
    "Skills",
    "Projects",
    "Permissions and harness settings",
    "Persona",
    "Spawning",
  ]);
});

test("the profile's form: its identity, then Run settings without a credential (an unset model reads Claude Code default); no projects, persona or spawning", async () => {
  renderInRouter(
    <DraftHarness yaml={{ harness: "claude", description: "Reviews designs." }}>
      {(d) => <ProfileConfigForm {...d} name="designer" harness="claude" />}
    </DraftHarness>,
  );
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  expect(headings()).toEqual([
    "Profile",
    "Run settings",
    "Kits",
    "Environment and secrets",
    "MCP servers",
    "Skills",
    "Permissions and harness settings",
  ]);
  expect(screen.getByRole("textbox", { name: "Description" })).toHaveValue("Reviews designs.");
  expect(screen.getByRole("textbox", { name: "Display name" })).toHaveAttribute(
    "placeholder",
    "designer",
  );
  expect(screen.getByText("Can't be changed later.")).toBeInTheDocument();
  expect(screen.queryByText("Credential")).toBeNull();
  expect(await screen.findByRole("combobox", { name: "Model" })).toHaveTextContent(
    "Claude Code default",
  );
  expect(screen.queryByRole("link", { name: "Team default for model" })).toBeNull();
});

test("issues no field owns are listed at the top with 'Show in file' to their file and line; owned ones land on their field", async () => {
  const onShowRaw = vi.fn();
  showAgent({
    yaml: { runner: "this-machine-docker", model: "sonnet" },
    onShowRaw,
    issues: [
      issue({ message: "Unknown key colour.", line: 4 }),
      issue({ file: "settings.json", path: "permissions.allow.0", message: "Not a rule." }),
      issue({ path: "model", message: "Not a model here." }),
    ],
  });
  const block = (await screen.findByText("Issues the form can't show")).closest(
    "section",
  ) as HTMLElement;
  expect(within(block).getByText("Unknown key colour.")).toBeInTheDocument();
  expect(within(block).getByText("Not a rule.")).toBeInTheDocument();
  expect(within(block).queryByText("Not a model here.")).toBeNull();
  expect(document.getElementById("field-model-error")).toHaveTextContent("Not a model here.");
  await userEvent.click(
    within(block).getAllByRole("button", { name: "Show in file" })[0] as HTMLElement,
  );
  expect(onShowRaw).toHaveBeenCalledWith({ file: "agent.yaml", line: 4 });
});

test("a profile's form: credential and unknown-key issues still reach the issues block; browser.proxy ones land on their fields", async () => {
  api.on("GET /api/me", () => json(alice.user));
  renderInRouter(
    <DraftHarness
      yaml={{
        harness: "claude",
        description: "d",
        browser: { enabled: true, proxy: { server: "x" } },
      }}
      issues={[
        issue({
          file: "profile.yaml",
          path: "profile.credential",
          message: "Credential not allowed.",
        }),
        issue({ file: "profile.yaml", path: "profile.colour", message: "Unknown key colour." }),
        issue({
          file: "profile.yaml",
          path: "profile.browser.proxy.server",
          message: "Use http:// or socks5://",
        }),
      ]}
    >
      {(d) => <ProfileConfigForm {...d} name="designer" harness="claude" />}
    </DraftHarness>,
  );
  const block = (await screen.findByText("Issues the form can't show")).closest(
    "section",
  ) as HTMLElement;
  expect(within(block).getByText("Credential not allowed.")).toBeInTheDocument();
  expect(within(block).getByText("Unknown key colour.")).toBeInTheDocument();
  expect(within(block).queryByText("Use http:// or socks5://")).toBeNull();
  await screen.findByRole("textbox", { name: "Server" });
  expect(document.getElementById("field-proxyServer-error")).toHaveTextContent(
    "Use http:// or socks5://",
  );
});

test("no issues, no block", async () => {
  showAgent();
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  expect(screen.queryByText("Issues the form can't show")).toBeNull();
});

test("a hand-edited agent.yaml that doesn't parse: the form renders, its issue listed, nothing throws", async () => {
  showAgent({
    files: { "agent.yaml": "runner: this-machine-docker\nmodel: [\n" },
    issues: [issue({ message: "agent.yaml isn't valid YAML.", line: 2 })],
    effective: null,
  });
  expect(await screen.findByText("agent.yaml isn't valid YAML.")).toBeInTheDocument();
  expect(screen.getByRole("heading", { level: 2, name: "Run settings" })).toBeInTheDocument();
  // The issues block and every section render over the unparsed file (its lists read empty); none throws.
  expect(headings()).toHaveLength(10);
  expect(screen.getByText("Off")).toBeInTheDocument();
});

test("read-only: a set row's value is text and no row offers an action", async () => {
  showAgent({ yaml: { runner: "this-machine-docker", model: "sonnet" }, readOnly: true });
  await screen.findByRole("heading", { level: 2, name: "Run settings" });
  expect(screen.queryByRole("combobox", { name: "Model" })).toBeNull();
  expect(screen.getByText("Model", { selector: "dt" }).nextElementSibling).toHaveTextContent(
    "sonnet",
  );
  expect(screen.queryByRole("button", { name: /^(Override|Use default)/ })).toBeNull();
});
