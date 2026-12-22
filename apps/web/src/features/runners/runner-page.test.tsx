import { focusManager } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { json, mockApi } from "@/test/mock-api";
import { renderInRouter } from "@/test/render-in-router";
import { dockerRunner, hostRunner, runnerDetail } from "@/test/session-fixtures";
import { HostKeyChange } from "./host-key-change";
import { RunnerPageView } from "./runner-page";

const thisMachine = (o = {}) =>
  runnerDetail({
    ...dockerRunner,
    connection: { kind: "this_machine", isolation: "docker" },
    ...o,
  });

test("this-machine runners have no Delete and no Connection section", async () => {
  mockApi({
    "GET /api/runners/this-machine-docker?": () => json(thisMachine()),
    "GET /api/runners/gpu-box?": () => json(runnerDetail()),
  });
  const { unmount } = renderInRouter(<RunnerPageView name="this-machine-docker" />);
  expect(await screen.findByRole("heading", { name: "Agents" })).toBeInTheDocument();
  // Never checked: no empty Checks heading.
  expect(screen.queryByRole("heading", { name: "Checks" })).not.toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "Connection" })).not.toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "Server address" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Delete/ })).not.toBeInTheDocument();
  unmount();

  // An SSH runner has both, its connection as read-only lines.
  renderInRouter(<RunnerPageView name="gpu-box" />);
  expect(await screen.findByRole("heading", { name: "Connection" })).toBeInTheDocument();
  expect(screen.getByText("gpu-box.lan").closest("p")).toHaveTextContent("Host · gpu-box.lan");
  expect(screen.getByText("ubuntu").closest("p")).toHaveTextContent("User · ubuntu");
  expect(screen.getByText("Isolation · Docker")).toBeInTheDocument();
  expect(screen.getByText("Fixed at creation.")).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Brownie's public key" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Host key" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Server address" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Delete…" })).toBeInTheDocument();
});

test("an unavailable runner's page says why", async () => {
  const reason = "Host runners are turned off on this server.";
  mockApi({
    "GET /api/runners/this-machine-host?": () =>
      json(
        thisMachine({
          ...hostRunner,
          status: "unavailable",
          reason,
          connection: { kind: "this_machine", isolation: "host" },
        }),
      ),
  });
  renderInRouter(<RunnerPageView name="this-machine-host" />);
  expect(await screen.findByText("Unavailable")).toBeInTheDocument();
  expect(screen.getByText(reason)).toBeInTheDocument();
});

test("a changed host key asks for the checkbox before Trust the new host key", async () => {
  const user = userEvent.setup();
  const onTrust = vi.fn(async () => {});
  render(
    <HostKeyChange
      runnerLabel="gpu-box"
      oldFingerprint="ssh-ed25519 SHA256:oldOldOld"
      newFingerprint="ssh-ed25519 SHA256:newNewNew"
      onTrust={onTrust}
    />,
  );
  expect(screen.getByText(/has changed since you trusted it/).closest("p")).toHaveTextContent(
    "gpu-box's host key has changed since you trusted it. If no one reinstalled or rekeyed gpu-box, don't trust the new key.",
  );
  expect(screen.getByText("Old")).toBeInTheDocument();
  expect(screen.getByText("New")).toBeInTheDocument();
  // One host-key format everywhere: the fingerprint, then the type.
  expect(screen.getByText("SHA256:oldOldOld (ssh-ed25519)")).toBeInTheDocument();
  expect(screen.getByText("SHA256:newNewNew (ssh-ed25519)")).toBeInTheDocument();
  const trust = screen.getByRole("button", { name: "Trust the new host key" });

  await user.click(trust);
  expect(onTrust).not.toHaveBeenCalled();
  expect(trust).toHaveAccessibleDescription("Confirm you understand the risk first.");

  await user.click(
    screen.getByRole("checkbox", { name: "I checked the new fingerprint on gpu-box." }),
  );
  await user.click(trust);
  expect(onTrust).toHaveBeenCalledOnce();
});

