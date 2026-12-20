import { expect, test, vi } from "vitest";
import { z } from "zod";
import { ApiError, apiDownload, apiFetch } from "./api-fetch.ts";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("parses a 2xx body with the schema and sends bearer + json body", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => json(200, { ok: true }));
  const out = await apiFetch("/api/x", {
    baseUrl: "http://h:1",
    token: "t",
    method: "POST",
    body: { a: 1 },
    schema: z.object({ ok: z.boolean() }),
    fetchImpl,
  });
  expect(out).toEqual({ ok: true });
  const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe("http://h:1/api/x");
  const headers = new Headers(init.headers);
  expect(headers.get("authorization")).toBe("Bearer t");
  expect(headers.get("content-type")).toBe("application/json");
  expect(init.body).toBe('{"a":1}');
});

test("turns Brownie error bodies into ApiError", async () => {
  const fetchImpl = vi.fn(async () =>
    json(404, { error: { code: "not_found", message: "Not found" } }),
  );
  const err = await apiFetch("/api/x", { schema: z.any(), fetchImpl }).catch((e) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect(err).toMatchObject({ status: 404, code: "not_found", message: "Not found" });
});

test("turns better-auth error bodies into ApiError", async () => {
  const fetchImpl = vi.fn(async () =>
    json(422, { code: "HANDLE_TAKEN", message: "Handle is taken" }),
  );
  const err = await apiFetch("/api/auth/sign-up/email", { schema: z.any(), fetchImpl }).catch(
    (e) => e,
  );
  expect(err).toMatchObject({ status: 422, code: "HANDLE_TAKEN" });
});

test("non-json errors get code http_<status>", async () => {
  const fetchImpl = vi.fn(async () => new Response("boom", { status: 502 }));
  const err = await apiFetch("/api/x", { schema: z.any(), fetchImpl }).catch((e) => e);
  expect(err).toMatchObject({ status: 502, code: "http_502" });
});

test("ApiError keeps the whole error object as body", async () => {
  const fetchImpl = vi.fn(async () =>
    json(409, { error: { code: "changed_on_disk", message: "Changed", currentHash: "abc" } }),
  );
  const err = await apiFetch("/api/x", { schema: z.any(), fetchImpl }).catch((e) => e);
  expect(err.body).toMatchObject({ code: "changed_on_disk", currentHash: "abc" });
});

test("text sends the raw string as text/plain", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => json(200, { ok: true }));
  await apiFetch("/api/x", {
    method: "PUT",
    text: "a\nb",
    schema: z.object({ ok: z.boolean() }),
    fetchImpl,
  });
  const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
  expect(init.body).toBe("a\nb");
  const headers = new Headers(init.headers);
  expect(headers.get("content-type")).toBe("text/plain; charset=utf-8");
});

test("zip sends the file's bytes as application/zip", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => json(201, { ok: true }));
  const zip = new Blob([new Uint8Array([0x50, 0x4b])]);
  await apiFetch("/api/x/import", {
    method: "POST",
    zip,
    schema: z.object({ ok: z.boolean() }),
    fetchImpl,
  });
  const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
  expect(init.body).toBe(zip);
  expect(new Headers(init.headers).get("content-type")).toBe("application/zip");
});

test("apiDownload resolves to the file's bytes, and a refusal is the ApiError", async () => {
  const ok = vi.fn<typeof fetch>(async () => new Response(new Uint8Array([0x50, 0x4b])));
  const blob = await apiDownload("/api/x/export", { fetchImpl: ok });
  expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([0x50, 0x4b]);
  const refused = vi.fn<typeof fetch>(async () =>
    json(413, { error: { code: "export_too_large", message: "Too large." } }),
  );
  await expect(apiDownload("/api/x/export", { fetchImpl: refused })).rejects.toMatchObject({
    status: 413,
    code: "export_too_large",
    message: "Too large.",
  });
});
