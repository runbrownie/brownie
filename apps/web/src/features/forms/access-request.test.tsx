import type { AgentSummary, FormRequestView, VisiblePrincipalItem } from "@brownie/shared";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { createQueryClient } from "@/lib/query-client";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { type Handler, json, type MockApi, mockApi } from "@/test/mock-api";
import { agentSummary } from "@/test/session-fixtures";
import { FormRequest } from "./form-request";

const DEV_REF = "k7x2m9qd";
const DANA_REF = "d4n4d4n4";
const ME_REF = "m3m3m3m3";
const principal = (ref: string, handle: string): VisiblePrincipalItem => ({
  id: `id-${ref}`,
  ref,
  handle,
  kind: ref === DANA_REF || ref === ME_REF ? "human" : "agent",
  name: handle,
  state: "live",
  avatar: { avatarVersion: null, color: null },
});
const PRINCIPALS = [principal(DEV_REF, "dev"), principal(DANA_REF, "dana")];

const today = (h: number, m: number) => {
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d.toISOString();
};
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

const access = (o: Partial<FormRequestView> = {}): FormRequestView => ({
  id: "fr1",
  kind: "access",
  capability: "browser",
  outcome: null,
  blocker: null,
  title: null,
  reason: "To check the staging deploy",
  fields: [],
  state: "open",
  answers: null,
  declineNote: null,
  createdAt: today(11, 51),
  resolvedAt: null,
  resolvedBy: null,
  deleting: null,
  ...o,
});
const resolvedAs = (o: Partial<FormRequestView>) =>
  access({ state: "answered", outcome: "approved", resolvedAt: today(11, 53), ...o });

let api: MockApi;
let qc: QueryClient;
beforeEach(() => fakeMatchMedia.install(false));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(
  r: FormRequestView,
  {
    got = r as FormRequestView,
    routes = {} as Record<string, Handler>,
    place = "chat" as "chat" | "inbox",
    agents = undefined as AgentSummary[] | undefined,
  } = {},
) {
  api = mockApi({
    "GET /api/principals": () => json({ principals: PRINCIPALS }),
    "GET /api/principals?": () => json({ principals: PRINCIPALS }),
    "GET /api/me": () =>
      json({
        id: "u1",
        ref: ME_REF,
        handle: "me",
        name: "Me",
        email: "me@example.com",
        onboarding: "done",
        chiefOfStaff: null,
      }),
    "GET /api/form-requests/fr1": () => json({ request: { ...got, agentRef: DEV_REF } }),
    ...routes,
  });
  qc = createQueryClient({ queries: { retry: false } });
  if (agents) qc.setQueryData(["agents", "exclude"], agents);
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <FormRequest request={r} agentRef={DEV_REF} place={place} />
        </TooltipProvider>
      </QueryClientProvider>
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(<RouterProvider router={router} />);
  return userEvent.setup();
}
const posts = (suffix: string) =>
  api.calls.filter((c) => c.method === "POST" && c.url.endsWith(suffix));
const approve = () => screen.findByRole("button", { name: "Approve" });

test("the open card names the Browser in its heading, lists the three gives and has no summary line", async () => {
  setup(access());
  const heading = await screen.findByRole("heading", { level: 3, name: "Browser" });
  expect(screen.getByRole("form", { name: "Browser" })).toContainElement(heading);
  await waitFor(() =>
    expect(screen.getByText(/Approving gives/)).toHaveTextContent(/^Approving gives @dev/),
  );
  expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual([
    "its own browser that people can watch and take over",
    "a profile that stays with the agent",
    "a restart when it's idle",
  ]);
  expect(screen.getByText("To check the staging deploy")).toBeInTheDocument();
  expect(screen.queryByText(/Your answers go to/)).toBeNull();
});

