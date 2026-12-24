import { afterEach, describe, expect, test, vi } from "vitest";
import { RpcError } from "../jsonrpc.ts";
import {
  classifyAgyFinal,
  classifyAgyRpcError,
  classifyAgyToolFailure,
  scrubAgyText,
} from "./refusals.ts";

afterEach(() => vi.useRealTimers());

const INVALID_KEY =
  "\n⚠ agent executor error: generating and executing: Error 400, Message: API key not valid. Please pass a valid API key., Status: INVALID_ARGUMENT, Details: [reason:API_KEY_INVALID domain:googleapis.com metadata:{service:generativelanguage.googleapis.com}] key=AIzaFAKE_123\n";

describe("classifyAgyFinal", () => {
  test("RESOURCE_EXHAUSTED with a reset time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T10:00:00Z"));
    const out = classifyAgyFinal(
      "\n⚠ agent executor error: RESOURCE_EXHAUSTED: quota reached, resets in 2h3m",
      false,
    );
    const now = Math.floor(Date.now() / 1000);
    expect(out).toMatchObject({ type: "rate_limited", status: "rejected", rateLimitType: "quota" });
    expect((out as { resetsAt: number }).resetsAt).toBe(now + 2 * 3600 + 3 * 60);
  });

  test("resets in Xh Ym Zs", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T10:00:00Z"));
    const out = classifyAgyFinal("⚠ Error 429 resets in 1h 2m 3s", false);
    const now = Math.floor(Date.now() / 1000);
    expect((out as { resetsAt: number }).resetsAt).toBe(now + 3723);
  });

  test("code 429 with no reset time has no known reset (0, the inexact pause)", () => {
    expect(classifyAgyFinal("⚠ request failed with code 429", false)).toEqual({
      type: "rate_limited",
      status: "rejected",
      resetsAt: 0,
      rateLimitType: "quota",
    });
  });

  test.each([
    "⚠ Error 402: payment required",
    "⚠ AI credits balance is too low",
    "⚠ the credits balance is too low",
    "⚠ individual quota reached",
  ])("out of quota: %s", (text) => {
    expect(classifyAgyFinal(text, false)).toMatchObject({
      type: "error",
      source: "api",
      code: "agy_out_of_quota",
    });
  });

  test.each([
    "⚠ Authentication required",
    "⚠ VALIDATION_REQUIRED",
    "⚠ account verification required",
    "⚠ you do not have a valid license",
  ])("sign in: %s", (text) => {
    expect(classifyAgyFinal(text, false)).toMatchObject({
      type: "error",
      source: "api",
      code: "agy_sign_in",
    });
  });

  test("invalid API key is a rejected key and the message is scrubbed", () => {
    const out = classifyAgyFinal(INVALID_KEY, false);
    expect(out).toMatchObject({ type: "error", source: "api", code: "agy_key_rejected" });
    expect(JSON.stringify(out)).not.toContain("AIza");
  });

  test("any other warning is a plain scrubbed error", () => {
    expect(classifyAgyFinal("⚠ something else key=AIzaSECRET&x=1", false)).toEqual({
      type: "error",
      source: "api",
      message: "something else key=…&x=1",
    });
  });

  test("ordinary text with usage is not a refusal", () => {
    expect(classifyAgyFinal("Done. Authentication required is a phrase.", true)).toBeUndefined();
    expect(classifyAgyFinal("code 429 in the docs", true)).toBeUndefined();
  });

  test("a warning with usage still counts", () => {
    expect(classifyAgyFinal("\n⚠ Authentication required", true)).toMatchObject({
      code: "agy_sign_in",
    });
  });

  test("no usage, no warning, no known shape is undefined", () => {
    expect(classifyAgyFinal("hello", false)).toBeUndefined();
  });
});

describe("classifyAgyToolFailure", () => {
  test("deny rule", () => {
    expect(classifyAgyToolFailure("run_command: Matches user-configured deny rule.")).toEqual({
      reasonType: "deny_rule",
      reason: "run_command: Matches user-configured deny rule.",
    });
    expect(
      classifyAgyToolFailure(`${"x".repeat(600)} Matches user-configured deny rule.`)?.reason,
    ).toHaveLength(500);
  });
  test("a key in the denied text is scrubbed", () => {
    const reason = classifyAgyToolFailure(
      "read_url_content https://x.test/?key=AIzaSECRET (run_command AIzaSECRET2): Matches user-configured deny rule.",
    )?.reason;
    expect(reason).toBe(
      "read_url_content https://x.test/?key=… (run_command AIza…): Matches user-configured deny rule.",
    );
    expect(reason).not.toContain("SECRET");
  });
  test("other failures", () => {
    expect(classifyAgyToolFailure("exit status 1")).toBeUndefined();
  });
});

describe("classifyAgyRpcError", () => {
  test("-32000 is sign in; the source follows the call", () => {
    expect(
      classifyAgyRpcError(new RpcError(-32000, "Authentication required"), "new"),
    ).toMatchObject({
      type: "error",
      source: "spawn",
      code: "agy_sign_in",
    });
    expect(
      classifyAgyRpcError(new RpcError(-32000, "Authentication required"), "resume"),
    ).toMatchObject({
      source: "resume",
      code: "agy_sign_in",
    });
    expect(classifyAgyRpcError(new RpcError(-32000, "x"), "fork")).toMatchObject({
      source: "spawn",
    });
  });
  test("resume errors", () => {
    expect(
      classifyAgyRpcError(new RpcError(-32002, "Session not found: s"), "resume"),
    ).toMatchObject({
      source: "resume",
      code: "resume_missing",
    });
    expect(
      classifyAgyRpcError(
        new RpcError(-32603, "Failed to read session s; retry, or load it with session/load"),
        "resume",
      ),
    ).toMatchObject({ source: "resume", code: "resume_unreadable" });
  });
  test("anything else", () => {
    expect(classifyAgyRpcError(new RpcError(-32002, "Session not found"), "fork")).toMatchObject({
      source: "spawn",
      code: "agy_rpc_-32002",
    });
    expect(classifyAgyRpcError(new RpcError(-32603, "boom"), "resume")).toMatchObject({
      source: "resume",
      code: "agy_rpc_-32603",
    });
  });
});

describe("scrubAgyText", () => {
  test("keys", () => {
    expect(scrubAgyText("a AIzaSy_abc-1 b key=zzz&q=1 c")).toBe("a AIza… b key=…&q=1 c");
  });
});
