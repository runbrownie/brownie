import type {
  BrowserState,
  browserUnsupportedReasonSchema,
  HandbackReason,
  ViewportInput,
  ViewportPhase,
  viewportPausingForSchema,
} from "@brownie/shared";
import { createContext, type ReactNode, type RefObject, useContext, useMemo, useRef } from "react";
import type { z } from "zod";
import { type PhoneKeyboard, usePhoneKeyboardState } from "./phone-keyboard";
import { useViewportSocket } from "./use-viewport-socket";
import { useZoomState, type Zoom } from "./use-zoom";

/** Why this server can't run the browser (browser spec §4.5). */
export type BrowserUnsupported = z.infer<typeof browserUnsupportedReasonSchema>;

/**
 * The browser as this window knows it (browser spec §8.3): the server's `browser{state}`, or, before the
 * socket hears it, `connecting` / `reconnecting`. `pulling` while a start waits for the image; `reason`
 * with `unsupported`; `since` (this window's clock) when it went `starting`, for the elapsed time.
 */
export type ViewportBrowser = {
  state: BrowserState | "connecting" | "reconnecting";
  pulling?: boolean;
  reason?: BrowserUnsupported;
  runner?: string;
  since?: string;
};

/** One of the browser's tabs (browser spec §7.3): `id` is the CDP target id. */
export type ViewportTab = { id: string; url: string; title: string };

/** A task the server named in a refusal: never its command. */
export type RefusedTask = { taskId: string; kind: string; description: string };

/** What a strip notice says, before the hook stamps it with `id` and `at`. */
export type NoticeBody =
  // Someone else got the browser first: `holder` is the driver of the latest control, when known.
  | { kind: "driver_present"; holder: string | null }
  // A Stop and take over's tasks didn't stop within 10 s: the server's list (may be empty).
  | { kind: "stop_failed"; tasks: RefusedTask[] }
  // The takeover was refused because the agent ended (archived, terminated or gone).
  | { kind: "agent_ended" }
  // The relay dropped this window's input or hand-back: it isn't the driver, or the agent isn't paused yet.
  | { kind: "not_driver" }
  | { kind: "pausing" }
  // The server couldn't hand the browser back: this window still drives and can try again.
  | { kind: "hand_back_failed" }
  // This window's Take over couldn't start the browser: the takeover ended (browser spec §8.3, design B6).
  | { kind: "start_failed" }
  // The server refused to close the only tab, or a typed address (its client check is the first guard).
  | { kind: "last_tab" }
  | { kind: "bad_url" }
  // This window drove and the same person took the drive to another window ("Drive here").
  | { kind: "moved" }
  // This window's paste was longer than its cap: only its first `max` characters went (the desktop
  // sink's `paste` at the wire's 10,000, the phone keyboard's key pairs at `PASTE_MAX`).
  | { kind: "paste_truncated"; max: number }
  // The phone's paste row sent its paste (the outcome line: never the text or its length, browser spec §8.6).
  | { kind: "pasted" }
  // The phone's Paste with no text field focused in the page (the last `focus{}` said not editable).
  | { kind: "paste_no_field" }
  // The drive ended; `driver` is who drove (from the control before it), for "your" vs "their".
  | {
      kind: "handed_back";
      reason: Exclude<HandbackReason, "cancelled">;
      driver: { ref: string; name: string } | null;
    };

/**
 * A transient line the strip shows inline (never a toast): a refusal or a race, a moved drive, or a
 * hand-back and why. `at` is when it arrived (ISO); `id` tells two equal notices apart. The hook clears it
 * after `noticeMs(notice)`.
 */
export type ViewportNotice = NoticeBody & { id: number; at: string };

/**
 * A take over refused with `background_work`: the agent has background tasks a plain Take over would wait
 * on. It's not a strip line; Task 2.8's Stop confirm reads it (and `actions.takeOver({stopBackground:
 * true})` or `actions.dismissRefusal()` clears it).
 */
export type BackgroundRefusal = { tasks: RefusedTask[]; at: string };