test.each([
  ["inbox", true],
  ["chat", false],
] as const)(
  "in the %s the heading takes focus: %s, and Approve never does",
  async (place, focused) => {
    setup(access(), { place });
    const heading = await screen.findByRole("heading", { name: "Browser" });
    const btn = await approve();
    if (focused) await waitFor(() => expect(heading).toHaveFocus());
    else expect(heading).not.toHaveFocus();
    expect(btn).not.toHaveFocus();
  },
);

test("Enter on the heading, and Ctrl+Enter anywhere, don't approve", async () => {
  const user = setup(access(), { place: "inbox" });
  const heading = await screen.findByRole("heading", { name: "Browser" });
  await waitFor(() => expect(heading).toHaveFocus());
  await user.keyboard("{Enter}");
  await user.keyboard("{Control>}{Enter}{/Control}");
  expect(posts("/approve")).toHaveLength(0);
});

test("a blocker from the GET view shows its human line as a status, not an alert, and Approve does nothing on click", async () => {
  const user = setup(access(), { got: access({ blocker: "spawned" }) });
  const alert = await screen.findByText("@dev is a spawned agent, so its settings can't change.");
  expect(screen.queryByRole("alert")).toBeNull();
  const line = alert.closest("p") as HTMLElement;
  expect(line).toHaveAttribute("role", "status");
  const btn = await approve();
  expect(btn).toHaveAttribute("aria-disabled", "true");
  expect(btn.getAttribute("aria-describedby")).toBe(line.id);
  await user.click(btn);
  expect(posts("/approve")).toHaveLength(0);
});

test.each([
  ["rootless", "The built-in browser can't run on gpu-box: its Docker is rootless."],
  ["root", "The built-in browser can't run while Brownie runs as root."],
  ["no_browser", "The built-in browser needs a Docker runner."],
] as const)(
  "the browser blocker is worded by the reason the GET view carries (%s)",
  async (unsupported, line) => {
    setup(access(), {
      got: access({ blocker: "browser_unsupported", unsupported, unsupportedRunner: "gpu-box" }),
    });
    expect(await screen.findByText(line)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  },
);

test("the open Docker inside card names it in its heading and lists its three gives", async () => {
  setup(access({ capability: "docker" }));
  const heading = await screen.findByRole("heading", { level: 3, name: "Docker inside" });
  expect(screen.getByRole("form", { name: "Docker inside" })).toContainElement(heading);
  expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual([
    "its own isolated Docker",
    "disk use in a folder next to its workspace, with no size limit",
    "a restart when it's idle",
  ]);
});

test.each([
  ["no_sysbox", "This host has no Sysbox, so Docker inside can't run."],
  ["unsandboxed", "@dev runs on this machine and already has Docker."],
] as const)(
  "a Docker inside blocker (%s) shows its line as a status, and holds Approve",
  async (blocker, line) => {
    const user = setup(access({ capability: "docker" }), {
      got: access({ capability: "docker", blocker }),
    });
    const text = await screen.findByText(line);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(text.closest("p")).toHaveAttribute("role", "status");
    const btn = await approve();
    expect(btn).toHaveAttribute("aria-disabled", "true");
    await user.click(btn);
    expect(posts("/approve")).toHaveLength(0);
  },
);

test("approving shows 'Approving…' while it's pending, with Decline held, then the resolved entry", async () => {
  let release: (r: Response) => void = () => {};
  const user = setup(access(), {
    routes: {
      "POST /api/form-requests/fr1/approve": () =>
        new Promise<Response>((r) => {
          release = r;
        }),
    },
  });
  await user.click(await approve());
  const busy = await screen.findByRole("button", { name: "Approving…" });
  expect(busy).toHaveAttribute("aria-busy", "true");
  // Both labels stay in the button, so it keeps its width and Decline doesn't move: the one not shown is hidden.
  expect(busy).toHaveTextContent("ApproveApproving…");
  expect(within(busy).getByText("Approve")).toHaveAttribute("aria-hidden", "true");
  expect(busy).toHaveAttribute("aria-disabled", "true");
  const decline = screen.getByRole("button", { name: "Decline" });
  expect(decline).toHaveAttribute("aria-disabled", "true");
  await user.click(decline);
  expect(screen.queryByRole("textbox")).toBeNull();
  release(json({ request: { ...resolvedAs({}), agentRef: DEV_REF } }));
  const entry = await screen.findByRole("group", { name: /Approved · Browser/ });
  expect(entry).toHaveFocus();
  expect(screen.getByRole("status")).toHaveTextContent("Approved");
});

test("a 409 config_needs_repair shows the server's message, and the request stays open to retry", async () => {
  const user = setup(access(), {
    routes: {
      "POST /api/form-requests/fr1/approve": () =>
        json(
          {
            error: {
              code: "config_needs_repair",
              message: "dev's agent.yaml doesn't parse. Fix it, then approve.",
            },
          },
          409,
        ),
    },
  });
  const btn = await approve();
  await user.click(btn);
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "dev's agent.yaml doesn't parse. Fix it, then approve.",
  );
  await waitFor(() => expect(btn).toHaveFocus());
  expect(btn).not.toHaveAttribute("aria-disabled", "true");
  expect(screen.getByRole("button", { name: "Decline" })).toBeInTheDocument();
});

