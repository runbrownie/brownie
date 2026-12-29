import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  discovery,
  frameOf,
  fromFrame,
  msg,
  post,
  resetDb,
  setupShell,
  workspace,
} from "~/test-shell.tsx";

beforeEach(resetDb);

const A = workspace("a.example", 0);

describe("state panels", () => {
  test("Unreachable offers Try again and Open in its own tab", async () => {
    // The unreachable panel needs a failed recheck; the setup's default discovery fails.
    const { value } = await setupShell("/w/a.example/", [A]);
    await act(async () => {
      await value().actions.recheck("a.example");
    });
    expect(screen.getByRole("heading", { name: "Can't reach Team a.example." })).toBeVisible();
    expect(screen.getByText(/a\.example didn't answer\. Your other workspaces/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
    const link = screen.getByRole("link", { name: "Open in its own tab" });
    expect(link).toHaveAttribute("href", "https://a.example");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
  });

  test("Try again that finds the server reloads the frame and lifts the panel", async () => {
    let up = false;
    const { value } = await setupShell("/w/a.example/", [A], async () =>
      up ? { kind: "ok", info: discovery("a.example") } : { kind: "unreachable" },
    );
    await act(async () => {
      await value().actions.recheck("a.example");
    });
    const before = frameOf(A);
    up = true;
    await act(async () => screen.getByRole("button", { name: "Try again" }).click());
    await waitFor(() => expect(screen.queryByRole("heading", { name: /Can't reach/ })).toBeNull());
    expect(value().state.status["a.example"]).toBe("loading");
    expect(frameOf(A)).not.toBe(before);
  });

  test("Too old names the server's version", async () => {
    const { value } = await setupShell(
      "/w/a.example/",
      [workspace("a.example", 0, { contract: { version: 0, min: 0 } })],
      async () => ({
        kind: "ok",
        info: discovery("a.example", {
          contract: { version: 0, min: 0 } as never,
          server: { version: "0.0.3" },
        }),
      }),
    );
    expect(value().state.status["a.example"]).toBe("too-old");
    await waitFor(() => expect(screen.getByText(/runs Brownie 0\.0\.3/)).toBeVisible());
    expect(screen.getByText("Update this server to use it in the app")).toBeVisible();
    expect(screen.getByRole("link", { name: "Open in its own tab" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Check again" })).toBeVisible();
  });

  test("Too old without a version says a version of Brownie older than the app supports", async () => {
    const { value } = await setupShell(
      "/w/a.example/",
      [workspace("a.example", 0, { contract: { version: 0, min: 0 } })],
      () => new Promise<never>(() => {}), // the version is never learned
    );
    expect(value().state.status["a.example"]).toBe("too-old");
    expect(
      screen.getByText(
        "Team a.example runs a version of Brownie older than this app supports. An admin can update it. Until then it works in its own tab.",
      ),
    ).toBeVisible();
  });

  test("the first line is plain 15px text, the second 13px muted, both balanced", async () => {
    const { value } = await setupShell("/w/a.example/", [A]);
    await act(async () => {
      await value().actions.recheck("a.example");
    });
    const line = screen.getByRole("heading", { name: "Can't reach Team a.example." });
    expect(line).toHaveClass("text-[0.9375rem]", "font-semibold", "text-balance");
    expect(line).not.toHaveClass("font-heading");
    expect(line.nextElementSibling).toHaveClass(
      "text-[0.8125rem]",
      "text-muted-foreground",
      "text-balance",
    );
  });

  test("Try again reads Trying… while it runs, busy but never disabled or faded", async () => {
    let release: () => void = () => {};
    let hold = false;
    const { value } = await setupShell("/w/a.example/", [A], async () => {
      if (hold) await new Promise<void>((r) => (release = r));
      return { kind: "unreachable" };
    });
    await act(async () => {
      await value().actions.recheck("a.example");
    });
    hold = true;
    await act(async () => screen.getByRole("button", { name: "Try again" }).click());
    const during = await screen.findByRole("button", { name: /Trying…/ });
    expect(during).toHaveAttribute("aria-busy", "true");
    expect(during).toHaveAttribute("aria-disabled", "true");
    expect(during).not.toBeDisabled();
    expect(during.className).not.toMatch(/opacity/);
    await act(async () => release());
    expect(await screen.findByRole("button", { name: "Try again" })).toBeVisible();
  });

  test("Not allowed says what an admin can do", async () => {
    const { value } = await setupShell("/w/a.example/", [A], async () => ({
      kind: "ok",
      info: discovery("a.example", { allowed: false }),
    }));
    await act(async () => {
      await value().actions.recheck("a.example");
    });
    expect(screen.getByText("Team a.example doesn't allow this app")).toBeVisible();
    expect(
      screen.getByText("An admin can allow web.runbrownie.com in the server's configuration."),
    ).toBeVisible();
  });

  test("Needs a newer app offers Reload", async () => {
    await setupShell("/w/a.example/", [
      workspace("a.example", 0, { contract: { version: 9, min: 9 } }),
    ]);
    expect(screen.getByText("This server needs a newer app")).toBeVisible();
    expect(screen.getByRole("button", { name: "Reload" })).toBeVisible();
  });

  test("offline says so", async () => {
    const { value } = await setupShell("/w/a.example/", [A]);
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false });
    try {
      await act(async () => {
        await value().actions.recheck("a.example");
        window.dispatchEvent(new Event("offline"));
      });
      expect(screen.getByText("You're offline.")).toBeVisible();
    } finally {
      Reflect.deleteProperty(navigator, "onLine");
    }
  });

  test("a state panel is announced as an alert", async () => {
    const { value } = await setupShell("/w/a.example/", [A]);
    await act(async () => {
      await value().actions.recheck("a.example");
    });
    const alert = screen.getByRole("alert");
    expect(
      within(alert).getByRole("heading", { name: "Can't reach Team a.example." }),
    ).toBeVisible();
  });

  test("the loading mark's live region is always there; only its text changes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await setupShell("/w/a.example/", [A]);
      const region = screen.getByRole("status");
      expect(region).toHaveTextContent("");
      await act(() => vi.advanceTimersByTimeAsync(300));
      expect(screen.getByRole("status")).toBe(region);
      expect(region).toHaveTextContent("Loading");
    } finally {
      vi.useRealTimers();
    }
  });

  test("a pending add shows the loading mark while its frame loads", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { value } = await setupShell("/w/b.example/", [workspace("b.example", 1)]);
      await act(() =>
        value().actions.add({
          ok: true,
          host: "a.example",
          origin: "https://a.example",
          info: discovery("a.example"),
          v: 1,
        }),
      );
      expect(value().state.status["a.example"]).toBe("pending-add");
      const frame = within(frameOf(A).parentElement as HTMLElement);
      await act(() => vi.advanceTimersByTimeAsync(299));
      expect(frame.queryByText("Loading…")).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(frame.getByText("Loading…")).toBeInTheDocument();
      // The Brownie loading mark, not a generic spinner.
      const mark = (frameOf(A).parentElement as HTMLElement).querySelector("svg");
      expect(mark).toHaveClass("size-8");
      expect(mark).not.toHaveAttribute("role", "status");
    } finally {
      vi.useRealTimers();
    }
  });

  test("a loading or ready workspace has no panel", async () => {
    const { value } = await setupShell("/w/a.example/", [A]);
    expect(screen.queryByRole("heading")).toBeNull();
    post(msg("ready", { contract: { version: 1, min: 1 } }), fromFrame(A));
    post(msg("signed-in", { token: "t" }), fromFrame(A));
    await waitFor(() => expect(value().state.status["a.example"]).toBe("ready"));
    expect(screen.queryByRole("heading")).toBeNull();
  });

  test("Unreachable has a ⋯ with the workspace menu, and Remove asks first", async () => {
    const { value, store } = await setupShell("/w/a.example/", [A, workspace("b.example", 1)]);
    await act(async () => {
      await value().actions.recheck("a.example");
    });
    const panel = screen.getByRole("alert");
    const user = userEvent.setup();
    await user.click(within(panel).getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Remove Team a.example…" }));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
    expect((await store.list()).map((w) => w.host)).toContain("a.example");
    await user.click(screen.getByRole("button", { name: "Remove Team a.example" }));
    await waitFor(async () =>
      expect((await store.list()).map((w) => w.host)).not.toContain("a.example"),
    );
  });

  test("a pending add's unreachable panel has no ⋯", async () => {
    const { value } = await setupShell("/w/b.example/", [workspace("b.example", 1)]);
    await act(() =>
      value().actions.add({
        ok: true,
        host: "a.example",
        origin: "https://a.example",
        info: discovery("a.example"),
        v: 1,
      }),
    );
    await act(async () => {
      await value().actions.recheck("a.example");
    });
    expect(screen.getByRole("heading", { name: "Can't reach Team a.example." })).toBeVisible();
    expect(screen.queryByRole("button", { name: "More actions" })).toBeNull();
  });
});
