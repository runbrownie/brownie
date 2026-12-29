import { ApiError, cleanProjectName, projectNameProblem } from "@brownie/shared";
import { useEffect, useRef, useState } from "react";
import { previewFolder } from "@/features/projects/api";

const ASK_AFTER_MS = 250;

/** Whether the server refused the name itself, so its message belongs to the Name field. */
export const isNameRefusal = (err: unknown): err is ApiError =>
  err instanceof ApiError && err.code.startsWith("project_name_");

/**
 * The folder the server would give this name, asked once the typing pauses. The last answer stays while a newer one is on
 * its way (`stale`); undefined when there is none, or the last ask failed. Each answer goes to `onRefused` or
 * `onNotRefused`, with the name as it was asked. While `paused`, nothing is asked and no answer is taken.
 */
export function useFolderPreview(
  raw: string | undefined,
  {
    paused = false,
    onRefused,
    onNotRefused,
  }: {
    paused?: boolean;
    onRefused?: ((name: string, message: string) => void) | undefined;
    onNotRefused?: ((name: string) => void) | undefined;
  } = {},
): { folder: string | undefined; stale: boolean } {
  const name =
    raw === undefined || projectNameProblem(raw) !== undefined ? undefined : cleanProjectName(raw);
  const [answer, setAnswer] = useState<{ name: string; folder: string | undefined }>();
  const heard = useRef({ onRefused, onNotRefused });
  heard.current = { onRefused, onNotRefused };
  useEffect(() => {
    if (name === undefined) {
      setAnswer(undefined);
      return;
    }
    if (paused) return;
    const asked = new AbortController();
    const timer = setTimeout(() => {
      previewFolder(name, asked.signal).then(
        (folder) => {
          if (asked.signal.aborted) return;
          setAnswer({ name, folder });
          heard.current.onNotRefused?.(name);
        },
        (err: unknown) => {
          if (asked.signal.aborted) return;
          setAnswer({ name, folder: undefined });
          if (isNameRefusal(err)) heard.current.onRefused?.(name, err.message);
          else heard.current.onNotRefused?.(name);
        },
      );
    }, ASK_AFTER_MS);
    return () => {
      clearTimeout(timer);
      asked.abort();
    };
  }, [name, paused]);
  if (name === undefined) return { folder: undefined, stale: false };
  return { folder: answer?.folder, stale: answer?.name !== name };
}
