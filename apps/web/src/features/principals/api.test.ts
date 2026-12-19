import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import { principal } from "@/test/chat-fixtures";
import { refFor } from "@/test/refs";
import {
  applyPrincipalUpdated,
  lookupPrincipals,
  mergePrincipals,
  type PrincipalsCache,
  principalsQueryOptions,
  requestPrincipal,
} from "./api";

afterEach(() => vi.unstubAllGlobals());

test.each([
  ["profiles", ["profiles", "dev"]],
  ["library", ["library", "skills"]],
])("a rename refetches %s, whose rows name agents by handle", (_name, key) => {
  const qc = new QueryClient();
  qc.setQueryData(key, []);
  applyPrincipalUpdated(qc, principal(refFor("dev"), "builder"));
  expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
});

test("a principal_updated that arrives while the principals are still loading is not lost", async () => {
  const lists = [
    [principal(refFor("dev"), "dev")], // read before the rename
    [principal(refFor("dev"), "builder")],
  ];
  const answer = (principals: unknown[]) =>
    new Response(JSON.stringify({ principals }), {
      headers: { "content-type": "application/json" },
    });
  let release: (r: Response) => void = () => {};
  const fetchMock = vi
    .fn()
    .mockImplementationOnce(() => new Promise<Response>((r) => (release = r)))
    .mockImplementationOnce(() => Promise.resolve(answer(lists[1] as unknown[])));
  vi.stubGlobal("fetch", fetchMock);
  const qc = new QueryClient();
  const watch = new QueryObserver(qc, principalsQueryOptions).subscribe(() => {});
  try {
    mergePrincipals(qc, [principal(refFor("dev"), "builder")]);
    release(answer(lists[0] as unknown[]));
    await vi.waitFor(() =>
      expect(
        qc
          .getQueryData<{ byRef: Map<string, { handle: string }> }>(["principals"])
          ?.byRef.get(refFor("dev"))?.handle,
      ).toBe("builder"),
    );
  } finally {
    watch();
  }
});

test("another human's Chief of Staff, asked for by ref, is known by its owner label only", async () => {
  const chief = refFor("or-chief");
  vi.stubGlobal("requestAnimationFrame", (f: () => void) => setTimeout(f, 0));
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            principals: [
              { ref: chief, kind: "agent", private: { ownerLabel: "Or's Chief of Staff" } },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        ),
    ),
  );
  const qc = new QueryClient();
  qc.setQueryData<PrincipalsCache>(principalsQueryOptions.queryKey, {
    byRef: new Map(),
    unknown: new Set(),
  });
  requestPrincipal(qc, chief);
  await vi.waitFor(() =>
    expect(
      qc.getQueryData<PrincipalsCache>(principalsQueryOptions.queryKey)?.ownerLabels?.get(chief),
    ).toBe("Or's Chief of Staff"),
  );
  // Never a principal with a handle: mentions of it still read as nobody.
  expect(qc.getQueryData<PrincipalsCache>(principalsQueryOptions.queryKey)?.byRef.has(chief)).toBe(
    false,
  );
});

test("a lookup with no principals cache loaded answers the handles it found and a hidden Chief's owner label only", async () => {
  const chief = refFor("or-chief");
  const dev = refFor("dev");
  const fetchMock = vi.fn(
    async (_url: RequestInfo | URL) =>
      new Response(
        JSON.stringify({
          principals: [
            principal(dev, "dev"),
            { ref: chief, kind: "agent", private: { ownerLabel: "Or's Chief of Staff" } },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      ),
  );
  vi.stubGlobal("fetch", fetchMock);
  const found = await lookupPrincipals(new QueryClient(), [dev, chief]);
  expect(String(fetchMock.mock.calls[0]?.[0])).toContain(`refs=${dev},${chief}`);
  expect([...found.handles]).toEqual([[dev, "dev"]]);
  expect([...found.ownerLabels]).toEqual([[chief, "Or's Chief of Staff"]]);
});
