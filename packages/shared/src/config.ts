import { z } from "zod";
import { hostFactsSchema } from "./docker-config.ts";
import type { HarnessId } from "./harnesses/id.ts";
import { HARNESSES } from "./harnesses/index.ts";
import { acknowledgedRiskSchema, profileIssueSchema } from "./profiles.ts";

export const configDocSchema = z.object({
  yaml: z.record(z.string(), z.unknown()),
  settings: z.record(z.string(), z.unknown()),
  // Loose: a profile's mcp.json may carry other top-level keys, which a save must keep.
  mcp: z.looseObject({ mcpServers: z.record(z.string(), z.unknown()) }),
});

/** A profile or an agent config as three file-shaped parts (the yaml file, settings.json, mcp.json). */
export type ConfigDoc = {
  yaml: Record<string, unknown>;
  settings: Record<string, unknown>;
  mcp: { mcpServers: Record<string, unknown> };
};

/**
 * The files a profile's configuration can live in, and the hashes the editor sends back, keyed by the real file name
 * (`null`: absent, or not this profile's harness's file).
 */
export const CONFIG_FILES = [
  "profile.yaml",
  "settings.json",
  "codex.toml",
  "antigravity.json",
  "mcp.json",
] as const;
export type ConfigFile = (typeof CONFIG_FILES)[number];
export const configHashesSchema = z.object({
  "profile.yaml": z.string().nullable(),
  "settings.json": z.string().nullable(),
  "codex.toml": z.string().nullable(),
  "antigravity.json": z.string().nullable(),
  "mcp.json": z.string().nullable(),
});
export type ConfigHashes = z.infer<typeof configHashesSchema>;

/**
 * The config files a profile of this harness holds: profile.yaml, mcp.json and the harness's own file(s). While the
 * harness is unknown (a hand-broken profile.yaml) it is settings.json, as the validator and the server's reads treat it.
 */
export const configFilesFor = (harness: HarnessId | null | undefined): readonly ConfigFile[] => [
  "profile.yaml",
  ...((harness ? HARNESSES[harness].configFiles : ["settings.json"]) as readonly ConfigFile[]),
  "mcp.json",
];

/**
 * `GET /api/profiles/:name/config` (I2 §12.1). `doc` is null while the profile has errors. `bundledSkills` is the
 * profile's own `skills/` folder names.
 */
export const profileConfigResponseSchema = z.object({
  doc: configDocSchema.nullable(),
  hashes: configHashesSchema,
  issues: z.array(profileIssueSchema),
  bundledSkills: z.array(z.string()),
  /** The server host's facts (Sysbox, for the Docker inside setting). */
  host: hostFactsSchema,
});
export type ProfileConfigResponse = z.infer<typeof profileConfigResponseSchema>;

export const putProfileConfigBodySchema = z.object({
  doc: configDocSchema,
  baseHashes: configHashesSchema,
  acknowledgedRisk: acknowledgedRiskSchema.optional(),
});
export type PutProfileConfigBody = z.infer<typeof putProfileConfigBodySchema>;

/** The hashes after the save, and the issues of the profile as written (warnings only: an error is a 400). */
export const putProfileConfigResponseSchema = z.object({
  hashes: configHashesSchema,
  issues: z.array(profileIssueSchema),
});
