import { expect, test, vi } from "vitest";
import { refreshMainImages } from "./refresh-main.ts";

const BASE = "ghcr.io/runbrownie/brownie/base:main";
const BROWSER = "ghcr.io/runbrownie/brownie/browser:main";
const log = () => ({ info: vi.fn(), warn: vi.fn() });

test("each of Brownie's own :main images is pulled; a release tag or another registry's image is not", async () => {
  const pulled: string[] = [];
  await refreshMainImages(
    { pullLatest: async (ref) => void pulled.push(ref) },
    [BASE, BROWSER, "ghcr.io/runbrownie/brownie/base:0.0.5", "docker.io/me/mine:main", BASE],
    log(),
  );
  expect(pulled).toEqual([BASE, BROWSER]);
});

test("a failed pull is logged and the next image is still pulled", async () => {
  const l = log();
  const pulled: string[] = [];
  await refreshMainImages(
    {
      pullLatest: async (ref) => {
        pulled.push(ref);
        if (ref === BASE) throw new Error("offline");
      },
    },
    [BASE, BROWSER],
    l,
  );
  expect(pulled).toEqual([BASE, BROWSER]);
  expect(l.warn).toHaveBeenCalledTimes(1);
});
