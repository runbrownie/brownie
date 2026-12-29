import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { openStore, type Store } from "~/lib/store.ts";
import { WorkspacesContext, type WorkspacesContextValue } from "~/workspaces/provider.tsx";
import { AddForm } from "./add-form.tsx";
import { FirstRun } from "./first-run.tsx";

const info = (over: Record<string, unknown> = {}) => ({
  contract: { version: 1, min: 1 },
  server: { version: "1.4.0" },
  origin: "https://a.example",
  team: { name: "Team A", iconUrl: null, maskableIconUrl: null },
  push: { key: "k" },
  allowed: true,
  apps: { origins: [] },
  ...over,
});

/** The form reads only the store from the workspaces context; the rest is inert. */
const workspaces = (store: Store): WorkspacesContextValue => ({
  state: {
    workspaces: [],
    pending: null,
    current: null,
    live: [],
    status: {},
    unread: {},
    titles: {},
    waitingForPopup: {},
    popupBlocked: {},
    serverVersion: {},
    reloads: {},
    switcherOpen: false,
    notificationsOpen: false,
    addToHomeOpen: false,
    device: "off",
    notifyDevice: false,
    push: {},
  },
  actions: {
    open: () => {},
    add: async () => {},
    cancelPending: () => {},
    remove: async () => {},
    signOut: async () => {},
    move: async () => {},
    setMuted: async () => {},
    reload: () => {},
    recheck: async () => "loading",
    retryPopup: () => {},
    cancelPopup: () => {},
    setSwitcherOpen: () => {},
    setNotificationsOpen: () => {},
    setAddToHomeOpen: () => {},
    notifications: {
      prepare: async () => {},
      turnOn: async () => ({}),
      setDevice: async () => ({}),
      sendTest: async () => "error",
    },
    setPolledUnread: () => {},
    markSignedOut: async () => {},
  },
  meta: {
    shellOrigin: "https://web.runbrownie.com",
    store,
    fetch: async () => {
      throw new TypeError("Failed to fetch");
    },
  },
});

