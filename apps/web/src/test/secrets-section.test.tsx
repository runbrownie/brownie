import type { SecretSummary } from "@brownie/shared";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { resetSheets } from "@/features/sheets/sheet-store";
import { principal } from "@/test/chat-fixtures";
import { type Handler, json, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
let pushFrame: (m: unknown) => void = () => {};
vi.mock("@/lib/ws", () => ({
  connectWs: (o: { onMessage?: (m: unknown) => void }) => {
    pushFrame = (m) => o.onMessage?.(m);
    return { close() {}, status: () => "open", send: () => true };
  },
}));
afterEach(() => {
  window.history.replaceState({}, "", "/");
  resetSheets();
  vi.unstubAllGlobals();
});

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
const secret = (o: Partial<SecretSummary> = {}): SecretSummary => ({
  key: "github-token",
  displayName: "GitHub token",
  updatedAt: hoursAgo(3),
  usedBy: { kits: [], profiles: [], agents: [] },
  ...o,
});
const agents = (n: number, archived = false) =>
  Array.from({ length: n }, (_, i) => ({
    handle: `${archived ? "old" : "bot"}-${i + 1}`,
    archived,
  }));

function world(secrets: SecretSummary[], extra: Record<string, Handler> = {}) {
  const state = { secrets };
  const api = mockApi({
    "GET /api/credentials": () => json({ credentials: [] }),
    "GET /api/secrets": () => json({ secrets: state.secrets }),
    "GET /api/principals": () => json({ principals: [] }),
    ...extra,
  });
  return { api, state };
}
const section = () => screen.findByRole("region", { name: "Secrets" });
const row = (region: HTMLElement, key: string) =>
  within(region)
    .getAllByRole("listitem")
    .find((li) => li.getAttribute("data-name") === key) as HTMLElement;
const describedText = (el: HTMLElement) =>
  (el.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ")
    .trim();

test("the list shows display name, key, updated and a used-by peek with archived users marked", async () => {
  world([
    secret({
      usedBy: {
        kits: [],
        profiles: ["builder", "reviewer"],
        agents: [...agents(1), ...agents(1, true)],
      },
    }),
  ]);
  renderApp("/settings/secrets", alice);
  const region = await section();
  const r = await waitFor(() => row(region, "github-token"));
  expect(r).toHaveTextContent("GitHub token");
  expect(r).toHaveTextContent("github-token");
  expect(r).toHaveTextContent("Updated 3 hours ago");
  await userEvent.click(within(r).getByRole("button", { name: /2 profiles · 2 agents/ }));
  const peek = await screen.findByRole("dialog", { name: "Used by GitHub token" });
  expect(peek).toHaveTextContent("builder");
  expect(peek).toHaveTextContent("reviewer");
  expect(peek).toHaveTextContent("@bot-1");
  expect(peek).toHaveTextContent("@old-1 (archived)");
});

// Chief of Staff design §10.7: a secret a form provided names who and the day; any other row says nothing of it.
test("a provided secret row in Settings shows 'Provided by Or'", async () => {
  const at = new Date(new Date().getFullYear(), 11, 7, 11, 53).toISOString();
  world([
    secret({ provided: { by: "Or", at } }),
    secret({ key: "typed", displayName: "Typed here" }),
  ]);
  renderApp("/settings/secrets", alice);
  const region = await section();
  const r = await waitFor(() => row(region, "github-token"));
  expect(r).toHaveTextContent("Provided by Or · 7 Dec");
  expect(row(region, "typed")).not.toHaveTextContent("Provided by");
});

test("the list counts kits first and the peek lists kits, profiles, then agents", async () => {
  world([
    secret({
      usedBy: {
        kits: ["design", "github"],
        profiles: ["builder"],
        agents: [...agents(1)],
      },
    }),
    secret({
      key: "only-kits",
      displayName: "Only kits",
      usedBy: { kits: ["design"], profiles: [], agents: [] },
    }),
  ]);
  renderApp("/settings/secrets", alice);
  const region = await section();
  const r = await waitFor(() => row(region, "github-token"));
  await userEvent.click(within(r).getByRole("button", { name: /2 kits · 1 profile · 1 agent/ }));
  const peek = await screen.findByRole("dialog", { name: "Used by GitHub token" });
  const items = within(peek)
    .getAllByRole("listitem")
    .map((li) => li.textContent);
  expect(items).toEqual(["design", "github", "builder", "@bot-1"]);
  expect(within(peek).getByRole("link", { name: "design" })).toHaveAttribute(
    "href",
    "/kits/design",
  );
  const only = row(region, "only-kits") as HTMLElement;
  expect(within(only).getByRole("button", { name: /1 kit use/ })).toHaveTextContent("1 kit");
});

test("search filters by display name and key; no secrets yet has an Add secret", async () => {
  world([secret(), secret({ key: "npm-registry", displayName: "Registry login" })]);
  renderApp("/settings/secrets", alice);
  const region = await section();
  await waitFor(() => expect(row(region, "github-token")).toBeDefined());
  const search = within(region).getByRole("searchbox", { name: "Search secrets" });
  await userEvent.type(search, "registry");
  expect(within(region).getAllByRole("listitem")).toHaveLength(1);
  await userEvent.clear(search);
  await userEvent.type(search, "npm-reg");
  expect(row(region, "npm-registry")).toBeDefined();
  expect(within(region).getAllByRole("listitem")).toHaveLength(1);
  await userEvent.clear(search);
  await userEvent.type(search, "zzz");
  expect(within(region).getByText("No matches.")).toBeInTheDocument();
});

test("an empty list says so and offers Add secret", async () => {
  world([]);
  renderApp("/settings/secrets", alice);
  const region = await section();
  expect(await within(region).findByText("No secrets yet.")).toBeInTheDocument();
  await userEvent.click(within(region).getByRole("button", { name: "Add secret" }));
  const sheet = await screen.findByRole("dialog", { name: "Add secret" });
  await waitFor(() => expect(within(sheet).getByLabelText("Display name")).toHaveFocus());
});

test("typing a display name derives the key line; Change lets the key be typed; the POST carries both", async () => {
  const { api } = world([], {
    "POST /api/secrets": () => json({ secret: secret() }, 201),
  });
  renderApp("/settings/secrets", alice);
  const region = await section();
  await userEvent.click(await within(region).findByRole("button", { name: "Add secret" }));
  const form = await screen.findByRole("form", { name: "Add secret" });
  await userEvent.type(within(form).getByLabelText("Display name"), "Personal GitHub token");
  expect(form).toHaveTextContent("Key personal-github-token · Change");
  expect(form).toHaveTextContent("Can't be changed later.");
  await userEvent.click(within(form).getByRole("button", { name: "Change" }));
  const key = within(form).getByLabelText("Key");
  expect(key).toHaveValue("personal-github-token");
  await userEvent.clear(key);
  await userEvent.type(key, "gh-pat");
  await userEvent.type(within(form).getByLabelText("Value"), "ghp_secret_value");
  await userEvent.click(within(form).getByRole("button", { name: "Add secret" }));
  await waitFor(() => expect(api.calls.some((c) => c.method === "POST")).toBe(true));
  expect(api.calls.find((c) => c.method === "POST")?.body).toEqual({
    key: "gh-pat",
    displayName: "Personal GitHub token",
    value: "ghp_secret_value",
  });
  expect(await within(region).findByText("Added GitHub token.")).toBeInTheDocument();
});

test("a taken key is refused on the key line with Key already in use.", async () => {
  const { api } = world([secret({ key: "personal-github-token" })]);
  renderApp("/settings/secrets", alice);
  const region = await section();
  await userEvent.click(await within(region).findByRole("button", { name: "Add secret" }));
  const form = await screen.findByRole("form", { name: "Add secret" });
  await userEvent.type(within(form).getByLabelText("Display name"), "Personal GitHub token");
  await userEvent.type(within(form).getByLabelText("Value"), "v{Enter}");
  const change = await within(form).findByRole("button", { name: "Change" });
  await waitFor(() => expect(describedText(change)).toBe("Key already in use."));
  expect(change).toHaveFocus();
  expect(form).toHaveTextContent("Key personal-github-token");
  expect(api.calls.filter((c) => c.method === "POST")).toHaveLength(0);
});

test("a key conflict from the server lands on the key line too", async () => {
  world([], {
    "POST /api/secrets": () =>
      json(
        {
          error: {
            code: "conflict",
            message: "Key already in use.",
            fields: { key: "Key already in use." },
          },
        },
        409,
      ),
  });
  renderApp("/settings/secrets", alice);
  const region = await section();
  await userEvent.click(await within(region).findByRole("button", { name: "Add secret" }));
  const form = await screen.findByRole("form", { name: "Add secret" });
  await userEvent.type(within(form).getByLabelText("Display name"), "Deploy key");
  await userEvent.type(within(form).getByLabelText("Value"), "v{Enter}");
  const change = await within(form).findByRole("button", { name: "Change" });
  await waitFor(() => expect(describedText(change)).toBe("Key already in use."));
});

test("a typed key that breaks the syntax says how", async () => {
  world([]);
  renderApp("/settings/secrets", alice);
  const region = await section();
  await userEvent.click(await within(region).findByRole("button", { name: "Add secret" }));
  const form = await screen.findByRole("form", { name: "Add secret" });
  await userEvent.type(within(form).getByLabelText("Display name"), "Token");
  await userEvent.click(within(form).getByRole("button", { name: "Change" }));
  const key = within(form).getByLabelText("Key");
  await userEvent.clear(key);
  await userEvent.type(key, "bad_key");
  await userEvent.tab();
  expect(describedText(key)).toBe("Use lowercase letters, digits, -.");
});

test("Edit changes the display name only: no key input, the key is a read-only line", async () => {
  const { api } = world([secret()], {
    "PATCH /api/secrets/github-token": () => json({ secret: secret({ displayName: "GH PAT" }) }),
  });
  renderApp("/settings/secrets", alice);
  const region = await section();
  const r = await waitFor(() => row(region, "github-token"));
  await userEvent.click(within(r).getByRole("button", { name: "Edit" }));
  const form = await screen.findByRole("form", { name: "Edit GitHub token" });
  expect(within(form).queryByLabelText("Key")).not.toBeInTheDocument();
  expect(within(form).queryByLabelText("Value")).not.toBeInTheDocument();
  expect(form).toHaveTextContent("Key github-token");
  const name = within(form).getByLabelText("Display name");
  await userEvent.clear(name);
  await userEvent.type(name, "GH PAT");
  await userEvent.click(within(form).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(api.calls.some((c) => c.method === "PATCH")).toBe(true));
  expect(api.calls.find((c) => c.method === "PATCH")?.body).toEqual({ displayName: "GH PAT" });
  expect(await screen.findByText("Saved GH PAT.")).toBeInTheDocument();
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Edit secret" })).not.toBeInTheDocument(),
  );
});

test("Replace value is its own action: a blank masked field, PUT to /value", async () => {
  const { api } = world([secret()], {
    "PUT /api/secrets/github-token/value": () => json({ secret: secret() }),
  });
  renderApp("/settings/secrets", alice);
  const region = await section();
  const r = await waitFor(() => row(region, "github-token"));
  await userEvent.click(within(r).getByRole("button", { name: "Replace value" }));
  const sheet = await screen.findByRole("dialog", { name: "Replace value" });
  const value = await within(sheet).findByLabelText("New value");
  expect(value).toHaveValue("");
  expect(value).toHaveAttribute("type", "password");
  await waitFor(() => expect(value).toHaveFocus());
  await userEvent.type(value, "ghp_new{Enter}");
  await waitFor(() => expect(api.calls.some((c) => c.method === "PUT")).toBe(true));
  expect(api.calls.find((c) => c.method === "PUT")?.body).toEqual({ value: "ghp_new" });
  await waitFor(() => expect(screen.queryByDisplayValue("ghp_new")).not.toBeInTheDocument());
});

test("Delete names how many agents fail to start, caps the users at 8 with Show all, archived marked", async () => {
  const { api } = world(
    [secret({ usedBy: { kits: [], profiles: [], agents: [...agents(9), ...agents(1, true)] } })],
    { "DELETE /api/secrets/github-token": () => json(null, 204) },
  );
  renderApp("/settings/secrets", alice);
  const region = await section();
  const r = await waitFor(() => row(region, "github-token"));
  await userEvent.click(within(r).getByRole("button", { name: "Delete…" }));
  const dialog = screen.getByRole("alertdialog", { name: "Delete GitHub token?" });
  expect(dialog).toHaveTextContent("9 agents restart and fail to start until it's reassigned.");
  expect(within(dialog).getAllByRole("listitem")).toHaveLength(8);
  await userEvent.click(within(dialog).getByRole("button", { name: "Show all" }));
  expect(within(dialog).getAllByRole("listitem")).toHaveLength(10);
  expect(dialog).toHaveTextContent("@old-1 (archived)");
  await userEvent.click(within(dialog).getByRole("button", { name: "Delete secret" }));
  await waitFor(() =>
    expect(
      api.calls.some((c) => c.method === "DELETE" && c.url === "/api/secrets/github-token"),
    ).toBe(true),
  );
});

test("?addSecret=Name opens the add sheet with the display name filled and the value focused", async () => {
  world([]);
  renderApp("/settings/secrets?addSecret=Deploy%20key", alice);
  const sheet = await screen.findByRole("dialog", { name: "Add secret" });
  expect(await within(sheet).findByLabelText("Value")).toHaveFocus();
  expect(within(sheet).getByLabelText("Display name")).toHaveValue("Deploy key");
  expect(within(sheet).getByRole("form")).toHaveTextContent("Key deploy-key");
});

test("a later ?addSecret updates the open add sheet and refocuses the value field", async () => {
  world([]);
  // A sheet opened as the page mounts takes its page from the browser location, which the memory router doesn't move.
  window.history.replaceState({}, "", "/settings/secrets");
  const { router } = renderApp("/settings/secrets?addSecret=Deploy%20key", alice);
  const sheet = await screen.findByRole("dialog", { name: "Add secret" });
  expect(await within(sheet).findByLabelText("Value")).toHaveFocus();
  await userEvent.click(within(sheet).getByRole("textbox", { name: "Display name" }));
  await router.navigate({ to: "/settings/secrets", search: { addSecret: "NPM token" } });
  await waitFor(() =>
    expect(screen.getByRole("textbox", { name: "Display name" })).toHaveValue("NPM token"),
  );
  await waitFor(() => expect(screen.getByLabelText("Value")).toHaveFocus());
  expect(screen.getByRole("form", { name: "Add secret" })).toHaveTextContent("Key npm-token");
});

test("after principal_updated, the used-by peek shows the agent's new handle", async () => {
  const { state } = world(
    [secret({ usedBy: { kits: [], profiles: [], agents: [{ handle: "lead", archived: false }] } })],
    {
      "GET /api/principals": () => json({ principals: [principal(refFor("lead"), "lead")] }),
    },
  );
  renderApp("/settings/secrets", alice);
  const region = await section();
  const r = await waitFor(() => row(region, "github-token"));
  await userEvent.click(within(r).getByRole("button", { name: /1 agent/ }));
  const peek = await screen.findByRole("dialog", { name: "Used by GitHub token" });
  expect(await within(peek).findByRole("link", { name: "@lead" })).toBeInTheDocument();
  state.secrets = [
    secret({
      usedBy: { kits: [], profiles: [], agents: [{ handle: "builder", archived: false }] },
    }),
  ];
  act(() =>
    pushFrame({
      type: "principal_updated",
      principal: { ...principal(refFor("lead"), "builder"), kind: "agent" },
    }),
  );
  expect(await screen.findByRole("link", { name: "@builder" })).toHaveAttribute(
    "href",
    expect.stringContaining(refFor("lead")),
  );
});

test("the delete dialog follows the list: it counts the current users and closes when the secret is gone", async () => {
  const { state } = world([secret({ usedBy: { kits: [], profiles: [], agents: agents(2) } })]);
  const { queryClient } = renderApp("/settings/secrets", alice);
  const region = await section();
  const r = await waitFor(() => row(region, "github-token"));
  await userEvent.click(within(r).getByRole("button", { name: "Delete…" }));
  const dialog = await screen.findByRole("alertdialog", { name: "Delete GitHub token?" });
  expect(dialog).toHaveTextContent("2 agents restart");
  state.secrets = [secret({ usedBy: { kits: [], profiles: [], agents: agents(3) } })];
  await act(() => queryClient.invalidateQueries({ queryKey: ["secrets"] }));
  await waitFor(() =>
    expect(screen.getByRole("alertdialog")).toHaveTextContent("3 agents restart"),
  );
  state.secrets = [];
  await act(() => queryClient.invalidateQueries({ queryKey: ["secrets"] }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
});

const held = (qc: { getMutationCache(): { getAll(): { state: unknown; options: unknown }[] } }) =>
  JSON.stringify(
    qc
      .getMutationCache()
      .getAll()
      .map((m) => ({ options: m.options, state: m.state })),
  );

test.each([
  ["added", 201],
  ["refused by the server", 500],
])("a value that was %s is nowhere in the mutation cache afterwards", async (_n, status) => {
  world([], {
    "POST /api/secrets": () =>
      status === 201
        ? json({ secret: secret() }, 201)
        : json({ error: { code: "internal", message: "Couldn't add it." } }, 500),
  });
  const { queryClient } = renderApp("/settings/secrets", alice);
  const region = await section();
  await userEvent.click(await within(region).findByRole("button", { name: "Add secret" }));
  const form = await screen.findByRole("form", { name: "Add secret" });
  await userEvent.type(within(form).getByLabelText("Display name"), "Token");
  await userEvent.type(within(form).getByLabelText("Value"), "plaintext-9f2c{Enter}");
  if (status === 201) await within(region).findByText("Added GitHub token.");
  else expect(await within(form).findByText("Couldn't add it.")).toBeInTheDocument();
  await waitFor(() => expect(queryClient.getMutationCache().getAll()).toHaveLength(0));
  expect(held(queryClient)).not.toContain("plaintext-9f2c");
});

test("a replaced value is nowhere in the mutation cache afterwards", async () => {
  world([secret()], { "PUT /api/secrets/github-token/value": () => json({ secret: secret() }) });
  const { queryClient } = renderApp("/settings/secrets", alice);
  const region = await section();
  const r = await waitFor(() => row(region, "github-token"));
  await userEvent.click(within(r).getByRole("button", { name: "Replace value" }));
  const value = await screen.findByLabelText("New value");
  await userEvent.type(value, "plaintext-9f2c{Enter}");
  await waitFor(() => expect(screen.queryByLabelText("New value")).not.toBeInTheDocument());
  await waitFor(() => expect(queryClient.getMutationCache().getAll()).toHaveLength(0));
  expect(held(queryClient)).not.toContain("plaintext-9f2c");
});
