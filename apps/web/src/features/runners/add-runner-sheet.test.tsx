import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useParams,
} from "@tanstack/react-router";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, test, vi } from "vitest";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { createQueryClient } from "@/lib/query-client";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { json, mockApi } from "@/test/mock-api";
import { dockerRunner, hostRunner, runnerDetail, runnersBody } from "@/test/session-fixtures";
import AddRunnerSheet from "./add-runner-sheet";
import { RunnerPageView } from "./runner-page";

const HOST_OFF = "Host runners are turned off on this server.";

const Page = () => <RunnerPageView name={useParams({ strict: false }).name ?? ""} />;

/** The sheet at "/", and the runner page at "/settings/runners/$name", so an Add really navigates. */
function renderFlow() {
  const qc = createQueryClient({ queries: { retry: false } });
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={qc}>
        <Outlet />
      </QueryClientProvider>
    ),
  });
  const index = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => (
      <Sheet open onOpenChange={() => {}}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>Add SSH runner</SheetTitle>
          </SheetHeader>
          <AddRunnerSheet spec={{ kind: "add-runner" }} sheetId={1} close={vi.fn()} />
        </SheetContent>
      </Sheet>
    ),
  });
  const runner = createRoute({
    getParentRoute: () => root,
    path: "/settings/runners/$name",
    component: Page,
  });
  const list = createRoute({
    getParentRoute: () => root,
    path: "/settings/runners",
    component: () => null,
  });
  const router = createRouter({
    routeTree: root.addChildren([index, runner, list]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(<RouterProvider router={router} />);
}

const notConnected = (o = {}) =>
  runnerDetail({
    status: "unavailable",
    reason: "Not connected",
    connection: { ...runnerDetail().connection, hostKey: undefined },
    ...o,
  });

beforeEach(() => {
  fakeMatchMedia.install(false);
});

test("Add derives the name from the host and says it can't change", async () => {
  const user = userEvent.setup();
  mockApi({ "GET /api/runners": () => json(runnersBody()) });
  renderFlow();
  await user.type(await screen.findByRole("textbox", { name: "Host" }), "GPU-Box.lan");
  expect(screen.getByText("gpu-box")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Add gpu-box" })).toBeInTheDocument();
  // The Name line and Isolation both say it.
  expect(screen.getAllByText("Can't be changed later.")).toHaveLength(2);

  await user.click(screen.getByRole("button", { name: "Change" }));
  expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("gpu-box");
});

test("Host is held with the reason while Host runners are off", async () => {
  const user = userEvent.setup();
  mockApi({
    "GET /api/runners": () =>
      json(runnersBody({ host: { ...hostRunner, status: "unavailable", reason: HOST_OFF } })),
  });
  renderFlow();
  const host = await screen.findByRole("radio", { name: "Host" });
  await waitFor(() => expect(host).toHaveAttribute("aria-disabled", "true"));
  expect(host).toHaveAccessibleDescription(HOST_OFF);
  await user.click(host);
  expect(screen.getByRole("radio", { name: "Docker" })).toBeChecked();
});

test("a Host runner can be chosen when Host runners are on", async () => {
  const user = userEvent.setup();
  mockApi({ "GET /api/runners": () => json(runnersBody({ docker: dockerRunner })) });
  renderFlow();
  const host = await screen.findByRole("radio", { name: "Host" });
  await user.click(host);
  expect(host).toBeChecked();
});

test("after Add, focus is on the Setup heading and the key has a Copy public key button", async () => {
  const user = userEvent.setup();
  const api = mockApi({
    "GET /api/runners": () => json(runnersBody()),
    "POST /api/runners": () =>
      json({ name: "gpu-box", publicKey: "ssh-ed25519 AAAA brownie" }, 201),
    "GET /api/runners/gpu-box?": () => json(notConnected()),
  });
  renderFlow();
  await user.type(await screen.findByRole("textbox", { name: "Host" }), "gpu-box.lan");
  await user.type(screen.getByRole("textbox", { name: "User" }), "ubuntu");
  await user.click(screen.getByRole("button", { name: "Add gpu-box" }));

  const setup = await screen.findByRole("heading", { name: "Setup" });
  await waitFor(() => expect(setup).toHaveFocus());
  expect(screen.getByRole("button", { name: "Copy public key" })).toBeInTheDocument();
  expect(api.calls.find((c) => c.method === "POST" && c.url === "/api/runners")?.body).toEqual({
    host: "gpu-box.lan",
    port: 22,
    user: "ubuntu",
    name: "gpu-box",
    isolation: "docker",
  });
});

test("a name that is taken is said on the Name field, in the server's words", async () => {
  const user = userEvent.setup();
  const message = "A runner named gpu-box already exists.";
  mockApi({
    "GET /api/runners": () => json(runnersBody()),
    "POST /api/runners": () => json({ error: { code: "runner_exists", message } }, 409),
  });
  renderFlow();
  await user.type(await screen.findByRole("textbox", { name: "Host" }), "gpu-box.lan");
  await user.type(screen.getByRole("textbox", { name: "User" }), "ubuntu");
  await user.click(screen.getByRole("button", { name: "Add gpu-box" }));
  const name = await screen.findByRole("textbox", { name: "Name" });
  await waitFor(() => expect(name).toHaveAccessibleDescription(message));
  expect(name).toHaveFocus();
});

test("an http address warns once the field is left, never while typing", async () => {
  const user = userEvent.setup();
  mockApi({ "GET /api/runners": () => json(runnersBody()) });
  renderFlow();
  await user.type(await screen.findByRole("textbox", { name: "Host" }), "gpu-box.lan");
  await user.click(screen.getByRole("button", { name: "More options" }));
  await user.click(screen.getByRole("radio", { name: "Address" }));
  const address = screen.getByRole("textbox", { name: "Address" });
  expect(address).toHaveAccessibleDescription(
    "A host and port, or a URL, that agents on gpu-box can reach.",
  );

  await user.type(address, "http://10.0.0.5:3000");
  expect(address).not.toHaveAccessibleDescription(/uses http/);
  await user.tab();
  expect(address).toHaveAccessibleDescription(/The server address uses http\./);
  expect(address).toHaveAccessibleDescription(/Use https, or the tunnel\./);

  await user.type(address, "/x");
  expect(address).not.toHaveAccessibleDescription(/uses http/);
});
