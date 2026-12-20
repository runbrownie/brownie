import { BROWSER_PROXY_MSG, type ProfileIssue, type SecretSummary } from "@brownie/shared";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { resetSheets } from "@/features/sheets/sheet-store";
import { installInputModality } from "@/lib/input-modality";
import { type HarnessProps, ScopeHarness } from "@/test/config-harness";
import { json, type MockApi, mockApi } from "@/test/mock-api";
import { alice } from "@/test/render-app";
import { BrowserSection } from "./browser-section";
import type { ConfigField } from "./fields";

const secret = (key: string, displayName: string): SecretSummary => ({
  key,
  displayName,
  updatedAt: "2026-11-01T00:00:00Z",
  usedBy: { kits: [], profiles: [], agents: [] },
});

let off = () => {};
let api: MockApi;
beforeEach(() => {
  off = installInputModality();
  resetSheets();
  api = mockApi({
    "GET /api/secrets": () => json({ secrets: [secret("proxy-pw", "Proxy password")] }),
    // The viewer is a signed-in person unless a test says otherwise.
    "GET /api/me": () => json(alice.user),
  });
});
afterEach(() => off());

function show(
  props: HarnessProps & { readOnly?: boolean; profileFields?: ReadonlySet<ConfigField> } = {},
) {
  const { readOnly, ...draft } = props;
  return render(
    <ScopeHarness yaml={{ runner: "this-machine-docker" }} readOnly={readOnly} {...draft}>
      <BrowserSection />
    </ScopeHarness>,
  );
}

const section = () => screen.findByRole("region", { name: "Browser" });
const checkbox = () => screen.getByRole("checkbox", { name: "Browser" });
const serverBox = () => screen.getByRole("textbox", { name: "Server" });
const usernameBox = () => screen.getByRole("textbox", { name: "Username" });
const on = { runner: "this-machine-docker", browser: { enabled: true } };

test("the checkbox is labelled Browser, with its note; checking it turns the setting on", async () => {
  const onYaml = vi.fn();
  show({ onYaml });
  await section();
  expect(checkbox()).not.toBeChecked();
  expect(checkbox()).toHaveAccessibleDescription(
    "A browser of its own, for sign-ins and web work. About 600 MB of memory while awake.",
  );
  await userEvent.click(checkbox());
  expect(onYaml).toHaveBeenLastCalledWith({
    runner: "this-machine-docker",
    browser: { enabled: true },
  });
});

test("turning a saved setting off says its browser closes and its sign-ins are kept; the key goes", async () => {
  const onYaml = vi.fn();
  show({ yaml: on, onYaml });
  await section();
  expect(checkbox()).toBeChecked();
  await userEvent.click(checkbox());
  expect(onYaml).toHaveBeenLastCalledWith({ runner: "this-machine-docker" });
  expect(checkbox()).toHaveAccessibleDescription(
    "Its browser closes. Its sign-ins are kept for when you turn it back on.",
  );
});

test("on a setup that can't run it, the note is the config issue in warning tone, not crimson", async () => {
  const issue: ProfileIssue = {
    severity: "warning",
    file: "agent.yaml",
    path: "browser.enabled",
    message: "The built-in browser can't run on gpu-box: its Docker is rootless.",
  };
  show({ yaml: on, issues: [issue] });
  await section();
  expect(checkbox()).toHaveAccessibleDescription(
    "The built-in browser can't run on gpu-box: its Docker is rootless.",
  );
  const note = document.getElementById("field-browserEnabled-error");
  expect(note).toHaveAttribute("data-tone", "warning");
  expect(note).not.toHaveClass("text-destructive");
  expect(checkbox()).not.toHaveAttribute("aria-invalid");
});