test("a 409 cannot_approve shows the server's line and focus returns to Approve", async () => {
  const user = setup(access(), {
    routes: {
      "POST /api/form-requests/fr1/approve": () =>
        json(
          {
            error: {
              code: "cannot_approve",
              message: "@dev runs on this machine and already has Docker.",
            },
          },
          409,
        ),
    },
  });
  const btn = await approve();
  await user.click(btn);
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "@dev runs on this machine and already has Docker.",
  );
  await waitFor(() => expect(btn).toHaveFocus());
  expect(btn).toHaveAttribute("aria-disabled", "true");
  expect(btn.getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);
});

test("an approve answered already_on shows that resolved entry, never an error", async () => {
  const user = setup(access(), {
    routes: {
      "POST /api/form-requests/fr1/approve": () =>
        json({
          request: {
            ...resolvedAs({ outcome: "already_on", resolvedBy: null, resolvedAt: today(11, 52) }),
            agentRef: DEV_REF,
          },
        }),
    },
  });
  await user.click(await approve());
  expect(await screen.findByRole("group", { name: /Already on · Browser/ })).toBeInTheDocument();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("Decline sends the optional note and shows the declined entry with it", async () => {
  const user = setup(access(), {
    routes: {
      "POST /api/form-requests/fr1/decline": () =>
        json({
          request: {
            ...access({ state: "declined", declineNote: "Not now", resolvedAt: today(11, 54) }),
            agentRef: DEV_REF,
          },
        }),
    },
  });
  await user.click(await screen.findByRole("button", { name: "Decline" }));
  await user.type(screen.getByRole("textbox"), "Not now");
  await user.click(screen.getAllByRole("button", { name: "Decline" })[0] as HTMLElement);
  expect(await screen.findByRole("group", { name: /Declined · Browser/ })).toBeInTheDocument();
  expect(posts("/decline")[0]?.body).toEqual({ note: "Not now" });
  expect(screen.getByText("“Not now”")).toBeInTheDocument();
});

test.each([
  ["approved", resolvedAs({}), "Approved · Browser · 11:53", null],
  [
    "already on, by you",
    resolvedAs({
      outcome: "already_on",
      resolvedAt: today(11, 52),
      resolvedBy: { ref: ME_REF, handle: "me", name: "Me" },
    }),
    "Already on · Browser · 11:52",
    "Turned on by you",
  ],
  [
    "already on, by Dana",
    resolvedAs({
      outcome: "already_on",
      resolvedAt: today(11, 52),
      resolvedBy: { ref: DANA_REF, handle: "dana", name: "Dana Scully" },
    }),
    "Already on · Browser · 11:52",
    "Turned on by Dana Scully",
  ],
  [
    "already on, by Brownie",
    resolvedAs({ outcome: "already_on", resolvedAt: today(11, 52), resolvedBy: null }),
    "Already on · Browser · 11:52",
    "Turned on by Brownie",
  ],
  [
    "declined",
    access({ state: "declined", resolvedAt: today(11, 54) }),
    "Declined · Browser · 11:54",
    null,
  ],
  [
    "expired",
    access({ state: "expired", resolvedAt: today(11, 51) }),
    "Expired · Browser · 11:51",
    null,
  ],
  [
    "withdrawn",
    access({ state: "withdrawn", resolvedAt: today(11, 50) }),
    "Withdrawn · Browser · 11:50",
    null,
  ],
] as const)("a resolved entry, %s", async (_, view, head, line) => {
  setup(view);
  const entry = await screen.findByRole("group");
  expect(entry.querySelector("p")?.textContent).toBe(head);
  if (line) await waitFor(() => expect(entry).toHaveTextContent(line));
  else expect(entry.querySelectorAll("p")).toHaveLength(1);
});

test("a held Decline reads 'Declining…' and keeps 'Decline' hidden in the button", async () => {
  const user = setup(access(), {
    routes: { "POST /api/form-requests/fr1/decline": () => new Promise<Response>(() => {}) },
  });
  await user.click(await screen.findByRole("button", { name: "Decline" }));
  await user.click(screen.getAllByRole("button", { name: "Decline" })[0] as HTMLElement);
  const busy = await screen.findByRole("button", { name: "Declining…" });
  expect(busy).toHaveAttribute("aria-busy", "true");
  expect(within(busy).getByText("Decline")).toHaveAttribute("aria-hidden", "true");
});

test("a resolved entry from another day shows its date with the time", async () => {
  setup(access({ state: "declined", resolvedAt: new Date(2020, 11, 7, 13, 17).toISOString() }));
  const entry = await screen.findByRole("group");
  expect(entry.querySelector("p")?.textContent).toBe("Declined · Browser · 7 Dec 2020, 13:17");
});

test("the reason is shown in quotes with its own direction", async () => {
  setup(access({ reason: "مرحبا" }));
  const reason = await screen.findByText("مرحبا");
  expect(reason).toHaveAttribute("dir", "auto");
  expect(reason.parentElement).toHaveTextContent("“مرحبا”");
});

test("the restart line shows only while the requester is restarting, within 10 minutes", async () => {
  const restarting = agentSummary({
    ref: DEV_REF,
    handle: "dev",
    status: "idle",
    restartPending: true,
  });
  setup(resolvedAs({ resolvedAt: minutesAgo(1) }), { agents: [restarting] });
  await waitFor(() => expect(screen.getByText(/is restarting to use it/)).toBeInTheDocument());
  cleanup();
  setup(resolvedAs({ resolvedAt: minutesAgo(11) }), { agents: [restarting] });
  await screen.findByRole("group");
  expect(screen.queryByText(/restarting to use/)).toBeNull();
  cleanup();
  setup(resolvedAs({ resolvedAt: minutesAgo(1) }), {
    agents: [{ ...restarting, restartPending: false }],
  });
  await screen.findByRole("group");
  expect(screen.queryByText(/restarting to use/)).toBeNull();
});

test("resolved elsewhere while focus is inside: focus moves to the entry, announced", async () => {
  const resolved = resolvedAs({});
  const user = setup(access(), { got: access() });
  const btn = await approve();
  await user.tab();
  expect(btn).toHaveFocus();
  act(() => qc.setQueryData(["form-request", "fr1"], { ...resolved, agentRef: DEV_REF }));
  const entry = await screen.findByRole("group", { name: /Approved · Browser/ });
  await waitFor(() => expect(entry).toHaveFocus());
  expect(screen.getByRole("status")).toHaveTextContent("Approved");
});
