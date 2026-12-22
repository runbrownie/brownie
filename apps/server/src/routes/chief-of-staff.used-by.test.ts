import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import type { AgentsUsage, CredentialsUsage, DailyUsage, Totals } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { insertTurn } from "../agents/testing/rows.ts";
import { kitDoc } from "../kits/testing/kit-files.ts";
import { makeTestApp, TEST_ORIGIN } from "../test/helpers.ts";

/**
 * Vis rows 17-19: used-by lists, the refusals that must name a dependant, and usage, as the Chief of Staff's owner O
 * (who sees it) and as another human B (to whom it is not found, its spend one anonymous line). One app, one set of
 * people: C (O's Chief of Staff) and bea-dev (B's agent) use the same secret, kit, project, profile, skill and
 * credential, so every list has one entry B sees and one only O sees.
 */
type T = Awaited<ReturnType<typeof makeTestApp>>;
let t: T;
let cookies: { owner: string; "other human": string };
let cRef: string;
let childRef: string;
const C_HANDLE = "or-chief-of-staff";
const LABEL = "Or's Chief of Staff";
let credentialId: string;

const viewers = [
  ["owner", true],
  ["other human", false],
] as const;

beforeAll(async () => {
  t = await makeTestApp();
  const o = await t.signUpUser({ handle: "or", name: "Or Levi" });
  const b = await t.signUpUser({ handle: "bea", name: "Bea Stone" });
  cookies = { owner: o.cookie, "other human": b.cookie };
  credentialId = randomUUID();
  await t.db.insert(schema.credentials).values({
    id: credentialId,
    name: "shared",
    harness: "claude",
    kind: "api_key",
    valueEnc: t.app.vault.seal("shared-value", `credentials:${credentialId}`),
  });
  const uses = {
    credential: "shared",
    secrets: { GH_TOKEN: "shared-key" },
    kits: ["acme"],
    projects: ["repo"],
    may_spawn: ["writer"],
    skills: ["tdd"],
  };
  // Kit `private` and skill `cos-only` are C's alone.
  const c = await t.seedAgent({
    handle: C_HANDLE,
    reportsTo: o.user.id,
    yaml: { ...uses, kits: ["acme", "private"], skills: ["tdd", "cos-only"] },
  });
  await t.db.update(schema.agents).set({ chiefOfStaff: true }).where(eq(schema.agents.id, c.id));
  cRef = c.ref;
  await t.seedAgent({ handle: "bea-dev", reportsTo: b.user.id, yaml: uses });
  // An agent C spawned: visible to everyone, its spawner hidden from B.
  const child = await t.seedAgent({ handle: "c-helper", reportsTo: c.id });
  await t.db.update(schema.agents).set({ kind: "ephemeral" }).where(eq(schema.agents.id, child.id));
  childRef = child.ref;

  expect(
    (
      await as("owner", "POST", "/api/secrets", {
        key: "shared-key",
        displayName: "Shared",
        value: "s3cret-value",
      })
    ).statusCode,
  ).toBe(201);
  for (const name of ["acme", "private"])
    expect((await as("owner", "POST", "/api/kits", { name })).statusCode).toBe(201);
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "bwn-cos-repo-")));
  expect(
    (await as("owner", "POST", "/api/projects", { name: "repo", hostPath: dir })).statusCode,
  ).toBe(201);
  expect(
    (
      await as("owner", "POST", "/api/profiles", {
        name: "writer",
        description: "Writes.",
        harness: "claude",
      })
    ).statusCode,
  ).toBe(201);
});
afterAll(async () => t.close());

const as = (who: keyof typeof cookies, method: string, url: string, payload?: unknown) =>
  t.app.inject({
    method: method as "GET",
    url,
    ...(payload ? { payload: payload as object } : {}),
    headers: { cookie: cookies[who], origin: TEST_ORIGIN },
  });

/** C's handle is in the owner's body; neither its handle nor its ref is ever in B's. */
const expectNoC = (body: string, sees: boolean) => {
  expect(body.includes(C_HANDLE)).toBe(sees);
  if (!sees) expect(body).not.toContain(cRef);
};

