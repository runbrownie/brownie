import { describe, expect, test } from "vitest";
import { viewportClientMessageSchema as c, viewportServerMessageSchema as s } from "./viewport.ts";

describe("viewport client protocol", () => {
  test("an unknown client field is refused", () => {
    expect(c.safeParse({ type: "key", event: "down", key: "a", extra: 1 }).success).toBe(false);
  });
  test("key text over 8 chars is refused", () => {
    expect(c.safeParse({ type: "key", event: "down", key: "a", text: "123456789" }).success).toBe(
      false,
    );
    expect(c.safeParse({ type: "key", event: "down", key: "a", text: "12345678" }).success).toBe(
      true,
    );
  });
  test("key and code over 32 chars are refused", () => {
    expect(c.safeParse({ type: "key", event: "up", key: "k".repeat(33) }).success).toBe(false);
    expect(c.safeParse({ type: "key", event: "up", key: "a", code: "k".repeat(33) }).success).toBe(
      false,
    );
  });
  test("a hand_back note over 500 chars is refused", () => {
    expect(c.safeParse({ type: "hand_back", note: "n".repeat(501) }).success).toBe(false);
    expect(c.safeParse({ type: "hand_back", note: "n".repeat(500) }).success).toBe(true);
  });
  test("a take_over device over 60 chars is refused", () => {
    expect(c.safeParse({ type: "take_over", device: "d".repeat(61) }).success).toBe(false);
    expect(c.safeParse({ type: "take_over", device: "d".repeat(60) }).success).toBe(true);
  });
  test("maxFps is an int in 1..30", () => {
    for (const maxFps of [0, 31, 1.5])
      expect(c.safeParse({ type: "config", maxFps }).success).toBe(false);
    expect(c.safeParse({ type: "config", maxFps: 30 }).success).toBe(true);
  });
  test("mouse coordinates must be finite and modifiers 0..15", () => {
    const m = { type: "mouse", event: "move", x: 1, y: 2 };
    expect(c.safeParse(m).success).toBe(true);
    expect(c.safeParse({ ...m, x: Number.POSITIVE_INFINITY }).success).toBe(false);
    expect(c.safeParse({ ...m, modifiers: 16 }).success).toBe(false);
    expect(c.safeParse({ ...m, event: "drag" }).success).toBe(false);
  });
});

describe("viewport wire bounds", () => {
  const mouse = { type: "mouse", event: "move", x: 1, y: 2 };
  test("ack seq must be a non-negative integer", () => {
    expect(c.safeParse({ type: "ack", seq: -1 }).success).toBe(false);
    expect(c.safeParse({ type: "ack", seq: 1.5 }).success).toBe(false);
    expect(c.safeParse({ type: "ack", seq: 0 }).success).toBe(true);
  });
  test("mouse with an unknown field is refused", () => {
    expect(c.safeParse({ ...mouse, extra: 1 }).success).toBe(false);
  });
  test("mouse coordinates beyond 1e6 are refused", () => {
    for (const k of ["x", "y"]) {
      expect(c.safeParse({ ...mouse, [k]: 1e6 + 1 }).success).toBe(false);
      expect(c.safeParse({ ...mouse, [k]: -1e6 - 1 }).success).toBe(false);
      expect(c.safeParse({ ...mouse, [k]: 1e6 }).success).toBe(true);
    }
    for (const k of ["deltaX", "deltaY"]) {
      expect(c.safeParse({ ...mouse, event: "wheel", [k]: 1e6 + 1 }).success).toBe(false);
      expect(c.safeParse({ ...mouse, event: "wheel", [k]: -1e6 - 1 }).success).toBe(false);
    }
  });
});