export type ViewportState = {
  phase: ViewportPhase;
  you: "viewer" | "driver";
  driver: { ref: string; name: string; since: string } | null;
  idleAt?: string;
  pausingFor?: z.infer<typeof viewportPausingForSchema>;
  /** The server says a Stop and take over is stopping the agent's background work (while pausing). */
  stopping?: boolean;
  graceUntil?: string;
  /** This window's clock minus the server's (ms), from the last control's `now`: the server's times (`since`,
   *  `idleAt`, `graceUntil`) are read through `onLocalClock`, so a wrong client clock never moves a countdown. */
  skew?: number;
  viewers: { count: number; names: string[] };
  /** The browser's tabs, while awake: dropped on this window's own reconnect until the server sends them.
   *  `more` counts the pages past the wire's 50, left out of `tabs`. */
  tabs?: { tabs: ViewportTab[]; active: string | null; more?: number };
  browser: ViewportBrowser;
  /** The socket gave up after `MAX_FAILED_ATTEMPTS` attempts that never opened: Retry starts over. */
  gaveUp: boolean;
  /** The driver's focused field, after a tap (browser spec §7.4). */
  focus?: { editable: boolean; rect?: { x: number; y: number; width: number; height: number } };
  /** The answer to this window's latest `hit` (cleared when it asks again). An answer to an earlier ask
   *  that lands after a later one is dropped: `hitsPending` counts the asks not answered yet. */
  hit?: { editable: boolean };
  hitsPending?: number;
  /** width / height of the last frame (or the remembered one): the only frame fact in React state. */
  aspect: number;
  /** This window drove and its own socket is down (the raw `you` before the mask): the server's grace. */
  wasDriving: boolean;
  /** The strip's transient line, if any. */
  notice?: ViewportNotice;
  /** The latest `refused{background_work}`, for the Stop confirm (Task 2.8). */
  backgroundRefusal?: BackgroundRefusal;
};

/** The agent as the view names it in prose: its display name, else its ref. */
export const agentName = (agent: { ref: string; name: string }) => agent.name || agent.ref;

/** The browser is awake: frames, tabs and input. Every other state replaces the image with a line. */
export const isLive = (s: Pick<ViewportState, "browser">): boolean => s.browser.state === "awake";

/** Take over can be pressed: the browser is there, or a Take over starts it (sleeping, unreachable), or the
 *  agent is starting it. Held while the socket hasn't heard the state, gave up, or the setup can't run it. */
export const canTakeOver = (s: Pick<ViewportState, "browser" | "gaveUp">): boolean =>
  !s.gaveUp &&
  (s.browser.state === "awake" ||
    s.browser.state === "sleeping" ||
    s.browser.state === "starting" ||
    s.browser.state === "unreachable");

/** The active tab, when the browser is awake and has one. */
export const activeTab = (s: Pick<ViewportState, "tabs">): ViewportTab | undefined =>
  s.tabs?.tabs.find((t) => t.id === s.tabs?.active);

/** A server clock time (ISO) on this window's clock. */
export const onLocalClock = (iso: string, skew: number | undefined): string =>
  skew ? new Date(Date.parse(iso) + skew).toISOString() : iso;

export type ViewportActions = {
  takeOver(o?: { stopBackground?: true }): void;
  handBack(note?: string): void;
  keepalive(): void;
  /** Starts the socket over after it gave up (`gaveUp`). The driver's Retry on a browser that can't be
   *  reached is `takeOver()`: the server starts it again. */
  retry(): void;
  /** Forwards input to the socket only while this window drives. */
  send(i: ViewportInput): void;
  /** The driver's tab commands (browser spec §7.3); like `send`, only while this window drives. */
  activateTab(id: string): void;
  closeTab(id: string): void;
  navigate(url: string): void;
  paste(text: string): void;
  /** Asks whether the page has a text field at (x, y), in frame pixels; the answer lands in `state.hit`. */
  hit(x: number, y: number): void;
  /** Drops the pending `background_work` refusal (the Stop confirm was dismissed). */
  dismissRefusal(): void;
  /** Shows a line of this window's own making in the strip's notice (a cut paste). */
  notify(n: NoticeBody): void;
};

