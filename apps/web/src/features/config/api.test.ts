import type { AgentConfigResponse, AgentDetail, ConfigureAgentResponse } from "@brownie/shared";
import { QueryClient } from "@tanstack/react-query";
import { expect, test } from "vitest";
import { agentDetailQueryOptions } from "@/features/session/api";
import { refFor } from "@/test/refs";
import { agentSummary, detail } from "@/test/session-fixtures";
import {
  agentConfigQueryOptions,
  cacheConfigured,
  configureAgentMutation,
  profileConfigQueryOptions,
} from "./api";

const absent = { content: null, hash: null };

test("config queries are keyed per agent and profile and never served stale", () => {
  expect(agentConfigQueryOptions(refFor("ana")).queryKey).toEqual(["agent-config", refFor("ana")]);
  expect(profileConfigQueryOptions("dev").queryKey).toEqual(["profile-config", "dev"]);
  expect(agentConfigQueryOptions(refFor("ana")).staleTime).toBe(0);
  expect(profileConfigQueryOptions("dev").staleTime).toBe(0);
  expect(configureAgentMutation(refFor("ana")).mutationKey).toEqual([
    "agent-config",
    refFor("ana"),
    "save",
  ]);
});

const before = (): AgentConfigResponse => ({
  host: { sysbox: "present", defaultImage: "ghcr.io/runbrownie/brownie/base:main" },
  files: {
    "agent.yaml": { content: "runner: this-machine-docker\n", hash: "h1" },
    "persona.md": absent,
    "settings.json": absent,
    "mcp.json": absent,
    "codex.toml": absent,
    "antigravity.json": absent,
  },
  issues: [],
  identity: {
    values: {
      displayName: "Ana",
      handle: "ana",
      description: "",
      reportsTo: { kind: "human", ref: "k7x2m9qd", handle: "or" },
      color: null,
    },
    version: "v1",
  },
  effective: null,
  status: null,
  changes: [],
  bundledSkills: [],
  capabilities: null,
  spawnedFrom: null,
});

test("a saved config writes the files into the cached GET and marks it for a refetch", () => {
  const qc = new QueryClient();
  const key = agentConfigQueryOptions(refFor("ana")).queryKey;
  const was = before();
  qc.setQueryData(key, was);
  const r: ConfigureAgentResponse = {
    agent: agentSummary({ handle: "ana", displayName: "Ana" }),
    files: {
      ...was.files,
      "agent.yaml": { content: "runner: this-machine-docker\nmodel: opus\n", hash: "h2" },
    },
    saved: { projects: false, identity: false, files: true },
    restart: { self: true, reports: 0 },
  };
  cacheConfigured(qc, refFor("ana"), r);
  expect(qc.getQueryData(key)).toEqual({ ...was, files: r.files });
  // effective and status come only from the GET: the cached one is stale until it refetches.
  expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
});

test("a saved identity: the cached GET takes the server's values and new version at once, the detail the agent", () => {
  const qc = new QueryClient();
  const key = agentConfigQueryOptions(refFor("ana")).queryKey;
  const detailKey = agentDetailQueryOptions(refFor("ana")).queryKey;
  qc.setQueryData(key, before());
  qc.setQueryData<AgentDetail>(detailKey, detail({ handle: "ana", displayName: "Ana" }));
  const agent = agentSummary({
    handle: "builder",
    displayName: "Ana B",
    color: 4,
  });
  const identity: AgentConfigResponse["identity"] = {
    version: "v2",
    values: {
      displayName: "Ana B",
      handle: "builder",
      description: "",
      reportsTo: agent.reportsTo,
      color: 4,
    },
  };
  cacheConfigured(qc, refFor("ana"), {
    agent,
    identity,
    saved: { projects: false, identity: true, files: false },
    restart: { self: true, reports: 0 },
  });
  expect(qc.getQueryData<AgentConfigResponse>(key)?.identity).toEqual(identity);
  expect(qc.getQueryData<AgentDetail>(detailKey)?.agent).toEqual(agent);
});
