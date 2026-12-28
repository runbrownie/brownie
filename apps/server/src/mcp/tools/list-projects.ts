import { type Actor, actsAsHuman, needsRepair, type Project } from "@brownie/shared";
import { agentMentionOf } from "@brownie/shared/mentions";
import { z } from "zod";
import { onRunner } from "../../drive/folders.ts";
import { projectFolder } from "../../drive/layout.ts";
import { inline } from "../../messaging/inline.ts";
import type { AgentRecord } from "../../principals/principal-store.ts";
import type { ProjectService } from "../../projects/project-service.ts";
import { quoteDescription } from "../../workspace/instructions.ts";
import {
  callerOf,
  type McpServer,
  type ToolContext,
  type ToolRegistration,
  textResult,
} from "../server.ts";

/** Projects spec §5: said of a project that someone on a Host runner can open. It never says who. */
export const HOST_WARNING =
  "Some agents with access run on a Host runner. Other agents on that machine can open these files too.";

/** What a Chief of Staff is told about a project's state with every answer that has the project. */
export const projectWarnings = (
  p: Pick<Project, "hostAccess" | "blocked" | "folder">,
): string[] => [
  ...(p.hostAccess ? [HOST_WARNING] : []),
  ...(p.blocked ? [needsRepair(p.folder)] : []),
];

/** A project as an agent reads it: its name and description are anyone's text, its path is on the reader's runner. */
export const projectView = (
  p: { name: string; description: string; folder: string },
  driveRoot: string,
) => ({
  name: inline(p.name),
  description: p.description ? quoteDescription(p.description, 300) : "",
  path: onRunner(driveRoot, projectFolder(p.folder)),
});

/** The assigned agents' mentions. */
export async function mentionsOf(
  p: Pick<Project, "agents">,
  agentByRef: (ref: string) => Promise<AgentRecord | undefined>,
): Promise<string[]> {
  const rows = await Promise.all(p.agents.map((a) => agentByRef(a.ref)));
  return rows.flatMap((a) => (a ? [agentMentionOf(a)] : []));
}

/**
 * `list_projects`, for every agent and session. It answers from the caller's own projects alone (`ofAgent`), so it
 * never tells of another one (projects spec §2.4). A Chief of Staff of an enabled owner, which can restore them, also
 * gets the archived projects.
 */
export function listProjectsTool(d: {
  projects: Pick<ProjectService, "list" | "ofAgent">;
  loadAgent(id: string): Promise<AgentRecord | undefined>;
  agentByRef(ref: string): Promise<AgentRecord | undefined>;
  /** The caller as an actor, read fresh. */
  agentActor(id: string): Promise<Actor>;
  driveRootOf(agent: AgentRecord): Promise<string>;
}): ToolRegistration {
  const answer = async (agentId: string) => {
    const caller = await d.loadAgent(agentId);
    if (!caller) return { projects: [] };
    const mine = await d.projects.ofAgent(caller.id);
    const restores = caller.chiefOfStaff && actsAsHuman(await d.agentActor(caller.id));
    if (mine.length === 0 && !restores) return { projects: [] };
    const driveRoot = await d.driveRootOf(caller);
    if (!caller.chiefOfStaff) return { projects: mine.map((p) => projectView(p, driveRoot)) };
    const stored = await d.projects.list();
    const all = new Map(stored.projects.map((p) => [p.id, p]));
    const projects = [];
    for (const { id } of mine) {
      const p = all.get(id);
      // Archived or deleted since `ofAgent`.
      if (!p) continue;
      const warnings = projectWarnings(p);
      projects.push({
        ...projectView(p, driveRoot),
        agents: await mentionsOf(p, d.agentByRef),
        ...(warnings.length ? { warnings } : {}),
      });
    }
    if (!restores) return { projects };
    const archived = stored.archived.flatMap((p) =>
      p.archived ? [{ name: inline(p.name), day: p.archived.at.slice(0, 10) }] : [],
    );
    return { projects, archived };
  };
  return {
    register(server: McpServer) {
      server.registerTool(
        "list_projects",
        {
          description:
            "List the projects you're assigned to, with each one's folder. A Chief of Staff gets every live project, and also the archived projects.",
          inputSchema: z.object({}),
        },
        async (_args: object, tctx: ToolContext) => textResult(await answer(callerOf(tctx))),
      );
    },
  };
}
