import { MAY_STILL_HAVE_ACCESS } from "@brownie/shared";
import { expect, test } from "vitest";
import { FolderBlockedError } from "../drive/acl-sync.ts";
import { accessFailed, archiveFailed } from "./project-errors.ts";

const project = { name: "Brownie", folder: "brownie" };

// The app looks for these words, and keeps the message until it is closed.
test.each([true, false])(
  "a refusal has the shared words only if access may be left (%s)",
  (open) => {
    const blocked = new FolderBlockedError("shared/brownie", open);
    for (const told of [
      archiveFailed(project, true, blocked),
      accessFailed("remove", ["dev"], project.folder, blocked),
    ])
      expect((told as Error).message.includes(MAY_STILL_HAVE_ACCESS)).toBe(open);
  },
);
