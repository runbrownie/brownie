import { type Db, schema } from "@brownie/db";
import { type TeamSettingsDto, type TeamSettingsValues, teamSettingsSchema } from "@brownie/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { signedInActor, signedInUser } from "../auth/scope.ts";
import { ApiError } from "../errors.ts";
import { hiddenOwnerLabels } from "../principals/hidden-agents.ts";
import type { Viewer } from "../principals/viewer.ts";
import { UNKNOWN_RUNNER } from "../runners/registry.ts";
import { parseTeamSettingsPatch } from "../settings/team-settings.ts";

/** S10 §8.3: the team settings, human session only; the local runtime flag is env-only (Q7) and read-only here. */
export const settingsRoutes: FastifyPluginAsyncZod<{ db: Db }> = async (app, { db }) => {
  app.get(
    "/api/settings/team",
    { schema: { response: { 200: teamSettingsSchema } } },
    async (req) => dto(app, db, req.viewer),
  );

  // The body is parsed here, not by a route schema, so every rejection is `invalid_settings` (strict: never ignored).
  app.patch(
    "/api/settings/team",
    { schema: { response: { 200: teamSettingsSchema } } },
    async (req) => {
      const patch = parseTeamSettingsPatch(req.body);
      // An empty patch changes nothing: no write, no editor stamp, no frame.
      if (Object.keys(patch).length === 0) return dto(app, db, req.viewer);
      await applyTeamSettings(app, patch, signedInUser(req).id, signedInActor(req));
      return dto(app, db, req.viewer);
    },
  );
};

/** Saves a settings patch by a human and publishes `settings_changed`. Returns the keys whose value changed. */
export async function applyTeamSettings(
  app: FastifyInstance,
  patch: Partial<TeamSettingsValues>,
  userId: string,
  actor: ReturnType<typeof signedInActor>,
): Promise<(keyof TeamSettingsValues)[]> {
  // The runner new agents start on must exist on this server (runners spec §6.3).
  if (patch.defaultRunner !== undefined && !app.runners.get(patch.defaultRunner)) {
    const message = UNKNOWN_RUNNER(patch.defaultRunner);
    throw new ApiError(400, "invalid_settings", message, { fields: { defaultRunner: message } });
  }
  const { changed } = await app.teamSettings.update(patch, userId, actor);
  app.bus.publishAll({ type: "settings_changed" });
  return changed;
}

async function dto(app: FastifyInstance, db: Db, viewer: Viewer): Promise<TeamSettingsDto> {
  const s = app.teamSettings.get();
  const [editor] = s.updatedBy
    ? await db
        .select({ handle: schema.principals.handle, kind: schema.principals.kind })
        .from(schema.principals)
        .where(eq(schema.principals.id, s.updatedBy))
    : [];
  // A Chief of Staff's change is its own: its handle to those who can see it, its owner's label to everyone else
  // (vis §8). A human is their handle.
  const hidden =
    s.updatedBy && editor?.kind === "agent"
      ? (await hiddenOwnerLabels(db, viewer, [s.updatedBy])).get(s.updatedBy)
      : undefined;
  return {
    name: s.name,
    warmWindowMinutes: s.warmWindowMinutes,
    loopGuardMessages: s.loopGuardMessages,
    loopGuardWindowMinutes: s.loopGuardWindowMinutes,
    defaultRunner: s.defaultRunner,
    updatedAt: s.updatedAt?.toISOString() ?? null,
    updatedBy: hidden ?? (editor ? `@${editor.handle}` : null),
  };
}
