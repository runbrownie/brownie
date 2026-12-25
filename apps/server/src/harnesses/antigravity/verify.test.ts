import { expect, test } from "vitest";
import { verifyGeminiKey } from "./verify.ts";

const KEY = "AIzaFAKE-verify-0123456789";
function stub(r: Response | Error) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fn = async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (r instanceof Error) throw r;
    return r;
  };
  return { fn: fn as typeof fetch, calls };
}
function logs() {
  const lines: string[] = [];
  const log = { warn: (o: object, msg: string) => lines.push(JSON.stringify([o, msg])) };
  return { log, lines };
}

const UNREACHABLE = {
  ok: false,
  kind: "unreachable",
  message: "Couldn't reach Google. Try again.",
};

test("verify: 200 ok, 400 rejected, 500 unreachable; the key isn't in the result", async () => {
  const ok = stub(new Response("{}", { status: 200 }));
  expect(await verifyGeminiKey(KEY, ok.fn)).toEqual({ ok: true });
  expect(ok.calls).toHaveLength(1);
  expect(ok.calls[0]?.url).toBe(
    `https://generativelanguage.googleapis.com/v1beta/models?key=${KEY}`,
  );
  expect(ok.calls[0]?.init?.method ?? "GET").toBe("GET");
  expect(ok.calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);

  for (const status of [400, 403]) {
    const r = await verifyGeminiKey(KEY, stub(new Response(`bad ${KEY}`, { status })).fn);
    expect(r).toEqual({ ok: false, kind: "rejected", message: "Google rejected this key." });
  }
  for (const status of [500, 429, 404]) {
    const r = await verifyGeminiKey(KEY, stub(new Response(KEY, { status })).fn);
    expect(r).toEqual(UNREACHABLE);
    expect(JSON.stringify(r)).not.toContain(KEY);
  }
});

test("a network error is unreachable, and its log is scrubbed of the key", async () => {
  const l = logs();
  const r = await verifyGeminiKey(
    KEY,
    stub(new Error(`connect failed for https://x/v1beta/models?key=${KEY} (${KEY})`)).fn,
    l.log,
  );
  expect(r).toEqual(UNREACHABLE);
  expect(l.lines.length).toBeGreaterThan(0);
  for (const line of l.lines) {
    expect(line).not.toContain(KEY);
    expect(line).not.toContain("AIzaFAKE-");
  }
});