test("Add a proxy opens the server, username and password fields behind the left rule; the server is written", async () => {
  const onYaml = vi.fn();
  show({ yaml: on, onYaml });
  await section();
  expect(screen.queryByRole("textbox", { name: "Server" })).toBeNull();
  const toggle = screen.getByRole("button", { name: "Add a proxy" });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  const controls = toggle.getAttribute("aria-controls") ?? "";
  expect(controls).not.toBe("");
  await userEvent.click(toggle);
  expect(document.getElementById(controls)).toContainElement(serverBox());
  expect(serverBox()).toHaveFocus();
  expect(serverBox()).toHaveAttribute("placeholder", "socks5://proxy.example.com:1080");
  expect(serverBox()).toHaveAccessibleDescription("http:// or socks5://, then host:port");
  expect(usernameBox()).toHaveAttribute("autocapitalize", "off");
  expect(usernameBox()).toHaveAttribute("autocorrect", "off");
  expect(usernameBox()).toHaveAttribute("spellcheck", "false");
  expect(screen.getByRole("combobox", { name: "Password" })).toHaveAccessibleDescription(
    "A team secret, used only by the browser.",
  );
  await userEvent.type(serverBox(), "socks5://p.example.com:1080");
  expect(onYaml).toHaveBeenLastCalledWith({
    runner: "this-machine-docker",
    browser: { enabled: true, proxy: { server: "socks5://p.example.com:1080" } },
  });
});

test("the proxy is open when one is saved; the setting off hides it and keeps it for when it's on again", async () => {
  const onYaml = vi.fn();
  show({
    yaml: {
      runner: "this-machine-docker",
      browser: { enabled: true, proxy: { server: "http://p.test:8080" } },
    },
    onYaml,
  });
  await section();
  expect(serverBox()).toHaveValue("http://p.test:8080");
  expect(screen.queryByRole("button", { name: "Add a proxy" })).toBeNull();
  await userEvent.click(checkbox());
  expect(screen.queryByRole("textbox", { name: "Server" })).toBeNull();
  expect(onYaml).toHaveBeenLastCalledWith({
    runner: "this-machine-docker",
    browser: { proxy: { server: "http://p.test:8080" } },
  });
  await userEvent.click(checkbox());
  expect(serverBox()).toHaveValue("http://p.test:8080");
});

