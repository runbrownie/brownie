import {
  type ViewportInput,
  type ViewportServerMessage,
  viewportServerMessageSchema,
} from "@brownie/shared";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { isMobileNow } from "@/hooks/use-mobile";
import { signedSocketUrl } from "@/lib/signed-url";
import { viewportDevice } from "./device";
import {
  canTakeOver,
  type NoticeBody,
  type ViewportActions,
  type ViewportBrowser,
  type ViewportNotice,
  type ViewportState,
} from "./viewport-context";

/** Reconnect backoff after an unexpected close: 500 ms doubling, capped at 15 s, no jitter (one socket
 *  per window, so there is no herd to spread). The attempt count resets only once a socket has stayed
 *  open for STABLE_MS, so a server that accepts and immediately closes keeps backing off. */
export const RECONNECT_BASE_MS = 500;
export const RECONNECT_MAX_MS = 15_000;
export const STABLE_MS = 5_000;
/** Consecutive attempts that never reached `open` (a refused upgrade shows as close 1006) before giving up
 *  (`gaveUp`); the Retry action starts over. */
export const MAX_FAILED_ATTEMPTS = 5;
const DEFAULT_ASPECT = 16 / 10;
const DESKTOP_FPS = 10;
const MOBILE_FPS = 5;

const aspectKey = (ref: string) => `viewport-aspect:${ref}`;
function readAspect(ref: string): number {
  try {
    const n = Number(sessionStorage.getItem(aspectKey(ref)));
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_ASPECT;
  } catch {
    return DEFAULT_ASPECT;
  }
}
function writeAspect(ref: string, aspect: number) {
  try {
    sessionStorage.setItem(aspectKey(ref), String(aspect));
  } catch {}
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** The viewport socket's path, `maxFps` included: it is signed with the rest of the query, so the link can't be
 *  replayed with another frame rate. */
const viewportPath = (ref: string) =>
  `/api/agents/${encodeURIComponent(ref)}/viewport?maxFps=${isMobileNow() ? MOBILE_FPS : DESKTOP_FPS}`;

/** How long the strip's notice stays: "Handed back · 14:32" and "Moved to another window" about 4 s (spec
 *  §8.2); a refusal, a race or an automatic hand-back's reason long enough to read. */
export const NOTICE_MS = 4_000;
export const NOTICE_READ_MS = 10_000;
export const noticeMs = (n: ViewportNotice): number =>
  n.kind === "moved" || (n.kind === "handed_back" && n.reason === "handed_back")
    ? NOTICE_MS
    : NOTICE_READ_MS;

const withNotice = (prev: ViewportState, body: NoticeBody): ViewportState => ({
  ...prev,
  notice: {
    ...body,
    id: (prev.notice?.id ?? 0) + 1,
    at: new Date().toISOString(),
  } as ViewportNotice,
});

/** The browser's new state; a start keeps the time it began (this window's clock), for its elapsed time. */
function nextBrowser(
  prev: ViewportBrowser,
  m: Extract<ViewportServerMessage, { type: "browser" }>,
): ViewportBrowser {
  const since =
    m.state === "starting"
      ? prev.state === "starting" && prev.since
        ? prev.since
        : new Date().toISOString()
      : undefined;
  return {
    state: m.state,
    ...(m.pulling && { pulling: true }),
    ...(m.reason && { reason: m.reason }),
    ...(m.runner && { runner: m.runner }),
    ...(since && { since }),
  };
}

/** The one write each server message may make; nothing here is logged or persisted. */
export function apply(prev: ViewportState, m: ViewportServerMessage): ViewportState {
  switch (m.type) {
    case "control": {
      const next: ViewportState = {
        ...prev,
        phase: m.phase,
        you: m.you,
        driver: m.driver,
        idleAt: m.idleAt,
        pausingFor: m.pausingFor,
        stopping: m.stopping,
        graceUntil: m.graceUntil,
        // Measured on arrival: the server's times are read on this window's clock from here on.
        skew: m.now ? Date.now() - Date.parse(m.now) : prev.skew,
        viewers: m.viewers ?? { count: 0, names: [] },
        // A drive's unanswered hits end with it (the server drops a non-driver's).
        ...(m.you !== "driver" && { hit: undefined, hitsPending: undefined }),
      };
      // This window drove, and the same person's drive now lives on another socket: a Drive here move.
      const moved =
        prev.you === "driver" &&
        m.you === "viewer" &&
        m.phase !== "watching" &&
        m.driver !== null &&
        m.driver.ref === prev.driver?.ref;
      return moved ? withNotice(next, { kind: "moved" }) : next;
    }
    case "tabs":
      return { ...prev, tabs: { tabs: m.tabs, active: m.active, ...(m.more && { more: m.more }) } };
    case "browser": {
      const browser = nextBrowser(prev.browser, m);
      // Tabs belong to an awake browser: a sleeping or failed one has none to show, and a woken one sends its own.
      return {
        ...prev,
        browser,
        ...(m.state !== "awake" && {
          tabs: undefined,
          focus: undefined,
          hit: undefined,
          hitsPending: undefined,
        }),
      };
    }
    case "focus":
      return { ...prev, focus: { editable: m.editable, ...(m.rect && { rect: m.rect }) } };
    case "hit": {
      // Answers come in ask order: only the one to the latest ask is kept.
      const pending = Math.max(0, (prev.hitsPending ?? 0) - 1);
      return {
        ...prev,
        hitsPending: pending,
        hit: pending === 0 ? { editable: m.editable } : undefined,
      };
    }
    case "refused":
      switch (m.code) {
        case "background_work":
          // Take over is held (no state yet, or a setup that can't run it): no Stop confirm opens.
          if (!canTakeOver(prev)) return prev;
          return {
            ...prev,
            backgroundRefusal: { tasks: m.background ?? [], at: new Date().toISOString() },
          };
        case "driver_present":
          return withNotice(prev, { kind: "driver_present", holder: prev.driver?.name ?? null });
        case "stop_failed":
          return withNotice(prev, { kind: "stop_failed", tasks: m.background ?? [] });
        case "agent_ended":
          return withNotice(prev, { kind: "agent_ended" });
      }
      return prev;
    case "handed_back":
      // A cancel is the person's own act, already visible as the strip's state change.
      if (m.reason === "cancelled") return prev;
      return withNotice(prev, {
        kind: "handed_back",
        reason: m.reason,
        driver: prev.driver && { ref: prev.driver.ref, name: prev.driver.name },
      });
    case "error":
      if (m.code === "bad_message") return prev;
      // Input refused answers every move: one line, not one per event. Any other failure is said again.
      if ((m.code === "not_driver" || m.code === "pausing") && prev.notice?.kind === m.code)
        return prev;
      return withNotice(prev, { kind: m.code });
    default:
      return prev;
  }
}

const initialState = (ref: string): ViewportState => ({
  phase: "watching",
  you: "viewer",
  driver: null,
  viewers: { count: 0, names: [] },
  browser: { state: "connecting" },
  gaveUp: false,
  aspect: readAspect(ref),
  wasDriving: false,
});

export function useViewportSocket(o: {
  ref: string;
  available: boolean;
  browserView: boolean;
  frameRef: RefObject<HTMLCanvasElement | null>;
}): { state: ViewportState; actions: ViewportActions } {
  const { ref, available, browserView, frameRef } = o;
  const [state, setState] = useState<ViewportState>(() => initialState(ref));
  /** Whether the socket is open right now: `you` only reads "driver" while it is. */
  const [sockOpen, setSockOpen] = useState(false);
  // Another agent starts from a fresh state, set during render so no effect or child ever sees the old
  // agent's (the layout that owns this stays mounted across agents; the socket effect follows `ref`).
  const [stateRef, setStateRef] = useState(ref);
  if (stateRef !== ref) {
    setStateRef(ref);
    setState(initialState(ref));
    setSockOpen(false);
  }
  const [nonce, setNonce] = useState(0);
  const [hidden, setHidden] = useState(() => document.hidden);
  useEffect(() => {
    const on = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);

  const driving = state.you === "driver"; // raw: a driver stays wanted while reconnecting
  const wantOpen = available && (driving || (browserView && !hidden));

  const wsRef = useRef<WebSocket | null>(null);
  const youRef = useRef(state.you);
  youRef.current = state.you;
  const aspectRef = useRef(state.aspect);
  aspectRef.current = state.aspect;

  // biome-ignore lint/correctness/useExhaustiveDependencies: `nonce` only exists to restart the socket (Retry).
  useEffect(() => {
    if (!wantOpen) return;
    let closed = false;
    let ended = false;
    let attempt = 0;
    let failed = 0;
    let latest = -1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stableTimer: ReturnType<typeof setTimeout> | undefined;
    let chain: Promise<void> = Promise.resolve();
    let ws: WebSocket | null = null;
    /** Settles the draw waiting on a frame or a hidden tab, so teardown leaves no listener or bitmap behind. */
    let pending: (() => void) | undefined;

    /** Before the server says (each socket opens with `browser{state}`), and after a drop: what the socket is doing. */
    const connection = (state: "connecting" | "reconnecting") =>
      setState((s) =>
        s.browser.state === state && !s.tabs && !s.gaveUp
          ? s
          : {
              ...s,
              browser: { state },
              tabs: undefined,
              focus: undefined,
              hit: undefined,
              hitsPending: undefined,
              gaveUp: false,
            },
      );

    /** Every received frame gets exactly one ack, in order, whatever happens to its drawing: a hidden tab
     *  (rAF does not fire), a superseded frame, a decode failure or a throwing draw all still ack. */
    const draw = async (
      m: Extract<ViewportServerMessage, { type: "frame" }>,
      socket: WebSocket,
    ) => {
      if (closed) return;
      try {
        const aspect = m.width / m.height;
        if (aspect !== aspectRef.current) {
          aspectRef.current = aspect;
          writeAspect(ref, aspect);
          setState((s) => (s.aspect === aspect ? s : { ...s, aspect }));
        }
        if (document.hidden || latest !== m.seq) return;
        let bitmap: ImageBitmap | undefined;
        try {
          bitmap = await createImageBitmap(
            new Blob([base64ToBytes(m.jpeg)], { type: "image/jpeg" }),
          );
        } catch {
          // A frame that doesn't decode is skipped, but still acked so the server keeps sending.
        }
        if (closed) {
          bitmap?.close();
          return;
        }
        await new Promise<void>((done) => {
          let settled = false;
          // Runs once, on every exit (drawn, hidden, superseded, teardown): the bitmap is closed here and nowhere else.
          // rAF does not fire in a hidden tab: resolve on hiding too, or every later ack queues behind this one.
          const finish = () => {
            if (settled) return;
            settled = true;
            pending = undefined;
            document.removeEventListener("visibilitychange", onVis);
            bitmap?.close();
            done();
          };
          const onVis = () => {
            if (document.hidden) finish();
          };
          pending = finish;
          document.addEventListener("visibilitychange", onVis);
          if (document.hidden) {
            finish();
            return;
          }
          requestAnimationFrame(() => {
            try {
              const canvas = frameRef.current;
              if (!settled && bitmap && canvas && latest === m.seq && !document.hidden) {
                if (canvas.width !== m.width) canvas.width = m.width;
                if (canvas.height !== m.height) canvas.height = m.height;
                canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
              }
            } catch {
              // A draw that throws costs this frame only.
            } finally {
              finish();
            }
          });
        });
      } catch {
        // Fall through to the ack.
      } finally {
        if (!closed && socket.readyState === 1)
          socket.send(JSON.stringify({ type: "ack", seq: m.seq }));
      }
    };

    const onMessage = (socket: WebSocket, data: unknown) => {
      if (closed || ws !== socket) return;
      let raw: unknown;
      try {
        raw = JSON.parse(String(data));
      } catch {
        return;
      }
      const parsed = viewportServerMessageSchema.safeParse(raw);
      if (!parsed.success) return;
      const m = parsed.data;
      if (m.type === "frame") {
        latest = m.seq;
        chain = chain.then(() => draw(m, socket)).catch(() => {});
        return;
      }
      if (m.type === "handed_back" && m.reason === "agent_ended") ended = true;
      setState((s) => apply(s, m));
    };

    /** After a socket that closed (or a link that couldn't be minted): retry with backoff, or give up after
     *  MAX_FAILED_ATTEMPTS that never opened. */
    const retry = (opened: boolean) => {
      if (!opened && ++failed >= MAX_FAILED_ATTEMPTS) {
        setState((s) =>
          s.gaveUp
            ? s
            : {
                ...s,
                gaveUp: true,
                tabs: undefined,
                focus: undefined,
                hit: undefined,
                hitsPending: undefined,
              },
        );
        return;
      }
      // Each socket hears the state and the tabs from the server as it opens: never ones left from an older one.
      connection("reconnecting");
      const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** attempt++);
      timer = setTimeout(connect, delay);
    };

    const connect = async () => {
      // A new signed link for every attempt (spec §4.6: the cookie is third-party inside the shell's frame).
      let target: string;
      try {
        target = await signedSocketUrl(viewportPath(ref));
      } catch {
        if (!closed) retry(false);
        return;
      }
      if (closed) return; // torn down while the link was minted
      const socket = new WebSocket(target);
      ws = socket;
      wsRef.current = socket;
      let opened = false;
      socket.onopen = () => {
        if (closed || ws !== socket) return;
        opened = true;
        setSockOpen(true);
        stableTimer = setTimeout(() => {
          attempt = 0;
          failed = 0;
        }, STABLE_MS);
      };
      socket.onmessage = (e) => onMessage(socket, e.data);
      socket.onclose = (e) => {
        if (closed || ws !== socket) return;
        wsRef.current = null;
        clearTimeout(stableTimer);
        setSockOpen(false);
        // 1008 is a refused upgrade, "agent ended" the agent's end and "browser off" its Browser setting
        // turning off (the layout closes the view): none comes back by retrying.
        if (
          ended ||
          e.code === 1008 ||
          (e.code === 1000 && (e.reason === "agent ended" || e.reason === "browser off"))
        )
          return;
        retry(opened);
      };
    };

    connection("connecting");
    void connect();
    return () => {
      closed = true;
      pending?.();
      clearTimeout(timer);
      clearTimeout(stableTimer);
      setSockOpen(false);
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onclose = null;
        ws.close();
      }
      if (wsRef.current === ws) wsRef.current = null;
    };
  }, [wantOpen, ref, frameRef, nonce]);

  // The notice clears itself; a newer one replaces it (and its timer).
  const notice = state.notice;
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(
      () => setState((s) => (s.notice?.id === notice.id ? { ...s, notice: undefined } : s)),
      noticeMs(notice),
    );
    return () => clearTimeout(t);
  }, [notice]);

  const actions = useMemo<ViewportActions>(() => {
    const post = (m: object) => {
      const ws = wsRef.current;
      if (ws?.readyState === 1) ws.send(JSON.stringify(m));
    };
    /** The driver's own messages: a viewer's would only be refused. */
    const drive = (m: object) => {
      if (youRef.current === "driver") post(m);
    };
    return {
      takeOver: (opt) => {
        setState((s) => (s.backgroundRefusal ? { ...s, backgroundRefusal: undefined } : s));
        post({
          type: "take_over",
          ...(opt?.stopBackground && { stopBackground: true }),
          device: viewportDevice(),
        });
      },
      dismissRefusal: () =>
        setState((s) => (s.backgroundRefusal ? { ...s, backgroundRefusal: undefined } : s)),
      notify: (n) => setState((s) => withNotice(s, n)),
      handBack: (note) => post({ type: "hand_back", ...(note !== undefined && { note }) }),
      retry: () => setNonce((n) => n + 1),
      keepalive: () => post({ type: "keepalive" }),
      send: (i: ViewportInput) => drive(i),
      activateTab: (id) => drive({ type: "tab_activate", id }),
      closeTab: (id) => drive({ type: "tab_close", id }),
      navigate: (url) => drive({ type: "navigate", url }),
      paste: (text) => drive({ type: "paste", text }),
      hit: (x, y) => {
        if (youRef.current !== "driver" || wsRef.current?.readyState !== 1) return;
        setState((s) => ({ ...s, hit: undefined, hitsPending: (s.hitsPending ?? 0) + 1 }));
        post({ type: "hit", x, y });
      },
    };
  }, []);

  // `you` reads "driver" only while this window's socket is open; a driver whose socket is down is
  // `wasDriving` (the server's grace), which another window of the same person never is.
  const exposed = useMemo(
    () =>
      sockOpen || state.you === "viewer"
        ? state
        : { ...state, you: "viewer" as const, wasDriving: true },
    [state, sockOpen],
  );
  return { state: exposed, actions };
}
