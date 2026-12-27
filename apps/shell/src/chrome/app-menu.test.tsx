import { SHELL_CONTRACT_VERSION } from "@brownie/shared";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { captureInstallPrompt } from "~/lib/install-prompt.ts";
import { THEME_KEY } from "~/lib/theme.ts";
import {
  frameOf,
  fromFrame,
  msg,
  post,
  resetDb,
  setPhone,
  setupPushShell,
  setupShell,
  workspace,
} from "~/test-shell.tsx";
import { APP_VERSION } from "~/version.ts";

const A = workspace("a.example", 0);
const B = workspace("b.example", 1);

let stopCapture: (() => void) | null = null;
beforeEach(async () => {
  await resetDb();
  localStorage.clear();
  document.documentElement.dataset.theme = "light";
});
afterEach(() => {
  stopCapture?.();
  stopCapture = null;
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  vi.restoreAllMocks();
});

const ready = (w: typeof A) =>
  post(msg("ready", { contract: { version: 1, min: 1 } }), fromFrame(w));

async function openAppMenu() {
  await userEvent.setup().click(screen.getByRole("button", { name: "App settings" }));
  return screen.findByRole("menu");
}

/** A `beforeinstallprompt` as Chromium fires it, captured the way main.tsx captures it. */
function offerInstall() {
  stopCapture = captureInstallPrompt();
  const prompt = vi.fn(async () => ({ outcome: "accepted" }));
  act(() => {
    window.dispatchEvent(
      Object.assign(new Event("beforeinstallprompt", { cancelable: true }), { prompt }),
    );
  });
  return prompt;
}

describe("the app menu on the rail", () => {
  test("Notifications first, Theme as a radio group, About with the versions", async () => {
    await setupShell("/w/a.example/", [A]);
    const menu = within(await openAppMenu());
    expect(menu.getByText("Theme")).toBeInTheDocument();
    expect(menu.getAllByRole("menuitemradio").map((r) => r.textContent)).toEqual([
      "System",
      "Light",
      "Dark",
    ]);
    expect(menu.getByRole("menuitemradio", { name: "System" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    // A browser that can't notify (jsdom) still has the item, with no state beside it: the sheet says why.
    expect(menu.getByRole("menuitem", { name: "Notifications" })).toBeInTheDocument();
    // No prompt was offered: no Install app.
    expect(menu.queryByRole("menuitem", { name: /Install app/ })).toBeNull();
    const about = menu.getByRole("menuitem", { name: /About/ });
    expect(about).toHaveTextContent(`Brownie app ${APP_VERSION} · contract 1`);
    expect(SHELL_CONTRACT_VERSION).toBe(1);
    expect(about).toHaveAttribute("href", "https://runbrownie.com/");
    expect(about).toHaveAttribute("target", "_blank");
    expect(about.getAttribute("rel")).toContain("noopener");
  });

  test("choosing Dark sets the theme on the document and every frame", async () => {
    await setupShell("/w/a.example/", [A, B]);
    ready(A);
    // B is live too (opened, then left): both frames have booted.
    await act(async () => {});
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Team b\.example/ }));
    ready(B);
    const posts = [A, B].map((w) => vi.spyOn(frameOf(w).contentWindow as Window, "postMessage"));
    await user.click(within(await openAppMenu()).getByRole("menuitemradio", { name: "Dark" }));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem(THEME_KEY)).toBe("dark");
    for (const spy of posts)
      await waitFor(() =>
        expect(spy).toHaveBeenCalledWith(
          expect.objectContaining({ type: "shell-state", theme: "dark" }),
          expect.any(String),
        ),
      );
    expect(
      within(await openAppMenu()).getByRole("menuitemradio", { name: "Dark" }),
    ).toHaveAttribute("aria-checked", "true");
  });

  test("Install app is there only when the browser offered it, and shows its prompt", async () => {
    await setupShell("/w/a.example/", [A]);
    const prompt = offerInstall();
    const user = userEvent.setup();
    await user.click(within(await openAppMenu()).getByRole("menuitem", { name: "Install app" }));
    expect(prompt).toHaveBeenCalledOnce();
    expect(within(await openAppMenu()).queryByRole("menuitem", { name: "Install app" })).toBeNull();
  });
});