describe("row 17: used-by lists", () => {
  test.each(viewers)("%s: the secret's used-by lists the Chief of Staff: %s", async (who, sees) => {
    const res = await as(who, "GET", "/api/secrets");
    const secret = (
      res.json() as { secrets: { key: string; usedBy: { agents: { handle: string }[] } }[] }
    ).secrets.find((s) => s.key === "shared-key");
    expect(secret?.usedBy.agents.map((a) => a.handle)).toEqual(
      sees ? ["bea-dev", C_HANDLE] : ["bea-dev"],
    );
    expectNoC(res.body, sees);
  });

  test("the other human's secret used-by count is one less than the owner's", async () => {
    const count = async (who: keyof typeof cookies) =>
      (
        (await as(who, "GET", "/api/secrets")).json() as {
          secrets: { key: string; usedBy: { agents: unknown[] } }[];
        }
      ).secrets.find((s) => s.key === "shared-key")?.usedBy.agents.length ?? 0;
    expect(await count("other human")).toBe((await count("owner")) - 1);
  });

  test.each(viewers)(
    "%s: a renamed secret's used-by lists the Chief of Staff: %s",
    async (who, sees) => {
      const res = await as(who, "PATCH", "/api/secrets/shared-key", { displayName: "Shared" });
      expect(res.statusCode).toBe(200);
      expectNoC(res.body, sees);
    },
  );

  test.each(viewers)(
    "%s: the credential's used-by lists the Chief of Staff: %s",
    async (who, sees) => {
      const res = await as(who, "GET", "/api/credentials");
      const cred = (
        res.json() as { credentials: { name: string; usedBy: string[] }[] }
      ).credentials.find((c) => c.name === "shared");
      expect(cred?.usedBy).toEqual(sees ? ["bea-dev", C_HANDLE] : ["bea-dev"]);
      expectNoC(res.body, sees);
    },
  );

  test.each(viewers)("%s: the kit's carriers list the Chief of Staff: %s", async (who, sees) => {
    const detail = await as(who, "GET", "/api/kits/acme");
    expect(
      (
        detail.json() as { kit: { carriers: { agents: { handle: string }[] } } }
      ).kit.carriers.agents.map((a) => a.handle),
    ).toEqual(sees ? ["bea-dev", C_HANDLE] : ["bea-dev"]);
    expectNoC(detail.body, sees);
    const list = (await as(who, "GET", "/api/kits")).json() as {
      kits: { name: string; carriedBy: { agents: number } }[];
    };
    expect(list.kits.find((k) => k.name === "acme")?.carriedBy.agents).toBe(sees ? 2 : 1);
  });

  test.each(viewers)("%s: the project's grants list the Chief of Staff: %s", async (who, sees) => {
    const res = await as(who, "GET", "/api/projects");
    const p = (res.json() as { projects: { name: string; grantedTo: string[] }[] }).projects.find(
      (x) => x.name === "repo",
    );
    expect(p?.grantedTo).toEqual(sees ? ["bea-dev", C_HANDLE] : ["bea-dev"]);
    expectNoC(res.body, sees);
  });

  test.each(viewers)(
    "%s: the profile's spawners list the Chief of Staff: %s",
    async (who, sees) => {
      const detail = await as(who, "GET", "/api/profiles/writer");
      expect(
        (
          detail.json() as { profile: { spawnableBy: { handle: string }[] } }
        ).profile.spawnableBy.map((a) => a.handle),
      ).toEqual(sees ? ["bea-dev", C_HANDLE] : ["bea-dev"]);
      expectNoC(detail.body, sees);
      const list = (await as(who, "GET", "/api/profiles")).json() as {
        profiles: { name: string; spawnableBy: number }[];
      };
      expect(list.profiles.find((p) => p.name === "writer")?.spawnableBy).toBe(sees ? 2 : 1);
    },
  );

  test.each(viewers)(
    "%s: the Library skill's users list the Chief of Staff: %s",
    async (who, sees) => {
      const detail = await as(who, "GET", "/api/library/skills/unknown/tdd");
      expect(
        (detail.json() as { users: { agents: { handle: string }[] } }).users.agents.map(
          (a) => a.handle,
        ),
      ).toEqual(sees ? ["bea-dev", C_HANDLE] : ["bea-dev"]);
      expectNoC(detail.body, sees);
      const list = await as(who, "GET", "/api/library/skills");
      const row = (
        list.json() as {
          groups: { kind: string; skills: { name: string; usedBy: { agents: number } }[] }[];
        }
      ).groups
        .find((g) => g.kind === "unknown")
        ?.skills.find((s) => s.name === "tdd");
      expect(row?.usedBy.agents).toBe(sees ? 2 : 1);
    },
  );
});

