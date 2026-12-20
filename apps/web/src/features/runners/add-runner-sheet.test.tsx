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
function renderFlow({ offerHost = true }: { offerHost?: boolean } = {}) {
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
          <AddRunnerSheet
            spec={{ kind: "add-runner" }}
            sheetId={1}
            close={vi.fn()}
            offerHost={offerHost}
          />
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
  expect(screen.getByRole("button", { name: "Add gpu-box" })).toBeInTheDocument();
  // "Name · gpu-box · Change": one space around each dot.
  const line = screen.getByRole("button", { name: "Change" }).closest("p");
  expect(line?.textContent).toBe("Name · gpu-box · ChangeCan't be changed later.");
  // The Name line and Isolation both say it.
  expect(screen.getAllByText("Can't be changed later.")).toHaveLength(2);

  await user.click(screen.getByRole("button", { name: "Change" }));
  expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("gpu-box");
});

test("the Name line waits for a host to derive a name from", async () => {
  const user = userEvent.setup();
  mockApi({ "GET /api/runners": () => json(runnersBody()) });
  renderFlow();
  const host = await screen.findByRole("textbox", { name: "Host" });
  expect(screen.queryByRole("button", { name: "Change" })).not.toBeInTheDocument();
  await user.type(host, "gpu-box.lan");
  expect(screen.getByRole("button", { name: "Change" })).toBeInTheDocument();
  await user.clear(host);
  expect(screen.queryByRole("button", { name: "Change" })).not.toBeInTheDocument();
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
  // The risk block is S3's: nothing unruled renders.
  expect(screen.queryByText(/TODO-COPY/)).not.toBeInTheDocument();
});

test("without Host isolation offered, Docker is the only isolation", async () => {
  mockApi({ "GET /api/runners": () => json(runnersBody({ docker: dockerRunner })) });
  renderFlow({ offerHost: false });
  // One possible value is a line, not a control.
  const line = await screen.findByText("Isolation · Docker");
  expect(line).toHaveAccessibleDescription("Can't be changed later.");
  expect(screen.queryByRole("radio", { name: "Docker" })).not.toBeInTheDocument();
  expect(screen.queryByRole("radio", { name: "Host" })).not.toBeInTheDocument();
  expect(screen.queryByText(/TODO-COPY/)).not.toBeInTheDocument();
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

test("an empty Address says so on submit and takes focus", async () => {
  const user = userEvent.setup();
  const api = mockApi({ "GET /api/runners": () => json(runnersBody()) });
  renderFlow();
  await user.type(await screen.findByRole("textbox", { name: "Host" }), "gpu-box.lan");
  await user.type(screen.getByRole("textbox", { name: "User" }), "ubuntu");
  await user.click(screen.getByRole("button", { name: "More options" }));
  await user.click(screen.getByRole("radio", { name: "Address" }));
  await user.click(screen.getByRole("button", { name: "Add gpu-box" }));
  const address = await screen.findByRole("textbox", { name: "Server address" });
  expect(address).toBeInvalid();
  expect(address).toHaveAccessibleDescription(/Enter an address\./);
  await waitFor(() => expect(address).toHaveFocus());
  expect(api.calls.some((c) => c.method === "POST")).toBe(false);
});

test("a refused server address is said on the Address field", async () => {
  const user = userEvent.setup();
  const message = "Enter a host and port, or a URL.";
  mockApi({
    "GET /api/runners": () => json(runnersBody()),
    "POST /api/runners": () => json({ error: { code: "invalid_server_address", message } }, 400),
  });
  renderFlow();
  await user.type(await screen.findByRole("textbox", { name: "Host" }), "gpu-box.lan");
  await user.type(screen.getByRole("textbox", { name: "User" }), "ubuntu");
  await user.click(screen.getByRole("button", { name: "More options" }));
  await user.click(screen.getByRole("radio", { name: "Address" }));
  await user.type(screen.getByRole("textbox", { name: "Server address" }), "nonsense");
  await user.click(screen.getByRole("button", { name: "Add gpu-box" }));
  const address = await screen.findByRole("textbox", { name: "Server address" });
  await waitFor(() => expect(address).toBeInvalid());
  expect(address).toHaveAccessibleDescription(message);
  expect(address).toHaveFocus();
});

test("the More options summary names the port and the address", async () => {
  const user = userEvent.setup();
  mockApi({ "GET /api/runners": () => json(runnersBody()) });
  renderFlow();
  expect(await screen.findByText("Port 22 · Server address: tunnel over SSH")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: /More options/ }));
  // Open, the fields say it: the summary is only for the folded state.
  expect(screen.queryByText(/^Port 22 · Server address/)).not.toBeInTheDocument();
  await user.click(screen.getByRole("radio", { name: "Address" }));
  await user.type(screen.getByRole("textbox", { name: "Server address" }), "10.0.0.5:3000");
  await user.click(screen.getByRole("button", { name: /More options/ }));
  expect(screen.getByText("Port 22 · Server address: 10.0.0.5:3000")).toBeInTheDocument();
});

