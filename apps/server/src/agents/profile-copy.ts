import type { AgentConfigFile } from "@brownie/shared";
import { parseDocument } from "yaml";
import type { DriveClient } from "../drive/client.ts";
import { agentFolder, avatarFile, profileFolder } from "../drive/layout.ts";
import { copyTree } from "../drive/trees.ts";
import { avatarStat } from "../profiles/avatar.ts";
import type { ProfileIndex } from "../profiles/profile-index.ts";

type Profile = Awaited<ReturnType<ProfileIndex["loadValid"]>>;

/**
 * The profile.yaml keys an agent.yaml doesn't take (spec §5.2, §8.1): the display name labels the profile and the
 * description becomes the agent's row, not a config key.
 */
const NOT_COPIED = ["display_name", "description"];

/** What a create or a spawn copies from a profile into the agent's `config/` (spec §8.1), read once. */
export type ProfileCopy = {
  /** profile.yaml as written (comments kept); `agentYamlText` turns it into agent.yaml. */
  profileYaml: string;
  persona: string | null;
  settings: string | null;
  mcp: string | null;
  /** A Codex profile's permissions (spec §9.3: copied as they are). */
  codexToml: string | null;
  /** An Antigravity profile's permissions (its deny rules), copied as they are. */
  antigravityJson: string | null;
  /** The profile whose trees (`files/`, `skills/`, `avatar.svg`) the agent's drive folder is seeded from. */
  fromProfile?: string;
};

/** What a copy takes of a profile: its documents (from `loadValid`), and the name whose trees on the drive are copied. */
export function readProfileCopy(p: Profile, name: string): ProfileCopy {
  return {
    profileYaml: p.texts["profile.yaml"] ?? "",
    persona: p.texts["AGENTS.md"] ?? null,
    settings: p.texts["settings.json"] ?? null,
    mcp: p.texts["mcp.json"] ?? null,
    codexToml: p.texts["codex.toml"] ?? null,
    antigravityJson: p.texts["antigravity.json"] ?? null,
    fromProfile: name,
  };
}

/**
 * Creating from a profile (spec §7.6): `/profiles/<p>/files/*` goes to `/agents/<ref>/`, `/profiles/<p>/skills/*` to
 * `/agents/<ref>/skills/` and `/profiles/<p>/avatar.svg` to `/avatars/<ref>.svg`, one server-side copy per file. A
 * profile with none of them copies nothing. The trees are copied with a token for the profile's and the agent's folder.
 */
export async function copyProfileTrees(
  drive: DriveClient,
  profile: string,
  ref: string,
): Promise<void> {
  const from = profileFolder(profile);
  const to = agentFolder(ref);
  const both = drive.within([from, to]);
  await copyTree(both, `${from}/files`, to);
  await copyTree(both, `${from}/skills`, `${to}/skills`);
  if ((await avatarStat(drive, `${from}/avatar.svg`)).version)
    await drive.copy(`${from}/avatar.svg`, avatarFile(ref));
}

/**
 * agent.yaml from profile.yaml (spec §8.1): `display_name` and `description` removed (comments kept), the runner
 * resolved now (runners spec §6.3), and the given credential and may_spawn. A credential in the profile is kept
 * unless `set.credential` replaces it.
 */
export function agentYamlText(
  profileYaml: string,
  set: {
    /** Written when given (a blank agent); a profile's copy already carries its own, which is never replaced. */
    harness?: string;
    runner: string;
    credential?: string;
    /** A string sets the key, `null` deletes the profile's own, `undefined` keeps it. */
    image?: string | null;
    model?: string | null;
    effort?: string | null;
    kits?: string[];
    maySpawn?: string[];
  },
): string {
  const doc = parseDocument(profileYaml);
  // No profile (or an empty file) parses to no document: nothing to delete, and `set` starts a mapping.
  if (doc.contents) for (const key of NOT_COPIED) doc.delete(key);
  if (set.harness) doc.set("harness", set.harness);
  doc.set("runner", set.runner);
  if (set.credential) doc.set("credential", set.credential);
  for (const key of ["image", "model", "effort"] as const) {
    const v = set[key];
    if (v === null) doc.delete(key);
    else if (v !== undefined) doc.set(key, v);
  }
  if (set.kits) doc.set("kits", [...new Set(set.kits)]);
  if (set.maySpawn) doc.set("may_spawn", [...new Set(set.maySpawn)]);
  return doc.toString({ lineWidth: 0 });
}

/** A create with no profile copies nothing: an empty profile.yaml and no persona, settings or MCP file. */
export const NO_PROFILE_COPY: ProfileCopy = {
  profileYaml: "",
  persona: null,
  settings: null,
  mcp: null,
  codexToml: null,
  antigravityJson: null,
};

/** The config files of a copy, `agent.yaml` given. */
export const copyFiles = (
  copy: ProfileCopy,
  agentYaml: string,
): Record<AgentConfigFile, string | null> => ({
  "agent.yaml": agentYaml,
  "persona.md": copy.persona,
  "settings.json": copy.settings,
  "mcp.json": copy.mcp,
  "codex.toml": copy.codexToml,
  "antigravity.json": copy.antigravityJson,
});