describe("row 18: a refusal names a hidden dependant by its label", () => {
  // Each delete is refused while bea-dev and C use the value; B's refusal names C only by the label.
  test.each(viewers)(
    "%s: deleting the kit is refused and names the Chief of Staff by %s",
    async (who, sees) => {
      const res = await as(who, "DELETE", "/api/kits/acme");
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("kit_in_use");
      expectNoC(res.body, sees);
      expect(res.body.includes(LABEL)).toBe(!sees);
      expect(await kitDoc(t.db, "acme", "kit.yaml")).not.toBeNull();
    },
  );

  test.each(viewers)(
    "%s: deleting the credential is refused and names the Chief of Staff by %s",
    async (who, sees) => {
      const res = await as(who, "DELETE", "/api/credentials/shared");
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("credential_in_use");
      expectNoC(res.body, sees);
      expect(res.body.includes(LABEL)).toBe(!sees);
      const [still] = await t.db
        .select({ id: schema.credentials.id })
        .from(schema.credentials)
        .where(eq(schema.credentials.id, credentialId));
      expect(still).toBeDefined();
    },
  );

  test.each(viewers)(
    "%s: deleting the project is refused and names the Chief of Staff by %s",
    async (who, sees) => {
      const res = await as(who, "DELETE", "/api/projects/repo");
      expect(res.statusCode).toBe(409);
      expectNoC(res.body, sees);
      expect(res.body.includes(LABEL)).toBe(!sees);
      expect((await as(who, "GET", "/api/projects")).json().projects).toHaveLength(1);
    },
  );

  test.each(viewers)(
    "%s: deleting the profile is refused and names the Chief of Staff by %s",
    async (who, sees) => {
      const res = await as(who, "DELETE", "/api/profiles/writer");
      expect(res.statusCode).toBe(409);
      expectNoC(res.body, sees);
      expect(res.body.includes(LABEL)).toBe(!sees);
      expect((await as(who, "GET", "/api/profiles/writer")).statusCode).toBe(200);
    },
  );

  test("only a hidden Chief of Staff carries it: the other human's delete is still refused, by the label", async () => {
    const listed = (await as("other human", "GET", "/api/kits/private")).json() as {
      kit: { carriers: { agents: unknown[] } };
    };
    expect(listed.kit.carriers.agents).toEqual([]);
    const res = await as("other human", "DELETE", "/api/kits/private");
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({ agents: [], chiefsOfStaff: [LABEL] });
    expect(res.json().error.message).toContain(`Carried by: ${LABEL}.`);
    expectNoC(res.body, false);
    expect(await kitDoc(t.db, "private", "kit.yaml")).not.toBeNull();
  });
});

describe("row 18: removing a Library source a hidden Chief of Staff uses", () => {
  let sourceId: string;
  beforeAll(async () => {
    const [owner] = await t.db
      .select({ id: schema.principals.id })
      .from(schema.principals)
      .where(eq(schema.principals.handle, "or"));
    const [row] = await t.db
      .insert(schema.skillSources)
      .values({
        kind: "github",
        repo: "acme/skills",
        subpath: "",
        branch: "main",
        commit: "a".repeat(40),
        state: "ready",
        skills: ["cos-only"],
        startedAt: new Date(),
        addedById: owner?.id as string,
        addedAt: new Date(),
      })
      .returning();
    sourceId = row?.id as string;
  });

  test.each(viewers)(
    "%s: the removal is refused and names the Chief of Staff by %s",
    async (who, sees) => {
      const res = await as(who, "DELETE", `/api/library/sources/${sourceId}`);
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("in_use");
      expectNoC(res.body, sees);
      expect(res.body.includes(LABEL)).toBe(!sees);
      if (!sees) expect(res.json().error.message).toBe(`Used by ${LABEL}.`);
      const [still] = await t.db
        .select({ deletedAt: schema.skillSources.deletedAt })
        .from(schema.skillSources)
        .where(eq(schema.skillSources.id, sourceId));
      expect(still?.deletedAt).toBeNull();
    },
  );
});

