import type { ViewportServerMessage } from "@brownie/shared";
import type { FastifyBaseLogger } from "fastify";
import { expect, test } from "vitest";
import { BrowserViews, type ViewManager } from "./view.ts";

const AGENT = "agent-1";
const log = { warn: () => {}, error: () => {}, info: () => {}, debug: () => {} };

function viewsOn(manager: Partial<ViewManager> & { state: ViewManager["state"] }) {
  return new BrowserViews({
    manager: {
      controller: () => undefined,
      onChange: () => () => {},
      attachIfRunning: async () => {},
      ...manager,
    } as ViewManager,
    log: log as unknown as FastifyBaseLogger,
  });
}

test("a viewer that joins after the browser was found unsupported is told why and on which runner", () => {
  const views = viewsOn({
    state: () => "unsupported",
    unsupportedOf: () => ({ reason: "no_browser", runner: "gpu-box" }),
  });
  const sent: ViewportServerMessage[] = [];

  views.open(AGENT, { send: (m) => sent.push(m), maxFps: 30, off: () => {} });

  expect(sent).toEqual([
    { type: "browser", state: "unsupported", reason: "no_browser", runner: "gpu-box" },
  ]);
});
