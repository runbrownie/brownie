import { render, screen } from "@testing-library/react";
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
  expect(await screen.findByRole("heading", { name: "Checks" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Agents" })).toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "Connection" })).not.toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "Server address" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Delete/ })).not.toBeInTheDocument();
  unmount();

  // An SSH runner has both, its connection as read-only lines.
  renderInRouter(<RunnerPageView name="gpu-box" />);
  expect(await screen.findByRole("heading", { name: "Connection" })).toBeInTheDocument();
  expect(screen.getByText("Host · gpu-box.lan")).toBeInTheDocument();
  expect(screen.getByText("User · ubuntu")).toBeInTheDocument();
  expect(screen.getByText("Isolation · Docker")).toBeInTheDocument();
  expect(screen.getByText("Fixed at creation.")).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Brownie's public key" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Host key" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Server address" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();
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
      oldFingerprint="SHA256:oldOldOld"
      newFingerprint="SHA256:newNewNew"
      onTrust={onTrust}
    />,
  );
  expect(screen.getByText("The host key changed.")).toBeInTheDocument();
  expect(screen.getByText("Old")).toBeInTheDocument();
  expect(screen.getByText("New")).toBeInTheDocument();
  expect(screen.getByText("SHA256:oldOldOld")).toBeInTheDocument();
  expect(screen.getByText("SHA256:newNewNew")).toBeInTheDocument();
  expect(
    screen.getByText(
      "If you didn't reinstall gpu-box or change its SSH host keys, someone may be intercepting the connection.",
    ),
  ).toBeInTheDocument();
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
