import { agentName, useViewport } from "./viewport-context";

/** Where Learn more goes: the Built-in browser page of the docs site (`browser.md`), at its limits (§8.8). */
export const BROWSER_DOCS_URL = "https://runbrownie.com/self-hosting/browser/#limits";

/** The help line (browser spec §8.8, P1): the agent reads everything in this browser and stays signed in, so only
 *  sign in for agents you trust. */
export function HelpLine() {
  const { meta } = useViewport();
  const name = agentName(meta.agent);
  return (
    <p className="text-[0.8125rem] text-muted-foreground">
      {`${name} can read everything in this browser, cookies included, and stays signed in to whatever you sign in to here. Only sign in for agents you trust. `}
      <a
        href={BROWSER_DOCS_URL}
        target="_blank"
        rel="noreferrer"
        aria-label="Learn more about the built-in browser"
        className="text-foreground underline decoration-foreground/40 underline-offset-2 hover:decoration-signal"
      >
        Learn more
      </a>
    </p>
  );
}
