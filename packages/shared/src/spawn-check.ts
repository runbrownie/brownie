import { HARNESSES, type HarnessId } from "./harnesses/index.ts";

/**
 * Why a spawn is refused (spec §9.4, §17.6): one reason, rendered by the server (`agentText`) and the web
 * (`humanText`). A spawned agent runs on its spawner's runner whatever its profile names (runners spec §5.3), so a
 * runner is never a reason.
 */
export type SpawnRefusal = { kind: "no_credential"; profile: string; harness: HarnessId };

/**
 * Whether a spawner may spawn a profile (§9.4): the profile's own credential, else a same-harness spawner's, else
 * refused. Permissions are never compared (§9.3): `may_spawn` is the only gate.
 */
export function spawnCheck(i: {
  spawner: { harness: HarnessId };
  profile: { name: string; harness: HarnessId; credential?: string };
}): SpawnRefusal | null {
  if (!i.profile.credential && i.profile.harness !== i.spawner.harness)
    return { kind: "no_credential", profile: i.profile.name, harness: i.profile.harness };
  return null;
}

/** A tool error. `subject` names the child (default "Profile <name>"; a started agent passes its mention). */
export function agentText(r: SpawnRefusal, subject = `Profile ${r.profile}`): string {
  return `${subject} has no credential for ${HARNESSES[r.harness].label}. Set one on the profile.`;
}

/** The picker's and Create's copy. */
export function humanText(r: SpawnRefusal): string {
  return `Profile ${r.profile} has no credential yet. Set one on the profile before this agent can spawn it.`;
}
