import { ApiError } from "@brownie/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { createContext, type ReactNode, use, useRef, useState } from "react";
import { NETWORK_ERROR } from "@/components/composer/composer";
import { notify } from "@/components/ui/toaster";
import { MAX_UPLOAD_BYTES, NAME_REFUSED, TOO_LARGE } from "@/features/files/messages";
import { joinPath, nameOf, parentOf, segmentsOf } from "@/features/files/paths";
import { useFileRoot } from "@/features/files/root";

type Status =
  | { kind: "sending"; sent: number }
  | { kind: "clash" }
  | { kind: "failed"; reason: string };

/** A file on its way into a folder: a row at the top of that folder's listing until it lands. */
export type Pending = { id: number; folder: string; file: File; name: string; status: Status };

export interface ChangesState {
  /** The folder the page shows: where Upload and New folder put things. */
  folder: string;
  pending: readonly Pending[];
  /** The inline name row of New folder is open, with the drive's last refusal of its name. */
  naming: { error: string | undefined } | null;
}

export interface ChangesActions {
  /** Opens the file picker. */
  pick(): void;
  add(files: Iterable<File>): void;
  replace(id: number): void;
  keepBoth(id: number): void;
  dismiss(id: number): void;
  startNaming(): void;
  cancelNaming(): void;
  createFolder(name: string): Promise<void>;
  remove(path: string): Promise<void>;
}

const Ctx = createContext<{ state: ChangesState; actions: ChangesActions } | null>(null);

/** The root's changes, or null when its root offers none (a viewer, the agent's files). */
export function useChanges() {
  return use(Ctx);
}

const failureText = (e: unknown) => (e instanceof ApiError ? e.message : NETWORK_ERROR);

/** "report.pdf" → "report (2).pdf"; a dot file keeps its dot: ".env" → ".env (2)". */
export function copyName(name: string, n: number): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
}

/** Uploads, the new-folder row and deletes of one browser over a root that has `changes`. State and actions are
 *  here and nowhere else: the header buttons, the listing's rows and the strip only read and call. */
export function ChangesProvider({
  folder,
  openPath,
  children,
}: {
  folder: string;
  /** The path the page shows, so deleting it (or a folder above it) leaves for the parent. */
  openPath: string;
  children: ReactNode;
}) {
  const root = useFileRoot();
  const changes = root.changes;
  const qc = useQueryClient();
  const navigate = useNavigate();
  const picker = useRef<HTMLInputElement>(null);
  const ids = useRef(0);
  const [pending, setPending] = useState<readonly Pending[]>([]);
  const [naming, setNaming] = useState<ChangesState["naming"]>(null);
  if (!changes) return children;

  const refresh = () => qc.invalidateQueries({ queryKey: root.key });
  const patch = (id: number, p: Partial<Pending>) =>
    setPending((all) => all.map((x) => (x.id === id ? { ...x, ...p } : x)));
  const drop = (id: number) => setPending((all) => all.filter((x) => x.id !== id));
  const find = (id: number) => pending.find((x) => x.id === id);
  // Upload's rows and New folder's row live in the folder's listing: with a file open, the pane shows that folder.
  const showFolder = () => {
    if (openPath !== folder) void navigate(root.href(folder));
  };

  /** One try at `name` in the row's folder. */
  async function send(
    row: Pending,
    name: string,
    replace: boolean,
  ): Promise<"ok" | "exists" | "failed"> {
    patch(row.id, { name, status: { kind: "sending", sent: 0 } });
    try {
      await changes?.upload(joinPath([...segmentsOf(row.folder), name]), row.file, {
        replace,
        onProgress: (sent) => patch(row.id, { status: { kind: "sending", sent } }),
      });
      drop(row.id);
      void refresh();
      return "ok";
    } catch (e) {
      if (e instanceof ApiError && e.code === "exists") {
        patch(row.id, { name, status: { kind: "clash" } });
        return "exists";
      }
      patch(row.id, { status: { kind: "failed", reason: failureText(e) } });
      return "failed";
    }
  }

  const actions: ChangesActions = {
    pick: () => picker.current?.click(),
    add(files) {
      const all = [...files];
      if (all.length > 0) showFolder();
      for (const file of all) {
        const row: Pending = {
          id: ++ids.current,
          folder,
          file,
          name: file.name,
          status: { kind: "sending", sent: 0 },
        };
        if (file.size > MAX_UPLOAD_BYTES) {
          setPending((all) => [...all, { ...row, status: { kind: "failed", reason: TOO_LARGE } }]);
          continue;
        }
        setPending((all) => [...all, row]);
        void send(row, row.name, false);
      }
    },
    replace(id) {
      const row = find(id);
      if (row) void send(row, row.name, true);
    },
    keepBoth(id) {
      const row = find(id);
      if (!row) return;
      void (async () => {
        for (let n = 2; n < 100; n++) {
          if ((await send(row, copyName(row.file.name, n), false)) !== "exists") return;
        }
      })();
    },
    dismiss: drop,
    startNaming: () => {
      showFolder();
      setNaming({ error: undefined });
    },
    cancelNaming: () => setNaming(null),
    async createFolder(name) {
      const trimmed = name.trim();
      if (!trimmed) return;
      try {
        await changes.mkdir(joinPath([...segmentsOf(folder), trimmed]));
        setNaming(null);
        void refresh();
      } catch (e) {
        setNaming({
          error: e instanceof ApiError && e.code === "name_refused" ? NAME_REFUSED : failureText(e),
        });
      }
    },
    async remove(path) {
      try {
        const { undo } = await changes.remove(path);
        const name = nameOf(path);
        if (openPath === path || openPath.startsWith(`${path}/`))
          void navigate(root.href(parentOf(path)));
        await refresh();
        // A link has no undo: the drive keeps no history of links.
        if (undo === null) notify({ text: `Deleted link ${name}` });
        else
          notify({
            text: `Deleted ${name}`,
            durationMs: Math.max(0, Date.parse(undo.undoUntil) - Date.now()),
            undo: async () => {
              await changes.undo(path, undo.at);
              await refresh();
            },
          });
      } catch (e) {
        notify({ text: failureText(e) });
      }
    },
  };

  return (
    <Ctx value={{ state: { folder, pending, naming }, actions }}>
      <input
        ref={picker}
        hidden
        multiple
        type="file"
        aria-label="Upload files"
        onChange={(e) => {
          const input = e.currentTarget;
          const files = [...(input.files ?? [])];
          // Cleared so choosing the same file again fires again.
          input.value = "";
          actions.add(files);
        }}
      />
      {children}
    </Ctx>
  );
}