test("an http address warns once the field is left, never while typing", async () => {
  const user = userEvent.setup();
  mockApi({ "GET /api/runners": () => json(runnersBody()) });
  renderFlow();
  await user.type(await screen.findByRole("textbox", { name: "Host" }), "gpu-box.lan");
  await user.click(screen.getByRole("button", { name: "More options" }));
  await user.click(screen.getByRole("radio", { name: "Address" }));
  const address = screen.getByRole("textbox", { name: "Server address" });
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

test("choosing Host isolation shows the risk with the runner and user once both are typed", async () => {
  const user = userEvent.setup();
  mockApi({ "GET /api/runners": () => json(runnersBody({ docker: dockerRunner })) });
  renderFlow();
  await user.click(await screen.findByRole("radio", { name: "Host" }));
  await user.type(screen.getByRole("textbox", { name: "Host" }), "gpu-box.lan");
  expect(screen.queryByText(/with full access and no sandbox/)).not.toBeInTheDocument();
  await user.type(screen.getByRole("textbox", { name: "User" }), "ubuntu");
  expect(
    screen.getByText(
      "Agents on gpu-box will run as ubuntu with full access and no sandbox, so they can also open each other's files. Use Docker isolation unless you trust everything they will read and run.",
    ),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("checkbox", {
      name: "I understand agents on this runner can read and change anything on gpu-box that ubuntu can.",
    }),
  ).not.toBeChecked();
});

test.each([
  ["host", "Host", "-2"],
  ["user", "User", "x"],
])("editing the %s after ticking the Host risk unticks it", async (_n, field, extra) => {
  const user = userEvent.setup();
  mockApi({ "GET /api/runners": () => json(runnersBody({ docker: dockerRunner })) });
  renderFlow();
  await user.click(await screen.findByRole("radio", { name: "Host" }));
  await user.type(screen.getByRole("textbox", { name: "Host" }), "gpu-box.lan");
  await user.type(screen.getByRole("textbox", { name: "User" }), "ubuntu");
  const box = screen.getByRole("checkbox", { name: /I understand agents on this runner/ });
  await user.click(box);
  expect(box).toBeChecked();
  await user.type(screen.getByRole("textbox", { name: field }), extra);
  expect(
    screen.getByRole("checkbox", { name: /I understand agents on this runner/ }),
  ).not.toBeChecked();
});

test("switching to Docker isolation and back after ticking the Host risk unticks it", async () => {
  const user = userEvent.setup();
  mockApi({ "GET /api/runners": () => json(runnersBody({ docker: dockerRunner })) });
  renderFlow();
  await user.click(await screen.findByRole("radio", { name: "Host" }));
  await user.type(screen.getByRole("textbox", { name: "Host" }), "gpu-box.lan");
  await user.type(screen.getByRole("textbox", { name: "User" }), "ubuntu");
  await user.click(screen.getByRole("checkbox", { name: /I understand agents on this runner/ }));
  await user.click(screen.getByRole("radio", { name: "Docker" }));
  await user.click(screen.getByRole("radio", { name: "Host" }));
  expect(
    screen.getByRole("checkbox", { name: /I understand agents on this runner/ }),
  ).not.toBeChecked();
});

test("adding a Host runner without ticking the risk says so and adds nothing", async () => {
  const user = userEvent.setup();
  const add = vi.fn(() => json({ name: "gpu-box", publicKey: "k" }));
  mockApi({
    "GET /api/runners": () => json(runnersBody({ docker: dockerRunner })),
    "POST /api/runners": add,
  });
  renderFlow();
  await user.click(await screen.findByRole("radio", { name: "Host" }));
  await user.type(screen.getByRole("textbox", { name: "Host" }), "gpu-box.lan");
  await user.type(screen.getByRole("textbox", { name: "User" }), "ubuntu");
  await user.click(screen.getByRole("button", { name: "Add gpu-box" }));
  expect(await screen.findByText("Confirm you understand the risk first.")).toBeInTheDocument();
  expect(add).not.toHaveBeenCalled();
  expect(
    screen.getByRole("checkbox", { name: /I understand agents on this runner/ }),
  ).toHaveFocus();
});

test("a Host runner is added once the risk is ticked, with the acknowledgement", async () => {
  const user = userEvent.setup();
  const add = vi.fn(() => json({ name: "gpu-box", publicKey: "k" }));
  const api = mockApi({
    "GET /api/runners": () => json(runnersBody({ docker: dockerRunner })),
    "POST /api/runners": add,
    "GET /api/runners/gpu-box": () => json(notConnected()),
  });
  renderFlow();
  await user.click(await screen.findByRole("radio", { name: "Host" }));
  await user.type(screen.getByRole("textbox", { name: "Host" }), "gpu-box.lan");
  await user.type(screen.getByRole("textbox", { name: "User" }), "ubuntu");
  await user.click(screen.getByRole("checkbox", { name: /I understand agents on this runner/ }));
  await user.click(screen.getByRole("button", { name: "Add gpu-box" }));
  await waitFor(() => expect(add).toHaveBeenCalled());
  expect(api.calls.find((c) => c.method === "POST" && c.url === "/api/runners")?.body).toEqual({
    host: "gpu-box.lan",
    port: 22,
    user: "ubuntu",
    name: "gpu-box",
    isolation: "host",
    acknowledgedRisk: true,
  });
});