describe("viewport server protocol", () => {
  test("frame width and height must be positive integers", () => {
    const f = { type: "frame", seq: 1, jpeg: "AA", width: 1, height: 2 };
    expect(s.safeParse(f).success).toBe(true);
    expect(s.safeParse({ ...f, width: 0 }).success).toBe(false);
    expect(s.safeParse({ ...f, height: 1.5 }).success).toBe(false);
  });
  test("handed_back accepts each valid reason and refuses an unknown one", () => {
    for (const reason of [
      "handed_back",
      "cancelled",
      "idle",
      "disconnected",
      "server_restart",
      "agent_ended",
    ])
      expect(s.safeParse({ type: "handed_back", by: "x", reason }).success).toBe(true);
    expect(s.safeParse({ type: "handed_back", by: "x", reason: "because" }).success).toBe(false);
  });
  test("refused background is a plain list and a command field is refused (strict)", () => {
    const item = { taskId: "t1", kind: "shell", description: "dev server" };
    const m = { type: "refused", code: "background_work" };
    expect(s.safeParse({ ...m, background: [item] }).success).toBe(true);
    expect(s.safeParse({ ...m, background: [{ ...item, command: "rm -rf /" }] }).success).toBe(
      false,
    );
    expect(s.safeParse({ ...m, background: { tasks: [item], crons: 0 } }).success).toBe(false);
  });
  test("control's stopping is an optional boolean", () => {
    const m = {
      type: "control",
      phase: "pausing",
      driver: { ref: "r", name: "Ada", since: "2026-12-03T00:00:00.000Z" },
      you: "viewer",
    };
    expect(s.safeParse(m).success).toBe(true);
    expect(s.safeParse({ ...m, stopping: true }).success).toBe(true);
    expect(s.safeParse({ ...m, stopping: false }).success).toBe(true);
    expect(s.safeParse({ ...m, stopping: "yes" }).success).toBe(false);
    expect(s.safeParse({ ...m, stopping: 1 }).success).toBe(false);
    expect(s.safeParse({ ...m, stopping: [{ taskId: "t1" }] }).success).toBe(false);
  });
  test("tabs: 50 entries parse, 51 are refused, and title and url are capped", () => {
    const tab = { id: "t", url: "https://a.test/", title: "x" };
    const m = { type: "tabs", tabs: Array.from({ length: 50 }, () => tab), active: "t" };
    expect(s.safeParse(m).success).toBe(true);
    expect(s.safeParse({ ...m, active: null }).success).toBe(true);
    expect(s.safeParse({ ...m, tabs: Array.from({ length: 51 }, () => tab) }).success).toBe(false);
    expect(s.safeParse({ ...m, tabs: [{ ...tab, title: "t".repeat(513) }] }).success).toBe(false);
    expect(s.safeParse({ ...m, tabs: [{ ...tab, url: "u".repeat(2049) }] }).success).toBe(false);
  });
  test("tabs: more is a positive whole count up to 1000, and refused otherwise", () => {
    const m = { type: "tabs", tabs: [], active: null };
    for (const more of [1, 7, 1000]) expect(s.safeParse({ ...m, more }).success).toBe(true);
    for (const more of [0, -1, 1.5, 1001, "3", null])
      expect(s.safeParse({ ...m, more }).success).toBe(false);
  });
  test("browser state is a closed list with an optional pulling and reason", () => {
    for (const state of ["unsupported", "sleeping", "starting", "awake", "unreachable"])
      expect(s.safeParse({ type: "browser", state }).success).toBe(true);
    expect(s.safeParse({ type: "browser", state: "gone" }).success).toBe(false);
    expect(
      s.safeParse({ type: "browser", state: "starting", pulling: true, reason: "rootless" })
        .success,
    ).toBe(true);
    for (const reason of ["rootless", "root", "no_browser"])
      expect(
        s.safeParse({ type: "browser", state: "unsupported", reason, runner: "gpu-box" }).success,
      ).toBe(true);
    expect(s.safeParse({ type: "browser", state: "unsupported", reason: "other" }).success).toBe(
      false,
    );
    expect(s.safeParse({ type: "browser", state: "awake", pulling: false }).success).toBe(false);
  });
  test("focus and hit carry editable, focus an optional rect", () => {
    expect(s.safeParse({ type: "focus", editable: true }).success).toBe(true);
    const rect = { x: 1, y: 2, width: 3, height: 4 };
    expect(s.safeParse({ type: "focus", editable: true, rect }).success).toBe(true);
    expect(s.safeParse({ type: "focus", editable: true, rect: { x: 1 } }).success).toBe(false);
    expect(s.safeParse({ type: "hit", editable: false }).success).toBe(true);
    expect(s.safeParse({ type: "hit" }).success).toBe(false);
  });
  test("the page and source messages are gone", () => {
    expect(s.safeParse({ type: "page", url: "u", title: "t" }).success).toBe(false);
    expect(s.safeParse({ type: "source", connected: true }).success).toBe(false);
  });
  test("error codes gain last_tab, bad_url and start_failed", () => {
    for (const code of ["last_tab", "bad_url", "start_failed"])
      expect(s.safeParse({ type: "error", code }).success).toBe(true);
  });
  test("a frame and an error parse", () => {
    expect(s.safeParse({ type: "frame", seq: 1, jpeg: "AA", width: 1, height: 2 }).success).toBe(
      true,
    );
    expect(s.safeParse({ type: "error", code: "nope" }).success).toBe(false);
  });
  test("paste over 10 000 characters is refused", () => {
    expect(c.safeParse({ type: "paste", text: "p".repeat(10000) }).success).toBe(true);
    expect(c.safeParse({ type: "paste", text: "p".repeat(10001) }).success).toBe(false);
  });
  test("navigate over 2048 is refused", () => {
    expect(c.safeParse({ type: "navigate", url: "u".repeat(2048) }).success).toBe(true);
    expect(c.safeParse({ type: "navigate", url: "u".repeat(2049) }).success).toBe(false);
  });
  test("an unknown field on tab_activate is refused (strict)", () => {
    expect(c.safeParse({ type: "tab_activate", id: "a" }).success).toBe(true);
    expect(c.safeParse({ type: "tab_activate", id: "a", extra: 1 }).success).toBe(false);
    expect(c.safeParse({ type: "tab_close", id: "a" }).success).toBe(true);
    expect(c.safeParse({ type: "tab_close", id: "a", extra: 1 }).success).toBe(false);
  });
  test("hit takes finite coordinates", () => {
    expect(c.safeParse({ type: "hit", x: 1, y: 2 }).success).toBe(true);
    expect(c.safeParse({ type: "hit", x: Number.NaN, y: 2 }).success).toBe(false);
  });
});
