import { randomUUID } from "node:crypto";
import { schema } from "@brownie/db";
import type { Actor } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  agent,
  human,
  makeProfileHarness,
  type ProfileHarness,
} from "./testing/profile-harness.ts";

let h: ProfileHarness;
beforeAll(async () => {
  h = await makeProfileHarness();
});
afterAll(() => h.close());

const row = (name: string, secrets: Record<string, string> | null, valid: boolean) =>
  h.db.insert(schema.profiles).values({
    name,
    config: secrets && ({ secrets, bundledSkills: [] } as never),
    valid,
    updatedAt: new Date(),
  });

test("usingSecret lists profiles naming the key, invalid-but-parsed included, sorted", async () => {
  await row("zeta", { A: "k1" }, true);
  await row("alpha", { A: "k1", B: "k1" }, true);
  await row("broken", { A: "k1" }, false);
  await row("unparsed", null, false);
  await row("other", { A: "k2" }, true);
  expect(await h.idx.usingSecret("k1")).toEqual(["alpha", "broken", "zeta"]);
  expect(await h.idx.usingSecret("k2")).toEqual(["other"]);
  expect(await h.idx.usingSecret("none")).toEqual([]);
});

describe("secrets: ENV: key assignments on profile writes", () => {
  const me = human as Extract<Actor, { kind: "human" }>;
  const addSecret = (key: string) =>
    h.db
      .insert(schema.secrets)
      .values({ id: randomUUID(), key, displayName: key, valueEnc: Buffer.from("x") });
  const yamlWith = (secrets: string) =>
    `description: Uses secrets.\nharness: claude\nrunner: this-machine-docker\nsecrets:\n${secrets}`;
  /** A form save of `secrets` over the profile as it is now. */
  const formSave = async (name: string, secrets: Record<string, string>) => {
    const cfg = await h.idx.readConfig(name);
    if (!cfg.doc) throw new Error(`${name} should be valid`);
    return h.idx.writeConfig(
      name,
      { ...cfg.doc, yaml: { ...cfg.doc.yaml, secrets } },
      cfg.hashes,
      me,
    );
  };
  const failure = (p: Promise<unknown>) =>
    p.then(
      () => {
        throw new Error("expected a refusal");
      },
      (e: unknown) => e as { status: number; code: string; message: string; extra: unknown },
    );

  beforeAll(async () => {
    await addSecret("github-token");
  });

  test("a human mapping CLAUDE_CONFIG_DIR is refused: Reserved by Brownie., nothing written", async () => {
    await h.write("res", {
      "profile.yaml": "description: R.\nharness: claude\nrunner: this-machine-docker\n",
    });
    await h.idx.scan();
    const before = await h.read("res", "profile.yaml");
    const e = await failure(formSave("res", { CLAUDE_CONFIG_DIR: "github-token" }));
    expect(e).toMatchObject({
      status: 400,
      code: "invalid_config",
      extra: {
        issues: [
          expect.objectContaining({
            path: "profile.secrets.CLAUDE_CONFIG_DIR",
            message: "Reserved by Brownie.",
          }),
        ],
      },
    });
    expect(await h.read("res", "profile.yaml")).toBe(before);
  });

  test("HTTPS_PROXY: a human may assign it; an agent's write is refused with a constant", async () => {
    await h.write("prx", {
      "profile.yaml": "description: P.\nharness: claude\nrunner: this-machine-docker\n",
    });
    await h.idx.scan();
    const e = await failure(
      h.idx.writeFile(
        "prx",
        "profile.yaml",
        yamlWith("  HTTPS_PROXY: github-token\n"),
        await h.hashOf("prx", "profile.yaml"),
        agent,
      ),
    );
    expect(JSON.stringify(e.extra)).toContain("Only a human can set this.");
    expect(await h.read("prx", "profile.yaml")).not.toContain("HTTPS_PROXY");
    await formSave("prx", { HTTPS_PROXY: "github-token" });
    expect(await h.read("prx", "profile.yaml")).toContain("HTTPS_PROXY: github-token");
  });

  // Review Focus 2.
  test.each(["ghpabc123", "ghp_abc123"])(
    "a pasted token %s as a key is refused on every write path and never echoed",
    async (token) => {
      const name = `tok-${token.includes("_") ? "u" : "p"}`;
      await h.write(name, {
        "profile.yaml": "description: T.\nharness: claude\nrunner: this-machine-docker\n",
      });
      await h.idx.scan();
      const before = await h.read(name, "profile.yaml");
      const human400 = await failure(formSave(name, { GH_TOKEN: token }));
      const agent400 = await failure(
        h.idx.writeFile(
          name,
          "profile.yaml",
          yamlWith(`  GH_TOKEN: ${token}\n`),
          await h.hashOf(name, "profile.yaml"),
          agent,
        ),
      );
      for (const e of [human400, agent400]) {
        expect(e.code).toBe("invalid_config");
        expect(JSON.stringify({ message: e.message, extra: e.extra })).not.toContain(token);
      }
      if (token === "ghpabc123")
        expect(JSON.stringify(human400.extra)).toContain("No such secret.");
      expect(await h.read(name, "profile.yaml")).toBe(before);
    },
  );

  test.each(["sk-ant-x", "glpat-abcDEF123"])(
    "a token as an env name (%s): write 400 and the stored scan issues carry no token",
    async (token) => {
      const name = `tok-${randomUUID().slice(0, 6)}`;
      await h.write(name, { "profile.yaml": yamlWith(`  ${token}: github-token\n`) });
      const [scanned] = await h.idx.scan().then((rows) => rows.filter((r) => r.name === name));
      expect(JSON.stringify(scanned?.issues)).not.toContain(token);
      const [stored] = await h.db
        .select()
        .from(schema.profiles)
        .where(eq(schema.profiles.name, name));
      expect(JSON.stringify(stored)).not.toContain(token);
      expect(JSON.stringify(stored?.issues)).toContain("secrets");

      await h.write("tokok", {
        "profile.yaml": "description: T.\nharness: claude\nrunner: this-machine-docker\n",
      });
      await h.idx.scan();
      const e = await failure(
        h.idx.writeFile(
          "tokok",
          "profile.yaml",
          yamlWith(`  ${token}: github-token\n`),
          await h.hashOf("tokok", "profile.yaml"),
          agent,
        ),
      );
      expect(e.status).toBe(400);
      expect(JSON.stringify({ message: e.message, extra: e.extra })).not.toContain(token);
    },
  );

  // Matches none of the redaction shapes: only the issue's shape keeps it out.
  test.each([
    ["secrets", "secrets:\n  sk-proj-AbCdEf123: GH\n"],
    ["env", "env:\n  sk-proj-AbCdEf123: x\n"],
  ])(
    "a token as a name in %s: the stored issues and the write 400 carry no token",
    async (_map, yaml) => {
      const text = `description: Uses secrets.\nharness: claude\nrunner: this-machine-docker\n${yaml}`;
      const name = `tok-${randomUUID().slice(0, 6)}`;
      await h.write(name, { "profile.yaml": text });
      await h.idx.scan();
      const [stored] = await h.db
        .select()
        .from(schema.profiles)
        .where(eq(schema.profiles.name, name));
      expect(stored?.valid).toBe(false);
      expect(JSON.stringify(stored)).not.toContain("AbCdEf123");

      await h.write("tokok", {
        "profile.yaml": "description: T.\nharness: claude\nrunner: this-machine-docker\n",
      });
      await h.idx.scan();
      const e = await failure(
        h.idx.writeFile(
          "tokok",
          "profile.yaml",
          text,
          await h.hashOf("tokok", "profile.yaml"),
          agent,
        ),
      );
      expect(e.status).toBe(400);
      expect(JSON.stringify({ message: e.message, extra: e.extra })).not.toContain("AbCdEf123");
      // A human's raw save lands, with its issues.
      const saved = await h.idx.writeFile(
        "tokok",
        "profile.yaml",
        text,
        await h.hashOf("tokok", "profile.yaml"),
        human,
      );
      expect(saved.issues.length).toBeGreaterThan(0);
      expect(JSON.stringify(saved.issues)).not.toContain("AbCdEf123");
    },
  );

  test("scan is not write: a deleted secret leaves the profile valid and spawnable; re-creating it needs no rescan", async () => {
    await addSecret("deploy-key");
    await h.write("uses", { "profile.yaml": yamlWith("  DEPLOY_KEY: deploy-key\n") });
    await h.idx.scan();
    expect((await h.idx.spawnable(["uses"])).map((p) => p.name)).toEqual(["uses"]);

    await h.db.delete(schema.secrets).where(eq(schema.secrets.key, "deploy-key"));
    const [row] = await h.idx.scan().then((rows) => rows.filter((r) => r.name === "uses"));
    expect(row?.valid).toBe(true);
    expect(row?.issues).toEqual([
      expect.objectContaining({
        severity: "warning",
        path: "profile.secrets.DEPLOY_KEY",
        message: "No such secret.",
      }),
    ]);
    expect((await h.idx.spawnable(["uses"])).map((p) => p.name)).toEqual(["uses"]);
    // A write is refused while the key is missing.
    await expect(
      formSave("uses", { DEPLOY_KEY: "deploy-key", GH_TOKEN: "github-token" }),
    ).rejects.toMatchObject({
      code: "invalid_config",
    });

    // Re-created: no rescan, and it is still spawnable and writable.
    await addSecret("deploy-key");
    expect((await h.idx.spawnable(["uses"])).map((p) => p.name)).toEqual(["uses"]);
    await formSave("uses", { DEPLOY_KEY: "deploy-key", GH_TOKEN: "github-token" });
    expect(await h.read("uses", "profile.yaml")).toContain("GH_TOKEN: github-token");
  });
});