test("a runner whose host key changed shows both keys, and Trust the new host key re-pins the offered one", async () => {
  const user = userEvent.setup();
  const pinned = "ssh-ed25519 SHA256:oldOldOld";
  const offered = "ecdsa-sha2-nistp256 SHA256:newNewNew";
  let repinned = false;
  const api = mockApi({
    "GET /api/runners/gpu-box?": () =>
      json(
        repinned
          ? runnerDetail({ connection: { ...runnerDetail().connection, hostKey: offered } })
          : runnerDetail({
              status: "unreachable",
              reason: "gpu-box.lan's host key has changed since you trusted it.",
              connection: {
                ...runnerDetail().connection,
                hostKey: pinned,
                hostKeyChange: { pinned, offered },
              },
            }),
      ),
    "POST /api/runners/gpu-box/repin": () => {
      repinned = true;
      return json({ state: "ready" });
    },
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  const trust = await screen.findByRole("button", { name: "Trust the new host key" });
  // Old, then New.
  expect(screen.getAllByRole("definition").map((d) => d.textContent)).toEqual([
    "SHA256:oldOldOld (ssh-ed25519)",
    "SHA256:newNewNew (ecdsa-sha2-nistp256)",
  ]);

  await user.click(
    screen.getByRole("checkbox", { name: "I checked the new fingerprint on gpu-box." }),
  );
  await user.click(trust);

  expect(api.calls.find((c) => c.url.endsWith("/repin"))?.body).toEqual({
    sha256: "SHA256:newNewNew",
    acknowledged: true,
  });
  // The runner is read again: the block is gone, and the new key is the pinned one.
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: "Trust the new host key" }),
    ).not.toBeInTheDocument(),
  );
  expect(screen.getByText("SHA256:newNewNew (ecdsa-sha2-nistp256)")).toBeInTheDocument();
});

