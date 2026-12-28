/**
 * What the server says about projects and what it is asked (projects spec §5). The schemas check shapes only: the
 * name and description rules give their own errors in the service, so that each has its own words.
 */
import { z } from "zod";

/** A tool's argument that names a project. */
export const projectArg = z.string().trim().min(1).max(200).describe("The project's name");

export const PROJECT_DESCRIPTION_MAX = 300;
export const PROJECT_DESCRIPTION_LONG = `Use ${PROJECT_DESCRIPTION_MAX} characters or fewer.`;

/** An agent of a project, with the live sessions and spawned agents it brings along. */
const projectAgentSchema = z.object({
  ref: z.string(),
  sessions: z.number().int().nonnegative(),
  spawned: z.number().int().nonnegative(),
  host: z.boolean(),
});
export type ProjectAgent = z.infer<typeof projectAgentSchema>;

export const projectSchema = z.object({
  id: z.string(),
  name: z.string(),
  folder: z.string(),
  description: z.string(),
  agents: z.array(projectAgentSchema),
  /** Someone who can open it, a Chief of Staff or a spawned agent included, runs on a Host runner. Never says who. */
  hostAccess: z.boolean(),
  /** Its folder needs repair on the drive. Until then its agents may not have access. */
  blocked: z.boolean(),
  /** A principal's ref. */
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  /** Null while it is live. Archived, nobody but people has access, and `agents` are those a restore gives it back to. */
  archived: z
    .object({
      at: z.string(),
      /** A principal's ref. */
      by: z.string().nullable(),
    })
    .nullable(),
  /** Set once a delete has started. A stopped one can only be finished by another. */
  deletion: z
    .discriminatedUnion("state", [
      z.object({
        state: z.literal("running"),
        startedAt: z.string(),
        /** A principal's ref. */
        by: z.string().nullable(),
      }),
      z.object({ state: z.literal("stopped") }),
    ])
    .nullable(),
});
export type Project = z.infer<typeof projectSchema>;

export const projectsSchema = z.object({
  /** The live ones, by name. */
  projects: z.array(projectSchema),
  /** The newest archive first. */
  archived: z.array(projectSchema),
  everyone: z.object({ blocked: z.boolean() }),
});
export type Projects = z.infer<typeof projectsSchema>;

/** `notAdded`: refs of the agents that couldn't be added. The project exists all the same. */
export const createdProjectSchema = z.object({
  project: projectSchema,
  notAdded: z.array(z.string()),
});
export type CreatedProject = z.infer<typeof createdProjectSchema>;

export const createProjectSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  /** Agents' refs. */
  agents: z.array(z.string()).max(100).optional(),
});

export const updateProjectSchema = z
  .object({ name: z.string().optional(), description: z.string().optional() })
  .refine((b) => b.name !== undefined || b.description !== undefined, {
    message: "Give a new name or a new description.",
  });

/** `name`: the project's name, typed to confirm (`typedNameMatches`). */
export const deleteProjectSchema = z.object({ name: z.string() });

/** `more`: there are over 1,000, and `files` isn't all of them. */
export const fileCountSchema = z.object({ files: z.number().int(), more: z.boolean() });
export type FileCount = z.infer<typeof fileCountSchema>;

/** ISO times by project id, Everyone's under `everyone`. One that isn't known is left out. */
export const lastChangesSchema = z.object({ changes: z.record(z.string(), z.string()) });
export type LastChanges = z.infer<typeof lastChangesSchema>;

export const projectFolderPreviewSchema = z.object({ folder: z.string() });

/** In every refusal after which agents may still open the folder. The app keeps such a message until it is closed. */
export const MAY_STILL_HAVE_ACCESS = "may still have access";

export function needsRepair(folder: string): string {
  return `The folder shared/${folder} needs repair on the drive. The server log says what's wrong.`;
}

/** "@dev", "@dev and @penny", "@dev, @penny and 3 more". */
export function shortList(names: string[]): string {
  const [first = "", second, ...rest] = names;
  if (second === undefined) return first;
  if (rest.length === 0) return `${first} and ${second}`;
  return `${first}, ${second} and ${rest.length} more`;
}
