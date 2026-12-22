import type { AgentSummary } from "@brownie/shared";
import { agentSummarySchema } from "@brownie/shared";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { render, screen } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { refFor } from "@/test/refs";
import { allCapabilities, hostRunner } from "@/test/session-fixtures";
import { LiveLine, liveFact, TasksLineText } from "./live-line";

const now = new Date(2026, 10, 21, 15, 0);
const at = (h: number, m: number, dayOffset = 0) =>
  new Date(2026, 10, 21 + dayOffset, h, m).toISOString();

function agent(over: Partial<AgentSummary> = {}): AgentSummary {
  return agentSummarySchema.parse({
    ref: refFor("dev"),
    handle: "dev",
    displayName: "Dev",
    description: "",
    status: "idle",
    turnOpen: false,
    runner: hostRunner,
    harness: "claude",
    harnessCapabilities: allCapabilities,
    kind: "persistent",
    reportsTo: { kind: "human", ref: refFor("or"), handle: "or" },
    model: null,
    effort: null,
    credential: null,
    depth: 0,
    archivedAt: null,
    restartPending: false,
    restartWaitingOn: 0,
    restartChanges: [],
    chiefOfStaff: false,
    ...over,
  });
}

const ctx = { now };
const bgTask = (
  id: string,
  kind: "agent" | "shell" | "monitor" | "other",
  h: number,
  m: number,
  dayOffset = 0,
) => ({ taskId: id, kind, description: "x", startedAt: at(h, m, dayOffset) });
const terminated = {
  status: "terminated" as const,
  terminatedAt: at(14, 32),
  terminatedBy: { ref: "aaaaaaaa", handle: "lead" },
};

describe("liveFact priority", () => {
  test("terminated beats errored", () => {
    const f = liveFact(agent({ ...terminated, lastError: "boom", errorKind: "crash" }), ctx);
    expect(f?.kind).toBe("terminated");
  });

  test("errored beats pulling and a pending restart; the first line shows, the full text is the title", () => {
    const f = liveFact(
      agent({
        status: "errored",
        lastError: "It broke\nstack trace here",
        errorKind: "crash",
        pulling: true,
        restartPending: true,
      }),
      ctx,
    );
    expect(f).toMatchObject({
      kind: "errored",
      text: "It broke",
      title: "It broke\nstack trace here",
    });
  });

  test("the first non-empty line of the error shows", () => {
    expect(
      liveFact(agent({ status: "errored", lastError: "\n  \n  Real one \nmore" }), ctx)?.text,
    ).toBe("Real one");
  });

  test("rate-limited alone has no fact: the badge says it", () => {
    expect(
      liveFact(agent({ status: "rate_limited", rateLimitedUntil: at(15, 30) }), ctx),
    ).toBeNull();
  });

  test("a pulling agent says so", () => {
    expect(liveFact(agent({ status: "queued", pulling: true }), ctx)).toMatchObject({
      kind: "queued",
      text: "Pulling the image…",
    });
  });

  test("queued with nothing to wait on says nothing", () => {
    expect(liveFact(agent({ status: "queued" }), ctx)).toBeNull();
  });

  test("a pending move reads the short form with the runner's label, neutral, in both cases", () => {
    const to = "gpu-box";
    for (const status of ["hibernated", "idle"] as const)
      expect(
        liveFact(agent({ status, pendingMove: { to, from: "This machine (Docker)" } }), ctx),
      ).toMatchObject({
        kind: "move",
        text: "Moves to gpu-box",
      });
  });

  test("restart pending", () => {
    expect(liveFact(agent({ restartPending: true }), ctx)).toMatchObject({
      kind: "restart",
      text: "Restarts when idle",
    });
  });

  test("a credential-only restart reads Restart pending, the cause in the title", () => {
    expect(
      liveFact(agent({ restartPending: true, restartChanges: ["credential changed"] }), ctx),
    ).toMatchObject({ kind: "restart", text: "Restart pending", title: "credential changed" });
  });

  test("a waiting agent's fact counts its tasks with the oldest start", () => {
    const f = liveFact(
      agent({
        status: "waiting",
        background: {
          tasks: [
            bgTask("1", "shell", 14, 2),
            bgTask("2", "shell", 14, 5),
            bgTask("3", "monitor", 14, 9),
          ],
          crons: 0,
        },
      }),
      ctx,
    );
    expect(f).toMatchObject({
      kind: "tasks",
      text: "Waiting on 2 shells, 1 monitor · since 14:02",
      head: "Waiting on 2 shells, 1 monitor",
      short: "Waiting on 3 tasks",
      since: "since 14:02",
    });
  });

  test("an agent working on background tasks after the turn", () => {
    expect(
      liveFact(
        agent({
          status: "working",
          turnOpen: false,
          background: {
            tasks: [bgTask("1", "agent", 14, 2), bgTask("2", "agent", 14, 5)],
            crons: 0,
          },
        }),
        ctx,
      )?.text,
    ).toBe("2 subagents in background · since 14:02");
  });

  test("during a turn there's no tasks fact", () => {
    const background = { tasks: [bgTask("1", "shell", 14, 2)], crons: 0 };
    expect(liveFact(agent({ status: "working", turnOpen: true, background }), ctx)).toBeNull();
  });

  test("since past midnight uses the inbox format", () => {
    expect(
      liveFact(
        agent({
          status: "waiting",
          background: { tasks: [bgTask("1", "shell", 23, 10, -1)], crons: 0 },
        }),
        ctx,
      )?.text,
    ).toBe("Waiting on 1 shell · since yesterday 23:10");
  });

  test("crons show only with no tasks", () => {
    const background = { tasks: [bgTask("1", "shell", 14, 2)], crons: 2 };
    expect(liveFact(agent({ status: "waiting", background }), ctx)?.kind).toBe("tasks");
  });

  test("crons keep it awake", () => {
    expect(liveFact(agent({ background: { tasks: [], crons: 2 } }), ctx)).toMatchObject({
      kind: "crons",
      text: "Kept awake by 2 crons",
    });
    expect(liveFact(agent({ background: { tasks: [], crons: 1 } }), ctx)?.text).toBe(
      "Kept awake by 1 cron",
    );
  });

  test("tasks come before crons; restart before tasks", () => {
    const background = { tasks: [bgTask("1", "shell", 14, 2)], crons: 2 };
    expect(liveFact(agent({ status: "waiting", background }), ctx)?.kind).toBe("tasks");
    expect(
      liveFact(agent({ status: "waiting", background, restartPending: true }), ctx)?.kind,
    ).toBe("restart");
  });

  test("idle has no fact", () => {
    expect(liveFact(agent(), ctx)).toBeNull();
  });
});

