import type { FastifyBaseLogger } from "fastify";
import { withTimeout } from "../with-timeout.ts";
import { brandHeader, chromeMetadata, type UaMetadata } from "./brands.ts";
import { CdpClient, fetchJsonVersion } from "./cdp-client.ts";
import type { BrowserEndpoint } from "./manager.ts";
import { TargetSessions } from "./page-read.ts";

/** The attach's own commands: a browser that never answers them fails the attach instead of leaving it pending. */
const SETUP_TIMEOUT_MS = 5000;
/** Browser-level and per-target: every target (pages, iframes, workers, recursively) is attached paused (§5.1). */
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
/**
 * Browser level, every target: a document request (a navigation, an iframe) pauses before it leaves, so its brand
 * headers can be fixed (§5.1, T5). Subresources aren't paused: they leave after the override has landed.
 */
export const FETCH_PATTERNS = [
  { urlPattern: "*", resourceType: "Document", requestStage: "Request" },
];
/** Targets without `Emulation`: their override goes through `Network`. */
const WORKER_TYPES = new Set(["worker", "shared_worker", "service_worker"]);

/** The image is built for the host's architecture (a native container), so it's the browser's too. */
const hostArch = (): "x86" | "arm" =>
  process.arch === "arm64" || process.arch === "arm" ? "arm" : "x86";

type Brand = { userAgent: string; userAgentMetadata: UaMetadata };
type RequestPaused = { requestId: string; request?: { headers?: Record<string, string> } };
type AttachedToTarget = {
  sessionId: string;
  targetInfo?: { type?: string };
  waitingForDebugger?: boolean;
};

/**
 * Brownie's one CDP connection to an awake browser (spec §5, T15): downloads now; the brand list, tabs, capture
 * and input build on `cdp` (PR 3, PR 4). Never sends Runtime.enable, Console.*, Log.enable or Debugger.*.
 */
export class BrowserController {
  private readonly drops = new Set<() => void>();
  /** close() or dispose() was called: the connection's end is expected, not a drop. */
  private ending = false;
  /** The connection already ended by itself: a listener registered now is told at once. */
  private dropped = false;
  /** The two brand headers' values a request must carry, by lower-case name. */
  private readonly brandHeaders: Map<string, string>;
  /** Every session auto-attach makes, tracked from before auto-attach is on (the view's tabs and page reads). */
  readonly sessions: TargetSessions;

  private constructor(
    readonly cdp: CdpClient,
    private readonly log: FastifyBaseLogger,
    private readonly agent: string | undefined,
    /** Undefined on a close-only connection, which never attaches targets. */
    private readonly brand: Brand | undefined,
  ) {
    this.sessions = new TargetSessions(cdp);
    this.brandHeaders = new Map(
      brand
        ? [
            ["sec-ch-ua", brandHeader(brand.userAgentMetadata.brands)],
            ["sec-ch-ua-full-version-list", brandHeader(brand.userAgentMetadata.fullVersionList)],
          ]
        : [],
    );
    cdp.onClose(() => {
      if (this.ending) return;
      this.dropped = true;
      for (const fn of [...this.drops]) this.fire(fn);
    });
  }

  /**
   * Connects through the forwarder, sets downloads to the agent's folder and turns on auto-attach with Chrome's brand
   * list, built once from `/json/version` (§5.1). Rejects (and closes) on any failure. `arch` defaults to the host's.
   * `closeOnly` connects and nothing else: a close needs only `Browser.close`, and no setup step may fail it (§4.3).
   */
  static async attach(
    e: BrowserEndpoint,
    o: {
      downloadsDir: string;
      log: FastifyBaseLogger;
      agent?: string;
      arch?: "x86" | "arm";
      closeOnly?: boolean;
    },
  ): Promise<BrowserController> {
    if (o.closeOnly)
      return new BrowserController(await CdpClient.connect(e), o.log, o.agent, undefined);
    const version = readVersion(e);
    version.catch(() => {}); // awaited below once connected; a failed connect wins
    const cdp = await CdpClient.connect(e);
    let c: BrowserController;
    try {
      const v = await version;
      c = new BrowserController(cdp, o.log, o.agent, {
        userAgent: v.userAgent,
        userAgentMetadata: chromeMetadata(v.fullVersion, o.arch ?? hostArch()),
      });
    } catch (err) {
      cdp.close();
      throw err;
    }
    try {
      cdp.on("Target.attachedToTarget", (p: AttachedToTarget) => c.attached(p));
      cdp.on("Fetch.requestPaused", (p: RequestPaused, sessionId?: string) =>
        c.paused(p, sessionId),
      );
      await withTimeout(
        Promise.all([
          cdp.send("Browser.setDownloadBehavior", {
            behavior: "allow",
            downloadPath: o.downloadsDir,
            eventsEnabled: false,
          }),
          // Before auto-attach: a target attached (and resumed) from here on has its first document request paused.
          cdp.send("Fetch.enable", { patterns: FETCH_PATTERNS }),
          // Also attaches every existing target (F1).
          cdp.send("Target.setAutoAttach", AUTO_ATTACH),
        ]),
        SETUP_TIMEOUT_MS,
        "browser setup timed out",
      );
    } catch (err) {
      c.dispose();
      throw err;
    }
    return c;
  }

