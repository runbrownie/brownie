/** What a worker caches for an offline launch. */
export type OfflineConfig =
  /** One page (the server's own UI): shown when a navigation fails or a proxy answers 502/503/504. */
  | { kind: "page"; cache: string; url: string }
  /** A whole static app (the shell): its assets are served from the cache, navigations fall back to its index. */
  | {
      kind: "app";
      cache: string;
      assets: string[];
      index: string;
      /**
       * The name prefix of every build's cache of this app. Several registrations of one origin share its caches, and
       * a newer build's worker drops the others when it activates; a worker whose own cache is gone then serves from
       * another build's (the index, and the files under the build's folders), until it updates too.
       */
      family?: string;
    };

/** How a worker scope is wired: everything that differs between the server's own worker and the shell's. */
export type WorkerEnv = {
  /** Path prefix for click URLs: "" for a server's own worker, "/w/<host>" in the shell. */
  base: string;
  /** Calls the server's API (the cookie for its own worker; the shell's bearer from IndexedDB). */
  api(path: string, init?: RequestInit): Promise<Response>;
  offline: OfflineConfig;
  /** The notification title to show for a payload. */
  title(payload: { title: string; team: string }): Promise<string>;
  /**
   * The icon of this environment's notifications (the shell: the workspace's team icon, on its server's origin), or
   * null for the brand's. Unset: the brand's.
   */
  icon?(): Promise<string | null>;
  /** Called with the payload's unread count, on every push. */
  unread?(count: number): Promise<void>;
  /**
   * Where a click goes when its target is refused (an unset or foreign URL) or its workspace is gone, as given: no
   * base prefix. "/" when unset for a gone workspace; the base's root for a refused URL.
   */
  fallbackUrl?(): Promise<string>;
  /**
   * Whether the workspace this worker serves is still there, asked at click time (the shell: its host is still
   * stored). When it isn't, or the check fails, a click goes to the fallback and marks nothing read. Unset: always.
   */
  exists?(): Promise<boolean>;
  /** Whether this registration handles push (false for the shell's "/" registration). */
  push: boolean;
};

/** What a shown notification carries, for a dismiss, a later burst and the click. */
export type NotificationData = {
  /** A same-origin path, without the base. */
  url: string;
  key: string;
  newestId: string;
  itemIds: string[];
};

/** A decoded push payload: an object, else empty. Fields are checked where they are read. */
export type Payload = Record<string, unknown>;