test("a re-pin that leaves the runner unreachable says why, and focus moves to Status", async () => {
  const user = userEvent.setup();
  const change = { pinned: "ssh-ed25519 SHA256:old", offered: "ssh-ed25519 SHA256:new" };
  const reason = "gpu-box refused the key. Check it's in `authorized_keys` for ubuntu.";
  let repinned = false;
  mockApi({
    "GET /api/runners/gpu-box?": () =>
      json(
        runnerDetail({
          status: "unreachable",
          connection: {
            ...runnerDetail().connection,
            hostKey: change.pinned,
            ...(repinned ? {} : { hostKeyChange: change }),
          },
        }),
      ),
    "POST /api/runners/gpu-box/repin": () => {
      repinned = true;
      return json({ state: "unreachable", reason });
    },
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  const trust = await screen.findByRole("button", { name: "Trust the new host key" });
  await user.click(
    screen.getByRole("checkbox", { name: "I checked the new fingerprint on gpu-box." }),
  );
  await user.click(trust);

  expect(await screen.findByText(/gpu-box refused the key\./)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Trust the new host key" })).not.toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole("heading", { name: "Status" })).toHaveFocus());
});

test("a re-pin the server refuses says why and keeps the block", async () => {
  const user = userEvent.setup();
  const change = { pinned: "ssh-ed25519 SHA256:old", offered: "ssh-ed25519 SHA256:new" };
  mockApi({
    "GET /api/runners/gpu-box?": () =>
      json(
        runnerDetail({
          status: "unreachable",
          connection: {
            ...runnerDetail().connection,
            hostKey: change.pinned,
            hostKeyChange: change,
          },
        }),
      ),
    "POST /api/runners/gpu-box/repin": () =>
      json({ error: { code: "host_key_mismatch", message: "The host offers another key." } }, 409),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  const trust = await screen.findByRole("button", { name: "Trust the new host key" });
  await user.click(
    screen.getByRole("checkbox", { name: "I checked the new fingerprint on gpu-box." }),
  );
  await user.click(trust);

  expect(await screen.findByText("The host offers another key.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Trust the new host key" })).toBeInTheDocument();
});

test("a runner page that fails to load says so and retries", async () => {
  const user = userEvent.setup();
  let fail = true;
  mockApi({
    "GET /api/runners/gpu-box?": () =>
      fail ? json({ error: { code: "internal", message: "boom" } }, 500) : json(runnerDetail()),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  expect(await screen.findByText("Couldn't load this runner.")).toBeInTheDocument();
  fail = false;
  await user.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("heading", { name: "Connection" })).toBeInTheDocument();
});

const okCheck = { id: "ssh", name: "SSH connects", status: "ok" as const, title: "SSH connects" };

test("Check again cancels a read in flight, so a stale reply can't end the check it started", async () => {
  const user = userEvent.setup();
  let reply: ((r: Response) => void) | undefined;
  let reads = 0;
  mockApi({
    "GET /api/runners/gpu-box?": () => {
      reads++;
      // The first read answers; the second (a refetch on focus) hangs until the test answers it.
      if (reads === 1)
        return json(runnerDetail({ checks: [okCheck], lastCheckedAt: "2026-12-20T10:00:00.000Z" }));
      if (reads === 2) return new Promise<Response>((r) => (reply = r));
      return json(runnerDetail({ checks: [okCheck], checking: true }));
    },
    // The check starts slowly: the old read answers first.
    "POST /api/runners/gpu-box/check": () => new Promise<Response>((r) => (started = r)),
  });
  let started: ((r: Response) => void) | undefined;
  renderInRouter(<RunnerPageView name="gpu-box" />);
  await screen.findByText("SSH connects");
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  await waitFor(() => expect(reads).toBe(2));
  await user.click(screen.getByRole("button", { name: "Check again" }));
  expect(await screen.findByText("Checking…")).toBeInTheDocument();
  // The read from before the click answers with the old run.
  await act(async () => {
    reply?.(json(runnerDetail({ checks: [okCheck], lastCheckedAt: "2026-12-20T10:00:00.000Z" })));
    // Long enough for the reply to be read and land in the cache, if it still can.
    await new Promise((r) => setTimeout(r, 50));
  });
  expect(screen.getByText("Checking…")).toBeInTheDocument();
  // Nothing is announced: the run the page waits for hasn't ended.
  for (const region of screen.getAllByRole("status")) expect(region).toHaveTextContent("");
  await act(async () => started?.(json({ checking: true }, 202)));
  act(() => focusManager.setFocused(undefined));
});

test("a Check again that can't reach the server says so", async () => {
  const user = userEvent.setup();
  mockApi({
    "GET /api/runners/gpu-box?": () => json(runnerDetail({ checks: [okCheck] })),
    "POST /api/runners/gpu-box/check": () => Promise.reject(new TypeError("Failed to fetch")),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  await screen.findByText("SSH connects");
  await user.click(screen.getByRole("button", { name: "Check again" }));
  expect(await screen.findByText("Couldn't reach the server. Try again.")).toBeInTheDocument();
  expect(screen.queryByText("Checking…")).toBeNull();
});

const agentAt = (n: number) => ({ ref: `a${n}`, handle: `dev-${n}`, displayName: `Dev ${n}` });

test("Show more pages never list an agent twice when the first page is read again", async () => {
  const user = userEvent.setup();
  let first = [1, 2, 3, 4, 5];
  mockApi({
    "GET /api/runners/gpu-box?agentsOffset=0": () =>
      json(runnerDetail({ agents: { total: 7, offset: 0, items: first.map(agentAt) } })),
    "GET /api/runners/gpu-box?agentsOffset=5": () =>
      json(runnerDetail({ agents: { total: 7, offset: 5, items: [6, 7].map(agentAt) } })),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  await user.click(await screen.findByRole("button", { name: "Show 2 more" }));
  await screen.findByRole("link", { name: /@dev-7/ });
  // Agent 1 left the runner: the first page now ends with agent 6, which the second page already listed.
  first = [2, 3, 4, 5, 6];
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  await waitFor(() =>
    expect(
      within(screen.getByRole("region", { name: "Agents" })).queryByRole("link", {
        name: /@dev-1$/,
      }),
    ).toBeNull(),
  );
  const agents = screen.getByRole("region", { name: "Agents" });
  expect(within(agents).getAllByRole("link", { name: /@dev-6$/ })).toHaveLength(1);
  act(() => focusManager.setFocused(undefined));
});

test("the Agents section counts hidden Chiefs of Staff and lists them as plain labels after the agents", async () => {
  mockApi({
    "GET /api/runners/gpu-box?": () =>
      json(
        runnerDetail({
          agents: {
            total: 1,
            offset: 0,
            items: [{ ref: "r-ada", handle: "ada", displayName: "Ada" }],
          },
          chiefsOfStaff: ["Or's Chief of Staff"],
        }),
      ),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  const agents = await screen.findByRole("region", { name: "Agents" });
  expect(within(agents).getByText("2 agents")).toBeInTheDocument();
  expect(
    within(agents)
      .getAllByRole("listitem")
      .map((li) => li.textContent),
  ).toEqual(["Ada @ada", "Or's Chief of Staff"]);
  expect(within(agents).getAllByRole("link")).toHaveLength(1);
});

const KEY_CHANGE = { pinned: "ssh-ed25519 SHA256:old", offered: "ssh-ed25519 SHA256:new" };
const CHANGED_REASON = "gpu-box.lan's host key has changed since you trusted it.";
const neverConnected = (o = {}) =>
  runnerDetail({
    status: "unavailable",
    reason: "Not connected",
    connection: { ...runnerDetail().connection, hostKey: undefined },
    ...o,
  });
/** Every element that reads exactly `text` (runner names are their own nowrap spans). */
const readings = (text: string) =>
  screen.queryAllByText(
    (_, el) =>
      el !== null &&
      el.textContent === text &&
      ![...el.children].some((c) => c.textContent === text),
  );

test("a failed connect is said once, under Connect, while Status reads Not connected without a reason", async () => {
  const user = userEvent.setup();
  const message =
    "Can't reach gpu-box.lan:22. Check the host, the port and any firewall in between.";
  let failed = false;
  mockApi({
    "GET /api/runners/gpu-box?": () =>
      json(failed ? neverConnected({ status: "unreachable", reason: message }) : neverConnected()),
    "POST /api/runners/gpu-box/host-key": () => {
      failed = true;
      return json({ error: { code: "runner_unreachable", message } }, 502);
    },
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  await user.click(await screen.findByRole("button", { name: "Connect" }));
  await waitFor(() => expect(readings(message)).toHaveLength(1));
  // The page has read the runner as unreachable by now; Status still reads the state Setup is in.
  await waitFor(() => expect(failed).toBe(true));
  const status = screen.getByRole("region", { name: "Status" });
  expect(within(status).getByText("Not connected")).toBeInTheDocument();
  expect(within(status).queryByRole("img", { name: "Unreachable" })).not.toBeInTheDocument();
  expect(readings(message)).toHaveLength(1);
  expect(within(status).queryByRole("button", { name: "Check again" })).not.toBeInTheDocument();
});

test("a connected runner's failure is Status's reason alone, with Check again", async () => {
  const reason =
    "Can't reach gpu-box.lan:22. Check the host, the port and any firewall in between.";
  mockApi({
    "GET /api/runners/gpu-box?": () =>
      json(
        runnerDetail({
          status: "unreachable",
          reason,
          checks: [{ id: "connection", name: "Connection", status: "failed", title: "x" }],
        }),
      ),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  const status = await screen.findByRole("region", { name: "Status" });
  expect(within(status).getByRole("img", { name: "Unreachable" })).toBeInTheDocument();
  await waitFor(() => expect(readings(reason)).toHaveLength(1));
  expect(screen.queryByRole("heading", { name: "Setup" })).not.toBeInTheDocument();
  expect(within(status).getByRole("button", { name: "Check again" })).toBeInTheDocument();
});

test("a changed host key is the block's alone: Unreachable with no reason, no Setup, nothing under Connect", async () => {
  mockApi({
    "GET /api/runners/gpu-box?": () =>
      json(
        runnerDetail({
          status: "unreachable",
          reason: CHANGED_REASON,
          connection: {
            ...runnerDetail().connection,
            hostKey: KEY_CHANGE.pinned,
            hostKeyChange: KEY_CHANGE,
          },
        }),
      ),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  const status = await screen.findByRole("region", { name: "Status" });
  expect(within(status).getByRole("img", { name: "Unreachable" })).toBeInTheDocument();
  expect(screen.queryByText(CHANGED_REASON)).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Trust the new host key" })).toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "Setup" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Connect" })).not.toBeInTheDocument();
});

test("Connect is held, pointing at the block, while a host-key change stands over a runner the server has as not connected", async () => {
  const user = userEvent.setup();
  const api = mockApi({
    "GET /api/runners/gpu-box?": () =>
      json(
        neverConnected({
          connection: {
            ...runnerDetail().connection,
            hostKey: KEY_CHANGE.pinned,
            hostKeyChange: KEY_CHANGE,
          },
        }),
      ),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  const connect = await screen.findByRole("button", { name: "Connect" });
  expect(connect).toHaveAttribute("aria-disabled", "true");
  expect(connect).toHaveAccessibleDescription(/has changed since you trusted it/);
  await user.click(connect);
  expect(api.calls.some((c) => c.method === "POST")).toBe(false);
});

test("New key sits beside Copy public key: in Setup while it shows, under the key in Connection after", async () => {
  // Copy public key's row holds New key too.
  const sameRow = (copy: HTMLElement, newKey: HTMLElement) =>
    copy.closest("span")?.parentElement?.contains(newKey) === true;
  mockApi({ "GET /api/runners/gpu-box?": () => json(neverConnected()) });
  const first = renderInRouter(<RunnerPageView name="gpu-box" />);
  const setupCopy = await screen.findByRole("button", { name: "Copy public key" });
  expect(screen.getAllByRole("button", { name: "New key" })).toHaveLength(1);
  expect(sameRow(setupCopy, screen.getByRole("button", { name: "New key" }))).toBe(true);
  first.unmount();

  mockApi({ "GET /api/runners/gpu-box?": () => json(runnerDetail()) });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  const copy = await screen.findByRole("button", { name: "Copy public key" });
  expect(screen.getAllByRole("button", { name: "New key" })).toHaveLength(1);
  expect(sameRow(copy, screen.getByRole("button", { name: "New key" }))).toBe(true);
  // Not under Host key.
  const hostKey = screen.getByRole("heading", { name: "Host key" }).parentElement;
  expect(within(hostKey as HTMLElement).queryByRole("button")).not.toBeInTheDocument();
});

test("a typed http server address carries the http warning; https and the tunnel don't", async () => {
  const withAddress = (url: string) =>
    runnerDetail({
      connection: { ...runnerDetail().connection, serverAddress: { mode: "typed", url } },
    });
  mockApi({ "GET /api/runners/gpu-box?": () => json(withAddress("http://10.0.0.5:3000")) });
  const first = renderInRouter(<RunnerPageView name="gpu-box" />);
  expect(await screen.findByText(/The server address uses http\./)).toHaveTextContent(
    "Use https, or the tunnel.",
  );
  first.unmount();

  mockApi({ "GET /api/runners/gpu-box?": () => json(withAddress("https://brownie.example")) });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  await screen.findByText(/Address · https/);
  expect(screen.queryByText(/uses http/)).not.toBeInTheDocument();
});
