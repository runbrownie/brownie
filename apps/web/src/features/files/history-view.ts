import { useNavigate, useSearch } from "@tanstack/react-router";
import { createContext, type RefObject, useCallback, useContext } from "react";
import { useFileRoot } from "@/features/files/root";

export type HistorySearch = { view?: "versions" | "deleted"; version?: number };

/** What the address says of the open path's history, and the ways to change it. */
export function useHistoryView() {
  const root = useFileRoot();
  const { view, version } = useSearch({ strict: false }) as HistorySearch;
  const navigate = useNavigate();
  const go = useCallback(
    (path: string, search: HistorySearch, replace = false) =>
      void navigate({ ...root.href(path), search, replace } as never),
    [navigate, root],
  );
  return { view, version, go };
}

/** What opened the deleted files, as a selector: the focus goes back there. The ⋯, unless another did. */
export const DELETED_FROM_MENU = "[data-project-menu]";
export const DELETED_FROM_EMPTY = "[data-deleted-files]";
export const DeletedFromContext = createContext<RefObject<string> | null>(null);

export function useOpenDeleted() {
  const from = useContext(DeletedFromContext);
  const { go } = useHistoryView();
  return (path: string, opener: string) => {
    if (from) from.current = opener;
    go(path, { view: "deleted" });
  };
}