// Spec 5.5: a secret that can't reach an MCP server is a warning; an agent actor's write or copy is not refused for it.
describe("a secret that can't reach an MCP server never blocks an agent's write or copy", () => {
  const REFUSED_MCP = '{"mcpServers":{"gh":{"command":"gh-mcp","args":["${GH}"]}}}\n';
  const SECRET_YAML =
    "description: Uses a secret.\nharness: claude\nrunner: this-machine-docker\nsecrets:\n  GH: github-token\n";
  beforeAll(async () => {
    await h.db
      .insert(schema.secrets)
      .values({
        id: randomUUID(),
        key: "github-token",
        displayName: "g",
        valueEnc: Buffer.from("x"),
      })
      .onConflictDoNothing();
  });
  const refused = (p: Promise<unknown>) =>
    p.then(
      () => undefined,
      (e: unknown) => e as { code: string; extra: { issues: { severity: string }[] } },
    );

  test("an agent writing the refused mcp.json is saved, and the warning shows on read", async () => {
    await h.write("warn-w", { "profile.yaml": SECRET_YAML, "mcp.json": '{"mcpServers":{}}\n' });
    await h.idx.scan();
    const r = await h.idx.writeFile(
      "warn-w",
      "mcp.json",
      REFUSED_MCP,
      await h.hashOf("warn-w", "mcp.json"),
      agent,
    );
    expect(await h.read("warn-w", "mcp.json")).toBe(REFUSED_MCP);
    expect(r.issues.map((i) => i.severity)).toEqual(["warning"]);
  });

  test("an agent writing an error and a warning together is refused, with the error alone in the payload", async () => {
    await h.write("warn-e", { "profile.yaml": SECRET_YAML, "mcp.json": REFUSED_MCP });
    await h.idx.scan();
    const e = await refused(
      h.idx.writeFile(
        "warn-e",
        "profile.yaml",
        `${SECRET_YAML}env:\n  CLAUDE_CONFIG_DIR: /x\n`,
        await h.hashOf("warn-e", "profile.yaml"),
        agent,
      ),
    );
    expect(e?.code).toBe("invalid_config");
    expect(e?.extra.issues.length).toBeGreaterThan(0);
    expect(e?.extra.issues.every((i) => i.severity === "error")).toBe(true);
  });

  test("an agent copying a profile with the refused secret is not refused", async () => {
    await h.write("warn-src", { "profile.yaml": SECRET_YAML, "mcp.json": REFUSED_MCP });
    await h.idx.scan();
    const r = await h.idx.copyFrom(
      { from: "warn-src", name: "warn-copy", displayName: "C", description: "A copy" },
      agent,
    );
    expect(r.issues.every((i) => i.severity === "warning")).toBe(true);
    expect(await h.read("warn-copy", "mcp.json")).toBe(REFUSED_MCP);
  });
});

