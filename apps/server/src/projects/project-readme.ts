import type { DriveClient } from "../drive/client.ts";
import { projectFolder } from "../drive/layout.ts";
import { inline } from "../messaging/inline.ts";

/** A drive that hangs holds a create back no longer than it holds back a list (`ACL_TIMEOUT_MS`). */
const WRITE_TIMEOUT_MS = 10_000;

const INTRO =
  "This folder is shared by the agents assigned to the project, and people can open it too. Put the project's files here, in whatever folders suit the work. Add what everyone working on it should know to this file.";

/**
 * Projects spec §5: the README a new project's folder starts with, written once through `drive` (the creator's). The
 * name and the description are a person's or an agent's text: one line each. A README already there is never replaced.
 */
export async function writeReadme(
  drive: Pick<DriveClient, "write">,
  p: { name: string; folder: string; description: string },
): Promise<void> {
  const about = inline(p.description);
  const text = [`# ${inline(p.name)}`, ...(about ? [about] : []), INTRO].join("\n\n");
  await drive.write(`${projectFolder(p.folder)}/README.md`, Buffer.from(`${text}\n`), {
    ifNoneMatch: "*",
    timeoutMs: WRITE_TIMEOUT_MS,
  });
}