export type ViewportMeta = {
  frameRef: RefObject<HTMLCanvasElement | null>;
  /** The frame's box: focusable, it takes focus when the strip's own control goes away (Hand back). */
  boxRef: RefObject<HTMLDivElement | null>;
  /** The phone keyboard's hidden field in the frame (while driving): the Keyboard toggle focuses it. */
  keyboardRef: RefObject<HTMLInputElement | null>;
  /** The driver's address field (Task 4.7): ⌘L / Ctrl+L in the frame focuses it. */
  addressRef: RefObject<HTMLInputElement | null>;
  /** Starts the phone's address edit (no field until then): set by the phone's address row while it
   *  can edit, for ⌘L / Ctrl+L. */
  startAddressEdit: RefObject<(() => void) | null>;
  agent: { ref: string; name: string };
};

export type ViewportContextValue = {
  state: ViewportState;
  actions: ViewportActions;
  meta: ViewportMeta;
};

const ViewportContext = createContext<ViewportContextValue | null>(null);

export function useViewport(): ViewportContextValue {
  const v = useContext(ViewportContext);
  if (!v) throw new Error("Viewport parts must be inside a Viewport.Provider");
  return v;
}

const ZoomContext = createContext<Zoom | null>(null);

/** The frame's local phone zoom (`useZoomState`), one per provider: the strip's Zoom toggle and the
 *  frame's touches share it. Its own context, so a zoom re-renders only the parts that read it. */
export function useZoom(): Zoom {
  const z = useContext(ZoomContext);
  if (!z) throw new Error("Viewport parts must be inside a Viewport.Provider");
  return z;
}

const KeyboardContext = createContext<PhoneKeyboard | null>(null);

/** The phone keyboard while this window drives (`usePhoneKeyboardState`), one per provider: the frame's
 *  touches, the Keyboard toggle and the lift share it. */
export function useKeyboard(): PhoneKeyboard {
  const k = useContext(KeyboardContext);
  if (!k) throw new Error("Viewport parts must be inside a Viewport.Provider");
  return k;
}

/** The viewport when inside a provider, else null: for parts that live outside the Browser view (the
 *  header's live line) and also render where no agent layout is mounted. */
export function useViewportOptional(): ViewportContextValue | null {
  return useContext(ViewportContext);
}

/** Owns the viewport socket for the agent `agent.ref`, following it without a remount (the agent layout
 *  it wraps, Agent details' sheet included, stays mounted across agents). The socket is open while
 *  the Browser view is shown, or while this window drives, so a driver can read Chat and keep the drive.
 *  Frames never enter state: they are drawn straight into `meta.frameRef`. */
export function ViewportProvider({
  agent,
  available,
  browserView,
  children,
}: {
  agent: { ref: string; name: string };
  /** The agent's Browser setting is on (live.browser), so there is something to open. */
  available: boolean;
  /** The Browser view is the current route. */
  browserView: boolean;
  children: ReactNode;
}) {
  const frameRef = useRef<HTMLCanvasElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const keyboardRef = useRef<HTMLInputElement | null>(null);
  const addressRef = useRef<HTMLInputElement | null>(null);
  const startAddressEdit = useRef<(() => void) | null>(null);
  const { state, actions } = useViewportSocket({
    ref: agent.ref,
    available,
    browserView,
    frameRef,
  });
  const { ref, name } = agent;
  const meta = useMemo<ViewportMeta>(
    () => ({
      frameRef,
      boxRef,
      keyboardRef,
      addressRef,
      startAddressEdit,
      agent: { ref, name },
    }),
    [ref, name],
  );
  const value = useMemo(() => ({ state, actions, meta }), [state, actions, meta]);
  const zoom = useZoomState(boxRef, frameRef, agent.ref);
  const keyboard = usePhoneKeyboardState(
    keyboardRef,
    state.you === "driver" && state.phase === "driving",
  );
  return (
    <ViewportContext.Provider value={value}>
      <ZoomContext.Provider value={zoom}>
        <KeyboardContext.Provider value={keyboard}>{children}</KeyboardContext.Provider>
      </ZoomContext.Provider>
    </ViewportContext.Provider>
  );
}