/** The network is the one boundary faked: the real checks, discovery and store run. */
function serving(body: unknown) {
  const fetchMock = vi.fn<typeof fetch>(async () => {
    if (body === "down") throw new TypeError("Failed to fetch");
    return Response.json(body);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function setup(
  ui: (p: { onAdded: () => void }) => React.ReactElement,
  { strict = false } = {},
) {
  const store = await openStore();
  const onAdded = vi.fn();
  const tree = <WorkspacesContext value={workspaces(store)}>{ui({ onAdded })}</WorkspacesContext>;
  render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  return { onAdded, store, user: userEvent.setup() };
}

/** A fetch that answers only when the test releases it. */
function pending() {
  let release: () => void = () => {};
  const fetchMock = vi.fn<typeof fetch>(
    () => new Promise<Response>((r) => (release = () => r(Response.json(info())))),
  );
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, release: () => release() };
}

const UNREACHABLE = "Can't reach a.example. Check the address, and that the server is running.";

const form = (onAdded: () => void, over: Partial<Parameters<typeof AddForm>[0]> = {}) => (
  <AddForm onAdded={onAdded} onOpenExisting={() => {}} {...over} />
);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AddForm", () => {
  test("a failed check announces its sentence on the note line, keeps the field and focuses it", async () => {
    serving("down");
    const { onAdded, user } = await setup(({ onAdded }) => form(onAdded));
    const field = screen.getByLabelText("Server address");
    await user.type(field, "a.example");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(UNREACHABLE);
    expect(field).toHaveAccessibleDescription(UNREACHABLE);
    expect(field).toHaveValue("a.example");
    expect(document.activeElement).toBe(field);
    expect(onAdded).not.toHaveBeenCalled();
  });

  test("the same failure twice is announced twice", async () => {
    serving("down");
    const { user } = await setup(({ onAdded }) => form(onAdded));
    await user.type(screen.getByLabelText("Server address"), "a.example");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const first = await screen.findByRole("alert");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    // A new alert, not the old one left in place: a screen reader announces an alert as it appears.
    await waitFor(() => expect(screen.getByRole("alert")).not.toBe(first));
    expect(screen.getByRole("alert")).toHaveTextContent(UNREACHABLE);
  });

  test("Try again keeps focus in the form", async () => {
    serving("down");
    const { user } = await setup(({ onAdded }) => form(onAdded));
    const field = screen.getByLabelText("Server address");
    await user.type(field, "a.example");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    expect(document.activeElement).toBe(field);
    expect(await screen.findByRole("alert")).toHaveTextContent(UNREACHABLE);
    expect(document.activeElement).toBe(field);
  });

  test("storage that can't be read is its own failure", async () => {
    serving(info());
    const { onAdded, store, user } = await setup(({ onAdded }) => form(onAdded));
    // IndexedDB failing (a private window, a full disk) is the boundary faked here.
    vi.spyOn(store, "get").mockRejectedValue(new DOMException("blocked", "UnknownError"));
    await user.type(screen.getByLabelText("Server address"), "a.example");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Can't open this app's storage. Reload and try again.",
    );
    expect(screen.getByRole("button", { name: "Continue" })).not.toHaveAttribute("aria-disabled");
    expect(onAdded).not.toHaveBeenCalled();
  });

  test("a passing server whose record won't store is the storage failure", async () => {
    serving(info());
    const onAdded = vi.fn(async () => {
      throw new DOMException("full", "QuotaExceededError");
    });
    const { user } = await setup(() => form(onAdded));
    await user.type(screen.getByLabelText("Server address"), "a.example");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Can't open this app's storage. Reload and try again.",
    );
    expect(onAdded).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Continue" })).not.toHaveAttribute("aria-disabled");
  });

  test("the form stays busy until the add settles", async () => {
    serving(info());
    let settle: () => void = () => {};
    const onAdded = vi.fn(() => new Promise<void>((r) => (settle = r)));
    const { user } = await setup(() => form(onAdded));
    await user.type(screen.getByLabelText("Server address"), "a.example");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(onAdded).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Checking…" })).toHaveAttribute("aria-busy", "true");
    settle();
    expect(await screen.findByRole("button", { name: "Continue" })).not.toHaveAttribute(
      "aria-busy",
    );
  });

  test("not allowed offers Open host in its own tab", async () => {
    serving(info({ allowed: false }));
    const { user } = await setup(({ onAdded }) => form(onAdded));
    await user.type(screen.getByLabelText("Server address"), "a.example");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const link = await screen.findByRole("link", { name: "Open a.example" });
    expect(link).toHaveAttribute("href", "https://a.example");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "a.example doesn't allow this app. An admin can allow web.runbrownie.com in the server's configuration.",
    );
    // The way on is the link, so focus goes there.
    expect(document.activeElement).toBe(link);
  });

  test("Use https://host rewrites the field without submitting", async () => {
    const fetchMock = serving(info());
    const { onAdded, user } = await setup(({ onAdded }) => form(onAdded));
    await user.type(screen.getByLabelText("Server address"), "http://a.example");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The app connects over https only.");
    await user.click(screen.getByRole("button", { name: "Use https://a.example" }));
    const field = screen.getByLabelText("Server address");
    expect(field).toHaveValue("https://a.example");
    // The button is gone, so focus goes back to the field rather than to the page.
    expect(document.activeElement).toBe(field);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(field).toHaveAccessibleDescription("We'll connect over https.");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
  });

  test("a passing server calls onAdded with the checked result", async () => {
    serving(info());
    const { onAdded, user } = await setup(({ onAdded }) => form(onAdded));
    await user.type(screen.getByLabelText("Server address"), "a.example");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() =>
      expect(onAdded).toHaveBeenCalledWith(expect.objectContaining({ host: "a.example", v: 1 })),
    );
  });

  test("a ?server= link loads no frame and runs no discovery before Continue", async () => {
    const fetchMock = serving(info());
    const { onAdded } = await setup(
      ({ onAdded }) => form(onAdded, { initialServer: "a.example" }),
      { strict: true },
    );
    expect(screen.getByLabelText("Server address")).toHaveValue("a.example");
    await new Promise((r) => setTimeout(r, 50));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
    expect(document.querySelector("iframe")).toBeNull();
  });

  test("after Continue the checks run once", async () => {
    const fetchMock = serving(info());
    const { onAdded, user } = await setup(
      ({ onAdded }) => form(onAdded, { initialServer: "a.example" }),
      { strict: true },
    );
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(onAdded).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("a link arrival focuses Continue with a fine pointer, and not otherwise", async () => {
    const match = (fine: boolean) =>
      vi.stubGlobal("matchMedia", (q: string) => ({ matches: fine && q.includes("fine") }));
    match(true);
    serving(info());
    await setup(({ onAdded }) => form(onAdded, { initialServer: "a.example" }));
    expect(screen.getByRole("button", { name: "Continue" })).toHaveFocus();
    cleanup();
    match(false);
    await setup(({ onAdded }) => form(onAdded, { initialServer: "a.example" }));
    expect(screen.getByRole("button", { name: "Continue" })).not.toHaveFocus();
    expect(screen.getByLabelText("Server address")).not.toHaveFocus();
  });

  test("while the checks run the field is read-only and Continue keeps focus but refuses a repeat", async () => {
    const { fetchMock, release } = pending();
    const { onAdded, user } = await setup(({ onAdded }) => form(onAdded));
    await user.type(screen.getByLabelText("Server address"), "a.example");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const button = screen.getByRole("button", { name: "Checking…" });
    expect(screen.getByLabelText("Server address")).toHaveAttribute("readonly");
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(document.activeElement).toBe(button);
    await user.click(button);
    await user.keyboard("{Enter}");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    release();
    await waitFor(() => expect(onAdded).toHaveBeenCalledTimes(1));
  });
});

describe("FirstRun", () => {
  test("shows the heading and the address field, with no Cancel", async () => {
    await setup(({ onAdded }) => <FirstRun onAdded={onAdded} onOpenExisting={() => {}} />);
    expect(screen.getByRole("heading", { name: "Add your Brownie server" })).toBeVisible();
    expect(screen.getByLabelText("Server address")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });
});
