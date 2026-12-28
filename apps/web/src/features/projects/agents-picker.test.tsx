import type { AgentSummary } from "@brownie/shared";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ComponentProps, useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createQueryClient } from "@/lib/query-client";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { json, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { agentSummary, dockerRunner, hostRunner } from "@/test/session-fixtures";
import { AgentsPicker } from "./agents-picker";

beforeEach(() => fakeMatchMedia.install(false));
afterEach(() => vi.unstubAllGlobals());

const agent = (handle: string, over: Partial<AgentSummary> = {}) =>
  agentSummary({ handle, displayName: handle, runner: dockerRunner, ...over });

function Host(p: Partial<ComponentProps<typeof AgentsPicker>>) {
  const [picked, setPicked] = useState<string[]>([]);
  return (
    <AgentsPicker
      picked={picked}
      onPick={(ref) => setPicked((all) => [...all, ref])}
      label="Add agents"
      trigger={<button type="button">Add</button>}
      {...p}
    />
  );
}

async function open(agents: AgentSummary[], p: Partial<ComponentProps<typeof AgentsPicker>> = {}) {
  mockApi({ "GET /api/agents?": () => json({ agents, more: false, running: { count: 0 } }) });
  render(
    <QueryClientProvider client={createQueryClient({ queries: { retry: false } })}>
      <Host {...p} />
    </QueryClientProvider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Add" }));
  return screen.findAllByRole("option");
}

test("it offers the live persistent agents by name, and no Chief of Staff, spawned agent or session", async () => {
  const options = await open([
    agent("penny"),
    agent("dev"),
    agent("chief", { chiefOfStaff: true }),
    agent("helper", { kind: "ephemeral" }),
    agent("side", { kind: "session" }),
    agent("old", { archivedAt: "2026-12-01T10:00:00.000Z" }),
  ]);
  expect(options.map((o) => o.textContent)).toEqual([
    expect.stringContaining("@dev"),
    expect.stringContaining("@penny"),
  ]);
});

test("an agent on a Host runner says it has full access", async () => {
  const [dev, penny] = await open([agent("dev", { runner: hostRunner }), agent("penny")]);
  expect(dev).toHaveTextContent(/full access/i);
  expect(penny).not.toHaveTextContent(/full access/i);
});

test("the list stays open after a pick, which shows as Added", async () => {
  await open([agent("dev"), agent("penny")]);
  await userEvent.click(screen.getByRole("option", { name: /@dev/ }));
  expect(screen.getByRole("option", { name: /@dev.*Added/ })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  expect(screen.getByRole("option", { name: /@penny/ })).toHaveAttribute("aria-disabled", "false");
});

test("an agent that is being added says so and can't be picked again", async () => {
  const onPick = vi.fn();
  const [dev] = await open([agent("dev")], {
    adding: new Map([[refFor("dev"), new Date().toISOString()]]),
    onPick,
  });
  expect(dev).toHaveTextContent("Adding…");
  expect(dev).toHaveAttribute("aria-disabled", "true");
});

test("a failed add shows the server's words on its option, which can be picked again", async () => {
  const onPick = vi.fn();
  const [dev] = await open([agent("dev")], {
    failed: new Map([[refFor("dev"), "Couldn't add @dev. Try again."]]),
    onPick,
  });
  expect(within(dev as HTMLElement).getByText("Couldn't add @dev. Try again.")).toBeInTheDocument();
  expect(dev).toHaveAccessibleDescription("Couldn't add @dev. Try again.");
  await userEvent.click(dev as HTMLElement);
  expect(onPick).toHaveBeenCalledWith(refFor("dev"));
});

test("a filter that matches nothing says so", async () => {
  await open([agent("dev")]);
  await userEvent.type(screen.getByRole("combobox"), "zzz");
  expect(screen.queryByRole("option")).toBeNull();
  expect(screen.getByText("No agent matches.")).toBeInTheDocument();
});