describe("terminated wording", () => {
  test("by an agent, with the deletion day", () => {
    const f = liveFact(agent({ ...terminated, workspaceGraceEndsAt: at(21, 53, 2) }), ctx);
    expect(f?.text).toMatch(/^Terminated by @lead · 14:32 · deletes \w{3} 21:53$/);
  });
  test("pinned and deleted drive folders", () => {
    expect(liveFact(agent({ ...terminated, workspacePinned: true }), ctx)?.text).toBe(
      "Terminated by @lead · 14:32 · drive folder pinned",
    );
    expect(liveFact(agent({ ...terminated, workspaceDeletedAt: at(14, 40) }), ctx)?.text).toBe(
      "Terminated by @lead · 14:32 · drive folder deleted",
    );
  });
  test("by the inactivity TTL", () => {
    expect(liveFact(agent({ ...terminated, terminatedBy: null }), ctx)?.text).toMatch(
      /^Terminated after 3 days without activity · 14:32/,
    );
  });
});

test("times are absolute: never 'ago' or seconds", () => {
  const facts = [
    liveFact(agent({ ...terminated, workspaceGraceEndsAt: at(21, 53, 2) }), ctx),
    liveFact(
      agent({ status: "waiting", background: { tasks: [bgTask("1", "shell", 14, 2)], crons: 0 } }),
      ctx,
    ),
  ];
  for (const f of facts) {
    expect(f?.text).not.toMatch(/ago|\d+\s?s\b|:\d\d:\d\d/);
  }
});

