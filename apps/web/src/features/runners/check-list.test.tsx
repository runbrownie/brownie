import type { RunnerCheckDto } from "@brownie/shared";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { json, mockApi } from "@/test/mock-api";
import { renderInRouter } from "@/test/render-in-router";
import { runnerDetail } from "@/test/session-fixtures";
import { CheckList } from "./check-list";
import { RunnerPageView } from "./runner-page";

const AT = "2026-12-20T14:32:00.000Z"; // the tests run in UTC

/** A time from today shows without its date, so tests that read one pin today to AT's day. */
const pinToday = () =>
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-20T15:00:00Z") });
afterEach(() => {
  vi.useRealTimers();
});

const ok = (id: string, title: string): RunnerCheckDto => ({
  id,
  name: title,
  status: "ok",
  title,
});
const fuse: RunnerCheckDto = {
  id: "fuse",
  name: "FUSE",
  status: "failed",
  title: "gpu-box has no /dev/fuse.",
  fix: "Install fuse3 and load the module:",
  command: "sudo apt install fuse3 && sudo modprobe fuse",
};
const sysbox: RunnerCheckDto = {
  id: "sysbox",
  name: "Sysbox",
  status: "warning",
  title: "No Sysbox: agents here can't use Docker inside.",
  link: { text: "How to install Sysbox", url: "https://github.com/nestybox/sysbox#installation" },
};
const rows = [ok("connection", "Connection"), fuse, sysbox];

const rowsOf = () => within(screen.getByRole("list", { name: "Checks" })).getAllByRole("listitem");