test.each([
  ["ftp://p.test:21", BROWSER_PROXY_MSG.scheme],
  ["https://p.test:443", BROWSER_PROXY_MSG.https],
  ["socks5://p.test", BROWSER_PROXY_MSG.port],
  ["http://alice@p.test:8080", BROWSER_PROXY_MSG.userinfo],
  ["http://p.test:8080/x", BROWSER_PROXY_MSG.path],
  ["socks5://[::1]:1080", BROWSER_PROXY_MSG.ipv6],
])("the server %s shows its one error: %s", async (value, message) => {
  show({ yaml: on });
  await section();
  await userEvent.click(screen.getByRole("button", { name: "Add a proxy" }));
  await userEvent.type(
    serverBox(),
    value.replace(/[[{]/g, (c) => c + c),
  );
  await userEvent.tab();
  expect(serverBox()).toHaveAccessibleDescription(message);
  // The rendered error is one short line (the rule's message, not a paragraph).
  const shown = document.getElementById("field-proxyServer-error");
  expect(shown).toHaveTextContent(message);
  expect((shown?.textContent ?? "").length).toBeLessThanOrEqual(40);
});

test("a username with @ shows its error", async () => {
  show({ yaml: on });
  await section();
  await userEvent.click(screen.getByRole("button", { name: "Add a proxy" }));
  await userEvent.type(usernameBox(), "a@b");
  // Leaving for another field checks it (Tab would land on New secret, a prerequisite add that doesn't).
  await userEvent.click(serverBox());
  expect(usernameBox()).toHaveAccessibleDescription(BROWSER_PROXY_MSG.username);
});

test("a username without a password: the server's refusal lands on the Password field", async () => {
  const issue: ProfileIssue = {
    severity: "error",
    file: "agent.yaml",
    path: "browser.proxy.password",
    message: BROWSER_PROXY_MSG.usernameAlone,
  };
  show({
    yaml: {
      runner: "this-machine-docker",
      browser: { enabled: true, proxy: { server: "socks5://p.test:1080", username: "alice" } },
    },
    issues: [issue],
  });
  await section();
  const pw = screen.getByRole("combobox", { name: "Password" });
  expect(pw).toHaveAccessibleDescription("Add a password, or remove the username");
  expect(pw).toHaveAttribute("aria-invalid", "true");
});

test("a proxy error while the setting is off still shows, under the checkbox", async () => {
  const issue: ProfileIssue = {
    severity: "error",
    file: "agent.yaml",
    path: "browser.proxy.server",
    message: BROWSER_PROXY_MSG.scheme,
  };
  show({
    yaml: { runner: "this-machine-docker", browser: { proxy: { server: "ftp://p.test:21" } } },
    issues: [issue],
  });
  await section();
  expect(screen.queryByRole("textbox", { name: "Server" })).toBeNull();
  expect(screen.getByText(BROWSER_PROXY_MSG.scheme)).toBeInTheDocument();
});

test("a secret with @ shows 'This secret has @, quotes or spaces' on the password, from the save's response", async () => {
  const issue: ProfileIssue = {
    severity: "error",
    file: "agent.yaml",
    path: "browser.proxy.password",
    message: BROWSER_PROXY_MSG.passwordValue,
  };
  show({
    yaml: {
      runner: "this-machine-docker",
      browser: {
        enabled: true,
        proxy: { server: "socks5://p.test:1080", username: "alice", password: "proxy-pw" },
      },
    },
    issues: [issue],
  });
  await section();
  const pw = screen.getByRole("combobox", { name: "Password" });
  expect(pw).toHaveAccessibleDescription("This secret has @, quotes or spaces");
  expect(pw).toHaveAttribute("aria-invalid", "true");
});

test("the profile form's refused save lands on the password too (profile.yaml's path)", async () => {
  const issue: ProfileIssue = {
    severity: "error",
    file: "profile.yaml",
    path: "profile.browser.proxy.password",
    message: BROWSER_PROXY_MSG.passwordValue,
  };
  show({
    yaml: { browser: { enabled: true, proxy: { server: "socks5://p.test:1080" } } },
    issues: [issue],
    profileFields: new Set(["proxyPassword"]),
  });
  await section();
  expect(screen.getByRole("combobox", { name: "Password" })).toHaveAccessibleDescription(
    "This secret has @, quotes or spaces",
  );
});

test("picking a secret writes its key as the password; New secret is there for a human", async () => {
  const onYaml = vi.fn();
  show({
    yaml: {
      runner: "this-machine-docker",
      browser: { enabled: true, proxy: { server: "http://p.test:1" } },
    },
    onYaml,
  });
  await section();
  await userEvent.click(screen.getByRole("combobox", { name: "Password" }));
  const list = await screen.findByRole("listbox");
  await userEvent.click(await within(list).findByRole("option", { name: /Proxy password/ }));
  expect(onYaml).toHaveBeenLastCalledWith({
    runner: "this-machine-docker",
    browser: { enabled: true, proxy: { server: "http://p.test:1", password: "proxy-pw" } },
  });
  expect(screen.getByRole("button", { name: "New secret" })).toBeInTheDocument();
});

test("Remove proxy drops the whole proxy at once, and Add a proxy takes focus", async () => {
  const onYaml = vi.fn();
  show({
    yaml: {
      runner: "this-machine-docker",
      browser: {
        enabled: true,
        proxy: { server: "http://p.test:1", username: "u", password: "proxy-pw" },
      },
    },
    onYaml,
  });
  await section();
  await userEvent.click(screen.getByRole("button", { name: "Remove proxy" }));
  expect(onYaml).toHaveBeenLastCalledWith({
    runner: "this-machine-docker",
    browser: { enabled: true },
  });
  expect(screen.getByRole("button", { name: "Add a proxy" })).toHaveFocus();
});

test("a read-only page shows the setting as text, with no controls", async () => {
  show({
    yaml: {
      runner: "this-machine-docker",
      browser: { enabled: true, proxy: { server: "http://p.test:1" } },
    },
    readOnly: true,
  });
  await section();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getByText("On")).toBeInTheDocument();
  expect(screen.getByText("http://p.test:1")).toBeInTheDocument();
});

test("an agent viewer never sees the section", async () => {
  // `/api/me` answers only a signed-in person: an agent holds no session here.
  api.on("GET /api/me", () => json({ error: { code: "unauthorized", message: "x" } }, 401));
  show({ yaml: on });
  // Wait for the session to resolve as a non-human (the 401 answered), then assert absence.
  await waitFor(() => expect(api.calls.some((c) => c.url === "/api/me")).toBe(true));
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(screen.queryByRole("region", { name: "Browser" })).toBeNull();
  expect(screen.queryByRole("checkbox", { name: "Browser" })).toBeNull();
});
