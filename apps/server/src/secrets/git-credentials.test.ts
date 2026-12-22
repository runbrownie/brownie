import { resolveCapabilities } from "@brownie/shared";
import { expect, test } from "vitest";
import { gitCredential } from "./git-credentials.ts";

const PASSWORD = "synthetic-gh-0123456789";

const layer = (git: Record<string, string>) => ({
  source: { kind: "own" as const },
  env: {},
  secrets: {},
  git,
  mcpServers: {},
  skills: [],
  projects: [],
});
const agentWith = (git: Record<string, string>) => ({
  effective: { capabilities: resolveCapabilities([layer(git)]) },
});
const vault = (secrets: Record<string, string>) => ({
  secretValue: async (key: string) => secrets[key],
});

test("a listed https host gets the granted secret", async () => {
  const cred = await gitCredential(
    { protocol: "https", host: "github.com", path: "or/repo.git" },
    agentWith({ "github.com": "gh" }),
    vault({ gh: PASSWORD }),
  );
  expect(cred).toEqual({ username: "x-access-token", password: PASSWORD });
});

test("an unlisted host gets nothing", async () => {
  const cred = await gitCredential(
    { protocol: "https", host: "evil.example.com" },
    agentWith({ "github.com": "gh" }),
    vault({ gh: PASSWORD }),
  );
  expect(cred).toBeUndefined();
});

test("http gets nothing even for a listed host", async () => {
  const cred = await gitCredential(
    { protocol: "http", host: "github.com" },
    agentWith({ "github.com": "gh" }),
    vault({ gh: PASSWORD }),
  );
  expect(cred).toBeUndefined();
});

test("a secret the agent isn't granted gets nothing", async () => {
  // The agent's map names a key the vault no longer has; another agent's key is not reachable through this host.
  const missing = await gitCredential(
    { protocol: "https", host: "github.com" },
    agentWith({ "github.com": "gone" }),
    vault({ other: "another-agents-token" }),
  );
  expect(missing).toBeUndefined();
  const unreadable = await gitCredential(
    { protocol: "https", host: "github.com" },
    agentWith({ "github.com": "gh" }),
    {
      secretValue: async () => {
        throw new Error("undecryptable");
      },
    },
  );
  expect(unreadable).toBeUndefined();
});

test("a host is matched whatever its case, and only exactly", async () => {
  const agent = agentWith({ "github.com": "gh" });
  expect(
    await gitCredential({ protocol: "https", host: "GitHub.com" }, agent, vault({ gh: PASSWORD })),
  ).toEqual({ username: "x-access-token", password: PASSWORD });
  for (const host of ["api.github.com", "github.com.evil.example", "github.com:8443"])
    expect(
      await gitCredential({ protocol: "https", host }, agent, vault({ gh: PASSWORD })),
    ).toBeUndefined();
});
