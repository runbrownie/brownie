import { droppedShortcut, type ViewportInput, type ViewportServerMessage } from "@brownie/shared";
import type { FastifyBaseLogger } from "fastify";
import type { BrowserCommand, SessionClock } from "../viewports/sessions.ts";
import { Capture, type ViewerTap } from "./capture.ts";
import type { BrowserController } from "./controller.ts";
import { InputMapper, keyEvents, rectToFrame, toCss } from "./input.ts";
import type { BrowserChange, BrowserManager } from "./manager.ts";
import { PAGE_READ_TIMEOUT_MS, PageRead, within } from "./page-read.ts";
import { BadUrl, LastTab, Tabs, type TabsState } from "./tabs.ts";

/** What the view reads of the manager: it never starts a browser (watching starts nothing, P11). */
export type ViewManager = Pick<
  BrowserManager,
  "state" | "controller" | "onChange" | "attachIfRunning"
> &
  Partial<Pick<BrowserManager, "unsupportedOf">>;

/** One viewer socket, as the view sees it. `send` must not throw. */
export type ViewViewer = {
  send(m: ViewportServerMessage): void;
  maxFps: number;
  /** The Browser setting went off: the route closes the socket (the view has nothing to show). */
  off(): void;
};

/** A viewer's handle on its agent's view. */
export type ViewSocket = {
  ack(seq: number): void;
  setMaxFps(n: number): void;
  /** The driver's input or browser command (sessions let only the driver's through); replies go to this socket. */
  command(c: ViewportInput | BrowserCommand): Promise<void>;
  /** The socket closed. Idempotent. */
  close(): void;
};

type Entry = { viewer: ViewViewer; maxFps: number; tap?: ViewerTap; scale: number };

/** One controller's view parts, built once per controller (PageRead and Capture subscribe to its connection). */
type Parts = { controller: BrowserController; read: PageRead; tabs: Tabs; capture: Capture };

const systemClock: SessionClock = {
  now: () => Date.now(),
  set: (fn, ms) => {
    const h = setTimeout(fn, ms);
    h.unref?.();
    return () => clearTimeout(h);
  },
};

/**
 * The Browser view over the controller (spec §7): per agent with a viewer, one `Capture` of the foreground tab fanned
 * out to every viewer, the tab list, and the driver's input as CDP input. Each viewer gets `browser{state}` on open and
 * on every change of the manager's state; while awake, `tabs` and frames. A dropped controller unbinds the view (its
 * viewers keep their sockets and see the state); the next awake controller binds it again. Typed and pasted text,
 * URLs and titles are never logged.
 */
export class BrowserViews {
  private readonly views = new Map<string, AgentView>();
  private readonly parts = new WeakMap<BrowserController, Parts>();
  private readonly clock: SessionClock;

  constructor(
    private readonly d: { manager: ViewManager; log: FastifyBaseLogger; clock?: SessionClock },
  ) {
    this.clock = d.clock ?? systemClock;
    d.manager.onChange((agentId, change) => this.views.get(agentId)?.changed(change));
  }

  /** A viewer socket opened on this agent's browser. */
  open(agentId: string, viewer: ViewViewer): ViewSocket {
    let view = this.views.get(agentId);
    if (!view) {
      view = new AgentView(
        agentId,
        this.d.manager,
        this.d.log,
        this.clock,
        (c) => this.partsOf(c),
        () => {
          if (this.views.get(agentId) === view) this.views.delete(agentId);
        },
      );
      this.views.set(agentId, view);
    }
    return view.add(viewer);
  }

  /** A drive began, moved or ended (`ViewportSessions.onDriveChange`): the last driver's held buttons are let go. */
  driveChanged(agentId: string): void {
    this.views.get(agentId)?.releaseInput();
  }

  private partsOf(controller: BrowserController): Parts {
    let p = this.parts.get(controller);
    if (!p) {
      const cdp = controller.cdp;
      const read = new PageRead({ cdp, clock: this.clock, sessions: controller.sessions });
      p = {
        controller,
        read,
        tabs: new Tabs({ cdp, clock: this.clock, read }),
        capture: new Capture({ cdp, clock: this.clock, log: this.d.log }),
      };
      this.parts.set(controller, p);
    }
    return p;
  }
}

