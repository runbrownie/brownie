import { ApiError, type FolderListing, type OpenFile } from "@brownie/shared";
import { QueryClientProvider } from "@tanstack/react-query";
import type { LinkOptions } from "@tanstack/react-router";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  useLocation,
} from "@tanstack/react-router";
import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import { FileBrowser } from "@/features/files/file-browser";
import { type FileRoot, FileRootProvider } from "@/features/files/root";
import { createQueryClient } from "@/lib/query-client";

/** Test harness: a browser over an in-memory root, routed under `/s/<path>`. */
export type Fake = {
  files: Record<string, OpenFile>;
  tree: Record<string, FolderListing>;
  fail?: (path: string) => Error | undefined;
};

export function fakeRoot(f: Fake, extra: Partial<FileRoot> = {}): FileRoot {
  return {
    key: ["fake"],
    label: "Files",
    list: async (path) => {
      const l = f.tree[path];
      if (!l) throw new ApiError(404, "path_not_found", "no");
      return l;
    },
    open: async (path) => {
      const e = f.fail?.(path);
      if (e) throw e;
      const file = f.files[path];
      if (!file) throw new ApiError(404, "path_not_found", "no");
      return file;
    },
    rawPath: (path, download) => `/api/raw/${path}${download ? "?download=1" : ""}`,
    href: (path) => ({ to: "/s/$", params: { _splat: path } }) as unknown as LinkOptions, // a test route, outside the app's typed tree
    configure: { to: "/s/$", params: { _splat: "configure" } } as unknown as LinkOptions,
    pinned: false,
    textCap: 1000,
    save: async () => {
      throw new Error("a read-only file is never saved");
    },
    ...extra,
  };
}

function Harness({ root, children }: { root: FileRoot; children(path: string): ReactNode }) {
  const pathname = useLocation({ select: (l) => l.pathname });
  return (
    <FileRootProvider root={root}>{children(pathname.replace(/^\/s\/?/, ""))}</FileRootProvider>
  );
}

export function renderBrowser(
  root: FileRoot,
  at: string,
  props: Omit<Parameters<typeof FileBrowser>[0], "path" | "header"> &
    Partial<Pick<Parameters<typeof FileBrowser>[0], "header">> = {},
) {
  const qc = createQueryClient({ queries: { retry: false } });
  const rootRoute = createRootRoute({
    component: () => (
      <QueryClientProvider client={qc}>
        <Harness root={root}>
          {(path) => <FileBrowser path={path} header={() => <h1>Files</h1>} {...props} />}
        </Harness>
      </QueryClientProvider>
    ),
  });
  const splat = createRoute({
    getParentRoute: () => rootRoute,
    path: "/s/$",
    component: () => null,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([splat]),
    history: createMemoryHistory({ initialEntries: [at] }),
  });
  return { qc, router, ...render(<RouterProvider router={router} />) };
}
