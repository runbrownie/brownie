import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { expect, test } from "vitest";
import { json, mockApi } from "@/test/mock-api";
import { renderInRouter } from "@/test/render-in-router";
import { runnerDetail } from "@/test/session-fixtures";
import { RunnerPageView } from "./runner-page";

const OLD_KEY = "ssh-ed25519 AAAAOLDKEY brownie-gpu-box";
const NEW_KEY = "ssh-ed25519 AAAANEWKEY brownie-gpu-box";
const PINNED = "ssh-ed25519 SHA256:pinnedPinned";
const base = runnerDetail().connection;

/** Added and never connected: no host key pinned. */
const fresh = () =>
  runnerDetail({
    status: "unavailable",
    reason: "Not connected",
    connection: { ...base, publicKey: OLD_KEY, hostKey: undefined },
  });
/** Connected: its Connection check passed. */
const connected = () =>
  runnerDetail({
    status: "unavailable",
    reason: "SSH runners can't run agents yet",
    lastCheckedAt: "2026-12-20T10:00:00.000Z",
    checks: [{ id: "connection", name: "Connection", status: "ok", title: "Connection" }],
    connection: { ...base, publicKey: OLD_KEY, hostKey: PINNED },
  });
/** Given a new key: the host key stays pinned, the connection is dropped. */
const rekeyed = () =>
  runnerDetail({
    status: "unavailable",
    reason: "Not connected",
    connection: { ...base, publicKey: NEW_KEY, hostKey: PINNED },
  });

/** The innermost element reading `text`: runner names are their own nowrap spans, so the words are split across nodes. */
const reading = (text: string) => (_: string, el: Element | null) =>
  el !== null && el.textContent === text && ![...el.children].some((c) => c.textContent === text);
const REFUSED_TEXT = "gpu-box refused the key. Check it's in authorized_keys for ubuntu.";

const OFFERED = { type: "ssh-ed25519", sha256: "SHA256:offeredOffered" };
const REFUSED = "gpu-box refused the key. Check it's in `authorized_keys` for ubuntu.";

