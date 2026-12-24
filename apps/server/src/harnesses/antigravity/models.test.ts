import { existsSync } from "node:fs";
import { createFakeAgy, type FakeAgy } from "@brownie/harness/testing";
import { expect, onTestFinished, test } from "vitest";
import { type AgyListCredential, agyModelLister } from "./models.ts";

const KEY = "AIzaFAKE-models-0123456789";
const key = (name: string): AgyListCredential => ({ name, kind: "api_key", value: KEY });

async function fake(): Promise<FakeAgy> {
  const f = await createFakeAgy("reply");
  onTestFinished(f.cleanup);
  return f;
}
const rpcs = (f: FakeAgy, method: string) =>
  f.log().filter((e) => e.kind === "rpc" && (e as { method?: string }).method === method).length;
const geminiDirs = (f: FakeAgy) =>
  f.log().flatMap((e) => {
    if (e.kind !== "start") return [];
    const argv = (e as { argv: string[] }).argv;
    return [argv[argv.indexOf("--gemini-dir") + 1] as string];
  });

const EFFORTS = ["low", "medium", "high", "xhigh"];

test("models come from the fake's configOptions, with thought levels as efforts", async () => {
  const f = await fake();
  const lister = agyModelLister({ bin: f.bin, source: { credential: async (n) => key(n ?? "k") } });
  expect(await lister.models("gemini")).toEqual([
    {
      id: "gemini-helium",
      label: "Gemini Helium",
      efforts: EFFORTS,
      defaultEffort: "high",
      default: true,
    },
    {
      id: "gemini-4-hydrogen",
      label: "Gemini Hydrogen",
      efforts: EFFORTS,
      defaultEffort: "high",
      default: false,
    },
  ]);
  expect(lister.efforts("gemini-4-hydrogen")).toEqual(EFFORTS);
  expect(lister.efforts()).toEqual(EFFORTS);
  expect(lister.efforts("gemini-unknown")).toEqual([]);
  // No prompt, no tokens: initialize → authenticate (a key) → session/new → session/close.
  expect(rpcs(f, "session/prompt")).toBe(0);
  expect(rpcs(f, "session/new")).toBe(1);
  expect(rpcs(f, "session/close")).toBe(1);
  expect(rpcs(f, "authenticate")).toBe(1);
});

test("models are cached per credential for 10 minutes", async () => {
  const f = await fake();
  let t = 1_000_000;
  const lister = agyModelLister({
    bin: f.bin,
    now: () => t,
    source: { credential: async (n) => key(n ?? "first") },
  });
  const first = await lister.models("gemini");
  expect(first.length).toBeGreaterThan(0);
  t += 9 * 60_000;
  expect(await lister.models("gemini")).toEqual(first);
  expect(rpcs(f, "session/new")).toBe(1);
  // Another credential has its own list.
  await lister.models("other");
  expect(rpcs(f, "session/new")).toBe(2);
  t += 60_000 + 1;
  expect(await lister.models("gemini")).toEqual(first);
  expect(rpcs(f, "session/new")).toBe(3);
});

test("the throwaway gemini dir is deleted", async () => {
  const f = await fake();
  const lister = agyModelLister({ bin: f.bin, source: { credential: async () => key("k") } });
  await lister.models("k");
  const dirs = geminiDirs(f);
  expect(dirs).toHaveLength(1);
  expect(dirs[0]?.startsWith("/")).toBe(true);
  expect(existsSync(dirs[0] as string)).toBe(false);
});

test("a refused session/new gives [] and still deletes the dir; the next call asks again", async () => {
  const f = await createFakeAgy("auth-required");
  onTestFinished(f.cleanup);
  const lister = agyModelLister({ bin: f.bin, source: { credential: async () => key("k") } });
  expect(await lister.models("k")).toEqual([]);
  expect(await lister.models("k")).toEqual([]);
  expect(rpcs(f, "session/new")).toBe(2);
  for (const d of geminiDirs(f)) expect(existsSync(d)).toBe(false);
});

test("before a list exists there is nothing: no credential, a Google sign-in, no source", async () => {
  const f = await fake();
  expect(await agyModelLister({ bin: f.bin }).models()).toEqual([]);
  const none = agyModelLister({ bin: f.bin, source: { credential: async () => undefined } });
  expect(await none.models()).toEqual([]);
  expect(none.efforts()).toEqual([]);
  const google = agyModelLister({
    bin: f.bin,
    source: { credential: async () => ({ name: "g", kind: "google", accountKey: "abc" }) },
  });
  expect(await google.models("g")).toEqual([]);
  expect(f.log()).toEqual([]);
});

test("the key never reaches the throwaway's argv", async () => {
  const f = await fake();
  const lister = agyModelLister({ bin: f.bin, source: { credential: async () => key("k") } });
  await lister.models("k");
  expect(
    JSON.stringify(
      f
        .log()
        .filter((e) => e.kind === "start")
        .map((e) => (e as { argv: string[] }).argv),
    ),
  ).not.toContain(KEY);
});