class AgentView {
  private readonly entries = new Set<Entry>();
  private bound: Parts | undefined;
  private offs: (() => void)[] = [];
  private tabs: Extract<ViewportServerMessage, { type: "tabs" }> | undefined;
  private activeSession: string | undefined;
  private readonly input = new InputMapper();
  /** The viewer whose mouse the input mapper holds: another one's mouse, or its socket closing, lets go first. */
  private mouseOf: Entry | undefined;

  constructor(
    private readonly agentId: string,
    private readonly manager: ViewManager,
    private readonly log: FastifyBaseLogger,
    private readonly clock: SessionClock,
    private readonly partsOf: (c: BrowserController) => Parts,
    private readonly gone: () => void,
  ) {}

  add(viewer: ViewViewer): ViewSocket {
    const e: Entry = { viewer, maxFps: viewer.maxFps, scale: 1 };
    this.entries.add(e);
    const state = this.manager.state(this.agentId);
    if (state === "off") viewer.off();
    else viewer.send(stateMessage({ state, ...this.manager.unsupportedOf?.(this.agentId) }));
    if (state === "awake") {
      this.bind();
      if (this.bound && !e.tap) e.tap = this.tapFor(this.bound, e);
      if (this.tabs) viewer.send(this.tabs);
    } else if (state === "sleeping") {
      // Review Focus 3: a browser left running across a restart (an open request) is attached, never started.
      void this.manager.attachIfRunning(this.agentId).catch(() => {});
    }
    let closed = false;
    return {
      ack: (seq) => e.tap?.ack(seq),
      setMaxFps: (n) => {
        e.maxFps = n;
        e.tap?.setMaxFps(n);
      },
      command: (c) => this.command(e, c),
      close: () => {
        if (closed) return;
        closed = true;
        if (this.mouseOf === e) this.releaseInput();
        this.entries.delete(e);
        e.tap?.remove();
        e.tap = undefined;
        if (this.entries.size > 0) return;
        this.unbind();
        this.gone();
      },
    };
  }

  /** The manager's state changed: every viewer is told; awake binds the (new) controller, anything else unbinds. */
  changed(change: BrowserChange) {
    for (const e of [...this.entries]) {
      if (change.state === "off") e.viewer.off();
      else e.viewer.send(stateMessage(change));
    }
    if (change.state === "awake") this.bind();
    else if (this.bound && this.manager.controller(this.agentId) !== this.bound.controller)
      this.unbind();
  }

  private bind() {
    const c = this.manager.controller(this.agentId);
    if (!c || this.bound?.controller === c || this.entries.size === 0) return;
    this.unbind();
    const p = this.partsOf(c);
    this.bound = p;
    this.input.reset();
    this.offs = [
      p.tabs.watch((t) => this.onTabs(p, t)),
      // Spec §7.2: polling restarts after a navigation of the shown tab (a capture across one never resolves).
      c.cdp.on(
        "Page.frameNavigated",
        (ev: { frame?: { parentId?: unknown } }, sessionId?: string) => {
          if (
            this.bound === p &&
            sessionId &&
            sessionId === this.activeSession &&
            !ev.frame?.parentId
          )
            p.capture.restart();
        },
      ),
      // A drop (Review Focus 1): the viewers stay, with the state the manager reports next.
      c.cdp.onClose(() => {
        if (this.bound === p) this.unbind();
      }),
    ];
    for (const e of this.entries) e.tap = this.tapFor(p, e);
  }

  private unbind() {
    const offs = this.offs;
    this.offs = [];
    for (const off of offs) off();
    // Nothing listens for the shown tab's navigations any more (a gone connection refuses this: nothing to undo).
    if (this.bound && this.activeSession)
      this.pageDomain(this.bound, "disable", this.activeSession);
    for (const e of this.entries) {
      e.tap?.remove();
      e.tap = undefined;
    }
    this.bound = undefined;
    this.tabs = undefined;
    this.activeSession = undefined;
  }

  private tapFor(p: Parts, e: Entry): ViewerTap {
    return p.capture.addViewer({
      maxFps: e.maxFps,
      send: (f) => {
        e.scale = f.scale;
        e.viewer.send({
          type: "frame",
          seq: f.seq,
          jpeg: f.jpeg,
          width: f.width,
          height: f.height,
        });
      },
    });
  }

