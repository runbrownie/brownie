import { useTeamAppOrigins } from "@/lib/team-identity";
import { smallClass } from "./shared";

/** The address of the hosted Brownie app (design §9.2). */
const BROWNIE_APP = "https://web.runbrownie.com";

/**
 * Settings → Team, Apps: which Brownie apps may hold this server as a workspace. Read only: the operator sets it in
 * `BROWNIE_CLIENT_ORIGINS` (the CPO's ruling), so there is no switch. Hidden until the discovery answers.
 */
export function AppsGroup() {
  const origins = useTeamAppOrigins();
  if (!origins) return null;
  const others = origins.filter((o) => o !== BROWNIE_APP);
  return (
    <section aria-labelledby="apps-group-title" className="grid gap-3 border-t border-border pt-2">
      <h3 id="apps-group-title" className="text-[0.8125rem] font-medium text-muted-foreground">
        Apps
      </h3>
      <div className="grid gap-0.5">
        <p className="text-[0.8125rem] font-medium">
          {`Allow the Brownie app: ${origins.includes(BROWNIE_APP) ? "On" : "Off"}`}
        </p>
        <p className={`${smallClass} text-muted-foreground`}>
          Lets web.runbrownie.com hold this server as a workspace.
        </p>
      </div>
      {others.length > 0 ? (
        <div className="grid gap-0.5">
          <p className="text-[0.8125rem] font-medium">Other app addresses</p>
          <ul className={`${smallClass} font-mono`}>
            {others.map((o) => (
              <li key={o}>{o}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <p className={`${smallClass} text-muted-foreground`}>Set in this server's configuration.</p>
    </section>
  );
}
