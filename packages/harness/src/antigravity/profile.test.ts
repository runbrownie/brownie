import { describe, expect, it } from "vitest";
import { RpcError } from "../jsonrpc.ts";
import type { AgentRuntimeSpec } from "../types.ts";
import { AGY_ARGS, AGY_COMMANDS, agyProfile } from "./profile.ts";

const spec = (o: Partial<AgentRuntimeSpec> & { env?: Record<string, string> } = {}) =>
  ({ cwd: "/w", env: {}, ...o }) as unknown as AgentRuntimeSpec;

describe("agyProfile", () => {
  it("args put --gemini-dir last", () => {
    expect(agyProfile.args(spec({ env: { BROWNIE_AGY_HOME: "/h/agy" } }))).toEqual([
      ...AGY_ARGS,
      "--gemini-dir",
      "/h/agy",
    ]);
    expect(AGY_ARGS).toEqual(["acp", "--disable-telemetry"]);
  });

  it("args without BROWNIE_AGY_HOME throw", () => {
    expect(() => agyProfile.args(spec())).toThrow("BROWNIE_AGY_HOME is missing");
  });

  it("config options: model then thought_level; effort unset leaves only model", () => {
    expect(
      agyProfile.configOptions(spec({ model: "gemini-helium", effort: "low" } as never)),
    ).toEqual([
      ["model", "gemini-helium"],
      ["thought_level", "low"],
    ]);
    expect(agyProfile.configOptions(spec({ model: "gemini-helium" } as never))).toEqual([
      ["model", "gemini-helium"],
    ]);
    expect(agyProfile.configOptions(spec())).toEqual([]);
  });

  it("fork meta is the jetbrains air fork shape", () => {
    expect(agyProfile.forkMeta("step-3")).toEqual({
      jetbrains: { air: { fork: { messageId: "step-3" } } },
    });
  });

  it("authenticates with the API key only when one is set", async () => {
    const calls: [string, unknown][] = [];
    const call = async (m: string, p: unknown) => {
      calls.push([m, p]);
      return {};
    };
    await agyProfile.afterInitialize?.(call, spec());
    expect(calls).toEqual([]);
    await agyProfile.afterInitialize?.(call, spec({ env: { GEMINI_API_KEY: "k" } }));
    expect(calls).toEqual([["authenticate", { methodId: "gemini-api-key" }]]);
  });

  it("usage reads _meta.antigravity.turnUsage", () => {
    expect(
      agyProfile.usageMeta({
        _meta: {
          antigravity: {
            turnUsage: {
              inputTokens: 1,
              outputTokens: 2,
              cachedReadTokens: 3,
              cachedWriteTokens: 4,
              thoughtTokens: 5,
            },
          },
        },
      }),
    ).toEqual({
      inputTokens: 1,
      outputTokens: 2,
      cachedReadTokens: 3,
      cachedWriteTokens: 4,
      thoughtTokens: 5,
    });
    expect(agyProfile.usageMeta({})).toBeUndefined();
  });

  it("retries resume only on -32603; has no session meta; lists the pre-start commands", () => {
    expect(agyProfile.retryResume?.(new RpcError(-32603, "x"))).toBe(true);
    expect(agyProfile.retryResume?.(new RpcError(-32000, "x"))).toBe(false);
    expect(agyProfile.sessionMeta?.(spec())).toBeUndefined();
    expect(AGY_COMMANDS.map((c) => c.name)).toEqual([
      "browser",
      "compact",
      "goal",
      "grill-me",
      "learn",
      "plan",
      "schedule",
      "swarm",
      "usage",
    ]);
  });
});
