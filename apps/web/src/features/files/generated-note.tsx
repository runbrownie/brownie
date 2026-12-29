import { Link } from "@tanstack/react-router";
import { useFileRoot } from "@/features/files/root";

const noteClass = "py-1 text-[0.8125rem] leading-[1.125rem] text-muted-foreground";

/** Under the strip or heading of what an agent reaches through a link into Everyone: read-only here, with a link to
 *  the same path on Everyone's page. */
export function EveryoneNote({ what, path }: { what: "file" | "folder"; path: string }) {
  return (
    <p className={noteClass}>
      This {what} is in Everyone.{" "}
      <Link
        to="/projects/$id/$"
        params={{ id: "everyone", _splat: path }}
        className="underline underline-offset-4"
      >
        Open it there
      </Link>{" "}
      to change it.
    </p>
  );
}

/** The element that says why an open text can't be saved: the archived file's note, or what the page says of its project
 *  once the files are gone or going. One at a time. */
export const NO_CHANGES_ID = "why-no-changes";

export const PROJECT_ARCHIVED = "This project is archived. Restore it to change its files.";

/** Under the strip of an archived project's file; nothing in any other root. */
export function ArchivedNote() {
  if (useFileRoot().readOnly !== "archived") return null;
  return (
    <p id={NO_CHANGES_ID} className={noteClass}>
      {PROJECT_ARCHIVED}
    </p>
  );
}

/** Under a generated file's strip: the server rewrites it, so an edit would be lost. Changes go through Configure. */
export function GeneratedNote() {
  const { configure } = useFileRoot();
  return (
    <p className={noteClass}>
      Brownie writes this file. Change it in{" "}
      {configure ? (
        <Link {...configure} className="underline underline-offset-4">
          Configure
        </Link>
      ) : (
        "Configure"
      )}
      .
    </p>
  );
}