test("Check again swaps every row to Checking without moving rows", async () => {
  const user = userEvent.setup();
  let checking = false;
  const api = mockApi({
    "GET /api/runners/gpu-box?": () =>
      json(runnerDetail({ checks: rows, checking, lastCheckedAt: AT, warnings: 1 })),
    "POST /api/runners/gpu-box/check": () => {
      checking = true;
      return json({ checking: true }, 202);
    },
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  const again = await screen.findByRole("button", { name: "Check again" });
  const before = rowsOf().map((r) => r.textContent);
  expect(before[1]).toContain("Failed");

  await user.click(again);
  await waitFor(() => expect(api.calls.some((c) => c.method === "POST")).toBe(true));
  const during = rowsOf();
  expect(during).toHaveLength(3);
  during.forEach((row, i) => {
    expect(within(row).getByText("Checking…")).toBeInTheDocument();
    expect(row).toHaveTextContent(["Connection", "FUSE", "Sysbox"][i] ?? "");
    expect(within(row).queryByText(/^(Passed|Warning|Failed)$/)).not.toBeInTheDocument();
  });
  // The fix line goes with the result, so the rows keep only their names while they run.
  expect(screen.queryByText("Install fuse3 and load the module:")).not.toBeInTheDocument();
  expect(screen.queryByText(fuse.title)).not.toBeInTheDocument();
  expect(again).toHaveFocus();
});

test("a run's end is announced once in a polite region", () => {
  pinToday();
  const view = (o: { checking: boolean; checks: RunnerCheckDto[] }) => (
    <CheckList checks={o.checks} checking={o.checking} lastCheckedAt={AT}>
      <CheckList.Announcer />
      <CheckList.Rows />
    </CheckList>
  );
  const { rerender } = render(view({ checking: false, checks: [ok("connection", "Connection")] }));
  const region = screen.getByRole("status");
  // The rows as the page opened are no news.
  expect(region).toBeEmptyDOMElement();

  rerender(view({ checking: true, checks: [ok("connection", "Connection")] }));
  expect(region).toBeEmptyDOMElement();

  rerender(view({ checking: false, checks: rows }));
  expect(region).toHaveTextContent("1 failed · 1 warning · Checked 14:32");
  // One region for the run, none per row.
  expect(screen.getAllByRole("status")).toHaveLength(1);
});

test("a failed row shows its fix and a copyable command", async () => {
  const user = userEvent.setup();
  render(
    <CheckList checks={rows} checking={false} lastCheckedAt={AT}>
      <CheckList.Rows />
    </CheckList>,
  );
  const row = rowsOf()[1] as HTMLElement;
  expect(within(row).getByText("Failed")).toBeInTheDocument();
  expect(within(row).getByRole("img", { name: "Failed" })).toBeInTheDocument();
  expect(within(row).getByText("gpu-box has no /dev/fuse.")).toBeInTheDocument();
  expect(within(row).getByText("Install fuse3 and load the module:")).toBeInTheDocument();
  expect(within(row).getByText(fuse.command ?? "")).toBeInTheDocument();
  await user.click(within(row).getByRole("button", { name: "Copy" }));
  expect(await navigator.clipboard.readText()).toBe(fuse.command);
  // A passed row has no second line.
  expect(rowsOf()[0]).toHaveTextContent(/^PassedConnection$/);
});

test("a row's commandNote follows its command block and its link opens the docs", () => {
  const shared: RunnerCheckDto = {
    id: "shared_root",
    name: "Shared mounts",
    status: "failed",
    title: "The root folder (/) on gpu-box isn't a shared mount, so agents can't see the drive.",
    fix: "Make it shared:",
    command: "sudo mount --make-rshared /",
    commandNote: "(again after each reboot)",
  };
  render(
    <CheckList checks={[shared, sysbox]} checking={false} lastCheckedAt={AT}>
      <CheckList.Rows />
    </CheckList>,
  );
  const command = screen.getByText(shared.command ?? "");
  const note = screen.getByText("(again after each reboot)");
  expect(command.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const link = screen.getByRole("link", { name: /How to install Sysbox/ });
  expect(link).toHaveAttribute("href", sysbox.link?.url);
  expect(link).toHaveAttribute("target", "_blank");
});

test("on macOS the rows that aren't run are absent and the LAN row is the Mac warning", () => {
  const macFix =
    "Agents here can reach your local network and this Mac. Docker on macOS can't block it; use a Linux machine for that.";
  // What a Mac's This machine (Docker) check returns: no FUSE, shared mount or Docker storage rows (spec §9.4).
  const mac: RunnerCheckDto[] = [
    ok("docker", "Docker"),
    sysbox,
    ok("server_address", "Server address"),
    { id: "lan", name: "LAN", status: "warning", title: "LAN not blocked", fix: macFix },
  ];
  render(
    <CheckList checks={mac} checking={false} lastCheckedAt={AT}>
      <CheckList.Announcer />
      <CheckList.Rows />
    </CheckList>,
  );
  const titles = rowsOf().map((r) => r.textContent);
  expect(titles).toEqual([
    "PassedDocker",
    expect.stringContaining(`WarningSysbox${sysbox.title}`),
    "PassedServer address",
    `WarningLANLAN not blocked${macFix}`,
  ]);
  expect(screen.queryByText(/fuse|shared mount|storage/i)).not.toBeInTheDocument();
});

test.each([
  [AT, "All checks passed at 14:32."],
  ["2026-12-02T11:51:00.000Z", "All checks passed at 2 Dec, 11:51."],
])("a clean run is announced as such, with the app's time format: %s", (at, line) => {
  pinToday();
  const view = (checking: boolean) => (
    <CheckList checks={[ok("connection", "Connection")]} checking={checking} lastCheckedAt={at}>
      <CheckList.Announcer />
    </CheckList>
  );
  const { rerender } = render(view(true));
  rerender(view(false));
  expect(screen.getByRole("status")).toHaveTextContent(line);
});

test("every row leads with the check's name, and a warning or failure puts its sentence and fix below", () => {
  render(
    <CheckList checks={rows} checking={false} lastCheckedAt={AT}>
      <CheckList.Rows />
    </CheckList>,
  );
  const [passed, failed, warned] = rowsOf() as [HTMLElement, HTMLElement, HTMLElement];
  expect(passed).toHaveTextContent(/^PassedConnection$/);
  expect(failed).toHaveTextContent(/^FailedFUSE/);
  expect(failed).toHaveTextContent(fuse.title);
  expect(failed).toHaveTextContent(fuse.fix ?? "");
  expect(warned).toHaveTextContent(/^WarningSysbox/);
  expect(warned).toHaveTextContent(sysbox.title);
});

test("a check's sentence and a runner's reason show inline code as code, without the backticks", async () => {
  const sentence: RunnerCheckDto = {
    id: "fuse",
    name: "FUSE",
    status: "failed",
    title: "this machine needs `user_allow_other` in /etc/fuse.conf",
  };
  mockApi({
    "GET /api/runners/gpu-box?": () =>
      json(
        runnerDetail({
          checks: [sentence],
          lastCheckedAt: AT,
          reason: "Add `user_allow_other` to /etc/fuse.conf.",
        }),
      ),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  const code = await screen.findAllByText("user_allow_other");
  expect(code).toHaveLength(2);
  for (const el of code) expect(el.tagName).toBe("CODE");
  expect(screen.queryByText(/`/)).toBeNull();
});

test("a failed linux row shows its fix, and the runner reads unavailable with the status's reason", async () => {
  const linux: RunnerCheckDto = {
    id: "linux",
    name: "Linux",
    status: "failed",
    title: "gpu-box isn't a Linux machine.",
    fix: "SSH runners need a Linux machine.",
  };
  mockApi({
    "GET /api/runners/gpu-box?": () =>
      json(
        runnerDetail({
          status: "unavailable",
          reason: linux.title,
          failed: 1,
          checks: [ok("connection", "Connection"), linux],
          lastCheckedAt: AT,
        }),
      ),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  expect(await screen.findByText("SSH runners need a Linux machine.")).toBeInTheDocument();
  expect(screen.getByText("Unavailable")).toBeInTheDocument();
  expect(
    within(screen.getByRole("list", { name: "Checks" })).getByText("Failed"),
  ).toBeInTheDocument();
});