describe("LiveLine", () => {
  test("shows the fact in a status region, with its title", () => {
    render(<LiveLine fact={{ kind: "errored", text: "It broke", title: "It broke\nmore" }} />);
    const el = screen.getByRole("status");
    expect(el).toHaveTextContent("It broke");
    expect(el).toHaveAttribute("title", "It broke\nmore");
  });

  test("a runner error reads 'text · Open runner · Open session', with the runner name kept whole", async () => {
    const root = createRootRoute({
      component: () => (
        <LiveLine
          fact={{ kind: "errored", text: "gpu-box is unreachable", runner: "gpu-box" }}
          sessionOf="aaaaaaaa"
        />
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/settings/runners/$name" }),
        createRoute({ getParentRoute: () => root, path: "/agents/$ref/session" }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    render(<RouterProvider router={router} />);
    await screen.findByRole("link", { name: "Open runner" });
    expect(document.body).toHaveTextContent("gpu-box is unreachable · Open runner · Open session");
    expect(screen.getByRole("status")).toHaveTextContent("gpu-box is unreachable");
  });

  test("no fact: an empty status region", () => {
    render(<LiveLine fact={null} />);
    const el = screen.getByRole("status", { hidden: true });
    expect(el).toBeEmptyDOMElement();
  });
});

describe("LiveLine tasks fact", () => {
  const fact = {
    kind: "tasks" as const,
    text: "Waiting on 2 shells, 1 monitor · since 14:02",
    head: "Waiting on 2 shells, 1 monitor",
    short: "Waiting on 3 tasks",
    since: "since 14:02",
  };
  test("LiveLine itself draws only a quiet status region: the line lives in the trigger", () => {
    render(<LiveLine fact={fact} />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByRole("status", { hidden: true })).toBeEmptyDOMElement();
  });
  test("the line text: since first to go, then the total for the full counts; since is outside the name", () => {
    const { container } = render(<TasksLineText fact={fact} />);
    expect(container.querySelector("[data-suffix]")).toBeNull();
    expect(container.querySelector(".\\@max-\\[16rem\\]\\:hidden")).toHaveTextContent(
      "Waiting on 2 shells, 1 monitor",
    );
    expect(container.querySelector(".hidden.\\@max-\\[16rem\\]\\:inline")).toHaveTextContent(
      "Waiting on 3 tasks",
    );
    const since = container.querySelector("[data-since]");
    expect(since).toHaveTextContent("· since 14:02");
    expect(since).toHaveAttribute("aria-hidden", "true");
  });
  test("a single kind never collapses to a total: no short span, no 16rem class", () => {
    const { container } = render(
      <TasksLineText fact={{ ...fact, head: "Waiting on 2 shells", short: undefined }} />,
    );
    expect(container.querySelector(".\\@max-\\[16rem\\]\\:hidden")).toBeNull();
    expect(container.querySelector(".\\@max-\\[16rem\\]\\:inline")).toBeNull();
    expect(container).toHaveTextContent("Waiting on 2 shells · since 14:02");
  });
  test("the Working line's suffix is its own span", () => {
    const { container } = render(
      <TasksLineText
        fact={{ ...fact, head: "7 tasks", short: undefined, suffix: " in background" }}
      />,
    );
    const suffix = container.querySelector("[data-suffix]");
    expect(suffix?.textContent).toBe(" in background");
    expect(container).toHaveTextContent("7 tasks in background · since 14:02");
  });
  test("liveFact leaves out the short head for a single kind", () => {
    const f = liveFact(
      agent({
        status: "waiting",
        background: { tasks: [bgTask("1", "shell", 14, 2), bgTask("2", "shell", 14, 3)], crons: 0 },
      }),
      ctx,
    );
    expect(f).toMatchObject({ kind: "tasks", head: "Waiting on 2 shells" });
    expect(f).not.toHaveProperty("short");
  });
  test("liveFact builds the full and the short head", () => {
    const f = liveFact(
      agent({
        status: "working",
        background: {
          tasks: [bgTask("1", "shell", 14, 2), bgTask("2", "monitor", 14, 3)],
          crons: 0,
        },
      }),
      ctx,
    );
    expect(f).toMatchObject({
      kind: "tasks",
      head: "1 shell, 1 monitor",
      short: "2 tasks",
      suffix: " in background",
    });
  });
});

describe("restart line (I2 §7.3)", () => {
  test("names what the restart applies, at most three kinds, the full list in the title", () => {
    const restartChanges = [
      "model: sonnet → opus",
      "added skill release",
      "added allow rule `Bash(git push:*)`",
      "added allow rule `Bash(git pull:*)`",
      "env LOG_LEVEL changed",
      "MCP server github added",
      "effort: low → high",
    ];
    const f = liveFact(agent({ restartPending: true, restartChanges }), ctx);
    expect(f).toMatchObject({
      kind: "restart",
      text: "Restarts when idle to apply: model, 1 skill, 2 rules and 3 more",
      title: restartChanges.join("\n"),
    });
  });

  test("no known changes keeps the plain line", () => {
    const f = liveFact(agent({ restartPending: true }), ctx);
    expect(f).toMatchObject({ text: "Restarts when idle" });
    expect(f?.title).toBeUndefined();
  });
});
