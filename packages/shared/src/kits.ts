import { z } from "zod";
import {
  addInLayerEnvIssues,
  CONFIG_LIMITS,
  CONFIG_MSG,
  envMapSchema,
  gitMapSchema,
  secretsMapSchema,
  strict,
} from "./config-base.ts";
import { hostSkillSchema, nameSchema } from "./names.ts";

/** The files a kit folder holds that Brownie reads (spec §5). */
export const KIT_FILES = ["kit.yaml", "mcp.json"] as const;
export type KitFile = (typeof KIT_FILES)[number];

/** Constant messages only: a message never carries a value (spec §7.2). */
export const KIT_MSG = {
  defaultIncluded: "The default kit is always included.",
  alreadyListed: "Already listed.",
  oneLine: "One line only.",
  tooLong: "Keep it under 200 characters.",
  kitExists: "A kit with this name exists.",
  defaultUndeletable: "The default kit can't be deleted.",
  noSuchKit: "No such kit.",
} as const;

/** The default kit's kit.yaml, written at boot and on every scan while `kits/default/` is missing (spec §5.1). */
export const DEFAULT_KIT_DESCRIPTION = "Every agent carries this kit first.";

/** Or §18a item 3: an agent actor can't change a kit carried by an agent or profile on a Host runner. */
export const KIT_LOCAL_REFUSAL =
  "Only people can change a kit whose profiles run on a Host runner.";

/** The default kit is always included, so `default` is never listed; and a kit is listed once. */
export const kitsListSchema = z
  .array(nameSchema)
  .max(50)
  .superRefine((list, ctx) => {
    const seen = new Set<string>();
    list.forEach((name, i) => {
      if (name === "default")
        ctx.addIssue({ code: "custom", path: [i], message: KIT_MSG.defaultIncluded });
      else if (seen.has(name))
        ctx.addIssue({ code: "custom", path: [i], message: KIT_MSG.alreadyListed });
      seen.add(name);
    });
  });

/** A kit's optional one-line description. */
export const kitDescriptionSchema = z
  .string()
  .trim()
  .max(200, KIT_MSG.tooLong)
  .refine((s) => !/[\r\n]/.test(s), KIT_MSG.oneLine);

/** kit.yaml as written (snake_case, strict). Every field is optional; a kit is an additive bundle. */
export const kitYamlSchema = strict({
  display_name: z.string().trim().min(1).max(80).optional(),
  description: kitDescriptionSchema.optional(),
  skills: z.array(hostSkillSchema).max(CONFIG_LIMITS.listItems).optional(),
  env: envMapSchema.optional(),
  secrets: secretsMapSchema.optional(),
  git: gitMapSchema.optional(),
  projects: z.array(nameSchema).max(CONFIG_LIMITS.listItems).optional(),
  /** A creation-time seed for a new agent's runner (runners spec §6.3), never a run-time layer. */
  runner: nameSchema.optional(),
}).superRefine((y, ctx) =>
  addInLayerEnvIssues({ env: y.env ?? {}, secrets: y.secrets ?? {} }, ctx),
);
export type KitYaml = z.output<typeof kitYamlSchema>;

/** Names creation refuses: `new` is the web's static route beside `/kits/$name`; `default` is the always-on kit. */
export const RESERVED_KIT_NAMES: readonly string[] = ["new", "default"];
export const isReservedKitName = (name: string) => RESERVED_KIT_NAMES.includes(name);

/** A kit as `GET /api/kits` lists it; `issues` counts its errors and warnings. */
export const kitSummarySchema = z.object({
  name: z.string(),
  displayName: z.string(),
  description: z.string(),
  valid: z.boolean(),
  issues: z.number().int(),
  carriedBy: z.object({ agents: z.number().int(), profiles: z.number().int() }),
});
export type KitSummary = z.infer<typeof kitSummarySchema>;

const kitIssueSchema = z.object({
  severity: z.enum(["error", "warning"]),
  file: z.string(),
  message: z.string(),
  path: z.string().optional(),
});

/** A kit's folder as the API shows it: summary, files and issues, the parsed kit.yaml, bundled skills and carriers. */
export const kitDetailSchema = kitSummarySchema.omit({ issues: true }).extend({
  path: z.string(),
  files: z.array(
    z.object({
      file: z.enum(KIT_FILES),
      content: z.string().nullable(),
      hash: z.string().nullable(),
    }),
  ),
  issues: z.array(kitIssueSchema),
  /** The parsed kit.yaml; null when it doesn't parse or fails the schema. */
  config: z.custom<KitYaml>().nullable(),
  /** The real folders under `skills/`, sorted. */
  bundledSkills: z.array(z.string()),
  /** Every non-terminated agent (archived marked) and profile that carries it (every one, for `default`). */
  carriers: z.object({
    agents: z.array(z.object({ handle: z.string(), archived: z.boolean() })),
    profiles: z.array(z.string()),
  }),
});
export type KitDetail = z.infer<typeof kitDetailSchema>;

export const kitsListResponseSchema = z.object({ kits: z.array(kitSummarySchema) });
export const kitDetailResponseSchema = z.object({ kit: kitDetailSchema });

/** `POST /api/kits`: the only body with a `name` (kit names are permanent: there is no rename). */
export const createKitBodySchema = strict({
  name: nameSchema,
  displayName: z.string().trim().min(1).max(80).optional(),
  description: z.string().max(400).optional(),
  from: nameSchema.optional(),
});
export type CreateKitBody = z.infer<typeof createKitBodySchema>;

/**
 * `PUT /api/kits/:name/files`: the changed files, each with the hash it was read at (null: it was absent). All are
 * validated together and written all or none, like an agent's config PUT.
 */
export const putKitFilesBodySchema = strict({
  files: z
    .unknown()
    .superRefine((v, ctx) => {
      if (typeof v !== "object" || v === null || Array.isArray(v)) return;
      for (const k of Object.keys(v))
        if (!(KIT_FILES as readonly string[]).includes(k))
          ctx.addIssue({ code: "custom", path: [k], message: CONFIG_MSG.unknownField });
    })
    .pipe(
      z
        .partialRecord(
          z.enum(KIT_FILES),
          strict({ content: z.string().max(CONFIG_LIMITS.bytes), baseHash: z.string().nullable() }),
        )
        .refine((f) => Object.keys(f).length > 0, "Change at least one file."),
    ),
});
export type PutKitFilesBody = z.infer<typeof putKitFilesBodySchema>;