  private onTabs(p: Parts, t: TabsState) {
    if (this.bound !== p) return;
    if (t.activeSession && t.activeSession !== this.activeSession) {
      const left = this.activeSession;
      this.activeSession = t.activeSession;
      // The foreground tab changed: the capture follows it (spec §7.2), its navigations are heard, and the tab it left
      // no longer sends its page events.
      p.capture.setTarget(t.activeSession);
      this.pageDomain(p, "enable", t.activeSession);
      if (left) this.pageDomain(p, "disable", left);
    }
    this.tabs = {
      type: "tabs",
      tabs: t.tabs,
      active: t.active,
      ...(t.more ? { more: t.more } : {}),
    };
    for (const e of this.entries) e.viewer.send(this.tabs);
  }

  /** Lets go of every button the last driver held, on the shown tab (spec §7.3): no drag outlives its drive. */
  releaseInput(): void {
    const p = this.bound;
    const s = this.activeSession;
    this.mouseOf = undefined;
    const released = this.input.release();
    if (!p || !s) return;
    for (const params of released)
      p.controller.cdp.send("Input.dispatchMouseEvent", params, s).catch(() => {});
  }

  /** The Page domain on one tab's session, for its `Page.frameNavigated` (spec §7.2). A failure changes nothing. */
  private pageDomain(p: Parts, what: "enable" | "disable", sessionId: string) {
    p.controller.cdp.send(`Page.${what}`, {}, sessionId).catch(() => {});
  }

  /**
   * The driver's input and commands. With no bound browser or no foreground tab they are dropped: the driver sees the
   * state. Failures log the method and the agent only, never the params.
   */
  private async command(e: Entry, c: ViewportInput | BrowserCommand): Promise<void> {
    const p = this.bound;
    if (!p) return;
    const s = this.activeSession;
    const send = (method: string, params: object) =>
      p.controller.cdp.send(method, params, s).catch((err: unknown) => {
        this.log.debug(
          { agent: this.agentId, method, err: err instanceof Error ? err.name : "error" },
          "browser input failed",
        );
      });
    switch (c.type) {
      case "mouse": {
        if (!s) return;
        if (this.mouseOf !== e) this.releaseInput();
        this.mouseOf = e;
        const sent = send("Input.dispatchMouseEvent", this.input.mouse(c, e.scale));
        if (c.event !== "release") return;
        // Spec §7.4: after a tap or click, the focused field, so a phone can raise its keyboard.
        // Bounded: a click the page holds (a dialog) may never be answered.
        await within(this.clock, sent, PAGE_READ_TIMEOUT_MS, undefined);
        const f = await p.read.focused(s).catch(() => ({ editable: true }) as const);
        if (this.bound !== p) return;
        const rect = "rect" in f && f.rect ? rectToFrame(e.scale, f.rect) : undefined;
        e.viewer.send({ type: "focus", editable: f.editable, ...(rect ? { rect } : {}) });
        return;
      }
      case "key":
        // Spec §8.4: a chord that acts on Chromium's own UI (a tab, a window, a dialog) never reaches it.
        if (!s || droppedShortcut(c)) return;
        for (const params of keyEvents(c)) void send("Input.dispatchKeyEvent", params);
        return;
      case "paste":
        // One insertText, no key pairs (spec §7.3); the text is never logged.
        if (s) void send("Input.insertText", { text: c.text.toWellFormed() });
        return;
      case "hit": {
        if (!s) return;
        const { x, y } = toCss(e.scale, c.x, c.y);
        const r = await p.read.hit(s, x, y).catch(() => ({ editable: true }));
        if (this.bound === p) e.viewer.send({ type: "hit", editable: r.editable });
        return;
      }
      case "tab_activate":
      case "tab_close":
      case "navigate":
        try {
          if (c.type === "tab_activate") await p.tabs.activate(c.id);
          else if (c.type === "tab_close") await p.tabs.close(c.id);
          else await p.tabs.navigate(c.url);
        } catch (err) {
          if (err instanceof LastTab) e.viewer.send({ type: "error", code: "last_tab" });
          else if (err instanceof BadUrl) e.viewer.send({ type: "error", code: "bad_url" });
          // NotATab (a stale id, or no foreground tab) and a gone connection: nothing to tell.
        }
        return;
    }
  }
}

const stateMessage = (c: BrowserChange): ViewportServerMessage => {
  const state = c.state === "off" ? "sleeping" : c.state;
  return {
    type: "browser",
    state,
    ...(c.pulling ? { pulling: true as const } : {}),
    ...(c.reason ? { reason: c.reason } : {}),
    ...(c.reason && c.runner ? { runner: c.runner } : {}),
  };
};
