import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { useAgentSummary } from "@/features/agents/use-agent-summary";
import { Address } from "./address-row";
import { ChromeBar, Plate, PlateFrame } from "./browser-plate";
import { Frame } from "./frame";
import { HelpLine } from "./help-line";
import { RequestLine } from "./request-line";
import { Strip } from "./strip";
import { Tabs } from "./tab-row";
import { useViewport } from "./viewport-context";

/**
 * The Browser view (browser spec §8.2), top to bottom: the request line, the control strip, the help line
 * and the browser plate (the chrome bar above the frame). The socket is the layout's (`ViewportProvider`);
 * this view only reads it. With the Browser setting off it is the empty state, with no Take over (an open
 * request still shows: it alone brings the Browser view).
 */
export function BrowserView({ agentRef }: { agentRef: string }) {
  const { state } = useViewport();
  // A setup that can't run the browser has nothing to trust or to navigate: the frame says why, alone.
  const unsupported = state.browser.state === "unsupported" && !state.gaveUp;
  const agent = useAgentSummary(agentRef, { refetchOnMount: false });
  if (!agent) return null;
  if (!agent.browser)
    return (
      <div className="flex flex-col gap-2 px-4 pt-2 md:px-6">
        <RequestLine />
        <NoBrowser agentRef={agentRef} name={agent.displayName} />
      </div>
    );
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-4 pt-2 pb-4 md:px-6">
      <RequestLine />
      <Strip />
      {unsupported ? null : <HelpPlacement />}
      <Plate>
        {unsupported ? null : (
          <ChromeBar>
            <Tabs />
            <Address />
          </ChromeBar>
        )}
        <PlateFrame>
          <Frame />
        </PlateFrame>
      </Plate>
    </div>
  );
}

/** The help line sits under the strip; while driving on a phone it moves under the plate (design 17),
 *  so the strip and the frame stay together. */
function HelpPlacement() {
  const { state } = useViewport();
  if (state.you === "driver")
    return (
      <div className="max-md:order-last">
        <HelpLine />
      </div>
    );
  return <HelpLine />;
}

/** The Browser setting is off (browser spec §8.1): "<agent> doesn't have a browser", and how to give it
 *  one: Open configuration, at its Browser section. */
function NoBrowser({ agentRef, name }: { agentRef: string; name: string }) {
  return (
    <div className="flex flex-col items-start gap-1 pt-4 pb-6">
      <p className="text-sm">{`${name} doesn't have a browser`}</p>
      <p className="text-[0.8125rem] text-muted-foreground">
        Turn on the Browser setting in its configuration.
      </p>
      <Button asChild variant="ghost" className="-ml-2.5 mt-1">
        <Link to="/agents/$ref/config" params={{ ref: agentRef }} search={{ section: "browser" }}>
          Open configuration
        </Link>
      </Button>
    </div>
  );
}