describe("row 19: usage", () => {
  const cost = (n: number): Totals => ({
    costUsd: n,
    costComplete: true,
    inputTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 0,
    cachedInputTokens: 0,
    turns: 1,
  });
  const idOf = async (ref: string) => {
    const [r] = await t.db
      .select({ id: schema.principals.id })
      .from(schema.principals)
      .where(eq(schema.principals.ref, ref));
    return r?.id as string;
  };

  beforeAll(async () => {
    const at = new Date(Date.now() - 60 * 60_000);
    const turn = async (id: string, ref: string, usd: number) =>
      insertTurn(t.sql, {
        id,
        agentId: await idOf(ref),
        startedAt: at,
        costUsd: usd,
        credentialId,
      });
    await turn("u-c", cRef, 2);
    await turn("u-b", t.seededRef("bea-dev"), 1);
    await turn("u-child", childRef, 0.5);
  });

  test.each(viewers)(
    "%s: /api/usage/agents has a row for the Chief of Staff: %s",
    async (who, sees) => {
      const res = await as(who, "GET", "/api/usage/agents?days=7");
      expect(res.statusCode).toBe(200);
      const body = res.json() as AgentsUsage;
      expect(body.agents.some((a) => a.ref === cRef)).toBe(sees);
      // The agent C spawned stays listed, its spawner named only for the owner.
      const child = body.agents.find((a) => a.ref === childRef);
      expect(child?.total.costUsd).toBe(0.5);
      expect(child?.spawner?.ref).toBe(sees ? cRef : undefined);
      expect(body.chiefsOfStaff).toEqual(
        sees ? undefined : { label: "Chiefs of Staff", total: cost(2) },
      );
      expectNoC(res.body, sees);
    },
  );

  test.each(viewers)(
    "%s: the credential's usage names the Chief of Staff: %s, else one Chiefs of Staff line",
    async (who, sees) => {
      const res = await as(who, "GET", "/api/usage/credentials?days=7");
      const row = (res.json() as CredentialsUsage).credentials.find((c) => c.name === "shared");
      expect(row?.agents.map((a) => a.handle)).toEqual(
        sees ? [C_HANDLE, "bea-dev", "c-helper"] : ["bea-dev", "c-helper"],
      );
      expect(row?.chiefsOfStaff).toEqual(
        sees ? undefined : { label: "Chiefs of Staff", costUsd: 2 },
      );
      expectNoC(res.body, sees);
    },
  );

  test("the other human's totals equal the owner's: the visible rows plus the Chiefs of Staff line", async () => {
    const read = async (who: keyof typeof cookies) => {
      const agents = (await as(who, "GET", "/api/usage/agents?days=7")).json() as AgentsUsage;
      const creds = (
        await as(who, "GET", "/api/usage/credentials?days=7")
      ).json() as CredentialsUsage;
      const daily = (await as(who, "GET", "/api/usage/daily?days=7")).json() as DailyUsage;
      const top = agents.agents.filter((a) => !a.spawner);
      const sum =
        top.reduce((s, a) => s + (a.total.costUsd ?? 0), 0) +
        (agents.chiefsOfStaff?.total.costUsd ?? 0);
      const shared = creds.credentials.find((c) => c.name === "shared");
      const lines =
        (shared?.agents.reduce((s, a) => s + (a.costUsd ?? 0), 0) ?? 0) +
        (shared?.chiefsOfStaff?.costUsd ?? 0);
      return {
        sum,
        lines,
        credentialTotal: shared?.totals,
        unattributed: creds.unattributed,
        daily: daily.days,
      };
    };
    const owner = await read("owner");
    expect(owner.sum).toBe(3.5);
    expect(owner.lines).toBe(3.5);
    expect(await read("other human")).toEqual(owner);
  });

  test.each(viewers)("%s: the Chief of Staff's own usage page answers: %s", async (who, sees) => {
    const res = await as(who, "GET", `/api/agents/${cRef}/usage?days=7`);
    expect(res.statusCode).toBe(sees ? 200 : 404);
    expect(res.body.includes(C_HANDLE)).toBe(sees);
  });

  test.each(viewers)(
    "%s: the usage page of an agent the Chief of Staff spawned never names it",
    async (who) => {
      const res = await as(who, "GET", `/api/agents/${childRef}/usage?days=7`);
      expect(res.statusCode).toBe(200);
      expectNoC(res.body, false);
    },
  );
});