describe("the app menu in the phone switcher's footer", () => {
  async function openDrawer() {
    setPhone(true);
    await setupShell("/w/a.example/", [A, B]);
    ready(A);
    post(msg("open-switcher"), fromFrame(A));
    return within(await screen.findByRole("dialog", { name: "Workspaces" }));
  }

  test("Add a server, then Theme as three radios in a 48px row, then About", async () => {
    const d = await openDrawer();
    const group = d.getByRole("radiogroup", { name: "Theme" });
    expect(
      within(group)
        .getAllByRole("radio")
        .map((r) => r.getAttribute("aria-label") ?? r.closest("label")?.textContent),
    ).toEqual(["System", "Light", "Dark"]);
    expect(within(group).getByRole("radio", { name: "System" })).toBeChecked();
    expect(group.className).toContain("min-h-12");
    expect(d.queryByRole("button", { name: "Install app" })).toBeNull();
    const about = d.getByRole("link", { name: /About/ });
    expect(about).toHaveTextContent(`Brownie app ${APP_VERSION} · contract 1`);
    // Add a server comes first.
    const add = d.getByRole("link", { name: "Add a server" });
    expect(add.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Notifications is the row between them.
    const notifications = d.getByRole("button", { name: "Notifications" });
    expect(
      add.compareDocumentPosition(notifications) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      notifications.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(notifications.className).toContain("min-h-12");
  });

  test("choosing Light there applies it", async () => {
    document.documentElement.dataset.theme = "dark";
    const d = await openDrawer();
    await userEvent.setup().click(d.getByRole("radio", { name: "Light" }));
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem(THEME_KEY)).toBe("light");
    expect(d.getByRole("radio", { name: "Light" })).toBeChecked();
  });

  test("Install app is a row when the browser offered it", async () => {
    const d = await openDrawer();
    const prompt = offerInstall();
    await userEvent.setup().click(await d.findByRole("button", { name: "Install app" }));
    expect(prompt).toHaveBeenCalledOnce();
  });
});

describe("the Notifications item shows the device's state and opens the sheet", () => {
  let undo: (() => void) | null = null;
  afterEach(() => {
    undo?.();
    undo = null;
  });
  const IOS_SAFARI =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1";

  async function shell() {
    const mounted = await setupPushShell("/w/a.example/", [
      { ...A, token: "tok-a" },
      { ...B, token: "tok-b" },
    ]);
    undo = mounted.undo;
    return mounted;
  }

  test("Off, then On once the device is on, and it opens the sheet", async () => {
    const { value } = await shell();
    const user = userEvent.setup();
    expect(
      within(await openAppMenu()).getByRole("menuitem", { name: "Notifications Off" }),
    ).toBeVisible();
    await user.click(screen.getByRole("menuitem", { name: "Notifications Off" }));
    const sheet = within(await screen.findByRole("dialog", { name: "Notifications" }));
    expect(value().state.notificationsOpen).toBe(true);
    await user.click(sheet.getByRole("switch", { name: "Notify on this device" }));
    await waitFor(() => expect(value().state.device).toBe("on"));
    await user.click(sheet.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(value().state.notificationsOpen).toBe(false));
    expect(
      within(await openAppMenu()).getByRole("menuitem", { name: "Notifications On" }),
    ).toBeVisible();
  });

  test("Blocked when the browser says no", async () => {
    const { browser } = await shell();
    browser.state.permission = "denied";
    window.dispatchEvent(new Event("focus"));
    await waitFor(async () =>
      expect(
        within(await openAppMenu()).getByRole("menuitem", { name: "Notifications Blocked" }),
      ).toBeVisible(),
    );
  });

  test("Install first on iOS in the browser", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(IOS_SAFARI);
    await shell();
    expect(
      within(await openAppMenu()).getByRole("menuitem", { name: "Notifications Install first" }),
    ).toBeVisible();
  });

  test("on a phone the footer row shows the state and replaces the switcher with the sheet", async () => {
    setPhone(true);
    const { value } = await shell();
    ready(A);
    post(msg("open-switcher"), fromFrame(A));
    const d = within(await screen.findByRole("dialog", { name: "Workspaces" }));
    await userEvent.setup().click(d.getByRole("button", { name: "Notifications Off" }));
    expect(await screen.findByRole("dialog", { name: "Notifications" })).toBeVisible();
    expect(value().state.switcherOpen).toBe(false);
  });
});