test("Connect shows the fingerprint with the command to check it, then Trust and connect", async () => {
  const user = userEvent.setup();
  let trusted = false;
  const api = mockApi({
    "GET /api/runners/gpu-box?": () => json(trusted ? connected() : fresh()),
    "POST /api/runners/gpu-box/host-key": () => json(OFFERED),
    "POST /api/runners/gpu-box/trust": () => {
      trusted = true;
      return json({ state: "ready" });
    },
    "POST /api/runners/gpu-box/check": () => json({ checking: true }, 202),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  expect(await screen.findByText(OLD_KEY)).toBeInTheDocument();
  expect(screen.getByText("1. Add this key to", { exact: false }).textContent).toBe(
    "1. Add this key to ~/.ssh/authorized_keys for ubuntu on gpu-box.",
  );

  // The runner's name never breaks at its hyphen in the step's sentence.
  const step = screen.getByText("1. Add this key to", { exact: false });
  expect(within(step).getByText("gpu-box.")).toHaveAttribute("data-nobreak");
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect(await screen.findByText("SHA256:offeredOffered (ssh-ed25519)")).toBeInTheDocument();
  // The button that was pressed is gone: the key to check takes focus.
  expect(screen.getByText(/To check it, run/).parentElement).toHaveFocus();
  expect(screen.getByText(/To check it, run/).textContent).toBe(
    "To check it, run ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub on gpu-box.",
  );
  // The visible words stay "Copy command"; its name says what it copies.
  expect(screen.getByRole("button", { name: "Copy fingerprint command" })).toHaveTextContent(
    "Copy command",
  );
  // Nothing is trusted until the person says so.
  expect(api.calls.some((c) => c.url.endsWith("/trust"))).toBe(false);

  await user.click(screen.getByRole("button", { name: "Trust and connect" }));
  await waitFor(() =>
    expect(api.calls.find((c) => c.url.endsWith("/trust"))?.body).toEqual({
      sha256: "SHA256:offeredOffered",
    }),
  );
});

test("after Trust and connect, focus moves to Checks", async () => {
  const user = userEvent.setup();
  let trusted = false;
  mockApi({
    "GET /api/runners/gpu-box?": () => json(trusted ? connected() : fresh()),
    "POST /api/runners/gpu-box/host-key": () => json(OFFERED),
    "POST /api/runners/gpu-box/trust": () => {
      trusted = true;
      return json({ state: "ready" });
    },
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  await user.click(await screen.findByRole("button", { name: "Connect" }));
  await user.click(await screen.findByRole("button", { name: "Trust and connect" }));
  const checks = await screen.findByRole("heading", { name: "Checks" });
  await waitFor(() => expect(checks).toHaveFocus());
  expect(screen.queryByRole("heading", { name: "Setup" })).not.toBeInTheDocument();
});

test("Cancel at the fingerprint step trusts nothing", async () => {
  const user = userEvent.setup();
  const api = mockApi({
    "GET /api/runners/gpu-box?": () => json(fresh()),
    "POST /api/runners/gpu-box/host-key": () => json(OFFERED),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  await user.click(await screen.findByRole("button", { name: "Connect" }));
  await user.click(await screen.findByRole("button", { name: "Cancel" }));
  const connect = screen.getByRole("button", { name: "Connect" });
  expect(connect).toHaveFocus();
  expect(screen.queryByText(/SHA256:offeredOffered/)).not.toBeInTheDocument();
  expect(api.calls.filter((c) => c.method === "POST").map((c) => c.url)).toEqual([
    "/api/runners/gpu-box/host-key",
  ]);
});

test("a host that can't be reached says why under Connect, in the server's words", async () => {
  const user = userEvent.setup();
  const message = "Can't reach gpu-box:22. Check the host, the port and any firewall in between.";
  mockApi({
    "GET /api/runners/gpu-box?": () => json(fresh()),
    "POST /api/runners/gpu-box/host-key": () =>
      json({ error: { code: "runner_unreachable", message } }, 502),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  await user.click(await screen.findByRole("button", { name: "Connect" }));
  expect(await screen.findByText(reading(message))).toBeInTheDocument();
  // Setup stays up to try again.
  expect(screen.getByRole("button", { name: "Connect" })).toBeInTheDocument();
});

test("a refused key after Trust and connect shows the connect failure and keeps Setup", async () => {
  const user = userEvent.setup();
  mockApi({
    "GET /api/runners/gpu-box?": () => json(fresh()),
    "POST /api/runners/gpu-box/host-key": () => json(OFFERED),
    "POST /api/runners/gpu-box/trust": () => json({ state: "unreachable", reason: REFUSED }),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  await user.click(await screen.findByRole("button", { name: "Connect" }));
  await user.click(await screen.findByRole("button", { name: "Trust and connect" }));
  expect(await screen.findByText(reading(REFUSED_TEXT))).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Setup" })).toBeInTheDocument();
});

test("New key asks first only when the runner is connected", async () => {
  const user = userEvent.setup();
  let detail = connected();
  const api = mockApi({
    "GET /api/runners/gpu-box?": () => json(detail),
    "POST /api/runners/gpu-box/rekey": () => {
      detail = rekeyed();
      return json({ publicKey: NEW_KEY });
    },
    "GET /api/runners": () => json({ runners: [], defaultRunner: "this-machine-docker" }),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  await user.click(await screen.findByRole("button", { name: "New key" }));
  const dialog = await screen.findByRole("alertdialog", { name: "Make a new key for gpu-box?" });
  expect(dialog).toHaveTextContent(
    "Its running agents stop until you add the new key on gpu-box and connect again.",
  );
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(api.calls.some((c) => c.url.endsWith("/rekey"))).toBe(false);

  await user.click(screen.getByRole("button", { name: "New key" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Make new key" }),
  );
  await waitFor(() => expect(api.calls.some((c) => c.url.endsWith("/rekey"))).toBe(true));

  // Not connected now: the next New key acts at once.
  await screen.findByRole("heading", { name: "Setup" });
  await user.click(screen.getByRole("button", { name: "New key" }));
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  await waitFor(() => expect(api.calls.filter((c) => c.url.endsWith("/rekey"))).toHaveLength(2));
});

test("after a new key, Setup step 1 says to replace the old key and Connect skips the fingerprint step", async () => {
  const user = userEvent.setup();
  let detail = connected();
  const api = mockApi({
    "GET /api/runners/gpu-box?": () => json(detail),
    "POST /api/runners/gpu-box/rekey": () => {
      detail = rekeyed();
      return json({ publicKey: NEW_KEY });
    },
    "POST /api/runners/gpu-box/connect": () => {
      detail = connected();
      return json({ state: "ready" });
    },
    "GET /api/runners": () => json({ runners: [], defaultRunner: "this-machine-docker" }),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  await user.click(await screen.findByRole("button", { name: "New key" }));
  await user.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Make new key" }),
  );

  const setup = await screen.findByRole("heading", { name: "Setup" });
  await waitFor(() => expect(setup).toHaveFocus());
  expect(screen.getByText(NEW_KEY)).toBeInTheDocument();
  expect(screen.getByText(/^1\. Replace Brownie's old key in/).textContent).toBe(
    "1. Replace Brownie's old key in ~/.ssh/authorized_keys for ubuntu on gpu-box with this one.",
  );

  await user.click(screen.getByRole("button", { name: "Connect" }));
  await waitFor(() => expect(api.calls.some((c) => c.url.endsWith("/connect"))).toBe(true));
  expect(api.calls.some((c) => c.url.endsWith("/host-key"))).toBe(false);
  expect(screen.queryByText(/host key:/)).not.toBeInTheDocument();
});

test("an unreadable key shows the reason and New key brings Setup back with the new public key", async () => {
  const user = userEvent.setup();
  const reason = "Brownie can't read gpu-box's SSH key. Open the runner to make a new one.";
  let detail = runnerDetail({
    status: "unreachable",
    reason,
    checks: [{ id: "connection", name: "Connection", status: "failed", title: reason }],
    connection: { ...base, publicKey: OLD_KEY, hostKey: PINNED },
  });
  mockApi({
    "GET /api/runners/gpu-box?": () => json(detail),
    "POST /api/runners/gpu-box/rekey": () => {
      detail = rekeyed();
      return json({ publicKey: NEW_KEY });
    },
    "GET /api/runners": () => json({ runners: [], defaultRunner: "this-machine-docker" }),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  expect(await screen.findAllByText(reason)).not.toHaveLength(0);
  expect(screen.queryByRole("heading", { name: "Setup" })).not.toBeInTheDocument();

  // Not connected, so no confirm.
  await user.click(screen.getByRole("button", { name: "New key" }));
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  expect(await screen.findByRole("heading", { name: "Setup" })).toBeInTheDocument();
  expect(screen.getByText(NEW_KEY)).toBeInTheDocument();
});

const pinnedFresh = () =>
  runnerDetail({
    status: "unavailable",
    reason: "Not connected",
    connection: { ...base, publicKey: OLD_KEY, hostKey: PINNED },
  });

test("New key while a connect is in flight is held", async () => {
  const user = userEvent.setup();
  let release: (r: Response) => void = () => {};
  const api = mockApi({
    "GET /api/runners/gpu-box?": () => json(rekeyed()),
    "POST /api/runners/gpu-box/connect": () => new Promise<Response>((r) => (release = r)),
    "POST /api/runners/gpu-box/rekey": () => json({ publicKey: NEW_KEY }),
    "GET /api/runners": () => json({ runners: [], defaultRunner: "this-machine-docker" }),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  await user.click(await screen.findByRole("button", { name: "Connect" }));
  const newKey = await screen.findByRole("button", { name: "New key" });
  expect(newKey).toHaveAttribute("aria-disabled", "true");
  await user.click(newKey);
  expect(api.calls.some((c) => c.url.endsWith("/rekey"))).toBe(false);

  release(json({ state: "unreachable", reason: REFUSED }));
  await waitFor(() => expect(newKey).not.toHaveAttribute("aria-disabled"));
});

test("a new key after a first connect that failed still says to replace the old key and starts over", async () => {
  const user = userEvent.setup();
  let detail = fresh();
  mockApi({
    "GET /api/runners/gpu-box?": () => json(detail),
    "POST /api/runners/gpu-box/host-key": () => json(OFFERED),
    "POST /api/runners/gpu-box/trust": () => {
      detail = pinnedFresh();
      return json({ state: "unreachable", reason: REFUSED });
    },
    "POST /api/runners/gpu-box/rekey": () => {
      detail = rekeyed();
      return json({ publicKey: NEW_KEY });
    },
    "GET /api/runners": () => json({ runners: [], defaultRunner: "this-machine-docker" }),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  await user.click(await screen.findByRole("button", { name: "Connect" }));
  await user.click(await screen.findByRole("button", { name: "Trust and connect" }));
  await screen.findByText(reading(REFUSED_TEXT));
  expect(screen.getByText(/^1\. Add this key to/)).toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "New key" }));
  expect(await screen.findByText(/^1\. Replace Brownie's old key in/)).toBeInTheDocument();
  expect(screen.queryByText(reading(REFUSED_TEXT))).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Connect" })).toBeInTheDocument();
});

/** A page that can be pointed at another runner, as a route-param change does. */
function Switch() {
  const [name, setName] = useState("gpu-box");
  return (
    <>
      <button type="button" onClick={() => setName("other-box")}>
        switch
      </button>
      <RunnerPageView name={name} />
    </>
  );
}

test("opening another runner starts its Setup over", async () => {
  const user = userEvent.setup();
  const message = "Can't reach gpu-box:22. Check the host, the port and any firewall in between.";
  mockApi({
    "GET /api/runners/gpu-box?": () => json(fresh()),
    "GET /api/runners/other-box?": () =>
      json({ ...fresh(), name: "other-box", label: "other-box" }),
    "POST /api/runners/gpu-box/host-key": () =>
      json({ error: { code: "runner_unreachable", message } }, 502),
  });
  renderInRouter(<Switch />);
  await user.click(await screen.findByRole("button", { name: "Connect" }));
  await screen.findByText(reading(message));
  await user.click(screen.getByRole("button", { name: "switch" }));
  expect(await screen.findByRole("heading", { name: "other-box" })).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByText(reading(message))).not.toBeInTheDocument());
});