/**
 * Both humans own a Chief of Staff, each with one turn: each sees their own as a normal row and the other's only as
 * the anonymous "Chiefs of Staff" line. An app of its own, so the numbers above stay as they are.
 */
describe("row 19: usage with a Chief of Staff on each side", () => {
  type U = Awaited<ReturnType<typeof makeTestApp>>;
  let u: U;
  let ck: { owner: string; "other human": string };
  const refs: Record<string, string> = {};
  const handles = { owner: "or-chief-of-staff", "other human": "bea-chief-of-staff" } as const;
  const usd = (n: number): Totals => ({
    costUsd: n,
    costComplete: true,
    inputTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 0,
    cachedInputTokens: 0,
    turns: 1,
  });

  beforeAll(async () => {
    u = await makeTestApp();
    const o = await u.signUpUser({ handle: "or", name: "Or Levi" });
    const b = await u.signUpUser({ handle: "bea", name: "Bea Stone" });
    ck = { owner: o.cookie, "other human": b.cookie };
    const cred = randomUUID();
    await u.db.insert(schema.credentials).values({
      id: cred,
      name: "pair",
      harness: "claude",
      kind: "api_key",
      valueEnc: u.app.vault.seal("pair-value", `credentials:${cred}`),
    });
    const at = new Date(Date.now() - 60 * 60_000);
    for (const [who, owner, cost] of [
      ["owner", o.user.id, 2],
      ["other human", b.user.id, 3],
    ] as const) {
      const c = await u.seedAgent({ handle: handles[who], reportsTo: owner });
      await u.db
        .update(schema.agents)
        .set({ chiefOfStaff: true })
        .where(eq(schema.agents.id, c.id));
      refs[who] = c.ref;
      await insertTurn(u.sql, {
        id: `pair-${who}`,
        agentId: c.id,
        startedAt: at,
        costUsd: cost,
        credentialId: cred,
      });
    }
  });
  afterAll(async () => u.close());

  const read = (who: keyof typeof ck, url: string) =>
    u.app.inject({ method: "GET", url, headers: { cookie: ck[who] } });

  test.each([
    ["owner", "other human", 3],
    ["other human", "owner", 2],
  ] as const)(
    "%s sees their own Chief of Staff as a row and %s's as the Chiefs of Staff line only",
    async (me, other, otherCost) => {
      const res = await read(me, "/api/usage/agents?days=7");
      const body = res.json() as AgentsUsage;
      expect(body.agents.map((a) => a.ref)).toEqual([refs[me]]);
      expect(body.chiefsOfStaff).toEqual({ label: "Chiefs of Staff", total: usd(otherCost) });
      expect(res.body).toContain(handles[me]);
      expect(res.body).not.toContain(handles[other]);
      expect(res.body).not.toContain(refs[other] as string);
      const cr = await read(me, "/api/usage/credentials?days=7");
      const row = (cr.json() as CredentialsUsage).credentials.find((c) => c.name === "pair");
      expect(row?.agents.map((a) => a.handle)).toEqual([handles[me]]);
      expect(row?.chiefsOfStaff).toEqual({ label: "Chiefs of Staff", costUsd: otherCost });
      expect(cr.body).not.toContain(handles[other]);
    },
  );
});
