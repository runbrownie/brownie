import { z } from "zod";
import { backgroundTaskSchema } from "./background.ts";
import { handbackReasonSchema } from "./events.ts";

/** Viewport spec §4.2: Brownie's own viewport protocol. Browsers never see a source's upstream messages. */

/** A mouse coordinate or wheel delta's bound, either way. */
export const VIEWPORT_COORD_MAX = 1e6;
const coord = z.number().finite().min(-VIEWPORT_COORD_MAX).max(VIEWPORT_COORD_MAX);

export const VIEWPORT_MAX_FPS = 30;
export const VIEWPORT_NOTE_MAX = 500;
export const VIEWPORT_DEVICE_MAX = 60;
export const VIEWPORT_KEY_MAX = 32;
export const VIEWPORT_CODE_MAX = 32;
export const VIEWPORT_TEXT_MAX = 8;
/** The tab list's limits (§11): the relay cuts an upstream title and URL to these before they reach the wire. */
export const VIEWPORT_TITLE_MAX = 512;
export const VIEWPORT_URL_MAX = 2048;
export const VIEWPORT_TABS_MAX = 50;
/** The most a `tabs` message's `more` counts: past it the row's "+N more" says 1000. */
export const VIEWPORT_TABS_MORE_MAX = 1000;
export const VIEWPORT_PASTE_MAX = 10000;

const modifiers = z.number().int().min(0).max(15);

export const viewportClientMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ack"), seq: z.number().int().nonnegative() }).strict(),
  z
    .object({ type: z.literal("config"), maxFps: z.number().int().min(1).max(VIEWPORT_MAX_FPS) })
    .strict(),
  z
    .object({
      type: z.literal("take_over"),
      stopBackground: z.literal(true).optional(),
      device: z.string().max(VIEWPORT_DEVICE_MAX).optional(),
    })
    .strict(),
  z
    .object({ type: z.literal("hand_back"), note: z.string().max(VIEWPORT_NOTE_MAX).optional() })
    .strict(),
  z.object({ type: z.literal("keepalive") }).strict(),
  z
    .object({
      type: z.literal("mouse"),
      event: z.enum(["press", "release", "move", "wheel"]),
      x: coord,
      y: coord,
      button: z.enum(["left", "middle", "right"]).optional(),
      clicks: z.number().int().min(0).max(10).optional(),
      deltaX: coord.optional(),
      deltaY: coord.optional(),
      modifiers: modifiers.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("key"),
      event: z.enum(["down", "up"]),
      key: z.string().min(1).max(VIEWPORT_KEY_MAX),
      code: z.string().max(VIEWPORT_CODE_MAX).optional(),
      text: z.string().max(VIEWPORT_TEXT_MAX).optional(),
      modifiers: modifiers.optional(),
    })
    .strict(),
  z.object({ type: z.literal("tab_activate"), id: z.string() }).strict(),
  z.object({ type: z.literal("tab_close"), id: z.string() }).strict(),
  z.object({ type: z.literal("navigate"), url: z.string().max(VIEWPORT_URL_MAX) }).strict(),
  z.object({ type: z.literal("paste"), text: z.string().max(VIEWPORT_PASTE_MAX) }).strict(),
  z.object({ type: z.literal("hit"), x: coord, y: coord }).strict(),
]);
export type ViewportClientMessage = z.infer<typeof viewportClientMessageSchema>;
export type ViewportInput = Extract<ViewportClientMessage, { type: "mouse" | "key" }>;

export const viewportPhaseSchema = z.enum(["watching", "pausing", "driving", "grace"]);
export type ViewportPhase = z.infer<typeof viewportPhaseSchema>;

export const viewportPausingForSchema = z.enum(["turn", "compaction", "start", "stop", "tasks"]);

export const viewportRefusedCodeSchema = z.enum([
  "background_work",
  "driver_present",
  "stop_failed",
  "agent_ended",
]);

export const browserStateSchema = z.enum([
  "unsupported",
  "sleeping",
  "starting",
  "awake",
  "unreachable",
]);
export type BrowserState = z.infer<typeof browserStateSchema>;

export const browserUnsupportedReasonSchema = z.enum(["rootless", "root", "no_browser"]);

export const viewportServerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("frame"),
    seq: z.number().int(),
    jpeg: z.string(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }),
  z
    .object({
      type: z.literal("tabs"),
      tabs: z
        .array(
          z
            .object({
              id: z.string(),
              url: z.string().max(VIEWPORT_URL_MAX),
              title: z.string().max(VIEWPORT_TITLE_MAX),
            })
            .strict(),
        )
        .max(VIEWPORT_TABS_MAX),
      active: z.string().nullable(),
      /** Pages past the first `VIEWPORT_TABS_MAX`, left out of `tabs` (the tab row's "+N more"), capped at
       *  `VIEWPORT_TABS_MORE_MAX`. */
      more: z.number().int().positive().max(VIEWPORT_TABS_MORE_MAX).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("browser"),
      state: browserStateSchema,
      pulling: z.literal(true).optional(),
      reason: browserUnsupportedReasonSchema.optional(),
      /** The runner's label, with `reason` (CPO cl.55). */
      runner: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("focus"),
      editable: z.boolean(),
      /** The focused field's box, in frame pixels. */
      rect: z
        .object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })
        .strict()
        .optional(),
    })
    .strict(),
  z.object({ type: z.literal("hit"), editable: z.boolean() }).strict(),
  z.object({
    type: z.literal("control"),
    phase: viewportPhaseSchema,
    driver: z.object({ ref: z.string(), name: z.string(), since: z.string() }).nullable(),
    you: z.enum(["viewer", "driver"]),
    /** The server's clock when this was sent: the client measures its own clock's offset from it, so the idle
     *  countdown and the elapsed times never depend on the client's clock being right. */
    now: z.string().optional(),
    idleAt: z.string().optional(),
    pausingFor: viewportPausingForSchema.optional(),
    /** A Stop and take over is stopping the agent's background work (the runtime's `stopping`), while pausing. */
    stopping: z.boolean().optional(),
    graceUntil: z.string().optional(),
    viewers: z
      .object({ count: z.number().int().nonnegative(), names: z.array(z.string()) })
      .optional(),
  }),
  z.object({
    type: z.literal("refused"),
    code: viewportRefusedCodeSchema,
    // Strict: viewers never see a task's command, so a stray field is refused, not passed on.
    background: z
      .array(backgroundTaskSchema.pick({ taskId: true, kind: true, description: true }).strict())
      .optional(),
  }),
  z.object({ type: z.literal("handed_back"), by: z.string(), reason: handbackReasonSchema }),
  z.object({
    type: z.literal("error"),
    code: z.enum([
      "bad_message",
      "not_driver",
      "pausing",
      "hand_back_failed",
      "last_tab",
      "bad_url",
      "start_failed",
    ]),
  }),
]);
export type ViewportServerMessage = z.infer<typeof viewportServerMessageSchema>;
