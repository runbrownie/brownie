import type { ShellDiscovery } from "@brownie/shared";
import { act } from "@testing-library/react";

/** The shell origin the fake frame is embedded by. */
export const SHELL = "https://web.runbrownie.com";

export const discovery: ShellDiscovery = {
  contract: { version: 1, min: 1 },
  server: { version: "0.0.1" },
  origin: "https://mindmount.example",
  team: { name: "mindmount", iconUrl: null, maskableIconUrl: null },
  push: { key: "k" },
  allowed: true,
  apps: { origins: [SHELL] },
};

export const shellState = {
  theme: "dark",
  insets: { top: 0, right: 0, bottom: 20, left: 0 },
  visible: true,
  othersUnread: 2,
  notifications: "on",
  installed: true,
  shortcuts: true,
} as const;

/** A message in the v1 envelope. */
export const env = (msg: object, v = 1) => ({ brownie: "shell", v, ...msg });

export interface Posted {
  data: unknown;
  targetOrigin: string;
}

/**
 * A window-like target with a `parent` stub that records what is posted to it, at `search` on this document's
 * origin (a framed load of `/<search>`).
 */
export function fakeFrame(search = "") {
  const posted: Posted[] = [];
  const parent = {
    postMessage: (data: unknown, targetOrigin: string) => posted.push({ data, targetOrigin }),
  };
  const { origin } = window.location;
  const location = { search, origin, href: `${origin}/${search}` };
  const win = Object.assign(new EventTarget(), { parent, location }) as unknown as Window;
  /** Delivers a message as the browser would, from `source` at `origin`. */
  const receive = (data: unknown, from = SHELL, source: unknown = parent) => {
    const e = new Event("message");
    Object.defineProperties(e, {
      data: { value: data },
      origin: { value: from },
      source: { value: source },
    });
    act(() => {
      win.dispatchEvent(e);
    });
  };
  /** The message types posted to the shell, in order. */
  const types = () => posted.map((p) => (p.data as { type: string }).type);
  return { win, posted, receive, parent, types };
}
