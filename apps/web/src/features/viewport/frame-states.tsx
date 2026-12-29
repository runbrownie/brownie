import { TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { DelayedSpinner } from "@/components/delayed-spinner";
import { Button } from "@/components/ui/button";
import { useAgentSummary } from "@/features/agents/use-agent-summary";
import { OpenRunnerLink } from "@/features/runners/runner-notice";
import { startingWords } from "./starting";
import { agentName, type BrowserUnsupported, useViewport } from "./viewport-context";

/**
 * The frame's lines with no live browser (browser spec §8.3): each state is its own component, chosen by
 * `browser.state` in `Frame`. They replace the image in the same box, never a frozen frame: the state
 * first (in ink when a muted hint follows), then the hint. No Caramel anywhere: that is the focus ring's.
 */

/** The lines' box over the hidden canvas. */
function FrameLines({ children }: { children: ReactNode }) {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 p-4 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}

/** The state's line, announced (status). In ink when a hint or an action follows it. */
function InkTitle({ children, glyph }: { children: ReactNode; glyph?: ReactNode }) {
  return (
    <p
      role="status"
      className={glyph ? "inline-flex items-center gap-1.5 text-foreground" : "text-foreground"}
    >
      {glyph}
      {children}
    </p>
  );
}

/** A state's line that stands alone, muted. */
function MutedTitle({ children }: { children: ReactNode }) {
  return <p role="status">{children}</p>;
}

function Hint({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground">{children}</p>;
}

/** Before the socket hears the browser's state: "Connecting…", with its spinner after 200 ms. */
export function ConnectingFrame() {
  return (
    <FrameLines>
      <p role="status" data-connecting="" className="inline-flex items-center gap-2">
        <DelayedSpinner />
        Connecting…
      </p>
    </FrameLines>
  );
}

/** This window's socket dropped and is coming back. */
export function ReconnectingFrame() {
  return (
    <FrameLines>
      <MutedTitle>Reconnecting…</MutedTitle>
    </FrameLines>
  );
}

/** The socket gave up after its attempts: Retry starts it over (the connection, never the browser). */
export function ConnectionLostFrame() {
  const { actions } = useViewport();
  return (
    <FrameLines>
      <InkTitle>Can't reach the browser</InkTitle>
      <Button variant="ghost" className="text-foreground" onClick={actions.retry}>
        Retry
      </Button>
    </FrameLines>
  );
}

/** Sleeping: watching never starts it; the agent using it or a Take over does (P11). */
export function SleepingFrame() {
  const { meta } = useViewport();
  const name = agentName(meta.agent);
  return (
    <FrameLines>
      <InkTitle>{`${name}'s browser is sleeping`}</InkTitle>
      <Hint>{`It wakes when ${name} uses it, or when you take over.`}</Hint>
    </FrameLines>
  );
}

/**
 * Starting (the agent's start, or a Take over's): muted, with the spinner after 200 ms. The elapsed time is the
 * strip's alone; the frame shows only the words.
 */
export function StartingFrame() {
  const { state } = useViewport();
  const words = startingWords(state.browser.pulling === true);
  return (
    <FrameLines>
      <p className="inline-flex items-center gap-2">
        <DelayedSpinner />
        <span role="status">{words}</span>
      </p>
    </FrameLines>
  );
}

/**
 * Unreachable: a start or attach failed, or the browser dropped. The driver's Retry asks the server to
 * start it again (a Take over from the driver's own socket). A viewer gets no Retry: watching never starts
 * the browser, so it would be a dead button; Take over does.
 */
export function UnreachableFrame() {
  const { state, actions } = useViewport();
  return (
    <FrameLines>
      <InkTitle>Can't reach the browser</InkTitle>
      {state.you === "driver" ? (
        <Button variant="ghost" className="text-foreground" onClick={() => actions.takeOver()}>
          Retry
        </Button>
      ) : (
        <Hint>Take over to try starting it again.</Hint>
      )}
    </FrameLines>
  );
}

/** Why this setup can't run the browser, in plain words (CPO cl.55); `runner` is the runner's label. */
export const unsupportedReason = (reason: BrowserUnsupported, runner = "This runner"): string => {
  switch (reason) {
    case "rootless":
      return `${runner}'s Docker is rootless.`;
    case "root":
      return "Brownie runs as root.";
    case "no_browser":
      return "This agent runs on a Host runner. Move it to a Docker runner to use the browser.";
  }
};

/** Unsupported: this agent's runner can't run the browser; Take over is held. */
export function UnsupportedFrame() {
  const { state, meta } = useViewport();
  const { reason, runner } = state.browser;
  const runnerName = useAgentSummary(meta.agent.ref, { refetchOnMount: false })?.runner?.name;
  return (
    <FrameLines>
      <InkTitle
        glyph={<TriangleAlert aria-hidden="true" className="size-3.5 shrink-0 text-warning" />}
      >
        The browser can't run here
      </InkTitle>
      {reason && <Hint>{unsupportedReason(reason, runner)}</Hint>}
      {runnerName && <OpenRunnerLink name={runnerName} />}
    </FrameLines>
  );
}

/** The line for the browser's state, or nothing while it is live (the image shows). */
export function FrameState() {
  const { state } = useViewport();
  if (state.gaveUp) return <ConnectionLostFrame />;
  switch (state.browser.state) {
    case "awake":
      return null;
    case "connecting":
      return <ConnectingFrame />;
    case "reconnecting":
      return <ReconnectingFrame />;
    case "sleeping":
      return <SleepingFrame />;
    case "starting":
      return <StartingFrame />;
    case "unreachable":
      return <UnreachableFrame />;
    case "unsupported":
      return <UnsupportedFrame />;
  }
}
