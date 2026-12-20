import type { ServerEndpoint } from "./types.ts";

/**
 * A Host agent's `BROWNIE_URL`: the typed server address when the Connection has one, else the listener's TCP address
 * it gives (loopback on this machine; a forward over SSH). A unix socket is the relay's way in, never a Host process's.
 */
export function listenerUrlOf(endpoint: ServerEndpoint): string {
  if (endpoint.kind !== "tcp") throw new Error("a Host agent reaches Brownie over TCP only");
  if (endpoint.url) return endpoint.url;
  const host = endpoint.host.includes(":") ? `[${endpoint.host}]` : endpoint.host;
  return `http://${host}:${endpoint.port}`;
}
