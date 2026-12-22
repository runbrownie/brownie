import type { Actor, AnyEvent, ConfigDoc } from "@brownie/shared";
import { expect, test } from "vitest";
import type { OrgAction } from "../chief-of-staff/org-actions.ts";
import { noKitSaves } from "../kits/testing/fake-kits.ts";
import type { AgentRecord } from "../principals/principal-store.ts";
import { testRef } from "../test/principals.ts";
import { ConfigChanges } from "./config-changes.ts";
import type { Effective } from "./config-resolver.ts";
import { ownCapabilities } from "./testing/capabilities.ts";

/** I7 §8.2: who is told when an agent actor changes an agent's config (fake ports, no database). */

const doc = (yaml: Record<string, unknown> = {}): ConfigDoc => ({
  yaml: { runner: "this-machine-host", ...yaml },
  settings: {},
  mcp: { mcpServers: {} },
});
const eff = (d: ConfigDoc): Effective =>
  ({
    doc: d,
    config: { runner: "this-machine-host" },
    library: { skills: {} },
    persona: null,
    capabilities: ownCapabilities(),
  }) as never;

const row = (id: string, handle: string, reportsTo: string | null): AgentRecord =>
  ({
    id,
    handle,
    kind: "persistent",
    reportsTo,
    archivedAt: null,
    terminatedAt: null,
  }) as AgentRecord;

const lead = row("lead-id", "lead", null);
const dev = row("dev-id", "dev", "lead-id");
const hrRow = row("hr-id", "hr", "lead-id");
const solo = row("solo-id", "solo", null);

const agentActor = (r: AgentRecord): Actor => ({
  kind: "agent",
  id: r.id,
  ref: testRef(r.id),
  handle: r.handle,
});

function world(
  extra: Partial<
    Pick<ConstructorParameters<typeof ConfigChanges>[0], "actions" | "secretNames">
  > = {},
) {
  const restarts: { id: string; wake: boolean }[] = [];
  const reportNotices: { managerId: string; reportId: string; by: string; lines: string[] }[] = [];
  const own: { id: string; lines: string[] }[] = [];
  const events: AnyEvent[] = [];
  const changes = new ConfigChanges({
    agents: {
      liveChildren: async () => [],
      liveSessions: async () => [],
      allLive: async () => [],
      currentEffective: async () => undefined,
      kitsOf: async () => [],
    },
    kits: noKitSaves,
    resolver: { libraryOf: async () => ({ skills: {} }) },
    profiles: { scan: async () => {} },
    store: {
      append: async (_id: string, _turn: string | null, event: AnyEvent) => {
        events.push(event);
        return {} as never;
      },
      refOfAgent: async () => "aaaaaaaa",
    },
    runtimes: {
      browserChanged: async () => {},
      get: async () =>
        ({
          hasProcess: () => true,
          appendConfigChanged: async (by: string, changes: string[]) => {
            events.push({ type: "config_changed", by, changes });
          },
        }) as never,
      recordConfigNotice: async (id: string, lines: string[]) => void own.push({ id, lines }),
      recordReportNotice: async (
        managerId: string,
        reportId: string,
        by: string,
        lines: string[],
      ) => void reportNotices.push({ managerId, reportId, by, lines }),
      requestRestart: async (id: string, opts?: { wake?: boolean }) =>
        void restarts.push({ id, wake: opts?.wake === true }),
      setNextImage: () => {},
      imageRef: () => undefined,
      startedOf: () => undefined,
    },
    bus: { publishAll: () => {}, publishToUser: () => {} },
    log: { error: () => {} },
    ...extra,
  });
  return { changes, reportNotices, own, events, restarts };
}

/** The `hr` agent's mention, as Brownie writes it (its principal's ref). */
const HR = `<@${testRef("hr-id")}>`;
const before = eff(doc({ model: "sonnet" }));
const after = eff(doc({ model: "haiku" }));

test("an agent changing a report's config gives the manager one passive notice", async () => {
  const w = world();
  await w.changes.configSaved(dev, agentActor(hrRow), before, after);
  expect(w.reportNotices).toEqual([
    { managerId: "lead-id", reportId: "dev-id", by: HR, lines: ["model: sonnet → haiku"] },
  ]);
  expect(w.events).toEqual([
    { type: "config_changed", by: HR, changes: ["model: sonnet → haiku"] },
  ]);
});

test("the manager changing its own report gets no notice about its own act", async () => {
  const w = world();
  await w.changes.configSaved(dev, agentActor(lead), before, after);
  expect(w.reportNotices).toEqual([]);
});

test("an agent editing itself notifies its own manager", async () => {
  const w = world();
  await w.changes.configSaved(hrRow, agentActor(hrRow), before, after);
  expect(w.reportNotices).toEqual([
    { managerId: "lead-id", reportId: "hr-id", by: HR, lines: ["model: sonnet → haiku"] },
  ]);
});

test("a top-level target has no manager, so nobody is notified", async () => {
  const w = world();
  await w.changes.configSaved(solo, agentActor(hrRow), before, after);
  expect(w.reportNotices).toEqual([]);
});

test("a human actor sends no manager notice", async () => {
  const w = world();
  await w.changes.configSaved(dev, { kind: "human", ref: "k7x2m9qd", handle: "or" }, before, after);
  expect(w.reportNotices).toEqual([]);
  expect(w.own.map((n) => n.id)).toEqual(["dev-id"]);
});

test("a change with no effective difference sends nothing", async () => {
  const w = world();
  await w.changes.configSaved(dev, agentActor(hrRow), before, before);
  expect(w.reportNotices).toEqual([]);
});

test("a failed secret-name lookup still stores the grant, named by its key", async () => {
  const rows: OrgAction[] = [];
  const w = world({
    actions: { emit: async (_by, row) => void rows.push(row), refused: async () => {} },
    secretNames: async () => {
      throw new Error("the vault's rows can't be read");
    },
  });
  const grant = (secrets: Record<string, string>) =>
    ({
      ...eff(doc({ secrets })),
      capabilities: ownCapabilities({ secrets }),
    }) as Effective;
  const chief: Actor = {
    kind: "agent",
    id: hrRow.id,
    ref: testRef(hrRow.id),
    handle: hrRow.handle,
    chiefOfStaff: true,
  };
  await w.changes.configSaved(dev, chief, grant({}), grant({ GH_TOKEN: "gh-token" }));
  expect(rows).toEqual([
    expect.objectContaining({
      verb: "secret_granted",
      effect: "Granted gh-token to @dev",
      detail: "secrets",
    }),
  ]);
});