describe("the browser proxy password on a profile's form save (browser spec §8.7)", () => {
  const me = human as Extract<Actor, { kind: "human" }>;
  beforeAll(async () => {
    for (const key of ["proxy-ok", "proxy-at"])
      await h.db
        .insert(schema.secrets)
        .values({ id: randomUUID(), key, displayName: key, valueEnc: Buffer.from("x") });
    h.secretValues.set("proxy-ok", "s3:cr#t");
    h.secretValues.set("proxy-at", "has@sign");
  });
  const browser = (password: string) => ({
    enabled: true,
    proxy: { server: "socks5://p.example.com:1080", username: "alice", password },
  });
  const formSave = async (name: string, b: unknown) => {
    const cfg = await h.idx.readConfig(name);
    if (!cfg.doc) throw new Error(`${name} should be valid`);
    return h.idx.writeConfig(
      name,
      { ...cfg.doc, yaml: { ...cfg.doc.yaml, browser: b } },
      cfg.hashes,
      me,
    );
  };

  test("a secret whose value has @ is refused on the password field, and nothing is written", async () => {
    await h.write("px", {
      "profile.yaml": "description: P.\nharness: claude\nrunner: this-machine-docker\n",
    });
    await h.idx.scan();
    const before = await h.read("px", "profile.yaml");
    const e = await formSave("px", browser("proxy-at")).then(
      () => undefined,
      (x: unknown) => x as { status: number; extra: unknown },
    );
    expect(e).toMatchObject({
      status: 400,
      extra: {
        issues: [
          {
            severity: "error",
            file: "profile.yaml",
            path: "profile.browser.proxy.password",
            message: "This secret has @, quotes or spaces",
          },
        ],
      },
    });
    expect(JSON.stringify(e)).not.toContain("has@sign");
    expect(await h.read("px", "profile.yaml")).toBe(before);
  });

  test("a fine value saves", async () => {
    await h.write("py", {
      "profile.yaml": "description: P.\nharness: claude\nrunner: this-machine-docker\n",
    });
    await h.idx.scan();
    await formSave("py", browser("proxy-ok"));
    expect(await h.read("py", "profile.yaml")).toContain("password: proxy-ok");
  });
});
