import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { httpDriveClient } from "../drive/client.ts";
import { lastChanges } from "./last-changes.ts";

const folders = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `p${i}`, path: `/shared/p${i}` }));
const emptyPage = () => Response.json({ changes: [], next_cursor: 7 });
/** Lets everything run that doesn't wait for a timer. */
const settle = async () => {
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
};

beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(() => void vi.useRealTimers());

/** `lastChanges` over a drive that answers each call with `answer`. */
function ask(n: number, answer: (url: string) => Promise<Response>) {
  const asked: string[] = [];
  const warn = vi.fn();
  const drive = httpDriveClient({
    url: "http://drive",
    token: async () => "t",
    fetch: async (input) => {
      asked.push(String(input));
      return answer(String(input));
    },
  });
  let changes: Record<string, string> | undefined;
  void lastChanges({ drive, log: { warn } }, folders(n)).then((c) => {
    changes = c;
  });
  return { asked, warn, changes: () => changes };
}

describe("the last changes of many folders", () => {
  test("are answered after 10 s from a drive that hangs, and nothing is asked after that", async () => {
    const { asked, warn, changes } = ask(50, () => new Promise<Response>(() => {}));
    await settle();
    await vi.advanceTimersByTimeAsync(9999);
    await settle();
    expect(changes()).toBeUndefined();

    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(changes()).toEqual({});
    const before = asked.length;
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(asked).toHaveLength(before);
    expect(warn.mock.calls).toEqual([
      [expect.objectContaining({ leftOut: 50 }), expect.any(String)],
    ]);
  });

  test("stop being looked for after 5 s in a folder that only gives empty pages", async () => {
    const { asked, changes } = ask(1, async () => {
      await new Promise((r) => setImmediate(r));
      return emptyPage();
    });
    await settle();
    await vi.advanceTimersByTimeAsync(5000);
    await settle();
    expect(changes()).toEqual({});
    const before = asked.length;
    await settle();
    expect(asked).toHaveLength(before);
  });

  test("stop being looked for in a folder once one kind of change failed there", async () => {
    const { asked, changes } = ask(1, async (url) => {
      await new Promise((r) => setImmediate(r));
      return url.includes("op=move") ? Response.json({}, { status: 500 }) : emptyPage();
    });
    await settle();
    expect(changes()).toEqual({});
    const before = asked.length;
    await settle();
    expect(asked).toHaveLength(before);
  });
});
