import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { setEmbeddedController } from "@/lib/embedded";
import { clearToasts } from "@/test/clear-toasts";
import { discovery } from "@/test/fake-shell";
import { json, mockApi } from "@/test/mock-api";
import { alice, renderApp } from "@/test/render-app";
import { embedShell } from "@/test/render-embedded";
import { armAppStep } from "./app-step";

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: () => ({ close() {}, status: () => "open", send: () => true }),
}));

const MINTED = "https://web.runbrownie.com/add?server=mindmount.example#code=one-time";
const TROUBLE = "Couldn't open the Brownie app. Try again.";

/** The tab `window.open` hands back: what the page does to it is what the user ends up with. */
function fakeTab() {
  return {
    opener: "the server's window" as unknown,
    close: vi.fn(),
    location: { replace: vi.fn() },
  };
}

let api: ReturnType<typeof mockApi>;
let tab: ReturnType<typeof fakeTab>;
let open: ReturnType<typeof vi.fn>;

beforeEach(() => {
  tab = fakeTab();
  open = vi.fn(() => tab);
  vi.stubGlobal("open", open);
  api = mockApi({
    "GET /api/shell": () => json(discovery),
    "POST /api/shell/codes": () =>
      json({ url: MINTED, expiresAt: "2026-12-16T10:02:00.000Z" }, 201),
  });
});
afterEach(async () => {
  setEmbeddedController(null);
  await clearToasts();
});

async function renderStep() {
  armAppStep();
  const view = renderApp("/sign-up/app", alice);
  await screen.findByRole("heading", { level: 1, name: "You're in." });
  return view;
}

test("the step offers the app and the browser, in the design's words", async () => {
  await renderStep();
  expect(
    await screen.findByText(
      "Open mindmount in the Brownie app to have all your servers in one place, with notifications on your phone.",
    ),
  ).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Open in the Brownie app" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Continue in the browser" })).toBeInTheDocument();
  expect(
    screen.getByText("You can add it to the app later from your account menu."),
  ).toBeInTheDocument();
});

test("a server with the default name says this server, not Brownie in the Brownie app", async () => {
  api = mockApi({
    "GET /api/shell": () => json({ ...discovery, team: { ...discovery.team, name: "Brownie" } }),
  });
  await renderStep();
  expect(
    await screen.findByText(
      "Open this server in the Brownie app to have all your servers in one place, with notifications on your phone.",
    ),
  ).toBeInTheDocument();
});

test("Open in the Brownie app opens a tab in the click and sends it to the minted link", async () => {
  await renderStep();
  await userEvent.click(screen.getByRole("button", { name: "Open in the Brownie app" }));
  expect(open).toHaveBeenCalledWith("about:blank", "_blank");
  await waitFor(() => expect(tab.location.replace).toHaveBeenCalledWith(MINTED));
  expect(tab.location.replace.mock.calls[0]?.[0]).toMatch(/#code=.+$/);
  expect(tab.opener).toBeNull();
  expect(tab.close).not.toHaveBeenCalled();
});

test("the tab is opened before the link is minted, so a popup blocker allows it", async () => {
  let release: () => void = () => {};
  api.on(
    "POST /api/shell/codes",
    () =>
      new Promise<Response>((resolve) => {
        release = () => resolve(json({ url: MINTED, expiresAt: "x" }, 201));
      }),
  );
  await renderStep();
  await userEvent.click(screen.getByRole("button", { name: "Open in the Brownie app" }));
  expect(open).toHaveBeenCalledTimes(1);
  expect(tab.location.replace).not.toHaveBeenCalled();
  release();
  await waitFor(() => expect(tab.location.replace).toHaveBeenCalled());
});

test("a failed mint closes the blank tab and says so", async () => {
  api.on("POST /api/shell/codes", () => json({ error: { code: "boom", message: "boom" } }, 500));
  await renderStep();
  await userEvent.click(screen.getByRole("button", { name: "Open in the Brownie app" }));
  expect(await screen.findByText(TROUBLE)).toBeInTheDocument();
  expect(tab.close).toHaveBeenCalled();
  expect(tab.location.replace).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Open in the Brownie app" })).toBeEnabled();
});

test("a blocked pop-up mints nothing and says so", async () => {
  open.mockReturnValue(null);
  await renderStep();
  await userEvent.click(screen.getByRole("button", { name: "Open in the Brownie app" }));
  expect(await screen.findByText(TROUBLE)).toBeInTheDocument();
  expect(api.calls.some((c) => c.url === "/api/shell/codes")).toBe(false);
});

test("a minted link that is not a web address is never opened", async () => {
  api.on("POST /api/shell/codes", () => json({ url: "javascript:alert(1)", expiresAt: "x" }, 201));
  await renderStep();
  await userEvent.click(screen.getByRole("button", { name: "Open in the Brownie app" }));
  expect(await screen.findByText(TROUBLE)).toBeInTheDocument();
  expect(tab.location.replace).not.toHaveBeenCalled();
  expect(tab.close).toHaveBeenCalled();
});

test("Continue in the browser goes on to the app, and the step does not come back", async () => {
  const { router } = await renderStep();
  await userEvent.click(screen.getByRole("button", { name: "Continue in the browser" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/inbox"));
  expect(open).not.toHaveBeenCalled();
  await router.navigate({ to: "/sign-up/app" });
  await waitFor(() => expect(router.state.location.pathname).not.toBe("/sign-up/app"));
});

test("the step is only for a sign-up that just happened", async () => {
  const { router } = renderApp("/sign-up/app", alice);
  await waitFor(() => expect(router.state.location.pathname).toBe("/inbox"));
  expect(screen.queryByRole("heading", { name: "You're in." })).toBeNull();
});

test("a page framed by the app never shows the step", async () => {
  embedShell();
  armAppStep();
  const { router } = renderApp("/sign-up/app", alice);
  await waitFor(() => expect(router.state.location.pathname).toBe("/inbox"));
  expect(screen.queryByRole("heading", { name: "You're in." })).toBeNull();
});