  /**
   * A target attached paused: the override, its own auto-attach and the resume go out together, never one awaiting
   * another (T6, F1: awaiting the override first deadlocks a click-opened popup). A failed override is logged; the
   * target is resumed anyway.
   */
  private attached(p: AttachedToTarget) {
    const s = p.sessionId;
    if (!s || !this.brand) return;
    const targetType = p.targetInfo?.type ?? "unknown";
    const override = this.cdp.send(
      WORKER_TYPES.has(targetType)
        ? "Network.setUserAgentOverride"
        : "Emulation.setUserAgentOverride",
      this.brand,
      s,
    );
    const child = this.cdp.send("Target.setAutoAttach", AUTO_ATTACH, s);
    const run = p.waitingForDebugger
      ? this.cdp.send("Runtime.runIfWaitingForDebugger", undefined, s)
      : undefined;
    void Promise.allSettled([override, child, run]).then(([o, ch, r]) => {
      if (this.ending || this.dropped) return;
      if (o?.status === "rejected")
        this.log.warn(
          { agent: this.agent, targetType, err: o.reason },
          "browser brand override failed",
        );
      // Often a target that went away at once; logged so a stuck one can be traced.
      if (ch?.status === "rejected")
        this.log.debug(
          { agent: this.agent, targetType, err: ch.reason },
          "browser child auto-attach failed",
        );
      if (r?.status === "rejected")
        this.log.debug({ agent: this.agent, targetType, err: r.reason }, "browser resume failed");
    });
  }

  /**
   * A paused document request (§5.1, T5): its first request can leave before the target's override lands (F2), with
   * Chromium's own list. `sec-ch-ua` and `sec-ch-ua-full-version-list`, where present and different, get the Chrome
   * list; every other header is kept as it is. Otherwise it continues untouched (no `headers`). Always continued: a
   * paused request left alone would hang the page.
   */
  private paused(p: RequestPaused, sessionId?: string) {
    let headers: { name: string; value: string }[] | undefined;
    try {
      const sent = Object.entries(p.request?.headers ?? {});
      let changed = false;
      headers = sent.map(([name, value]) => {
        const want = this.brandHeaders.get(name.toLowerCase());
        if (want === undefined || want === value) return { name, value };
        changed = true;
        return { name, value: want };
      });
      if (!changed) headers = undefined;
    } catch {
      headers = undefined;
    }
    this.cdp
      .send(
        "Fetch.continueRequest",
        { requestId: p.requestId, ...(headers ? { headers } : {}) },
        sessionId,
      )
      .catch((err: unknown) => {
        // Usually a request that went away (its tab closed); the URL stays out of the log.
        if (!this.ending && !this.dropped)
          this.log.debug({ agent: this.agent, err }, "browser request continue failed");
      });
  }

  /**
   * `Browser.close`: resolves on its answer or when the connection ends (Chromium often goes before it answers).
   * The caller bounds the wait by the container's exit.
   */
  async close(): Promise<void> {
    this.ending = true;
    try {
      await this.cdp.send("Browser.close");
    } catch {
      // The connection closed first: the browser is going.
    }
  }

  /**
   * The connection ended without `close()` or `dispose()` (a crash, the last tab closed). Registered after such a drop,
   * `fn` runs at once (and only then), so a drop between the attach and this call is never missed.
   */
  onDrop(fn: () => void): () => void {
    if (this.dropped) {
      this.fire(fn);
      return () => {};
    }
    this.drops.add(fn);
    return () => this.drops.delete(fn);
  }

  private fire(fn: () => void) {
    try {
      fn();
    } catch (err) {
      this.log.error({ err }, "browser controller drop listener failed");
    }
  }

  /** Ends the connection without closing the browser. */
  dispose(): void {
    this.ending = true;
    this.cdp.close();
  }
}

/** `/json/version`'s Chromium version and its own (reduced) User-Agent, unchanged. */
async function readVersion(
  e: BrowserEndpoint,
): Promise<{ fullVersion: string; userAgent: string }> {
  const v = await fetchJsonVersion(e, SETUP_TIMEOUT_MS);
  const fullVersion = typeof v.Browser === "string" ? v.Browser.split("/")[1] : undefined;
  const userAgent = v["User-Agent"];
  if (!fullVersion || !/^\d+\./.test(fullVersion) || typeof userAgent !== "string")
    throw new Error("/json/version has no Chromium version");
  return { fullVersion, userAgent };
}
