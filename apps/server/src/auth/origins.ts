import type { Config } from "../config.ts";

/** The hosted Brownie app, allowed when BROWNIE_CLIENT_ORIGINS is unset. */
export const DEFAULT_CLIENT_ORIGIN = "https://web.runbrownie.com";

/**
 * The server's own browser origins: PUBLIC_URL's, plus DEV_WEB_ORIGIN (the Vite dev server) outside production.
 * The only origins the WebSocket Origin check accepts: a framed UI is on its own server's origin, and the shell never
 * opens a socket (spec §4.1).
 */
export function ownOrigins(config: Config): string[] {
  return [config.publicOrigin, ...(config.isProduction ? [] : [config.devWebOrigin])];
}

/** The Brownie apps allowed to call the contract routes and frame this server (BROWNIE_CLIENT_ORIGINS). */
export function clientOrigins(config: Config): string[] {
  return config.clientOrigins;
}

/** Origins better-auth trusts: own ∪ client, each once. */
export function trustedOrigins(config: Config): string[] {
  return [...new Set([...ownOrigins(config), ...clientOrigins(config)])];
}

/** Whether a request's Origin is an allowed Brownie app (exact match; undefined is never one). */
export function isClientOrigin(config: Config, origin: string | undefined): boolean {
  return origin !== undefined && config.clientOrigins.includes(origin);
}
